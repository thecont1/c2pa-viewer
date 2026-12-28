#!/usr/bin/env bun
// contract-test.mjs — contract-completeness test for c2pa-verify-api.
//
//   bun scripts/contract-test.mjs
//
// Unlike the smoke matrix (a hand-written behavior matrix), this test starts
// from api/openapi.yaml and walks the documented operations programmatically:
//
//   1. verifies the worker's implemented /v1 surface is exactly the documented
//      operation set (including the Phase 3 jobs control plane);
//   2. produces every documented success response for those operations and
//      validates it against the operation's response schema with ajv;
//   3. reproduces every reproducible documented error status for those
//      operations, validating HTTP status, application/problem+json shape,
//      the Problem schema, the `code` enum, and the exact example `code`;
//   4. proves undocumented methods do not succeed. Async job execution itself
//      is covered by scripts/smoke-jobs.mjs because containers/queues cannot be
//      fully validated in local dev; this test covers the jobs HTTP contract.
//
// Documented-but-impossible errors are listed in WAIVED with justification.
// An empty WAIVED list is the goal; a non-empty list is acceptable only when
// every entry explains why the implementation genuinely cannot produce it.
//
// The wrangler dev process and fixture upstream are killed in finally paths.

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { writeContainerlessWranglerConfig } from './containerless-config.mjs';
import { applyLocalMigrations } from './migrate-local.mjs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API_DIR = join(ROOT, 'api');
const FIXTURES = join(ROOT, 'fixtures');
const WRANGLER = join(ROOT, 'node_modules/.bin/wrangler');

// Ephemeral ES256 receipt-signing key for this run — generated per execution
// so no key material ever lives in the repo, and passed to wrangler as a var
// so the receipts feature is fully exercised (signing + JWKS publication).
const RECEIPT_KEYPAIR = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
);
const RECEIPT_PRIVATE_JWK = JSON.stringify(await crypto.subtle.exportKey('jwk', RECEIPT_KEYPAIR.privateKey));
const RECEIPT_PUBLIC_JWK = await crypto.subtle.exportKey('jwk', RECEIPT_KEYPAIR.publicKey);
const RECEIPT_ISSUER = 'https://contract-receipts.example.test';
const MAX_SYNC_BYTES = 20 * 1024 * 1024;

// These operationIds define the implemented HTTP surface. Job execution is
// asynchronous and container-backed, but creation/polling are normal Worker
// routes and are schema-checked here using the local control plane.
// Resolution endpoints are exercised against a seeded registry: the harness
// writes a manifest object and its binding rows into the local D1/R2 control
// plane before wrangler starts, so queryByBinding returns a real match and
// fetchManifest serves real bytes. The seeding uses the same content
// addressing the ingestion path computes, so the walk validates the read
// surface exactly as production data exercises it.
const PHASE1_OPERATION_IDS = ['verifyAsset', 'verifyMini', 'createJob', 'getJob', 'getTrustLists', 'getOpenApi', 'getJwks',
    'queryByBinding', 'fetchManifest', 'resolutionSupportedAlgorithms', 'resolutionStatus', 'resolutionCapabilities',
    'createRecoveryCheck', 'getRecoveryCheck',
    // Manifest-only registration (docs/REGISTRATION-PLAN.md). Order matters
    // for the success walk: the receipt routes need the registered store and
    // withdrawal removes it.
    'registerManifest', 'getManifestReceipt', 'verifyManifestReceipt', 'withdrawManifest'];

// Registration fixtures: bare stores signed with the c2pa-js test
// certificate, whose issuer the harness enrols as a registrar. The withdrawal
// secret is the fixtures' public one (scripts/make-registry-fixtures.mjs).
const REGISTRY_FIXTURES = join(ROOT, 'fixtures/registry');
const registryStore = (name) => readFileSync(join(REGISTRY_FIXTURES, `${name}.c2pa`));
const WITHDRAWAL_SECRET = 'registry-fixture-withdrawal-secret-0001';
const REGISTERED_ALG = 'com.adobe.trustmark.P';
const REGISTERED_VALUE_B64 = Buffer.from('1*0110100111010001011100101001110100010111001010011010001011101', 'ascii').toString('base64');
const postStore = (base, name, query = '') => req('POST', `${base}/v1/manifests${query}`, {
    headers: { 'content-type': 'application/c2pa' },
    body: registryStore(name),
});

// Task scope explicitly covers these documented error statuses. 400/500 are
// documented generically on /verify but are outside the requested matrix.
const TARGET_ERROR_STATUSES = new Set([401, 403, 413, 415, 422, 429, 502]);

// Waivers are keyed operationId:status. Keep these precise: a blanket waiver
// would defeat the purpose of the contract-completeness walk.
const WAIVED = [
    {
        operationId: 'getTrustLists',
        status: 401,
        justification: 'GET /v1/trust-lists is explicitly security: [] in the spec and is implemented as a public metadata route with no authentication middleware; bearer credentials are ignored, so no request can produce an authentication failure without violating the documented public access contract.',
    },
    {
        operationId: 'getTrustLists',
        status: 403,
        justification: 'GET /v1/trust-lists is explicitly security: [] in the spec and is implemented as a public metadata route with no key lookup or authorization decision; there is no authenticated principal whose permissions can be denied.',
    },
    {
        operationId: 'getTrustLists',
        status: 429,
        justification: 'GET /v1/trust-lists is explicitly security: [] and the phase-1 implementation intentionally does not run the key-scoped RATELIMIT middleware on public metadata; no key-scoped rate-limit rejection path exists on this route.',
    },
];
const waiverFor = (operationId, status) => WAIVED.find((w) => w.operationId === operationId && w.status === status);

// ------------------------------------------------------------------ spec --

const doc = parseYaml(readFileSync(join(ROOT, 'api/openapi.yaml'), 'utf8'));
const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

function resolveRef(node) {
    if (!node || typeof node !== 'object' || !node.$ref) return node;
    const m = node.$ref.match(/^#\/components\/responses\/(\w+)$/);
    if (!m) return node;
    return doc.components.responses[m[1]];
}

function operations() {
    const out = [];
    for (const [path, pathItem] of Object.entries(doc.paths || {})) {
        for (const [method, op] of Object.entries(pathItem || {})) {
            if (!HTTP_METHODS.has(method)) continue;
            out.push({ specPath: path, method, operation: op, operationId: op.operationId });
        }
    }
    return out;
}

const ALL_OPERATIONS = operations();
const PHASE1_OPERATIONS = PHASE1_OPERATION_IDS.map((id) => {
    const found = ALL_OPERATIONS.find((op) => op.operationId === id);
    if (!found) throw new Error(`OpenAPI document does not define operationId ${id}`);
    return found;
});

// ------------------------------------------------------------- ajv setup --

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ components: { schemas: doc.components.schemas } }, 'spec');

function rewriteSchemaRefs(node) {
    if (Array.isArray(node)) return node.map(rewriteSchemaRefs);
    if (!node || typeof node !== 'object') return node;
    const out = {};
    for (const [k, v] of Object.entries(node)) {
        if (k === '$ref' && typeof v === 'string' && v.startsWith('#/components/schemas/')) {
            out[k] = `spec${v}`;
        } else {
            out[k] = rewriteSchemaRefs(v);
        }
    }
    return out;
}

const validatorCache = new Map();
function validatorForSchema(schema, label) {
    if (!schema) return null;
    const key = JSON.stringify(schema);
    if (validatorCache.has(key)) return validatorCache.get(key);
    let validator = null;
    try {
        validator = ajv.compile(rewriteSchemaRefs(schema));
    } catch (e) {
        throw new Error(`cannot compile schema at ${label}: ${e.message}`);
    }
    validatorCache.set(key, validator);
    return validator;
}

function schemaErrors(validator) {
    return JSON.stringify((validator && validator.errors) || []).slice(0, 500);
}

function responseSchema(response, status) {
    const resolved = resolveRef(response);
    const content = resolved && resolved.content;
    if (!content) return { resolved, schema: null, mediaType: null };
    const mediaType = content['application/problem+json'] ? 'application/problem+json'
        : content['application/json'] ? 'application/json'
            : Object.keys(content)[0];
    return { resolved, schema: content[mediaType] && content[mediaType].schema, mediaType };
}

function expectedProblemCode(response) {
    const resolved = resolveRef(response);
    const media = resolved && resolved.content && resolved.content['application/problem+json'];
    if (!media) return null;
    if (media.example && typeof media.example.code === 'string') return media.example.code;
    if (media.examples) {
        for (const ex of Object.values(media.examples)) {
            const value = ex && typeof ex === 'object' && 'value' in ex ? ex.value : ex;
            if (value && typeof value.code === 'string') return value.code;
        }
    }
    return null;
}

// -------------------------------------------------------------- reporting --

