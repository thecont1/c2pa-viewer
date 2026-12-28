// registration-test.mjs — manifest-only registration and withdrawal
// (docs/REGISTRATION-PLAN.md), below the HTTP layer.
//
// Runs the production admission and storage code against:
//   - the Worker's own wasm engine (scripts/lib/node-wasm-engine.mjs)
//   - a real SQLite database built from the migration chain
//   - bare stores extracted from signed JPEGs (scripts/make-registry-fixtures.mjs)
//
// The HTTP surface (flag, headers, schemas) is the contract suite's.

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { nodeWasmEngine } from './lib/node-wasm-engine.mjs';
import { sqliteD1, memoryBucket } from './lib/sqlite-d1.mjs';
import { admitStore, inspectStore, PROFILE_SHARE_MINIMAL_V1 } from '../api/src/registration.js';
import { registerStore, withdrawStore, getReceipt, verifyReceipt } from '../api/src/registration-service.js';
import { indexManifestStore, byBindingHandler, fetchManifestHandler } from '../api/src/resolution.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name) => new Uint8Array(readFileSync(join(ROOT, 'fixtures/registry', `${name}.c2pa`)));
const SECRET = 'registry-fixture-withdrawal-secret-0001';
const PAYLOAD = '0110100111010001011100101001110100010111001010011010001011101';

const algorithms = JSON.parse(readFileSync(join(ROOT, 'trust/softbinding-algorithms.json'), 'utf8')).algorithms;
const trustConfig = readFileSync(join(ROOT, 'trust/store.cfg'), 'utf8');
const chain = readFileSync(join(ROOT, 'fixtures/certs/es256.pub'), 'utf8')
    .match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
const [leafPem, issuerPem] = chain;
const certSha = (pem) => createHash('sha256').update(Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64')).digest('hex');

const ISSUER_REGISTRAR = { id: 'test-issuer', name: 'Test issuer', scope: 'issuer', cert_pem: issuerPem, profile: PROFILE_SHARE_MINIMAL_V1, max_store_bytes: 32768, daily_cap: 5000 };
const LEAF_REGISTRAR = { ...ISSUER_REGISTRAR, id: 'test-leaf', name: 'Test leaf', scope: 'leaf', cert_pem: leafPem };

// The service logs one structured line per registration and withdrawal;
// they are production telemetry, not test output.
const realLog = console.log;
console.log = (...args) => { if (!(typeof args[0] === 'string' && args[0].startsWith('{"event"'))) realLog(...args); };

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
    if (cond) { passed++; console.log(`ok  ${name}`); }
    else { failed++; console.log(`FAIL  ${name} — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`); }
}

const admit = (name, registrars = [ISSUER_REGISTRAR]) => admitStore({
    engine: nodeWasmEngine, storeBytes: fixture(name), registrars, algorithms, trustConfig,
});

// ------------------------------------------------------------- admission --

{
    const res = await admit('minimal-p');
    check('the minimal store is admitted under issuer-scope enrolment', res.ok === true, res);
    check('its binding is the declared value, verbatim',
        res.ok && res.declarations.length === 1 && res.declarations[0].alg === 'com.adobe.trustmark.P'
        && Buffer.from(res.declarations[0].block_values[0]).toString('ascii') === `1*${PAYLOAD}`, res.declarations);
    check('its withdrawal commitment is read from the signed store',
        res.ok && res.withdrawalCommitment === createHash('sha256').update(SECRET).digest('hex'));
    check('registration never records a Valid verdict it could not establish',
        res.ok && res.meta.validation_state === 'SignatureOnly' && res.meta.trust_basis === 'registrar', res.meta);
}
{
    const res = await admit('minimal-p', [LEAF_REGISTRAR]);
    check('the same store is admitted under leaf-scope enrolment', res.ok === true && res.registrar.id === 'test-leaf', res);
    const wrong = await admit('minimal-p', [{ ...LEAF_REGISTRAR, cert_pem: issuerPem }]);
    check('leaf scope enrols one certificate, not what it issued',
        wrong.ok === false && wrong.status === 403 && wrong.code === 'registrar_not_enrolled', wrong);
}
{
    const res = await admit('minimal-p-named');
    check('a value spelled with the schema name is admitted too',
        res.ok && Buffer.from(res.declarations[0].block_values[0]).toString('ascii') === `BCH_5*${PAYLOAD}`, res);
    const permanent = await admit('minimal-p-permanent');
    check('a store without a commitment is admitted and marked unwithdrawable',
        permanent.ok && permanent.withdrawalCommitment === null, permanent);
}
{
    const res = await admit('neg-unknown-signer');
    check('D1: a validly signed store from an unenrolled certificate is refused',
        res.ok === false && res.status === 403 && res.code === 'registrar_not_enrolled', res);
    const none = await admit('minimal-p', []);
    check('no enrolled registrar means nothing is admitted', none.ok === false && none.status === 403, none);
    const tampered = await admit('neg-tampered');
    check('a tampered claim is refused as invalid, whoever signed it',
        tampered.ok === false && tampered.status === 422 && tampered.code === 'manifest_invalid', tampered);
}

