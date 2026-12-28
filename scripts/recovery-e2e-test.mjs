// recovery-e2e-test.mjs — Phase 6.5 end-to-end proof of stripped-manifest
// recovery: sign → index → strip → decode → resolve → validate → recover.
//
// Every seam is the real implementation — the container's extraction and
// decode sweep, the registry ingestion logic, the resolution lookup, the
// recovery orchestration module, and the sidecar validation endpoint.
// Only the platform bindings are in-memory fakes: D1 SQL semantics for the
// exact lookup query, and R2 get/put. The durable-object plumbing itself
// is production-only testable, like the rest of the jobs pipeline.
//
// Requires the Rust container on localhost:8080 (as the parity harness).

import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexManifestStore } from '../api/src/resolution.js';
import { maybeRecover, wholeImageBindingConfirmed } from '../api/src/job-runner-recovery.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = (process.argv[2] || 'http://localhost:8080').replace(/\/$/, '');

let failures = 0;
function check(name, cond, detail = '') {
    if (cond) console.log(`ok  ${name}`);
    else { failures++; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

async function loadSettings() {
    const c2pa = await readFile(join(ROOT, 'trust/C2PA-TRUST-LIST.pem'), 'utf8');
    const tsa = await readFile(join(ROOT, 'trust/C2PA-TSA-TRUST-LIST.pem'), 'utf8');
    const itl = await readFile(join(ROOT, 'trust/ITL-anchors.pem'), 'utf8');
    const config = await readFile(join(ROOT, 'trust/store.cfg'), 'utf8');
    const meta = JSON.parse(await readFile(join(ROOT, 'trust/meta.json'), 'utf8'));
    const cpl = JSON.parse(await readFile(join(ROOT, 'trust/conforming-products.json'), 'utf8'));
    const softbinding = JSON.parse(await readFile(join(ROOT, 'trust/softbinding-algorithms.json'), 'utf8'));
    return JSON.stringify({
        trust: { c2pa_anchors: c2pa, tsa_anchors: tsa, itl_anchors: itl, trust_config: config },
        trust_meta: meta, cpl_index: cpl, softbinding_algorithms: softbinding,
    });
}

async function verify(settings, bytes, filename) {
    const res = await fetch(`${BASE}/verify`, {
        method: 'POST',
        headers: {
            'content-type': 'application/octet-stream',
            'x-mime': 'image/jpeg',
            'x-filename': encodeURIComponent(filename),
            'x-c2pa-settings': settings,
        },
        body: bytes,
    });
    return { status: res.status, json: await res.json() };
}

// — in-memory platform seams —
function fakeDb() {
    const bindings = []; // {alg, value_b64, manifest_id}
    return {
        bindings,
        prepare(sql) {
            return {
                args: [],
                bind(...args) { this.args = args; return this; },
                async first() { return null; },
                async run() { return {}; },
                async all() {
                    if (sql.includes('sb_bindings')) {
                        const [alg, valueB64] = this.args;
                        const rows = bindings
                            .filter((b) => b.alg === alg && b.value_b64 === valueB64)
                            .map((b) => ({ manifest_id: b.manifest_id }));
                        const seen = new Set();
                        const distinct = rows.filter((r) => !seen.has(r.manifest_id) && seen.add(r.manifest_id));
                        return { results: distinct.slice(0, 5) };
                    }
                    return { results: [] };
                },
            };
        },
    };
}

function fakeBucket() {
    const objects = new Map();
    return {
        objects,
        async put(key, bytes) { objects.set(key, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); },
        async get(key) {
            const bytes = objects.get(key);
            if (!bytes) return null;
            return {
                size: bytes.length,
                arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
                body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
            };
        },
    };
}

// Bind the in-memory seams to the real ingestion logic: capture exactly what
// indexManifestStore writes so the lookup side reads it back.
async function seedRegistry(db, bucket, storeBytes, declarations, meta) {
    // Interpose on prepare to record INSERTs into sb_bindings.
    const realPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
        const stmt = realPrepare(sql);
        if (sql.startsWith('INSERT OR IGNORE INTO sb_bindings')) {
            const origRun = stmt.run.bind(stmt);
            stmt.run = async () => {
                const [alg, valueB64, manifestId] = stmt.args;
                if (!db.bindings.some((b) => b.alg === alg && b.value_b64 === valueB64 && b.manifest_id === manifestId)) {
                    db.bindings.push({ alg, value_b64: valueB64, manifest_id: manifestId });
                }
                return origRun();
            };
        }
        return stmt;
    };
    return indexManifestStore(db, bucket, storeBytes, declarations, meta);
}

const settings = await loadSettings();

// — act 1: the signed, watermarked original is verified and INDEXED —
const original = await readFile(join(ROOT, 'fixtures/watermarked.jpg'));
const v1 = await verify(settings, original, 'watermarked.jpg');
check('original verifies with a registry section', v1.status === 200 && v1.json.registry && typeof v1.json.registry.store_b64 === 'string');

const db = fakeDb();
const manifestsBucket = fakeBucket();
const seeded = await seedRegistry(
    db, manifestsBucket,
    Buffer.from(v1.json.registry.store_b64, 'base64'),
    v1.json.registry.declarations.map((d) => ({
        alg: d.alg,
        block_values: d.values_b64.map((b) => Buffer.from(b, 'base64')),
    })),
    v1.json.registry.meta || {}
);
check('ingestion indexes the declared binding', seeded && seeded.bindings_indexed >= 1 && db.bindings.length >= 1,
    JSON.stringify(seeded));

// — act 2: the stripped copy decodes to recovery lookup keys —
const stripped = await readFile(join(ROOT, 'fixtures/watermarked-stripped.jpg'));
const jobsBucket = fakeBucket();
await jobsBucket.put('e2e/stripped.jpg', stripped);
const v2 = await verify(settings, stripped, 'watermarked-stripped.jpg');
const candidates = v2.json.recovery_decode && v2.json.recovery_decode.candidates;
check('stripped copy carries no embedded manifest', !(v2.json.c2pa && v2.json.c2pa.c2pa_data));
check('recovery sweep yields lookup candidates', Array.isArray(candidates) && candidates.length > 0,
    JSON.stringify(v2.json.recovery_decode || null).slice(0, 120));

// The decode emits every spelling of the value a signer may have declared
// (numeric schema code first, then the schema name); this fixture declares
// the name form.
const decodedValues = (candidates && candidates[0] && candidates[0].lookup_values_b64) || [];
const indexedValue = db.bindings[0] && db.bindings[0].value_b64;
check('a decoded lookup key byte-matches the indexed declaration', decodedValues.includes(indexedValue),
    `decoded=${decodedValues} indexed=${indexedValue}`);
check('the numeric reference spelling is emitted first',
    Buffer.from(decodedValues[0] || '', 'base64').toString('ascii').startsWith('1*'), decodedValues[0]);

// — act 3: the real orchestration recovers the manifest —
const verifyBody = new TextEncoder().encode(JSON.stringify(v2.json)).buffer;
const port = {
    fetch: (req) => {
        const url = new URL(req.url);
        return fetch(`${BASE}${url.pathname}`, req);
    },
};
const spec = {
    object_key: 'e2e/stripped.jpg',
    mime: 'image/jpeg',
    filename: 'watermarked-stripped.jpg',
    trust_profile: 'c2pa_and_itl',
    settings,
};
const env = { DB: db, MANIFESTS_BUCKET: manifestsBucket, JOBS_BUCKET: jobsBucket };
const augmented = await maybeRecover({ env, spec, port, verifyBody, waitUntil: (p) => p.catch(() => {}) });
check('orchestration returns an augmented analysis', !!augmented);
if (augmented) {
    const out = JSON.parse(new TextDecoder().decode(augmented));
    const rec = out.recovery || {};
    check('verdict is recovered', rec.status === 'recovered', `status=${rec.status}`);
    check('recovered manifest id is the content-addressed original', rec.manifest_id === seeded.manifest_id,
        `got=${rec.manifest_id} want=${seeded.manifest_id}`);
    check('claim signature validates on the recovered store',
        !!(rec.validation && Array.isArray(rec.validation.success_codes) && rec.validation.success_codes.includes('claimSignature.validated')));
    check('hard binding mismatch is present as expected-transformation detail',
        !!(rec.analysis && rec.analysis.validation && JSON.stringify(rec.analysis.validation).includes('dataHash.mismatch')));
    // F2 reporting shape: every validated candidate is reported, not just the
    // attributed one — a copied watermark declaration validates exactly as
    // well as the genuine record, so the field is the transparency contract.
    check('all validated candidates are reported with their binding state',
        !!(Array.isArray(rec.candidates_validated)
            && rec.candidates_validated.length >= 1
            && rec.candidates_validated[0].manifest_id === seeded.manifest_id
            && typeof rec.candidates_validated[0].hard_binding_validated === 'boolean'),
        JSON.stringify(rec.candidates_validated || null));
    check('recovered analysis carries the original provenance',
        !!(rec.analysis && rec.analysis.c2pa && rec.analysis.c2pa.c2pa_data));
}

// — act 4: negative control — an unsigned unwatermarked image recovers nothing —
const plain = await readFile(join(ROOT, 'fixtures/gps.jpg'));
await jobsBucket.put('e2e/plain.jpg', plain);
const v3 = await verify(settings, plain, 'gps.jpg');
const noCands = !v3.json.recovery_decode || !v3.json.recovery_decode.candidates || v3.json.recovery_decode.candidates.length === 0;
check('unwatermarked unsigned image yields no candidates', noCands);
if (noCands) {
    const body3 = new TextEncoder().encode(JSON.stringify(v3.json)).buffer;
    const spec3 = { ...spec, object_key: 'e2e/plain.jpg' };
    const out3 = await maybeRecover({ env, spec: spec3, port, verifyBody: body3, waitUntil: (p) => p.catch(() => {}) });
    check('no candidates means no augmentation at all', out3 === null);
}

// — act 4b: a completed negative sweep carries the completion marker —
check('completed sweep is marked completed', v3.json.recovery_decode && v3.json.recovery_decode.sweep === 'completed',
    v3.json.recovery_decode && v3.json.recovery_decode.sweep);

// — act 4c: an incomplete sweep is an incomplete CHECK, never a negative —
// synthetic decode shape: no candidates, but a variant failed. The worker
// must surface check_incomplete rather than dropping to the negative copy.
{
    const synthetic = {
        recovery_decode: {
            candidates: [],
            sweep: 'incomplete',
            failed_variants: [{ variant: 'Q', detail: 'model load failed: missing decoder_Q.onnx' }],
            detector: { name: 'trustmark' },
        },
    };
    const bodyInc = new TextEncoder().encode(JSON.stringify(synthetic)).buffer;
    const outInc = await maybeRecover({ env, spec, port, verifyBody: bodyInc, waitUntil: (p) => p.catch(() => {}) });
    const recInc = outInc && JSON.parse(new TextDecoder().decode(outInc)).recovery;
    check('incomplete sweep surfaces check_incomplete', !!(recInc && recInc.status === 'check_incomplete'), recInc && recInc.status);
    check('check_incomplete detail carries the failure reason',
        !!(recInc && typeof recInc.detail === 'string' && recInc.detail.includes('variant Q')));
    const keptDecode = outInc && JSON.parse(new TextDecoder().decode(outInc)).recovery_decode;
    check('decode diagnostic is retained for the incomplete grading', !!keptDecode);
}
// a completed negative sweep with no candidates still augments nothing
{
    const synthetic = {
        recovery_decode: {
            candidates: [],
            sweep: 'completed',
            failed_variants: [],
            detector: { name: 'trustmark' },
        },
    };
    const bodyComp = new TextEncoder().encode(JSON.stringify(synthetic)).buffer;
    const outComp = await maybeRecover({ env, spec, port, verifyBody: bodyComp, waitUntil: (p) => p.catch(() => {}) });
    check('completed negative sweep augments nothing', outComp === null);
}

// — act 5: negative control — an unknown watermark is honestly unresolved —
const emptyDb = fakeDb();
const body2 = new TextEncoder().encode(JSON.stringify(v2.json)).buffer;
const out4 = await maybeRecover({ env: { ...env, DB: emptyDb }, spec, port, verifyBody: body2, waitUntil: (p) => p.catch(() => {}) });
const rec4 = out4 && JSON.parse(new TextDecoder().decode(out4)).recovery;
check('empty registry yields honest unresolved', !!(rec4 && rec4.status === 'unresolved'), rec4 && rec4.status);

// — act 6: the whole-image binding confirmation gate —
check('matched durability confirms the binding',
    wholeImageBindingConfirmed({ durability: { bindings: [{ detection: 'matched' }] } }));
check('partial_match durability confirms the binding',
    wholeImageBindingConfirmed({ durability: { bindings: [{ detection: 'partial_match' }] } }));
check('unchecked_scope never confirms — region-scoped declarations cannot grade recovered',
    !wholeImageBindingConfirmed({ durability: { bindings: [{ detection: 'unchecked_scope' }] } }));
check('mismatch never confirms — collisions cannot grade recovered',
    !wholeImageBindingConfirmed({ durability: { bindings: [{ detection: 'mismatch' }] } }));
check('missing durability analysis never confirms',
    !wholeImageBindingConfirmed({}) && !wholeImageBindingConfirmed(null));

// — act 7: manifest-only registration (docs/REGISTRATION-PLAN.md) —
// The registry never sees the photograph. A generator registers the bare
// store; later, a recompressed copy with no metadata at all is recovered
// from its watermark; then the maker withdraws the store and the same copy
// resolves to nothing. Storage is a real SQLite database built from the
// migration chain and the engine is the Worker's own wasm build, so the
// only fakes left in this act are the R2 object maps.
{
    const { sqliteD1, memoryBucket } = await import('./lib/sqlite-d1.mjs');
    const { nodeWasmEngine } = await import('./lib/node-wasm-engine.mjs');
    const { registerStore, withdrawStore } = await import('../api/src/registration-service.js');
    const { createHash } = await import('node:crypto');
    const SECRET = 'registry-fixture-withdrawal-secret-0001';

    const regDb = sqliteD1();
    const regBucket = memoryBucket();
    const issuerPem = (await readFile(join(ROOT, 'fixtures/certs/es256.pub'), 'utf8'))
        .match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)[1];
    regDb.sqlite.query(
        `INSERT INTO sb_registrars (id, name, scope, cert_pem, cert_sha256, created_at)
         VALUES ('e2e', 'e2e issuer', 'issuer', ?, 'e2e', '2026-12-28T00:00:00Z')`
    ).run(issuerPem);
    const deps = {
        env: {}, db: regDb, bucket: regBucket, engine: nodeWasmEngine,
        algorithms: JSON.parse(await readFile(join(ROOT, 'trust/softbinding-algorithms.json'), 'utf8')).algorithms,
        trustConfig: await readFile(join(ROOT, 'trust/store.cfg'), 'utf8'),
    };

    const store = new Uint8Array(await readFile(join(ROOT, 'fixtures/registry/minimal-p.c2pa')));
    const realLog = console.log;
    console.log = (...a) => { if (!(typeof a[0] === 'string' && a[0].startsWith('{"event"'))) realLog(...a); };
    const registered = await registerStore(deps, { contentType: 'application/c2pa', bytes: store, ip: '203.0.113.9', returnReceipt: false });
    const regBody = await registered.json();
    check('manifest-only: the bare store registers with no asset in sight',
        registered.status === 200 && regBody.manifestId === createHash('sha256').update(store).digest('hex'), JSON.stringify(regBody));

    // The copy that travelled: recompressed, every metadata byte gone.
    const travelled = await readFile(join(ROOT, 'fixtures/registry/share-copy-recompressed.jpg'));
    const regJobs = fakeBucket();
    await regJobs.put('e2e/share-copy-recompressed.jpg', travelled);
    const v7 = await verify(settings, travelled, 'share-copy-recompressed.jpg');
    check('manifest-only: the travelled copy carries no manifest', !(v7.json.c2pa && v7.json.c2pa.c2pa_data));
    const cands7 = (v7.json.recovery_decode && v7.json.recovery_decode.candidates) || [];
    const pCand = cands7.find((c) => c.variant === 'P');
    check('manifest-only: the watermark decodes from the recompressed pixels',
        !!pCand && Buffer.from(pCand.lookup_values_b64[0], 'base64').toString('ascii')
            === '1*0110100111010001011100101001110100010111001010011010001011101',
        JSON.stringify(cands7).slice(0, 300));

    const regEnv = { DB: regDb, MANIFESTS_BUCKET: regBucket, JOBS_BUCKET: regJobs };
    const regSpec = { ...spec, object_key: 'e2e/share-copy-recompressed.jpg', filename: 'share-copy-recompressed.jpg' };
    const body7 = new TextEncoder().encode(JSON.stringify(v7.json)).buffer;
    const out7 = await maybeRecover({ env: regEnv, spec: regSpec, port, verifyBody: body7, waitUntil: (p) => p.catch(() => {}) });
    const rec7 = out7 && JSON.parse(new TextDecoder().decode(out7)).recovery;
    check('manifest-only: the travelled copy recovers the registered manifest',
        !!rec7 && rec7.status === 'recovered' && rec7.manifest_id === regBody.manifestId,
        rec7 && `status=${rec7.status} detail=${rec7.detail || ''} id=${rec7.manifest_id}`);
    check('manifest-only: the recovered store validates and names its generator',
        !!(rec7 && rec7.validation && rec7.validation.success_codes.includes('claimSignature.validated'))
        && JSON.stringify((rec7 && rec7.analysis && rec7.analysis.c2pa) || {}).includes('Manorama'));

    // The original, unstripped share copy still verifies on its own terms.
    const v7b = await verify(settings, await readFile(join(ROOT, 'fixtures/registry/share-copy.jpg')), 'share-copy.jpg');
    check('manifest-only: the signed share copy itself verifies with a matching hard binding',
        JSON.stringify(v7b.json.validation || {}).includes('assertion.dataHash.match'));

    const withdrawn = await withdrawStore(deps, { manifestId: regBody.manifestId, authorization: `Bearer ${SECRET}` });
    console.log = realLog;
    check('manifest-only: the maker withdraws the store', withdrawn.status === 204 && regBucket.objects.size === 0);
    const out8 = await maybeRecover({ env: regEnv, spec: regSpec, port, verifyBody: body7, waitUntil: (p) => p.catch(() => {}) });
    const rec8 = out8 && JSON.parse(new TextDecoder().decode(out8)).recovery;
    check('manifest-only: after withdrawal the same copy is honestly unresolved',
        !!rec8 && rec8.status === 'unresolved', rec8 && rec8.status);
}

console.log(failures ? `\nrecovery-e2e: ${failures} FAILURES` : '\nrecovery-e2e: all pass');
process.exit(failures ? 1 : 0);