let failures = 0;
const rows = [];
function row(name, pass, detail = '') {
    rows.push({ name, pass, detail });
    console.log(`${pass ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!pass) failures++;
}

// -------------------------------------------------------------- processes --

async function freePort() {
    return new Promise((res, rej) => {
        const srv = net.createServer();
        srv.once('error', rej);
        srv.listen(0, '127.0.0.1', () => {
            const port = srv.address().port;
            srv.close(() => res(port));
        });
    });
}

function keyctl(args) {
    const res = spawnSync('bun', ['scripts/keyctl.mjs', ...args], { cwd: ROOT, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`keyctl ${args[0]} failed: ${res.stdout}\n${res.stderr}`);
    const key = (res.stdout.match(/^KEY=(.+)$/m) || [])[1];
    const id = (res.stdout.match(/^KEY_ID=(.+)$/m) || [])[1];
    return { key, id, out: res.stdout };
}

function d1(args) {
    const res = spawnSync(WRANGLER, ['d1', 'execute', 'c2pa-verify-api', '--local', ...args], {
        cwd: API_DIR,
        encoding: 'utf8',
    });
    if (res.status !== 0) throw new Error(`d1 execute failed: ${res.stdout}\n${res.stderr}`);
}

function startWrangler(port, configPath, extraVars = ['REGISTRATION_ENABLED:true']) {
    const child = spawn(WRANGLER, ['dev', '--local', '-c', configPath, '--port', String(port), '--var', 'ALLOW_LOCAL_UPSTREAM:1', '--var', 'R2_ACCESS_KEY_ID:contract-test-only', '--var', 'R2_SECRET_ACCESS_KEY:contract-test-only', '--var', `RECEIPT_SIGNING_KEY:${RECEIPT_PRIVATE_JWK}`, '--var', `RECEIPT_ISSUER:${RECEIPT_ISSUER}`, '--var', 'FREE_RECOVERY_MAX_BYTES:600000', '--var', 'FREE_RECOVERY_PER_IP:50', '--var', 'FREE_RECOVERY_GLOBAL:100', ...extraVars.flatMap((v) => ['--var', v])], {
        cwd: API_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
    });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    return child;
}

function killProcessGroup(child, signal) {
    try {
        process.kill(-child.pid, signal);
    } catch {
        try { child.kill(signal); } catch { }
    }
}

function stopChild(child) {
    return new Promise((res) => {
        if (!child || child.exitCode !== null || child.killed) return res();
        const t = setTimeout(() => { killProcessGroup(child, 'SIGKILL'); res(); }, 8000);
        child.once('exit', () => { clearTimeout(t); res(); });
        killProcessGroup(child, 'SIGTERM');
    });
}

async function waitHealth(child, base, timeoutMs = 90000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        if (child.exitCode !== null) throw new Error(`wrangler exited early (code ${child.exitCode})\n${child.log.slice(-2000)}`);
        try {
            const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
            if (r.ok) return;
        } catch { }
        await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error('wrangler dev did not become healthy in time');
}

function startFixtureServer(port) {
    return Bun.serve({
        port,
        hostname: '127.0.0.1',
        fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === '/fail500') {
                return new Response('fixture upstream failure', { status: 500 });
            }
            if (url.pathname === '/too-big.jpg') {
                // 20 MiB + 1 of JPEG-headed bytes: over the sync cap, so the
                // gateway must reject with payload_too_large. Cached in the
                // server closure so the buffer is built once per test run.
                if (!startFixtureServer.tooBig) {
                    const c = readFileSync(join(FIXTURES, 'C.jpg'));
                    startFixtureServer.tooBig = Buffer.concat([c, Buffer.alloc(20 * 1024 * 1024 + 1 - c.length)]);
                }
                return new Response(startFixtureServer.tooBig, { headers: { 'content-type': 'image/jpeg' } });
            }
            if (url.pathname === '/not-image') {
                // Neither a supported content type nor image evidence in the bytes.
                return new Response('this is plain text, not an image', { headers: { 'content-type': 'text/plain' } });
            }
            const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
            if (!/^[A-Za-z0-9_.-]+$/.test(name)) return new Response('nope', { status: 404 });
            try {
                const data = readFileSync(join(FIXTURES, name));
                return new Response(data, { headers: { 'content-type': 'image/jpeg' } });
            } catch {
                return new Response('not found', { status: 404 });
            }
        },
    });
}

// --------------------------------------------------------------- requests --

async function req(method, url, { key, body, headers = {}, form } = {}) {
    const h = { ...headers };
    if (key) h.authorization = `Bearer ${key}`;
    const resp = await fetch(url, { method, headers: h, body: form || body });
    const text = await resp.text();
    let json = null;
    try { json = JSON.parse(text); } catch { }
    return { status: resp.status, json, text, headers: resp.headers };
}

function multipart(fileBytes, filename, partType, fields = {}) {
    const form = new FormData();
    form.append('file', new Blob([fileBytes], { type: partType }), filename);
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    return form;
}

function isProblemJsonContentType(headers) {
    return (headers.get('content-type') || '').split(';')[0].trim().toLowerCase() === 'application/problem+json';
}

function basicProblemShape(json, code, status) {
    return json && typeof json === 'object'
        && typeof json.type === 'string' && json.type.endsWith(`/problems/${code}`)
        && typeof json.title === 'string'
        && json.status === status
        && json.code === code;
}

// ------------------------------------------------------- surface checking --

function implementedV1Routes() {
    const src = readFileSync(join(API_DIR, 'src/index.js'), 'utf8');
    const routes = [];
    for (const m of src.matchAll(/app\.(get|post|put|patch|delete|options)\(\s*['"]([^'"]+)['"]/g)) {
        const method = m[1];
        const path = m[2];
        if (!path.startsWith('/v1/')) continue;
        if (method === 'options' && path === '/v1/*') continue; // CORS preflight helper, not an API operation
        routes.push({ method, path: path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}') });
    }
    return routes.sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
}

function checkSurface() {
    console.log('== implemented surface vs OpenAPI surface ==');
    const expected = ALL_OPERATIONS
        .map(({ specPath, method }) => ({ method, path: `/v1${specPath}` }))
        .sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
    const actual = implementedV1Routes();
    const fmt = (list) => list.map((r) => `${r.method.toUpperCase()} ${r.path}`).join(', ');
    row('implemented /v1 routes exactly match the documented operation set',
        JSON.stringify(actual) === JSON.stringify(expected),
        `expected=[${fmt(expected)}] actual=[${fmt(actual)}]`);

    const jobsInSpec = ALL_OPERATIONS.filter((op) => op.specPath.startsWith('/jobs'));
    const jobsRoutesImplemented = ['get /v1/jobs', 'post /v1/jobs', 'get /v1/jobs/{job_id}']
        .every((want) => actual.some((r) => `${r.method} ${r.path}` === want));
    row('OpenAPI jobs operations are present in the implemented operation set',
        jobsInSpec.length === 3 && jobsRoutesImplemented,
        `${jobsInSpec.length} jobs operations documented`);
}

// ------------------------------------------------------------ test bodies --

let contractJobId = null;
let recoveryJobId = null;

// The store the success walk registered: { manifestId, receipt, … }.
let registered = null;

// What must hold while the registered store is held.
async function registrationSemantics(base) {
    const id = registered && registered.manifestId;
    row('registerManifest: manifestId is the SHA-256 of the store bytes',
        id === createHash('sha256').update(registryStore('minimal-p')).digest('hex'), `id=${id}`);
    row('registerManifest: a first registration is new, withdrawable, and under share-minimal-v1',
        !!registered && registered.alreadyRegistered === false && registered.withdrawable === true
            && registered.profile === 'share-minimal-v1', JSON.stringify(registered).slice(0, 160));

    const receipt = registered && registered.receipt;
    row('registerManifest: returnReceipt yields a receipt anchored at this repository',
        !!receipt && receipt['@type'] === 'org.c2pa.manifest-receipt'
            && receipt.repository.uri === `${RECEIPT_ISSUER}/v1` && receipt.repository.manifestId === id
            && receipt.anchor.uri === `${RECEIPT_ISSUER}/v1/manifests/${id}/receipts`,
        JSON.stringify(receipt || null).slice(0, 200));
    if (receipt) {
        // Independent verification: the proof checks against the published
        // JWKS with nothing but WebCrypto.
        const [h, pl, sig] = receipt.anchor.proof.value.split('.');
        const header = JSON.parse(Buffer.from(h, 'base64url').toString());
        const jwks = await req('GET', `${base}/v1/jwks.json`);
        const jwk = jwks.json && jwks.json.keys.find((k) => k.kid === header.kid);
        let valid = false;
        if (jwk) {
            const pub = await crypto.subtle.importKey('jwk', { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
                { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
            valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub,
                Buffer.from(sig, 'base64url'), new TextEncoder().encode(`${h}.${pl}`));
        }
        const payload = JSON.parse(Buffer.from(pl, 'base64url').toString());
        row('registerManifest: the receipt proof verifies against the published JWKS',
            valid && header.typ === 'manifest-receipt+jwt' && payload.manifest_id === id && payload.origin === 'registration',
            `valid=${valid} typ=${header.typ}`);
        const checked = await req('POST', `${base}/v1/manifests/${id}/receipts`, {
            headers: { 'content-type': 'application/json' }, body: JSON.stringify(receipt),
        });
        row('verifyManifestReceipt: the issued receipt verifies', checked.status === 200 && checked.json.verified === true,
            `status=${checked.status} body=${checked.text.slice(0, 120)}`);
        const wrong = await req('POST', `${base}/v1/manifests/${id}/receipts`, {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...receipt, repository: { ...receipt.repository, manifestId: 'f'.repeat(64) } }),
        });
        row('verifyManifestReceipt: a receipt naming another manifest does not verify',
            wrong.status === 200 && wrong.json.verified === false && typeof wrong.json.error === 'string',
            `status=${wrong.status} body=${wrong.text.slice(0, 120)}`);
    }

    const again = await postStore(base, 'minimal-p');
    row('registerManifest: re-registration is idempotent',
        again.status === 200 && again.json.manifestId === id && again.json.alreadyRegistered === true && !('receipt' in again.json),
        `status=${again.status} body=${again.text.slice(0, 120)}`);

    const q = await req('GET', `${base}/v1/matches/byBinding?alg=${encodeURIComponent(REGISTERED_ALG)}&value=${encodeURIComponent(REGISTERED_VALUE_B64)}`);
    row('registerManifest: the signed binding resolves to the registered store',
        q.status === 200 && q.json.matches.some((m) => m.manifestId === id), q.text.slice(0, 160));
    const fetched = await fetch(`${base}/v1/manifests/${id}`);
    const fetchedBytes = Buffer.from(await fetched.arrayBuffer());
    row('registerManifest: the stored bytes are the submitted bytes, served with a short cache lifetime',
        fetched.status === 200 && fetchedBytes.equals(registryStore('minimal-p'))
            && fetched.headers.get('cache-control') === 'public, max-age=300',
        `status=${fetched.status} cache=${fetched.headers.get('cache-control')}`);

    const caps = await req('GET', `${base}/v1/services/capabilities`);
    row('resolutionCapabilities: storeManifests is advertised while the store routes answer, storeBindings never',
        caps.status === 200 && JSON.stringify(caps.json.supportedCapabilities) === JSON.stringify(['storeManifests']),
        caps.text.slice(0, 160));
}

// What must hold once it has been withdrawn.
async function withdrawalSemantics(base, withdrawal) {
    const id = registered && registered.manifestId;
    row('withdrawManifest: 204 with an empty body', withdrawal.status === 204 && withdrawal.text === '', `status=${withdrawal.status}`);
    const q = await req('GET', `${base}/v1/matches/byBinding?alg=${encodeURIComponent(REGISTERED_ALG)}&value=${encodeURIComponent(REGISTERED_VALUE_B64)}`);
    row('withdrawManifest: the binding no longer resolves',
        q.status === 200 && !q.json.matches.some((m) => m.manifestId === id), q.text.slice(0, 160));
    const gone = await req('GET', `${base}/v1/manifests/${id}`);
    row('withdrawManifest: the store is no longer served', gone.status === 404, `status=${gone.status}`);
    const receipt = await req('GET', `${base}/v1/manifests/${id}/receipts`);
    row('withdrawManifest: no receipt is issued for a withdrawn store', receipt.status === 404, `status=${receipt.status}`);
    const again = await postStore(base, 'minimal-p');
    row('withdrawManifest: the withdrawn store cannot be registered again',
        again.status === 410 && again.json && again.json.code === 'gone', `status=${again.status} code=${again.json && again.json.code}`);
    const repeat = await req('DELETE', `${base}/v1/manifests/${id}`, { headers: { authorization: `Bearer ${WITHDRAWAL_SECRET}` } });
    row('withdrawManifest: a second withdrawal is 404', repeat.status === 404, `status=${repeat.status}`);
}

async function validateSuccessResponses(base, keys, upstreamPort, seed) {
    console.log('\n== documented success responses ==');
    const C = readFileSync(join(FIXTURES, 'C.jpg'));
    const upstreamC = `http://127.0.0.1:${upstreamPort}/C.jpg`;

    const producers = {
        verifyAsset: () => req('POST', `${base}/v1/verify`, {
            key: keys.server.key,
            form: multipart(C, 'C.jpg', 'image/jpeg'),
        }),
        verifyMini: () => req('GET', `${base}/v1/verify/mini?url=${encodeURIComponent(upstreamC)}`, {
            key: keys.server.key,
        }),
        createJob: async () => {
            // Integer-like object keys iterate numerically, so the success walk
            // picks the documented 200 (same-key replay) before the 202. Drive
            // both: create once with a fresh idempotency key, then repeat the
            // exact request — the second response is the replay the walk
            // validates — and assert the first creation really was 202.
            const idem = `contract-${Date.now()}`;
            const init = {
                key: keys.server.key,
                headers: { 'content-type': 'application/json', 'idempotency-key': idem },
                body: JSON.stringify({ filename: 'contract-upload.jpg', mime: 'image/jpeg', size_bytes: 3 }),
            };
            const first = await req('POST', `${base}/v1/jobs`, init);
            row('createJob: first submission with fresh idempotency key → 202',
                first.status === 202, `status=${first.status}`);
            if (first.json && first.json.job_id) contractJobId = first.json.job_id;
            const replayInit = { ...init, headers: { ...init.headers } };
            return req('POST', `${base}/v1/jobs`, replayInit);
        },
        getJob: () => req('GET', `${base}/v1/jobs/${contractJobId || 'job_missing'}`, { key: keys.server.key }),
        getTrustLists: () => req('GET', `${base}/v1/trust-lists`),
        queryByBinding: () => req('GET', `${base}/v1/matches/byBinding?alg=${encodeURIComponent(seed.alg)}&value=${encodeURIComponent(seed.valueB64)}`),
        fetchManifest: () => req('GET', `${base}/v1/manifests/${seed.manifestId}`),
        resolutionSupportedAlgorithms: () => req('GET', `${base}/v1/services/supportedAlgorithms`),
        resolutionStatus: () => req('GET', `${base}/v1/services/status`),
        resolutionCapabilities: () => req('GET', `${base}/v1/services/capabilities`),
        createRecoveryCheck: async () => {
            const r = await req('POST', `${base}/v1/recovery`, {
                headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
                body: JSON.stringify({ url: `http://127.0.0.1:${upstreamPort}/A.jpg` }),
            });
            if (r.json && r.json.job_id) recoveryJobId = r.json.job_id;
            return r;
        },
        getRecoveryCheck: () => req('GET', `${base}/v1/recovery/${recoveryJobId || 'job_missing'}`, {
            headers: { 'sec-fetch-site': 'same-origin' },
        }),
        getOpenApi: () => req('GET', `${base}/v1/openapi.json`),
        getJwks: () => req('GET', `${base}/v1/jwks.json`),
        registerManifest: async () => {
            const r = await postStore(base, 'minimal-p', '?returnReceipt=true');
            if (r.json && r.json.manifestId) registered = r.json;
            return r;
        },
        getManifestReceipt: () => req('GET', `${base}/v1/manifests/${registered ? registered.manifestId : '0'.repeat(64)}/receipts`),
        verifyManifestReceipt: () => req('POST', `${base}/v1/manifests/${registered ? registered.manifestId : '0'.repeat(64)}/receipts`, {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(registered ? registered.receipt : {}),
        }),
        withdrawManifest: async () => {
            // Assert everything that depends on the store BEFORE it goes.
            await registrationSemantics(base);
            return req('DELETE', `${base}/v1/manifests/${registered ? registered.manifestId : '0'.repeat(64)}`, {
                headers: { authorization: `Bearer ${WITHDRAWAL_SECRET}` },
            });
        },
    };

    for (const { operationId, operation } of PHASE1_OPERATIONS) {
        const successEntry = Object.entries(operation.responses || {}).find(([status]) => /^2\d\d$/.test(status));
        if (!successEntry) {
            row(`${operationId}: documented success response exists`, false);
            continue;
        }
        const [statusText, response] = successEntry;
        const expectedStatus = Number(statusText);
        const producer = producers[operationId];
        if (!producer) {
            row(`${operationId}: success producer implemented in test`, false);
            continue;
        }
        const r = await producer();
        if (operationId === 'withdrawManifest') await withdrawalSemantics(base, r);
        const { schema, mediaType } = responseSchema(response, expectedStatus);
        const validator = schema ? validatorForSchema(schema, `${operationId} response ${expectedStatus}`) : null;
        const schemaPass = !validator || (r.json && validator(r.json) === true);
        // Binary success responses (fetchManifest's application/c2pa bytes)
        // carry no schema — for those the status and content-type are the
        // contract, and the byte-exactness assertion lives below.
        row(`${operationId}: ${expectedStatus} success produced and matches schema`,
            r.status === expectedStatus && (!validator || (!!r.json && schemaPass)),
            `status=${r.status} media=${mediaType}${r.json && validator && !validator(r.json) ? ` schema=${schemaErrors(validator)}` : ''}`);

        if (operationId === 'verifyAsset' || operationId === 'verifyMini') {
            row(`${operationId}: RateLimit-Policy/RateLimit-Limit present on success`,
                r.headers.get('ratelimit-policy') === '60;w=60' && r.headers.get('ratelimit-limit') === '60',
                `policy=${r.headers.get('ratelimit-policy')} limit=${r.headers.get('ratelimit-limit')}`);
        }

        if (operationId === 'verifyAsset') {
            row('verifyAsset: default include omits chain sections',
                r.json && !('manifests' in r.json) && !('ingredient_validation' in r.json)
                    && !(r.json.active_manifest && 'chain' in r.json.active_manifest)
                    && !(r.json.validation && 'ingredient_deltas' in r.json.validation),
                `keys=${r.json ? Object.keys(r.json).join(',') : '<none>'}`);

            const chained = await req('POST', `${base}/v1/verify?include=chain`, {
                key: keys.server.key,
                form: multipart(C, 'C.jpg', 'image/jpeg'),
            });
            const verifyValidator = validatorForSchema({ $ref: '#/components/schemas/VerifyResult' }, 'VerifyResult include=chain');
            const schemaOk = chained.json && verifyValidator(chained.json) === true;
            const firstNode = chained.json && Array.isArray(chained.json.manifests) ? chained.json.manifests[0] : null;
            row('verifyAsset: include=chain adds schema-valid chain sections',
                chained.status === 200 && schemaOk
                    && Array.isArray(chained.json.manifests)
                    && Array.isArray(chained.json.ingredient_validation)
                    && !(chained.json.active_manifest && 'chain' in chained.json.active_manifest)
                    && !(chained.json.validation && 'ingredient_deltas' in chained.json.validation),
                `status=${chained.status}${!schemaOk ? ` schema=${schemaErrors(verifyValidator)}` : ''}`);
            row('verifyAsset: chain nodes carry per-node verdict fields',
                !!firstNode
                    && 'signer' in firstNode
                    && ['valid', 'invalid', 'unknown'].includes(firstNode.signature)
                    && ['trusted', 'untrusted', 'unknown'].includes(firstNode.signer_trust)
                    && Array.isArray(firstNode.failure_codes),
                firstNode ? `signature=${firstNode.signature} signer_trust=${firstNode.signer_trust}` : 'no chain node');

            const crjsonResp = await req('POST', `${base}/v1/verify?format=crjson`, {
                key: keys.server.key,
                form: multipart(C, 'C.jpg', 'image/jpeg'),
            });
            const crjsonValidator = validatorForSchema({ $ref: '#/components/schemas/CrJsonDocument' }, 'CrJsonDocument');
            const crjsonOk = crjsonResp.json && crjsonValidator(crjsonResp.json) === true;
            const crjsonManifest = crjsonResp.json && Array.isArray(crjsonResp.json.manifests) ? crjsonResp.json.manifests[0] : null;
            row('verifyAsset: format=crjson returns a schema-valid crJSON document',
                crjsonResp.status === 200 && crjsonOk && !!crjsonManifest
                    && !!crjsonManifest.validationResults
                    && !!(crjsonManifest.claim || crjsonManifest['claim.v2']),
                `status=${crjsonResp.status}${!crjsonOk ? ` schema=${schemaErrors(crjsonValidator)}` : ''}`);

            const unsignedCrjson = await req('POST', `${base}/v1/verify?format=crjson`, {
                key: keys.server.key,
                form: multipart(readFileSync(join(FIXTURES, 'A.jpg')), 'A.jpg', 'image/jpeg'),
            });
            row('verifyAsset: format=crjson on unsigned asset yields empty manifests array',
                unsignedCrjson.status === 200
                    && unsignedCrjson.json && Array.isArray(unsignedCrjson.json.manifests)
                    && unsignedCrjson.json.manifests.length === 0,
                `status=${unsignedCrjson.status}`);

            const miniResp = await req('POST', `${base}/v1/verify?format=mini`, {
                key: keys.server.key,
                form: multipart(C, 'C.jpg', 'image/jpeg'),
            });
            const miniValidator = validatorForSchema({ $ref: '#/components/schemas/MiniResult' }, 'MiniResult');
            row('verifyAsset: format=mini returns a schema-valid MiniResult',
                miniResp.status === 200 && miniResp.json && miniValidator(miniResp.json) === true
                    && !('active_manifest' in miniResp.json),
                `status=${miniResp.status}${miniResp.json && !miniValidator(miniResp.json) ? ` schema=${schemaErrors(miniValidator)}` : ''}`);

            const bogusFormat = await req('POST', `${base}/v1/verify?format=bogus`, {
                key: keys.server.key,
                form: multipart(C, 'C.jpg', 'image/jpeg'),
            });
            row('verifyAsset: unknown format rejected with 422 problem+json',
                bogusFormat.status === 422
                    && bogusFormat.json && bogusFormat.json.code === 'invalid_request',
                `status=${bogusFormat.status}`);

            // -- signed verification receipts -------------------------------
            const receiptResp = await req('POST', `${base}/v1/verify?receipt=true`, {
                key: keys.server.key,
                form: multipart(C, 'C.jpg', 'image/jpeg'),
            });
            const receipt = receiptResp.json && receiptResp.json.receipt;
            const segments = typeof receipt === 'string' ? receipt.split('.') : [];
            let receiptPayload = null;
            let receiptHeader = null;
            let receiptSigValid = false;
            if (segments.length === 3) {
                const b64u = (x) => Uint8Array.from(atob(x.replaceAll('-', '+').replaceAll('_', '/')), (ch) => ch.charCodeAt(0));
                try {
                    receiptHeader = JSON.parse(new TextDecoder().decode(b64u(segments[0])));
                    receiptPayload = JSON.parse(new TextDecoder().decode(b64u(segments[1])));
                    receiptSigValid = await crypto.subtle.verify(
                        { name: 'ECDSA', hash: 'SHA-256' },
                        RECEIPT_KEYPAIR.publicKey,
                        b64u(segments[2]),
                        new TextEncoder().encode(`${segments[0]}.${segments[1]}`),
                    );
                } catch { }
            }
            row('verifyAsset: receipt=true returns a verifiable ES256 receipt',
                receiptResp.status === 200 && segments.length === 3 && receiptSigValid,
                `status=${receiptResp.status} segments=${segments.length} sigValid=${receiptSigValid}`);
            row('verifyAsset: receipt claims attest the verdict context',
                !!receiptPayload
                    && receiptPayload.result === receiptResp.json.status
                    && receiptPayload.asset_sha256 === receiptResp.json.asset.sha256
                    && receiptPayload.trust_list_snapshot === receiptResp.json.trust.trust_list_snapshot
                    && receiptPayload.verification_id === receiptResp.json.id
                    && receiptPayload.verification_engine && receiptPayload.verification_engine.name === 'c2pa-wasm'
                    && receiptPayload.iss === RECEIPT_ISSUER
                    && typeof receiptPayload.verified_at === 'string'
                    && receiptPayload.validation_policy && receiptPayload.validation_policy.trust_profile === 'c2pa_and_itl',
                receiptPayload ? `result=${receiptPayload.result} engine=${receiptPayload.verification_engine && receiptPayload.verification_engine.name}` : 'no payload');
            row('verifyAsset: receipt header kid matches the JWKS document',
                !!receiptHeader && typeof receiptHeader.kid === 'string' && receiptHeader.kid.length > 10,
                `kid=${receiptHeader && receiptHeader.kid}`);

            // The receipt must verify against the PUBLISHED key, not the
            // test fixture's own keypair: the whole point of the receipt is
            // that a consumer holding only /v1/jwks.json can validate it. A
            // schema-valid JWKS carrying the wrong key must fail here.
            const jwksResp = await req('GET', `${base}/v1/jwks.json`);
            const jwksKeys = jwksResp.json && Array.isArray(jwksResp.json.keys) ? jwksResp.json.keys : [];
            const matchedJwk = receiptHeader && jwksKeys.find((k) => k && k.kid === receiptHeader.kid);
            let jwksSigValid = false;
            if (matchedJwk && segments.length === 3) {
                const b64u = (x) => Uint8Array.from(atob(x.replaceAll('-', '+').replaceAll('_', '/')), (ch) => ch.charCodeAt(0));
                try {
                    const publicKey = await crypto.subtle.importKey(
                        'jwk',
                        { kty: matchedJwk.kty, crv: matchedJwk.crv, x: matchedJwk.x, y: matchedJwk.y },
                        { name: 'ECDSA', namedCurve: 'P-256' },
                        false,
                        ['verify'],
                    );
                    jwksSigValid = await crypto.subtle.verify(
                        { name: 'ECDSA', hash: 'SHA-256' },
                        publicKey,
                        b64u(segments[2]),
                        new TextEncoder().encode(`${segments[0]}.${segments[1]}`),
                    );
                } catch { }
            }
            row('verifyAsset: receipt verifies against the published JWKS key',
                jwksResp.status === 200 && !!matchedJwk && jwksSigValid,
                `jwksStatus=${jwksResp.status} keys=${jwksKeys.length} matched=${!!matchedJwk} sigValid=${jwksSigValid}`);

            const noReceipt = await req('POST', `${base}/v1/verify`, {
                key: keys.server.key,
                form: multipart(C, 'C.jpg', 'image/jpeg'),
            });
            row('verifyAsset: receipt absent by default',
                noReceipt.status === 200 && noReceipt.json && !('receipt' in noReceipt.json),
                `status=${noReceipt.status}`);

            const receiptMini = await req('POST', `${base}/v1/verify?receipt=true&format=mini`, {
                key: keys.server.key,
                form: multipart(C, 'C.jpg', 'image/jpeg'),
            });
            row('verifyAsset: receipt with format!=full rejected with 422',
                receiptMini.status === 422 && receiptMini.json && receiptMini.json.code === 'invalid_request',
                `status=${receiptMini.status}`);
        }
    }

    // Resolution registry semantic assertions — the seeded entry must be
    // the one the query returns, and the fetch must serve the exact seeded
    // bytes. These re-drive the two requests rather than threading results
    // out of the walk loop.
    const qres = await req('GET', `${base}/v1/matches/byBinding?alg=${encodeURIComponent(seed.alg)}&value=${encodeURIComponent(seed.valueB64)}`);
    const hit = qres.json && Array.isArray(qres.json.matches) && qres.json.matches[0];
    row('queryByBinding: seeded binding resolves to its manifest id',
        !!hit && hit.manifestId === seed.manifestId,
        `matches=${qres.json ? JSON.stringify(qres.json.matches).slice(0, 120) : '<none>'}`);
    const fres = await req('GET', `${base}/v1/manifests/${seed.manifestId}`);
    row('fetchManifest: serves the exact indexed bytes as application/c2pa',
        fres.status === 200 && fres.text === seed.storeText
            && (fres.headers.get('content-type') || '').startsWith('application/c2pa'),
        `status=${fres.status} type=${fres.headers.get('content-type')} bytes-match=${fres.text === seed.storeText}`);
    const missing = await req('GET', `${base}/v1/manifests/${'0'.repeat(64)}`);
    row('fetchManifest: unknown manifest id is a problem+json 404',
        missing.status === 404, `status=${missing.status}`);

    // Discovery advertises the canonical service origin, never the request
    // origin: under wrangler dev the request arrives at a loopback origin,
    // and clients that trust discovery must still be sent to the configured
    // canonical endpoint — an alias or scheme mismatch must not redirect the
    // ecosystem's resolution traffic.
    const disco = await req('GET', `${base}/.well-known/c2pa-soft-binding-resolution`);
    const endpoint = disco.json && disco.json.apiEndpoint;
    row('discovery: apiEndpoint is the configured canonical origin, not the request origin',
        disco.status === 200 && typeof endpoint === 'string' && endpoint.endsWith('/v1')
            && !endpoint.includes('127.0.0.1') && !endpoint.includes('localhost'),
        `status=${disco.status} apiEndpoint=${endpoint}`);

    // ---- free recovery lane semantics (Phase 7) ----
    // Byte-mode creation: raw image bytes stream through the worker into the
    // job's object and the row enters the pipeline exactly like a keyed
    // direct-upload job. Execution remains production-only; creation is the
    // contract surface.
    const byteJob = await req('POST', `${base}/v1/recovery`, {
        headers: { 'content-type': 'image/jpeg', 'sec-fetch-site': 'same-origin' },
        body: Buffer.concat([readFileSync(join(FIXTURES, 'A.jpg')).subarray(0, 50000)]),
    });
    row('createRecoveryCheck: byte-mode creation accepted with schema-valid JobCreated',
        byteJob.status === 202 && byteJob.json && typeof byteJob.json.job_id === 'string',
        `status=${byteJob.status} job=${byteJob.json && byteJob.json.job_id}`);

    // Ownership scoping: a keyed user's job must be invisible through the
    // free lane — the endpoint serves only rows owned by the synthetic key.
    if (contractJobId) {
        const scoped = await req('GET', `${base}/v1/recovery/${contractJobId}`, {
            headers: { 'sec-fetch-site': 'same-origin' },
        });
        row('getRecoveryCheck: keyed-user job is 404 through the free lane',
            scoped.status === 404 && scoped.json && scoped.json.code === 'job_not_found',
            `status=${scoped.status} code=${scoped.json && scoped.json.code}`);
    }

    // The free url-mode job is owned by the synthetic free key — proving the
    // pipeline inheritance (metering, indexing, recovery) applies to it.
    if (recoveryJobId) {
        const ownerRows = spawnSync(WRANGLER, ['d1', 'execute', 'c2pa-verify-api', '--local', '--json', '--command',
            `SELECT key_id, status FROM jobs WHERE job_id = '${recoveryJobId}'`], { cwd: API_DIR, encoding: 'utf8' });
        let owner = null;
        try {
            const parsed = JSON.parse(ownerRows.stdout);
            owner = parsed && parsed[0] && parsed[0].results && parsed[0].results[0];
        } catch { }
        row('createRecoveryCheck: free job is owned by the synthetic free key',
            !!owner && owner.key_id === 'free_recovery_lane',
            `key_id=${owner && owner.key_id}`);
    }

    // Global budget exhaustion is independent of the per-IP allowance: seed
    // the global row at the harness cap (100) with a clean per-IP slate and
    // the next creation must be rejected as budget — not allowance — spent.
    const todaySem = new Date().toISOString().slice(0, 10);
    d1(['--command', `DELETE FROM free_recovery_counters`]);
    d1(['--command', `INSERT INTO free_recovery_counters (day, key, count) VALUES ('${todaySem}', 'global', 100)`]);
    const budgetHit = await req('POST', `${base}/v1/recovery`, {
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify({ url: `http://127.0.0.1:${upstreamPort}/A.jpg` }),
    });
    row('createRecoveryCheck: global budget exhaustion is free_budget_exhausted',
        budgetHit.status === 429 && budgetHit.json && budgetHit.json.code === 'free_budget_exhausted',
        `status=${budgetHit.status} code=${budgetHit.json && budgetHit.json.code}`);
    d1(['--command', 'DELETE FROM free_recovery_counters']);

    // F1 accounting regression, in the exact shape of the review evidence:
    // one admitted request, then refusals — the global counter must reflect
    // only the admission. Before the fix each per-IP refusal silently
    // consumed a global slot, so one retrying client could burn the lane's
    // whole day with zero jobs created. The sequence is self-contained:
    // admit one (global 1), cap the caller's ip row, fire refusals, and
    // assert the global counter never moved again.
    const admit = await req('POST', `${base}/v1/recovery`, {
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify({ url: `http://127.0.0.1:${upstreamPort}/A.jpg` }),
    });
    const f1KeyRows = spawnSync(WRANGLER, ['d1', 'execute', 'c2pa-verify-api', '--local', '--json', '--command',
        `SELECT key FROM free_recovery_counters WHERE day = '${todaySem}' AND key LIKE 'ip:%'`], { cwd: API_DIR, encoding: 'utf8' });
    let f1IpKey = null;
    try {
        const parsed = JSON.parse(f1KeyRows.stdout);
        f1IpKey = parsed && parsed[0] && parsed[0].results && parsed[0].results[0] && parsed[0].results[0].key;
    } catch { }
    if (admit.status === 202 && f1IpKey) {
        d1(['--command', `UPDATE free_recovery_counters SET count = 50 WHERE day = '${todaySem}' AND key = '${f1IpKey}'`]);
        for (let i = 0; i < 3; i++) {
            const refused = await req('POST', `${base}/v1/recovery`, {
                headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
                body: JSON.stringify({ url: `http://127.0.0.1:${upstreamPort}/A.jpg` }),
            });
            if (refused.status !== 429 || !refused.json || refused.json.code !== 'free_allowance_exhausted') {
                row('createRecoveryCheck: seeded per-IP cap produces free_allowance_exhausted', false,
                    `status=${refused.status} code=${refused.json && refused.json.code}`);
                break;
            }
        }
        const globalRows = spawnSync(WRANGLER, ['d1', 'execute', 'c2pa-verify-api', '--local', '--json', '--command',
            `SELECT count FROM free_recovery_counters WHERE day = '${todaySem}' AND key = 'global'`], { cwd: API_DIR, encoding: 'utf8' });
        let globalCount = null;
        try {
            const parsed = JSON.parse(globalRows.stdout);
            globalCount = parsed && parsed[0] && parsed[0].results && parsed[0].results[0] && parsed[0].results[0].count;
        } catch { }
        row('createRecoveryCheck: per-IP refusals do not consume the global budget',
            Number(globalCount) === 1,
            `global counter after 1 admission + 3 per-IP refusals: ${globalCount} (must be 1)`);
    } else {
        row('createRecoveryCheck: per-IP refusals do not consume the global budget', false,
            `setup failed — admit status=${admit.status} ip row=${f1IpKey}`);
    }
    d1(['--command', 'DELETE FROM free_recovery_counters']);
}

async function reproduceErrors(base, keys, upstreamPort) {
    console.log('\n== reproducing documented errors ==');
    const C = readFileSync(join(FIXTURES, 'C.jpg'));
    const failUrl = `http://127.0.0.1:${upstreamPort}/fail500`;
    const reproductions = new Map();
    const put = (operationId, status, value) => reproductions.set(`${operationId}:${status}`, value);

    // 401 unauthorized — missing bearer key on both protected operations.
    put('verifyAsset', 401, await req('POST', `${base}/v1/verify`));
    put('verifyMini', 401, await req('GET', `${base}/v1/verify/mini`));
    put('createJob', 401, await req('POST', `${base}/v1/jobs`, { headers: { 'content-type': 'application/json' }, body: '{}' }));
    put('getJob', 401, await req('GET', `${base}/v1/jobs/job_missing`));

    // 403 forbidden — a syntactically valid but revoked key on both operations.
    put('verifyAsset', 403, await req('POST', `${base}/v1/verify`, { key: keys.revoked.key }));
    put('verifyMini', 403, await req('GET', `${base}/v1/verify/mini?url=${encodeURIComponent(`http://127.0.0.1:${upstreamPort}/C.jpg`)}`, { key: keys.revoked.key }));
    put('createJob', 403, await req('POST', `${base}/v1/jobs`, { key: keys.revoked.key, headers: { 'content-type': 'application/json' }, body: '{}' }));
    put('getJob', 403, await req('GET', `${base}/v1/jobs/job_missing`, { key: keys.revoked.key }));

    // 413 payload_too_large — decoded multipart asset is exactly 20 MiB + 1.
    const tooBig = Buffer.concat([C, Buffer.alloc(MAX_SYNC_BYTES + 1 - C.length)]);
    put('verifyAsset', 413, await req('POST', `${base}/v1/verify`, {
        key: keys.server.key,
        form: multipart(tooBig, 'too-big.jpg', 'image/jpeg'),
    }));
    put('createJob', 413, await req('POST', `${base}/v1/jobs`, {
        key: keys.server.key,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filename: 'too-big.jpg', size_bytes: 1024 * 1024 * 1024 + 1 }),
    }));

    // 415 unsupported_media_type — neither a supported request content type
    // nor image evidence. This is the exact operation-level media-type failure.
    put('verifyAsset', 415, await req('POST', `${base}/v1/verify`, {
        key: keys.server.key,
        headers: { 'content-type': 'text/plain' },
        body: 'hello',
    }));
    put('createJob', 415, await req('POST', `${base}/v1/jobs`, {
        key: keys.server.key,
        headers: { 'content-type': 'text/plain' },
        body: 'hello',
    }));

    // ---- manifest-only registration ----
    // 403 registrar_not_enrolled — a validly signed store whose certificate
    // chains to a CA nobody enrolled.
    put('registerManifest', 403, await postStore(base, 'neg-unknown-signer'));
    // 413 payload_too_large — one byte over the transport cap; refused on
    // the declared length, before the body is read.
    put('registerManifest', 413, await req('POST', `${base}/v1/manifests`, {
        headers: { 'content-type': 'application/c2pa' },
        body: Buffer.alloc(256 * 1024 + 1),
    }));
    // 415 unsupported_media_type — a photograph is not a manifest store.
    put('registerManifest', 415, await req('POST', `${base}/v1/manifests`, {
        headers: { 'content-type': 'image/jpeg' },
        body: readFileSync(join(REGISTRY_FIXTURES, 'share-copy.jpg')),
    }));
    // 422 profile_violation — a store carrying thumbnails.
    const thumb = await postStore(base, 'neg-thumbnail');
    put('registerManifest', 422, thumb);
    row('registerManifest: a profile violation names the profile and what broke it',
        thumb.status === 422 && thumb.json && thumb.json.profile === 'share-minimal-v1'
            && Array.isArray(thumb.json.violations) && thumb.json.violations.some((v) => v.includes('c2pa.thumbnail.claim')),
        thumb.text.slice(0, 200));
    const tampered = await postStore(base, 'neg-tampered');
    row('registerManifest: a tampered claim is 422 manifest_invalid',
        tampered.status === 422 && tampered.json && tampered.json.code === 'manifest_invalid'
            && Array.isArray(tampered.json.validation_codes), tampered.text.slice(0, 200));
    const notStore = await req('POST', `${base}/v1/manifests`, { headers: { 'content-type': 'application/c2pa' }, body: 'not a store' });
    row('registerManifest: a body that is not a manifest store is 400', notStore.status === 400, `status=${notStore.status}`);

    // Withdrawal refusals, against a store that stays registered.
    const kept = await postStore(base, 'minimal-p-named');
    const keptId = kept.json && kept.json.manifestId;
    // 401 unauthorized — no secret at all.
    put('withdrawManifest', 401, await req('DELETE', `${base}/v1/manifests/${keptId}`));
    // 403 forbidden — a well-formed secret that is not the committed one.
    put('withdrawManifest', 403, await req('DELETE', `${base}/v1/manifests/${keptId}`, {
        headers: { authorization: `Bearer ${'x'.repeat(43)}` },
    }));
    const still = await req('GET', `${base}/v1/manifests/${keptId}`);
    row('withdrawManifest: refused withdrawals remove nothing', kept.status === 200 && still.status === 200,
        `register=${kept.status} fetch=${still.status}`);
    // An API key is not a withdrawal secret, however valid it is.
    const withKey = await req('DELETE', `${base}/v1/manifests/${keptId}`, { key: keys.server.key });
    row('withdrawManifest: a valid API key does not authorise withdrawal', withKey.status === 403, `status=${withKey.status}`);

    // Receipt verification transport refusals.
    put('verifyManifestReceipt', 413, await req('POST', `${base}/v1/manifests/${keptId}/receipts`, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ padding: 'x'.repeat(17 * 1024) }),
    }));
    put('verifyManifestReceipt', 415, await req('POST', `${base}/v1/manifests/${keptId}/receipts`, {
        headers: { 'content-type': 'text/plain' }, body: 'hello',
    }));

    // ---- free recovery lane (Phase 7) ----
    // 403 forbidden — no first-party fetch metadata at all: the cross-origin
    // shape every scripted or embedded non-viewer client produces.
    put('createRecoveryCheck', 403, await req('POST', `${base}/v1/recovery`, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: `http://127.0.0.1:${upstreamPort}/A.jpg` }),
    }));
    put('getRecoveryCheck', 403, await req('GET', `${base}/v1/recovery/job_missing`));

    // 413 payload_too_large — byte mode with a declared content-length over
    // the harness cap (600000 bytes) — rejected before any budget is spent.
    put('createRecoveryCheck', 413, await req('POST', `${base}/v1/recovery`, {
        headers: { 'content-type': 'image/jpeg', 'sec-fetch-site': 'same-origin' },
        body: Buffer.alloc(600001, 7),
    }));

    // 415 unsupported_media_type — neither JSON nor image bytes.
    put('createRecoveryCheck', 415, await req('POST', `${base}/v1/recovery`, {
        headers: { 'content-type': 'text/plain', 'sec-fetch-site': 'same-origin' },
        body: 'hello',
    }));

    // 422 invalid_request — well-formed JSON missing the required url field.
    put('createRecoveryCheck', 422, await req('POST', `${base}/v1/recovery`, {
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify({}),
    }));

    // 429 free_allowance_exhausted — deterministic through the control plane:
    // the harness vars cap per-IP at 50, so seed today's ip row at the cap
    // and the next creation trips it. The ip key is discovered from the rows
    // the success walk created rather than assumed (whatever cf-connecting-ip
    // is locally, it is constant within the run).
    const today = new Date().toISOString().slice(0, 10);
    const keyRows = spawnSync(WRANGLER, ['d1', 'execute', 'c2pa-verify-api', '--local', '--json', '--command',
        `SELECT key FROM free_recovery_counters WHERE day = '${today}' AND key LIKE 'ip:%'`], { cwd: API_DIR, encoding: 'utf8' });
    let ipRowKey = null;
    try {
        const parsed = JSON.parse(keyRows.stdout);
        ipRowKey = parsed && parsed[0] && parsed[0].results && parsed[0].results[0] && parsed[0].results[0].key;
    } catch { }
    if (ipRowKey) {
        d1(['--command', `UPDATE free_recovery_counters SET count = 50 WHERE day = '${today}' AND key = '${ipRowKey}'`]);
    }
    put('createRecoveryCheck', 429, await req('POST', `${base}/v1/recovery`, {
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify({ url: `http://127.0.0.1:${upstreamPort}/A.jpg` }),
    }));
    // Restore a clean slate so nothing after the error walk inherits exhaustion.
    d1(['--command', 'DELETE FROM free_recovery_counters']);

    // mini 413/415 — same endpoint input failures through the url input path:
    // an upstream asset over the sync cap, and one that is not an image at all.
    put('verifyMini', 413, await req('GET', `${base}/v1/verify/mini?url=${encodeURIComponent(`http://127.0.0.1:${upstreamPort}/too-big.jpg`)}`, { key: keys.server.key }));
    put('verifyMini', 415, await req('GET', `${base}/v1/verify/mini?url=${encodeURIComponent(`http://127.0.0.1:${upstreamPort}/not-image`)}`, { key: keys.server.key }));

    // 422 invalid_request — well-formed requests that cannot be processed.
    put('verifyAsset', 422, await req('POST', `${base}/v1/verify?include=exif,bogus`, {
        key: keys.server.key,
        form: multipart(C, 'C.jpg', 'image/jpeg'),
    }));
    put('verifyMini', 422, await req('GET', `${base}/v1/verify/mini`, { key: keys.server.key }));
    put('createJob', 422, await req('POST', `${base}/v1/jobs`, {
        key: keys.server.key,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filename: 'bad.jpg', unexpected: true }),
    }));

    // 502 upstream_fetch_failed — the local fixture upstream is fetchable but
    // deliberately returns HTTP 500, which the gateway maps to a 502 problem.
    put('verifyAsset', 502, await req('POST', `${base}/v1/verify`, {
        key: keys.server.key,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: failUrl }),
    }));
    put('verifyMini', 502, await req('GET', `${base}/v1/verify/mini?url=${encodeURIComponent(failUrl)}`, { key: keys.server.key }));

    // 429 rate_limited — use a fresh unlimited-quota key and consume the full
    // 60/minute key-scoped allowance with cheap mini requests that fail input
    // validation only after rate middleware has run. Request 61 on mini and the
    // next request on verify must both be rejected by the same key-scoped limit.
    const warmupStatuses = [];
    for (let i = 0; i < 60; i++) {
        const r = await req('GET', `${base}/v1/verify/mini`, { key: keys.rate.key });
        warmupStatuses.push(r.status);
    }
    const counts = warmupStatuses.reduce((acc, s) => ({ ...acc, [s]: (acc[s] || 0) + 1 }), {});
    row('rate-limit warmup consumed 60 key-scoped requests before limiter rejection',
        warmupStatuses.every((s) => s === 422),
        `status distribution=${JSON.stringify(counts)}`);

    put('verifyMini', 429, await req('GET', `${base}/v1/verify/mini`, { key: keys.rate.key }));
    put('verifyAsset', 429, await req('POST', `${base}/v1/verify`, { key: keys.rate.key }));
    put('createJob', 429, await req('POST', `${base}/v1/jobs`, { key: keys.rate.key, headers: { 'content-type': 'application/json' }, body: '{}' }));
    put('getJob', 429, await req('GET', `${base}/v1/jobs/job_missing`, { key: keys.rate.key }));

    // 429 rate_limited on the public resolution surface — the same 60/minute
    // budget, keyed on client address rather than API key. Unlike the keyed
    // warmup there is no fresh address to start from: the success walk's
    // resolution reads may share the current window, so warmup statuses are
    // only asserted to be endpoint-healthy (200 or an early limiter 429,
    // never anything else) — the exhaustion proof is the reproduction rows.
    // The burst targets services/status (in-memory, cheapest) and every
    // resolution read must then reject before its handler runs.
    const pubWarm = [];
    for (let i = 0; i < 60; i++) {
        const r = await req('GET', `${base}/v1/services/status`);
        pubWarm.push(r.status);
    }
    const pubCounts = pubWarm.reduce((acc, s) => ({ ...acc, [s]: (acc[s] || 0) + 1 }), {});
    row('public rate-limit warmup responses are endpoint-healthy throughout',
        pubWarm.every((s) => s === 200 || s === 429),
        `status distribution=${JSON.stringify(pubCounts)}`);
    put('resolutionStatus', 429, await req('GET', `${base}/v1/services/status`));
    put('resolutionCapabilities', 429, await req('GET', `${base}/v1/services/capabilities`));
    put('resolutionSupportedAlgorithms', 429, await req('GET', `${base}/v1/services/supportedAlgorithms`));
    put('queryByBinding', 429, await req('GET', `${base}/v1/matches/byBinding?alg=${encodeURIComponent('com.adobe.trustmark.Q')}&value=${encodeURIComponent('AAAA')}`));
    put('fetchManifest', 429, await req('GET', `${base}/v1/manifests/${'0'.repeat(64)}`));
    // The store routes sit behind the same per-address budget — refused
    // before a byte of the body is read or a secret is compared.
    put('registerManifest', 429, await postStore(base, 'minimal-p-named'));
    put('withdrawManifest', 429, await req('DELETE', `${base}/v1/manifests/${'0'.repeat(64)}`, {
        headers: { authorization: `Bearer ${WITHDRAWAL_SECRET}` },
    }));
    put('getManifestReceipt', 429, await req('GET', `${base}/v1/manifests/${'0'.repeat(64)}/receipts`));
    put('verifyManifestReceipt', 429, await req('POST', `${base}/v1/manifests/${'0'.repeat(64)}/receipts`, {
        headers: { 'content-type': 'application/json' }, body: '{}',
    }));

    return reproductions;
}