// D3 — every refused shape, with the violation that must be named.
const REFUSED = [
    ['neg-thumbnail', /c2pa\.thumbnail\.claim/],
    ['neg-metadata', /c2pa\.metadata is not admitted/],
    ['neg-creative-work', /stds\.schema-org\.CreativeWork is not admitted/],
    ['neg-custom-assertion', /com\.example\.note is not admitted/],
    ['neg-title', /manifest\.title/],
    ['neg-ingredient-title', /ingredients\.title/],
    ['neg-bch-super', /BCH_SUPER/],
    ['neg-wrong-bit-count', /carries 68 bits, found 61/],
    ['neg-region-scope', /whole-image/],
    ['neg-unlisted-alg', /soft-binding\.alg/],
    ['neg-no-bound-action', /c2pa\.watermarked\.bound/],
    ['neg-withdrawal-shape', /im\.creds\.withdrawal/],
    ['neg-ingredient-manifest', /exactly one manifest/],
];
for (const [name, pattern] of REFUSED) {
    const res = await admit(name);
    const violations = (res.violations || []).join(' | ');
    check(`D3: ${name} is refused with its violation named`,
        res.ok === false && res.status === 422 && res.code === 'profile_violation' && pattern.test(violations),
        { status: res.status, code: res.code, violations });
}
{
    const store = fixture('minimal-p');
    const padded = new Uint8Array(store.length + 4);
    padded.set(store);
    const res = await admitStore({ engine: nodeWasmEngine, storeBytes: padded, registrars: [ISSUER_REGISTRAR], algorithms, trustConfig });
    check('trailing bytes after the store are refused', res.ok === false && res.status === 400, res);
    const jpeg = new Uint8Array(readFileSync(join(ROOT, 'fixtures/registry/share-copy.jpg')));
    const asAsset = await admitStore({ engine: nodeWasmEngine, storeBytes: jpeg.subarray(0, 200000), registrars: [ISSUER_REGISTRAR], algorithms, trustConfig });
    check('a photograph is not a manifest store', asAsset.ok === false && asAsset.status === 400, asAsset);
    const small = await admit('minimal-p', [{ ...ISSUER_REGISTRAR, max_store_bytes: 1024 }]);
    check('the registrar size cap is enforced', small.ok === false && small.status === 413, small);
    check('inspectStore accounts for every byte of the good store', inspectStore(store).ok === true, inspectStore(store));
}

// --------------------------------------------------- storage and lifecycle --

function world({ registrars = [ISSUER_REGISTRAR], env = {} } = {}) {
    const db = sqliteD1();
    const bucket = memoryBucket();
    for (const r of registrars) {
        db.sqlite.query(
            `INSERT INTO sb_registrars (id, name, scope, cert_pem, cert_sha256, profile, max_store_bytes, daily_cap, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', '2026-12-28T00:00:00Z')`
        ).run(r.id, r.name, r.scope, r.cert_pem, certSha(r.cert_pem), r.profile, r.max_store_bytes, r.daily_cap);
    }
    return { db, bucket, deps: { env, db, bucket, engine: nodeWasmEngine, algorithms, trustConfig } };
}
const post = (w, name, extra = {}) => registerStore(w.deps, {
    contentType: 'application/c2pa', bytes: fixture(name), ip: '203.0.113.7', returnReceipt: false, ...extra,
});
const handlerCtx = (w, { query = {}, param = {} } = {}) => ({
    env: { DB: w.db, MANIFESTS_BUCKET: w.bucket },
    req: { query: (k) => query[k], param: (k) => param[k] },
    json: (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }),
});
const lookup = async (w, value) => (await (await byBindingHandler(handlerCtx(w, {
    query: { alg: 'com.adobe.trustmark.P', value: Buffer.from(value, 'ascii').toString('base64') },
}))).json()).matches;
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

