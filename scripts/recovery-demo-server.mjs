// recovery-demo-server.mjs — interactive demo of the free recovery lane.
//
// NOT a mock. The viewer is the real viewer; the recovery chain is the real
// chain: the Rust container decodes watermark lookup keys from the uploaded
// bytes, the real orchestration module resolves them against a registry
// seeded with the real signed original, candidates validate through the real
// sidecar endpoint, and the real projection shapes the result the viewer
// renders. The only in-memory seams are the platform bindings (D1/R2/queue)
// and the job lifecycle, exactly like recovery-e2e-test.mjs.
//
// Usage: bun scripts/recovery-demo-server.mjs [port]   (container must run
// on localhost:8080 — the same requirement as the parity harness)

import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexManifestStore } from '../api/src/resolution.js';
import { maybeRecover } from '../api/src/job-runner-recovery.js';
import { toApiResult } from '../packages/core/src/api-result.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv[2] || 8420);
const CONTAINER = (process.env.C2PA_CONTAINER || 'http://localhost:8080').replace(/\/$/, '');
const ENGINE_INFO = { name: 'c2pa-node', version: '0.12.1' };

const MIME = {
    '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.wasm': 'application/wasm', '.pem': 'text/plain', '.cfg': 'text/plain', '.json': 'application/json',
    '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};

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

// — in-memory platform seams (identical semantics to the e2e harness) —
function fakeDb() {
    const bindings = [];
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

async function seedRegistry(db, bucket, storeBytes, declarations, meta) {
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

async function containerVerify(settings, bytes, filename, mime) {
    const res = await fetch(`${CONTAINER}/verify`, {
        method: 'POST',
        headers: {
            'content-type': 'application/octet-stream',
            'x-mime': mime || 'image/jpeg',
            'x-filename': encodeURIComponent(filename),
            'x-c2pa-settings': settings,
        },
        body: bytes,
    });
    if (res.status !== 200) throw new Error(`container verify: ${res.status}`);
    return res.json();
}

// — boot: seed the registry with the real signed original, as production
// indexing would after the original is verified once through the service —
console.log('demo: verifying watermarked.jpg through the container to seed the registry…');
const settings = await loadSettings();
const db = fakeDb();
const manifestsBucket = fakeBucket();
const original = await readFile(join(ROOT, 'fixtures/watermarked.jpg'));
const v1 = await containerVerify(settings, original, 'watermarked.jpg');
if (!v1.registry || !v1.registry.store_b64) {
    console.error('demo: FATAL — container returned no registry section; is the right binary on :8080?');
    process.exit(1);
}
const seeded = await seedRegistry(
    db, manifestsBucket,
    Buffer.from(v1.registry.store_b64, 'base64'),
    v1.registry.declarations.map((d) => ({ alg: d.alg, block_values: d.values_b64.map((b) => Buffer.from(b, 'base64')) })),
    v1.registry.meta || {},
);
console.log(`demo: registry seeded — manifest ${seeded.manifest_id.slice(0, 16)}…, ${db.bindings.length} binding(s) indexed`);

const port = { fetch: (req) => { const url = new URL(req.url); return fetch(`${CONTAINER}${url.pathname}`, req); } };

// — job lifecycle: accept, run the real chain asynchronously, poll —
const jobs = new Map();

async function runChain(jobId, bytes, filename, mime) {
    const job = jobs.get(jobId);
    try {
        const objectKey = `demo/${jobId}`;
        const jobsBucket = fakeBucket();
        await jobsBucket.put(objectKey, bytes);
        const analysis = await containerVerify(settings, bytes, filename, mime);
        const verifyBody = new TextEncoder().encode(JSON.stringify(analysis)).buffer;
        const spec = { object_key: objectKey, mime: mime || 'image/jpeg', filename, trust_profile: 'c2pa_and_itl', settings };
        const env = { DB: db, MANIFESTS_BUCKET: manifestsBucket, JOBS_BUCKET: jobsBucket };
        const augmented = await maybeRecover({ env, spec, port, verifyBody, waitUntil: (p) => p.catch(() => {}) });
        const finalAnalysis = augmented ? JSON.parse(new TextDecoder().decode(augmented)) : analysis;
        const result = toApiResult(finalAnalysis, {
            id: `ver_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`,
            engine: ENGINE_INFO,
            include: ['exif', 'iptc'],
            strip_gps: true,
        });
        job.status = 'succeeded';
        job.result = result;
    } catch (err) {
        console.error(`demo: job ${jobId} failed —`, err);
        job.status = 'failed';
        job.error = { detail: String(err && err.message || err) };
    }
}

const server = Bun.serve({
    port: PORT,
    hostname: '127.0.0.1',
    async fetch(req) {
        const url = new URL(req.url);

        if (url.pathname === '/v1/recovery' && req.method === 'POST') {
            const ct = (req.headers.get('content-type') || '').toLowerCase();
            let bytes, filename, mime;
            if (ct.includes('application/json')) {
                const body = await req.json().catch(() => null);
                if (!body || typeof body.url !== 'string') {
                    return Response.json({ type: 'about:blank', status: 422, code: 'invalid_request', detail: 'Provide {"url": "…"} or raw image bytes.' }, { status: 422 });
                }
                try {
                    const up = await fetch(body.url);
                    if (!up.ok) throw new Error(`upstream ${up.status}`);
                    bytes = new Uint8Array(await up.arrayBuffer());
                    mime = up.headers.get('content-type') || 'image/jpeg';
                    filename = body.url.split('/').pop().split('?')[0] || 'image';
                } catch (err) {
                    return Response.json({ type: 'about:blank', status: 422, code: 'url_unreachable', detail: `Could not fetch that URL: ${err.message}` }, { status: 422 });
                }
            } else if (ct.startsWith('image/')) {
                bytes = new Uint8Array(await req.arrayBuffer());
                mime = ct.split(';')[0];
                filename = 'upload' + ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[mime] || '.bin');
            } else {
                return Response.json({ type: 'about:blank', status: 422, code: 'invalid_request', detail: 'Provide {"url": "…"} or raw image bytes.' }, { status: 422 });
            }
            if (bytes.length > 10 * 1024 * 1024) {
                return Response.json({ type: 'about:blank', status: 413, code: 'asset_too_large', detail: 'Free recovery accepts images up to 10 MiB.' }, { status: 413 });
            }
            const jobId = `job_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`;
            jobs.set(jobId, { job_id: jobId, status: 'queued' });
            runChain(jobId, bytes, filename, mime);
            return Response.json({ job_id: jobId, status: 'queued' }, { status: 202 });
        }

        const jobMatch = url.pathname.match(/^\/v1\/recovery\/(job_[a-z0-9]+)$/);
        if (jobMatch && req.method === 'GET') {
            const job = jobs.get(jobMatch[1]);
            if (!job) return Response.json({ type: 'about:blank', status: 404, code: 'job_not_found', detail: 'Unknown job.' }, { status: 404 });
            return Response.json(job);
        }

        // statics — the real viewer and the real fixtures, same origin
        let path = decodeURIComponent(url.pathname);
        if (path === '/') path = '/index.html';
        try {
            return new Response(readFileSync(normalize(join(ROOT, path))), {
                headers: { 'content-type': MIME[extname(path).toLowerCase()] || 'application/octet-stream' },
            });
        } catch {
            return new Response('not found', { status: 404 });
        }
    },
});

console.log(`demo: viewer + live recovery lane at http://127.0.0.1:${PORT}/`);
console.log('demo: try fixtures/watermarked-stripped.jpg (recovers) or fixtures/gps.jpg (honest negative)');