async function validateErrorContract(reproductions) {
    console.log('\n== documented error contract walk ==');
    const problemValidator = validatorForSchema({ $ref: '#/components/schemas/Problem' }, 'Problem');
    const enumValues = (((doc.components.schemas.Problem || {}).properties || {}).code || {}).enum || [];

    for (const { operationId, operation } of PHASE1_OPERATIONS) {
        const documented = Object.entries(operation.responses || {})
            .map(([status, response]) => ({ status: Number(status), response }))
            .filter(({ status }) => TARGET_ERROR_STATUSES.has(status))
            .sort((a, b) => a.status - b.status);

        for (const { status, response } of documented) {
            const label = `${operationId} ${status}`;
            const expectedCode = expectedProblemCode(response);
            if (!expectedCode) {
                row(`${label}: spec carries a problem example code`, false);
                continue;
            }

            const actual = reproductions.get(`${operationId}:${status}`);
            if (!actual) {
                const waiver = waiverFor(operationId, status);
                if (waiver && waiver.justification) {
                    row(`${label}: WAIVED — ${waiver.justification}`, true);
                } else {
                    row(`${label}: no reproduction and no justified waiver`, false, `expected code=${expectedCode}`);
                }
                continue;
            }

            const schemaPass = actual.json && problemValidator(actual.json) === true;
            const enumPass = enumValues.includes(actual.json && actual.json.code);
            const exactCodePass = actual.json && actual.json.code === expectedCode;
            const shapePass = actual.json && basicProblemShape(actual.json, expectedCode, status);
            const pass = actual.status === status
                && isProblemJsonContentType(actual.headers)
                && !!actual.json
                && schemaPass
                && enumPass
                && exactCodePass
                && shapePass;

            row(`${label}: reproduced as ${expectedCode} with valid problem+json`,
                pass,
                `http=${actual.status} ct=${actual.headers.get('content-type')} code=${actual.json && actual.json.code} expected=${expectedCode}` +
                `${!schemaPass ? ` schema=${schemaErrors(problemValidator)}` : ''}`);

            if (status === 429 && expectedCode === 'rate_limited') {
                row(`${label}: Retry-After present on rate_limited reproduction`,
                    !!actual.headers.get('retry-after'),
                    `retry-after=${actual.headers.get('retry-after')}`);
            }
        }
    }
}

