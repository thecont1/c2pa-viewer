// resolution-test.mjs — unit tests for the registry write/read logic in
// api/src/resolution.js, against duck-typed D1/R2 fakes. The HTTP surface
// is contract-tested; the seam not covered there is the ingestion logic
// itself (content-addressing, idempotency, multi-binding fanout) because
// ingestion is internal — it never crosses HTTP.

import { indexManifestStore, indexFromContainerResult } from '../api/src/resolution.js';

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
    if (cond) { passed++; console.log(`ok  ${name}`); }
    else { failed++; console.log(`FAIL  ${name} — ${detail}`); }
}

// Minimal D1 fake: records every statement and can answer existence probes.
function fakeDb() {
    const statements = [];
    const manifests = new Map();
    const bindings = new Set();
    return {
        statements,
        manifests,
        bindings,
        prepare(sql) {
            return {
                args: [],
                bind(...args) { this.args = args; return this; },
                async first() {
                    if (sql.includes('sb_manifests') && sql.includes('WHERE manifest_id')) {
                        const id = this.args[0];
                        return manifests.has(id) ? { manifest_id: id } : null;
                    }
                    return null;
                },
                async run() {
                    if (sql.startsWith('INSERT INTO sb_manifests')) {
                        manifests.set(this.args[0], { object_key: this.args[1] });
                    }
                    if (sql.startsWith('INSERT OR IGNORE INTO sb_bindings')) {
                        bindings.add(`${this.args[0]}|${this.args[1]}|${this.args[2]}`);
                    }
                    statements.push({ sql: sql.slice(0, 60), args: this.args });
                    return {};
                },
                async all() { return { results: [] }; },
            };
        },
    };
}

function fakeBucket() {
    const objects = new Map();
    return {
        objects,
        async put(key, bytes, opts) { objects.set(key, { bytes, opts }); },
        async get() { return null; },
    };
}

const storeBytes = new TextEncoder().encode('fake-jumbf-store-bytes');
const blockA = new TextEncoder().encode('BCH_5*101010');
const blockB = new TextEncoder().encode('BCH_5*010101');

// 1. content-addressed id + full write on first ingestion
{
    const db = fakeDb();
    const bucket = fakeBucket();
    const res = await indexManifestStore(db, bucket, storeBytes, [
        { alg: 'com.adobe.trustmark.Q', block_values: [blockA, blockB] },
    ], { claim_generator: 'test/1.0' });
    check('first ingestion returns manifest id and count',
        res && /^[0-9a-f]{64}$/.test(res.manifest_id) && res.bindings_indexed === 2,
        JSON.stringify(res));
    check('store bytes land in the bucket under content-addressed key',
        bucket.objects.has(`manifests/${res.manifest_id}.jumbf`));
    check('both binding rows written',
        db.bindings.size === 2, `bindings=${db.bindings.size}`);
}

// 2. idempotent re-ingestion: same store, no duplicate writes
{
    const db = fakeDb();
    const bucket = fakeBucket();
    const first = await indexManifestStore(db, bucket, storeBytes, [
        { alg: 'com.adobe.trustmark.Q', block_values: [blockA] },
    ]);
    const bucketWritesAfterFirst = bucket.objects.size;
    const second = await indexManifestStore(db, bucket, storeBytes, [
        { alg: 'com.adobe.trustmark.Q', block_values: [blockA] },
    ]);
    check('re-ingestion yields the same manifest id',
        first.manifest_id === second.manifest_id);
    check('re-ingestion does not rewrite the object',
        bucket.objects.size === bucketWritesAfterFirst);
    check('binding primary key absorbs duplicates',
        db.bindings.size === 1, `bindings=${db.bindings.size}`);
}

// 3. empty/garbage inputs index nothing
{
    const db = fakeDb();
    const bucket = fakeBucket();
    const res1 = await indexManifestStore(db, bucket, storeBytes, [], {});
    const res2 = await indexManifestStore(db, bucket, null, [{ alg: 'x', block_values: [blockA] }], {});
    check('no declarations or no bytes means no ingestion',
        res1 === null && res2 === null && bucket.objects.size === 0);
}

// 4. container-result ingestion gates on claim signature validation
{
    const db = fakeDb();
    const bucket = fakeBucket();
    const analysis = {
        registry: {
            store_b64: btoa(String.fromCharCode(...storeBytes)),
            declarations: [{ alg: 'com.adobe.trustmark.Q', values_b64: [btoa(String.fromCharCode(...blockA))] }],
            meta: { claim_generator: 'test/1.0' },
        },
        validation: { results: { success: [{ code: 'claimSignature.validated' }] } },
    };
    const env = { DB: db, MANIFESTS_BUCKET: bucket };
    const res = await indexFromContainerResult(env, analysis);
    check('validated claim signature indexes the store',
        res && res.bindings_indexed === 1, JSON.stringify(res));

    const db2 = fakeDb();
    const bucket2 = fakeBucket();
    const invalid = JSON.parse(JSON.stringify(analysis));
    invalid.validation.results.success = [{ code: 'assertion.dataHash.match' }];
    const res2 = await indexFromContainerResult({ DB: db2, MANIFESTS_BUCKET: bucket2 }, invalid);
    check('missing claim signature validation indexes nothing',
        res2 === null && bucket2.objects.size === 0);
}

// 5. ingestion failure never throws — the registry is a side effect
{
    const brokenEnv = {
        DB: { prepare() { throw new Error('d1 exploded'); } },
        MANIFESTS_BUCKET: fakeBucket(),
    };
    const analysis = {
        registry: { store_b64: 'AAAA', declarations: [{ alg: 'x', values_b64: ['QQ=='] }] },
        validation: { results: { success: [{ code: 'claimSignature.validated' }] } },
    };
    const res = await indexFromContainerResult(brokenEnv, analysis);
    check('broken storage degrades to null, never throws', res === null);
}

console.log(failed ? `\n${failed} FAILURES` : '\nresolution: all pass');
process.exit(failed ? 1 : 0);