{
    const w = world();
    const res = await post(w, 'minimal-p');
    const body = await res.json();
    const id = sha256Hex(fixture('minimal-p'));
    check('registration answers 200 with the content-addressed manifestId',
        res.status === 200 && body.manifestId === id && body.alreadyRegistered === false && body.withdrawable === true, body);
    const row = w.db.sqlite.query('SELECT * FROM sb_manifests WHERE manifest_id = ?').get(id);
    check('the row records origin, registrar, profile and commitment',
        row && row.origin === 'registration' && row.registrar_id === 'test-issuer'
        && row.profile === PROFILE_SHARE_MINIMAL_V1 && /^[0-9a-f]{64}$/.test(row.withdraw_hash) && !!row.registered_at, row);
    check('the binding resolves to the registered store',
        JSON.stringify(await lookup(w, `1*${PAYLOAD}`)) === JSON.stringify([{ manifestId: id }]));
    const fetched = await fetchManifestHandler(handlerCtx(w, { param: { manifestId: id } }));
    check('a withdrawable store is served with a short cache lifetime',
        fetched.status === 200 && fetched.headers.get('cache-control') === 'public, max-age=300', fetched.headers.get('cache-control'));

    const again = await (await post(w, 'minimal-p')).json();
    check('registering the same store again is idempotent',
        again.manifestId === id && again.alreadyRegistered === true
        && w.db.sqlite.query('SELECT COUNT(*) AS n FROM sb_bindings').get().n === 1, again);

    // --- D2: withdrawal ---
    const noAuth = await withdrawStore(w.deps, { manifestId: id, authorization: '' });
    check('withdrawal without a secret is 401', noAuth.status === 401 && noAuth.headers.get('www-authenticate') === 'Bearer');
    const wrong = await withdrawStore(w.deps, { manifestId: id, authorization: `Bearer ${'x'.repeat(43)}` });
    check('withdrawal with the wrong secret is 403 and removes nothing',
        wrong.status === 403 && w.bucket.objects.size === 1);
    const done = await withdrawStore(w.deps, { manifestId: id, authorization: `Bearer ${SECRET}` });
    check('withdrawal with the committed secret is 204', done.status === 204);
    check('withdrawal removes bytes, index row and bindings, and leaves a tombstone',
        w.bucket.objects.size === 0
        && w.db.sqlite.query('SELECT COUNT(*) AS n FROM sb_manifests').get().n === 0
        && w.db.sqlite.query('SELECT COUNT(*) AS n FROM sb_bindings').get().n === 0
        && w.db.sqlite.query('SELECT COUNT(*) AS n FROM sb_withdrawals WHERE manifest_id = ?').get(id).n === 1);
    check('the binding no longer resolves', (await lookup(w, `1*${PAYLOAD}`)).length === 0);
    check('the store is no longer served',
        (await fetchManifestHandler(handlerCtx(w, { param: { manifestId: id } }))).status === 404);
    const repeat = await withdrawStore(w.deps, { manifestId: id, authorization: `Bearer ${SECRET}` });
    check('a second withdrawal is 404', repeat.status === 404);

    const reRegister = await post(w, 'minimal-p');
    check('a withdrawn store cannot be registered again', reRegister.status === 410 && w.bucket.objects.size === 0, reRegister.status);
    // The other way back in: someone verifies a surviving copy of the photograph.
    const viaVerification = await indexManifestStore(w.db, w.bucket, fixture('minimal-p'),
        [{ alg: 'com.adobe.trustmark.P', block_values: [new TextEncoder().encode(`1*${PAYLOAD}`)] }], {});
    check('nor re-indexed by verification of a surviving copy',
        viaVerification.withdrawn === true && w.bucket.objects.size === 0
        && w.db.sqlite.query('SELECT COUNT(*) AS n FROM sb_bindings').get().n === 0, viaVerification);
}