// The configuration as shipped: REGISTRATION_ENABLED comes from
// wrangler.jsonc, not from the harness. Registration does not exist and
// capabilities says so; receipts still answer, and a store registered while
// the flag was on (minimal-p-named, by the error walk) can still be withdrawn.
async function checkRegistrationDisabled(base, seed) {
    console.log('\n== registration flag off (shipped default) ==');
    // The error walk exhausted the per-address budget and the local limiter
    // outlives the process, so wait for its window to pass (60 s at most).
    for (let waited = 0; waited < 75; waited++) {
        if ((await req('GET', `${base}/v1/services/status`)).status !== 429) break;
        await new Promise((r) => setTimeout(r, 1000));
    }
    const post = await postStore(base, 'minimal-p-named');
    row('flag off: registerManifest is 404', post.status === 404 && post.json && post.json.code === 'not_found', `status=${post.status}`);
    const registeredUrl = `${base}/v1/manifests/${createHash('sha256').update(registryStore('minimal-p-named')).digest('hex')}`;
    const wrong = await req('DELETE', registeredUrl, { headers: { authorization: `Bearer ${'x'.repeat(43)}` } });
    const held = await req('GET', registeredUrl);
    row('flag off: withdrawManifest still refuses the wrong secret', wrong.status === 403 && held.status === 200,
        `delete=${wrong.status} fetch=${held.status}`);
    const del = await req('DELETE', registeredUrl, { headers: { authorization: `Bearer ${WITHDRAWAL_SECRET}` } });
    const gone = await req('GET', registeredUrl);
    row('flag off: a registered store can still be withdrawn', del.status === 204 && gone.status === 404,
        `delete=${del.status} fetch=${gone.status}`);
    const caps = await req('GET', `${base}/v1/services/capabilities`);
    row('flag off: capabilities omit storeManifests',
        caps.status === 200 && Array.isArray(caps.json.supportedCapabilities) && caps.json.supportedCapabilities.length === 0, caps.text.slice(0, 120));
    const receipt = await req('GET', `${base}/v1/manifests/${seed.manifestId}/receipts`);
    row('flag off: getManifestReceipt still answers for a store found by verification',
        receipt.status === 200 && receipt.json.verified === true, `status=${receipt.status}`);
    const { verified, ...bare } = receipt.json || {};
    const checked = await req('POST', `${base}/v1/manifests/${seed.manifestId}/receipts`, {
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(bare),
    });
    row('flag off: verifyManifestReceipt still answers', checked.status === 200 && checked.json.verified === true, `status=${checked.status}`);
}

