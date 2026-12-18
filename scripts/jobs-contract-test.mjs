#!/usr/bin/env bun
// Focused contract coverage for retained asynchronous job results: legacy
// full results are normalized into the current VerifyResult shape, while
// mini/crJSON results pass through without VerifyResult-only keys.

import { readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { jobPayload } from '../api/src/jobs.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const doc = parseYaml(readFileSync(join(ROOT, 'api/openapi.yaml'), 'utf8'));

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ components: { schemas: doc.components.schemas } }, 'spec');

function rewriteSchemaRefs(node) {
    if (Array.isArray(node)) return node.map(rewriteSchemaRefs);
    if (!node || typeof node !== 'object') return node;
    const out = {};
    for (const [k, v] of Object.entries(node)) {
        out[k] = k === '$ref' && typeof v === 'string' && v.startsWith('#/components/schemas/')
            ? `spec${v}`
            : rewriteSchemaRefs(v);
    }
    return out;
}

const validateJob = ajv.compile(rewriteSchemaRefs({ $ref: '#/components/schemas/Job' }));

let failures = 0;
function check(name, pass, detail = '') {
    console.log(`${pass ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!pass) failures++;
}

function schemaDetail() {
    return JSON.stringify(validateJob.errors || []).slice(0, 500);
}

function example(path, method, name) {
    const media = doc.paths[path][method].responses['200'].content['application/json'];
    const entry = media.examples[name];
    return structuredClone(entry && entry.value);
}

function envWithResult(result) {
    return {
        JOBS_BUCKET: {
            async get() {
                return { json: async () => structuredClone(result) };
            },
        },
    };
}

function rowFor(result, format = 'full') {
    return {
        job_id: 'job_test',
        key_id: 'key_test',
        status: 'succeeded',
        format,
        created_at: '2026-01-01T00:00:00Z',
        completed_at: '2026-01-01T00:00:01Z',
        error: null,
    };
}

const full = example('/verify', 'post', 'valid_untrusted');
const controlPayload = await jobPayload(envWithResult(full), rowFor(full, 'full'));
check('current full job result validates against the Job schema',
    validateJob(controlPayload) === true,
    schemaDetail());

const legacy = structuredClone(full);
delete legacy.durability;
delete legacy.recovery;
for (const key of [
    'inferred_hints', 'actions_completeness', 'ai_disclosure', 'linked_resources',
    'identity', 'revocation', 'conforming_product', 'bounded_times', 'soft_bindings',
]) {
    delete legacy.active_manifest[key];
}
const legacyPayload = await jobPayload(envWithResult(legacy), rowFor(legacy, null));
check('legacy full result is normalized into the Job schema',
    validateJob(legacyPayload) === true,
    schemaDetail());
check('legacy normalization uses absence-of-evidence defaults',
    legacyPayload.result.durability === null
        && legacyPayload.result.recovery === null
        && Array.isArray(legacyPayload.result.active_manifest.inferred_hints)
        && Array.isArray(legacyPayload.result.active_manifest.soft_bindings)
        && legacyPayload.result.active_manifest.ai_disclosure.questions.established.answer === 'unknown');

const withEvidence = structuredClone(full);
withEvidence.active_manifest.soft_bindings = [{
    alg: 'com.adobe.trustmark.Q', list_id: 1, type: 'watermark', listed: true,
    name: null, block_count: 1, watermarked_action: 'bound',
}];
const evidencePayload = await jobPayload(envWithResult(withEvidence), rowFor(withEvidence, 'full'));
check('normalization preserves evidence fields on newly completed jobs',
    evidencePayload.result.active_manifest.soft_bindings.length === 1
        && evidencePayload.result.active_manifest.soft_bindings[0].alg === 'com.adobe.trustmark.Q');

const mini = example('/verify/mini', 'get', 'verified');
const miniPayload = await jobPayload(envWithResult(mini), rowFor(mini, 'mini'));
check('mini job results are not given VerifyResult-only keys',
    !('durability' in miniPayload.result) && !('recovery' in miniPayload.result));
check('mini job result validates against the Job schema',
    validateJob(miniPayload) === true,
    schemaDetail());

const crjson = {
    '@context': { '@vocab': 'https://c2pa.org/crjson', extras: 'https://c2pa.org/crjson/extras' },
    manifests: [],
};
const crjsonPayload = await jobPayload(envWithResult(crjson), rowFor(crjson, 'crjson'));
check('crJSON job results are not given VerifyResult-only keys',
    !('durability' in crjsonPayload.result) && !('recovery' in crjsonPayload.result));
check('crJSON job result validates against the Job schema',
    validateJob(crjsonPayload) === true,
    schemaDetail());

if (failures) {
    console.error(`jobs-contract: ${failures} failure(s)`);
    process.exit(1);
}
console.log('jobs-contract: all pass');