// D4 — origins. A store found by verification, then registered by its maker.
{
    const w = world();
    const bytes = fixture('minimal-p');
    const id = sha256Hex(bytes);
    await indexManifestStore(w.db, w.bucket, bytes,
        [{ alg: 'com.adobe.trustmark.P', block_values: [new TextEncoder().encode(`1*${PAYLOAD}`)] }],
        { validation_state: 'Valid', trust_basis: 'none' });
    const before = w.db.sqlite.query('SELECT origin, withdraw_hash, registered_at FROM sb_manifests WHERE manifest_id = ?').get(id);
    check('a store found by verification is recorded as such, with no withdrawal handle',
        before.origin === 'verification' && before.withdraw_hash === null && before.registered_at === null, before);
    const blocked = await withdrawStore(w.deps, { manifestId: id, authorization: `Bearer ${SECRET}` });
    check('and cannot be withdrawn until its maker presents it', blocked.status === 403);
    const fetched = await fetchManifestHandler(handlerCtx(w, { param: { manifestId: id } }));
    check('and is served as immutable', /immutable/.test(fetched.headers.get('cache-control')));

    const body = await (await post(w, 'minimal-p')).json();
    const after = w.db.sqlite.query('SELECT origin, withdraw_hash, validation_state, registered_at FROM sb_manifests WHERE manifest_id = ?').get(id);
    check('registering it upgrades the origin and keeps the verification-time grading',
        body.alreadyRegistered === false && after.origin === 'registration' && !!after.withdraw_hash
        && after.validation_state === 'Valid' && !!after.registered_at, after);
    // Seen again by verification: stays registered.
    await indexManifestStore(w.db, w.bucket, bytes,
        [{ alg: 'com.adobe.trustmark.P', block_values: [new TextEncoder().encode(`1*${PAYLOAD}`)] }], {});
    check('a later verification sighting does not downgrade it',
        w.db.sqlite.query('SELECT origin FROM sb_manifests WHERE manifest_id = ?').get(id).origin === 'registration');
    const done = await withdrawStore(w.deps, { manifestId: id, authorization: `Bearer ${SECRET}` });
    check('and it is now withdrawable by its maker', done.status === 204);
}

// A store with no commitment: registered, served immutable, not withdrawable.
{
    const w = world();
    const body = await (await post(w, 'minimal-p-permanent')).json();
    check('a store without a commitment registers as not withdrawable', body.withdrawable === false, body);
    const res = await withdrawStore(w.deps, { manifestId: body.manifestId, authorization: `Bearer ${SECRET}` });
    check('and its withdrawal is refused', res.status === 403 && w.bucket.objects.size === 1);
}

// Transport-level refusals and budgets.
{
    const w = world({ env: { REGISTRATION_PER_IP: '2', REGISTRATION_GLOBAL: '1000' } });
    check('a non-store content type is 415', (await post(w, 'minimal-p', { contentType: 'image/jpeg' })).status === 415);
    check('an over-cap body is 413', (await post(w, 'minimal-p', { bytes: null })).status === 413);
    check('a receipt request without a signing key is refused before anything is stored',
        (await post(w, 'minimal-p', { returnReceipt: true })).status === 503 && w.bucket.objects.size === 0);
    const refusedA = await post(w, 'neg-thumbnail');
    const refusedB = await post(w, 'neg-thumbnail');
    const third = await post(w, 'minimal-p');
    const problemBody = await third.json();
    check('the per-address allowance counts attempts, refused ones included',
        refusedA.status === 422 && refusedB.status === 422 && third.status === 429
        && problemBody.code === 'registration_allowance_exhausted', problemBody);
    check('refused submissions never touch the registrar or global budget',
        w.db.sqlite.query("SELECT COUNT(*) AS n FROM registration_counters WHERE key = 'global' OR key LIKE 'registrar:%'").get().n === 0);
    check('raw addresses are never stored',
        w.db.sqlite.query('SELECT key FROM registration_counters').all().every((r) => !r.key.includes('203.0.113.7')));
}
{
    const w = world({ registrars: [{ ...ISSUER_REGISTRAR, daily_cap: 1 }] });
    const first = await post(w, 'minimal-p');
    const second = await post(w, 'minimal-p-named');
    check('the registrar daily cap bounds admitted stores',
        first.status === 200 && second.status === 429 && (await second.json()).code === 'registration_budget_exhausted');
}
{
    const w = world({ env: { REGISTRATION_GLOBAL: '1' } });
    const first = await post(w, 'minimal-p');
    const second = await post(w, 'minimal-p-named');
    check('the global daily budget bounds admitted stores', first.status === 200 && second.status === 429);
}
{
    const w = world();
    w.db.sqlite.query("UPDATE sb_registrars SET status = 'suspended'").run();
    const res = await post(w, 'minimal-p');
    check('a suspended registrar is not enrolled', res.status === 403 && (await res.json()).code === 'registrar_not_enrolled');
}