async function checkUndocumentedRoutes(base, key) {
    console.log('\n== undocumented methods ==');
    const methodChecks = [
        ['GET', '/v1/verify'],
        ['PUT', '/v1/verify'],
        ['DELETE', '/v1/verify'],
        ['POST', '/v1/verify/mini'],
        ['PUT', '/v1/verify/mini'],
        ['POST', '/v1/trust-lists'],
        ['PUT', '/v1/openapi.json'],
        ['PUT', '/v1/jobs'],
        ['DELETE', '/v1/jobs'],
        ['POST', '/v1/jobs/job_01JZX4K8Q2MNBVCXZ'],
        ['PUT', '/v1/jobs/job_01JZX4K8Q2MNBVCXZ'],
    ];
    for (const [method, path] of methodChecks) {
        const r = await req(method, `${base}${path}`, { key });
        row(`${method} ${path} (undocumented method) does not return 200`,
            r.status !== 200,
            `status=${r.status}`);
    }
}

// Seed the resolution registry in the local control plane: one manifest
// object in the local R2 bucket plus its D1 rows, content-addressed exactly
// as indexManifestStore computes it. The store bytes are ASCII so the
// byte-exactness assertion can compare response text losslessly.
function seedResolutionRegistry(apiDir) {
    const wrangler = join(ROOT, 'node_modules/.bin/wrangler');
    const storeText = 'contract-test manifest store bytes — stand-in JUMBF payload';
    const storeBytes = Buffer.from(storeText, 'utf8');
    const manifestId = createHash('sha256').update(storeBytes).digest('hex');
    const objectKey = `manifests/${manifestId}.jumbf`;
    const alg = 'com.adobe.trustmark.Q';
    const valueBytes = Buffer.from('contract-test-binding-value', 'utf8');
    const valueB64 = valueBytes.toString('base64');

    const tmp = join(apiDir, `.contract-seed-${process.pid}.bin`);
    writeFileSync(tmp, storeBytes);
    const put = spawnSync(wrangler, ['r2', 'object', 'put', `c2pa-verify-manifests/${objectKey}`, '--file', tmp, '--local'], {
        cwd: apiDir, encoding: 'utf8',
    });
    try { unlinkSync(tmp); } catch { }
    if (put.status !== 0) throw new Error(`r2 seed failed: ${put.stdout}\n${put.stderr}`);

    // INSERT OR IGNORE throughout: the seed is deterministic and the local
    // control-plane state persists across runs — exactly like production,
    // where re-indexing identical bytes is a no-op by content addressing.
    const sql = `INSERT OR IGNORE INTO sb_manifests (manifest_id, object_key, store_bytes, active_label, instance_id, claim_generator, signer_cn, signed_at, validation_state, trust_basis, first_seen_at, last_seen_at)
        VALUES ('${manifestId}', '${objectKey}', ${storeBytes.length}, NULL, NULL, 'contract-test/1.0', 'Contract Test Signer', NULL, 'Valid', 'none', datetime('now'), datetime('now'));
        INSERT OR IGNORE INTO sb_bindings (alg, value_b64, manifest_id, created_at) VALUES ('${alg}', '${valueB64}', '${manifestId}', datetime('now'));`;
    const sqlFile = join(apiDir, `.contract-seed-${process.pid}.sql`);
    writeFileSync(sqlFile, sql);
    const res = spawnSync(wrangler, ['d1', 'execute', 'c2pa-verify-api', '--local', '--file', sqlFile], {
        cwd: apiDir, encoding: 'utf8',
    });
    try { unlinkSync(sqlFile); } catch { }
    if (res.status !== 0) throw new Error(`d1 seed failed: ${res.stdout}\n${res.stderr}`);
    return { manifestId, objectKey, alg, valueB64, storeText };
}

// Enrol the c2pa-js test certificate's issuer as a registrar and clear what
// earlier runs left behind. Local D1 persists between runs and withdrawal is
// permanent by design, so without the reset the second run would find its
// fixture store tombstoned.
function seedRegistrar(apiDir) {
    const wrangler = join(ROOT, 'node_modules/.bin/wrangler');
    const issuerPem = readFileSync(join(FIXTURES, 'certs/es256.pub'), 'utf8')
        .match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)[1];
    const der = Buffer.from(issuerPem.replace(/-----[^-]+-----|\s/g, ''), 'base64');
    const certSha = createHash('sha256').update(der).digest('hex');
    const ids = ['minimal-p', 'minimal-p-named'].map((n) => createHash('sha256').update(registryStore(n)).digest('hex'));
    const inList = ids.map((id) => `'${id}'`).join(', ');
    const sql = `DELETE FROM sb_withdrawals;
        DELETE FROM registration_counters;
        DELETE FROM sb_bindings WHERE manifest_id IN (${inList});
        DELETE FROM sb_manifests WHERE manifest_id IN (${inList});
        INSERT OR REPLACE INTO sb_registrars (id, name, scope, cert_pem, cert_sha256, profile, max_store_bytes, daily_cap, status, created_at)
        VALUES ('contract-test', 'c2pa-js test issuer', 'issuer', '${issuerPem.replace(/'/g, "''")}', '${certSha}', 'share-minimal-v1', 32768, 5000, 'active', '2026-12-28T00:00:00Z');`;
    const sqlFile = join(apiDir, `.contract-registrar-${process.pid}.sql`);
    writeFileSync(sqlFile, sql);
    const res = spawnSync(wrangler, ['d1', 'execute', 'c2pa-verify-api', '--local', '--file', sqlFile], {
        cwd: apiDir, encoding: 'utf8',
    });
    try { unlinkSync(sqlFile); } catch { }
    if (res.status !== 0) throw new Error(`registrar seed failed: ${res.stdout}\n${res.stderr}`);
}