// ---------------------------------------------------------------- receipts --
{
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const env = {
        RECEIPT_SIGNING_KEY: JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey)),
        RECEIPT_ISSUER: 'https://registry.example.test',
    };
    const w = world({ env });
    const body = await (await post(w, 'minimal-p', { returnReceipt: true })).json();
    const receipt = body.receipt;
    check('returnReceipt yields a C2PA manifest receipt',
        receipt && receipt['@type'] === 'org.c2pa.manifest-receipt'
        && receipt.repository.uri === 'https://registry.example.test/v1'
        && receipt.repository.manifestId === body.manifestId
        && receipt.anchor.uri === `https://registry.example.test/v1/manifests/${body.manifestId}/receipts`
        && receipt.anchor.proof.alg === 'ES256', receipt);
    const payload = JSON.parse(Buffer.from(receipt.anchor.proof.value.split('.')[1], 'base64url').toString());
    const header = JSON.parse(Buffer.from(receipt.anchor.proof.value.split('.')[0], 'base64url').toString());
    check('the proof is a repository receipt, not a verification receipt',
        header.typ === 'manifest-receipt+jwt' && payload.manifest_id === body.manifestId
        && payload.origin === 'registration' && payload.registrar_id === 'test-issuer' && payload.store_bytes === fixture('minimal-p').length, payload);

    const verified = await (await verifyReceipt(w.deps, body.manifestId, receipt)).json();
    check('the receipt verifies against the repository that issued it', verified.verified === true && !('error' in verified), verified);
    const fetched = await (await getReceipt(w.deps, body.manifestId)).json();
    check('GET receipts issues a verified receipt for a held store',
        fetched.verified === true && fetched.repository.manifestId === body.manifestId);

    const forged = JSON.parse(JSON.stringify(receipt));
    const parts = forged.anchor.proof.value.split('.');
    parts[1] = Buffer.from(JSON.stringify({ ...payload, manifest_id: 'f'.repeat(64) })).toString('base64url');
    forged.anchor.proof.value = parts.join('.');
    const forgedRes = await (await verifyReceipt(w.deps, body.manifestId, forged)).json();
    check('an altered proof does not verify', forgedRes.verified === false && typeof forgedRes.error === 'string', forgedRes);

    const other = await (await post(w, 'minimal-p-named')).json();
    const cross = await (await verifyReceipt(w.deps, other.manifestId, receipt)).json();
    check('a receipt for another manifest does not verify', cross.verified === false, cross);
    check('a malformed receipt body is 400', (await verifyReceipt(w.deps, body.manifestId, { hello: 'world' })).status === 400);

    await withdrawStore(w.deps, { manifestId: body.manifestId, authorization: `Bearer ${SECRET}` });
    check('after withdrawal the receipt routes answer 404',
        (await getReceipt(w.deps, body.manifestId)).status === 404
        && (await verifyReceipt(w.deps, body.manifestId, receipt)).status === 404);
}

console.log(failed ? `\n${failed} FAILURES (${passed} passed)` : `\nregistration: all ${passed} pass`);
process.exit(failed ? 1 : 0);