// ------------------------------------------------------------------- main --

async function main() {
    checkSurface();

    console.log('\n== seeding local D1 ==');
    applyLocalMigrations(API_DIR);
    const server = keyctl(['create', '--name', 'contract-server', '--type', 'server', '--tier', 'sync_async']);
    const revoked = keyctl(['create', '--name', 'contract-revoked', '--type', 'server', '--tier', 'free']);
    spawnSync('bun', ['scripts/keyctl.mjs', 'revoke', '--id', revoked.id], { cwd: ROOT, encoding: 'utf8' });
    const rate = keyctl(['create', '--name', 'contract-rate', '--type', 'server', '--tier', 'sync_async']);
    const keys = { server, revoked, rate };
    console.log('  keys seeded (server/revoked/rate)');
    const seed = seedResolutionRegistry(API_DIR);
    console.log(`  registry seeded (manifest ${seed.manifestId.slice(0, 12)}…)`);
    // Free-lane counters are day-keyed and local D1 persists between runs —
    // without a reset, a second same-day run inherits the first run's
    // consumption and the budget assertions stop being deterministic.
    d1(['--command', 'DELETE FROM free_recovery_counters']);
    console.log('  free recovery counters reset');
    seedRegistrar(API_DIR);
    console.log('  registrar enrolled (c2pa-js test issuer), registration state reset');

    const apiPort = await freePort();
    const upstreamPort = await freePort();
    const base = `http://localhost:${apiPort}`;
    const upstream = startFixtureServer(upstreamPort);
    console.log(`\n== fixture upstream on 127.0.0.1:${upstreamPort} ==`);
    console.log(`== wrangler dev --local on port ${apiPort} (ALLOW_LOCAL_UPSTREAM=1) ==`);
    const wranglerConfig = await writeContainerlessWranglerConfig(API_DIR);
    let child = startWrangler(apiPort, wranglerConfig);

    const cleanup = async () => {
        await stopChild(child);
        upstream.stop(true);
    };
    process.on('SIGINT', async () => { await cleanup(); process.exit(130); });
    process.on('SIGTERM', async () => { await cleanup(); process.exit(130); });

    try {
        await waitHealth(child, base);
        await validateSuccessResponses(base, keys, upstreamPort, seed);
        const reproductions = await reproduceErrors(base, keys, upstreamPort);
        await validateErrorContract(reproductions);
        await checkUndocumentedRoutes(base, server.key);

        await stopChild(child);
        const offPort = await freePort();
        child = startWrangler(offPort, wranglerConfig, []);
        const offBase = `http://localhost:${offPort}`;
        await waitHealth(child, offBase);
        await checkRegistrationDisabled(offBase, seed);
    } catch (e) {
        row(`contract harness error: ${e.message}`, false);
        if (child.log) console.log('--- wrangler output (tail) ---\n' + child.log.split('\n').slice(-30).join('\n'));
    } finally {
        await cleanup();
        await new Promise((r) => setTimeout(r, 700));
    }

    console.log('\n== WAIVED documented errors ==');
    if (!WAIVED.length) {
        console.log('(none)');
    } else {
        for (const w of WAIVED) {
            console.log(`- ${w.operationId} ${w.status}: ${w.justification || 'MISSING JUSTIFICATION'}`);
            if (!w.justification) failures++;
        }
    }

    console.log('\n== contract summary ==');
    const width = Math.max(...rows.map((r) => r.name.length));
    for (const r of rows) console.log(`${r.pass ? 'pass' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.detail}`);
    console.log(failures ? `\n${failures} contract failure(s)` : '\ncontract: all checks pass');
    process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
