#!/usr/bin/env bun
// make-modern-fixtures.mjs — generate the Phase 2 signed modern-C2PA fixtures.
//
//   bun scripts/make-modern-fixtures.mjs
//   bun scripts/make-modern-fixtures.mjs --force
//
// Signing is non-deterministic (timestamps and manifest UUIDs), so the normal
// workflow is: run once, commit the bytes, and do not regenerate as part of
// the test suite. --force rebuilds both outputs.
//
// Certificate provenance: fixtures/certs/es256.{pem,pub} are verbatim public
// test credentials from contentauth/c2pa-js, package c2pa-node tag
// @contentauth/c2pa-node@0.12.1, path packages/c2pa-node/tests/fixtures/certs.
// Their exact SHA-256 digests are pinned below and verified on every run.

import { copyFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { Builder, LocalSigner, Reader } from '@contentauth/c2pa-node';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CERT_SHA256 = {
    'es256.pem': 'f547ec8dbf24e50b51cf9924e58c250d246ed8844304408a072801fcf70a95d7',
    'es256.pub': '2bf499037fd1fa7d803e3052c7b4ef6a0e67564aa2b805c0d7ae64d25a13c07b',
};
const SOURCE = resolve(ROOT, 'fixtures/A.jpg');
const MODERN_OUT = resolve(ROOT, 'fixtures/modern-ai.jpg');
const CHAIN_OUT = resolve(ROOT, 'fixtures/chain.jpg');
const CHAIN_PARENT_TMP = resolve(ROOT, 'fixtures/chain-parent-tmp.jpg');
const CHAIN_PROBE_TMP = resolve(ROOT, 'fixtures/chain-probe-tmp.jpg');

function sha256File(path) {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function sha256Bytes(bytes) {
    return Array.from(createHash('sha256').update(bytes).digest());
}

function verifyPinnedCerts() {
    for (const [name, expected] of Object.entries(CERT_SHA256)) {
        const path = resolve(ROOT, 'fixtures/certs', name);
        if (!existsSync(path)) throw new Error(`missing pinned upstream test credential: ${path}`);
        const actual = sha256File(path);
        if (actual !== expected) throw new Error(`${name} sha256 mismatch: expected ${expected}, got ${actual}`);
    }
}

function testSigner() {
    return LocalSigner.newSigner(
        readFileSync(resolve(ROOT, 'fixtures/certs/es256.pub')),
        readFileSync(resolve(ROOT, 'fixtures/certs/es256.pem')),
        'es256',
    );
}

function baseManifest(title) {
    return {
        vendor: 'c2pa-viewer-test',
        claim_generator: 'c2pa-viewer-test/phase2-modern-fixtures',
        claim_generator_info: [{ name: 'c2pa-viewer-test', version: '0.12.1' }],
        title,
        format: 'image/jpeg',
        instance_id: randomUUID(),
        ingredients: [],
        assertions: [],
        resources: { resources: {} },
    };
}

function assertionRef(label, payload) {
    return {
        url: `self#jumbf=c2pa.assertions/${label}`,
        alg: 'sha256',
        hash: sha256Bytes(JSON.stringify(payload)),
    };
}

async function readAndReport(path, name) {
    const reader = await Reader.fromAsset({ path, mimeType: 'image/jpeg' });
    if (!reader) throw new Error(`${name}: signed output did not yield a C2PA reader`);
    const store = reader.json();
    const active = store.manifests?.[store.active_manifest] || {};
    console.log(`${name}: output=${path}`);
    console.log(`${name}: size_bytes=${statSync(path).size} sha256=${sha256File(path)}`);
    console.log(`${name}: assertion_labels=${JSON.stringify((active.assertions || []).map((a) => a.label))}`);
    console.log(`${name}: validation_status=${JSON.stringify(store.validation_status || [])}`);
    return store;
}

async function makeModernAi(signer) {
    const disclosure = {
        modelType: 'c2pa.types.model',
        modelName: 'Test Diffusion 1',
        modelIdentifier: 'pkg:generic/test-diffusion@1',
        contentProfile: { humanOversightLevel: 'human_validated' },
        scientificDomain: ['cs.CV'],
    };
    const disclosureLabel = 'c2pa.ai-disclosure';
    const actions = {
        allActionsIncluded: false,
        actions: [
            {
                action: 'c2pa.created',
                digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
                parameters: { relatedAssertions: [assertionRef(disclosureLabel, disclosure)] },
            },
            { action: 'c2pa.reviewed' },
        ],
    };
    const linkedResources = {
        resources: {
            externalResources: [
                {
                    url: 'https://example.com/c2pa-viewer-modern-ai-resource.bin',
                    alg: 'sha256',
                    hash: sha256Bytes('c2pa-viewer linked resource fixture bytes'),
                    'dc:format': 'application/octet-stream',
                },
            ],
        },
        allURIsIncluded: true,
    };
    const manifest = baseManifest('modern-ai.jpg');
    manifest.assertions = [
        { label: 'c2pa.actions.v2', data: actions },
        { label: disclosureLabel, data: disclosure },
        { label: 'c2pa.linked-resource-integrity', data: linkedResources },
    ];
    const builder = await Builder.withJsonAsync(manifest);
    builder.sign(signer, { path: SOURCE, mimeType: 'image/jpeg' }, { path: MODERN_OUT });
    await readAndReport(MODERN_OUT, 'modern-ai.jpg');
}

async function makeChain(signer) {
    const parentManifest = baseManifest('chain-parent.jpg');
    const parentBuilder = await Builder.withJsonAsync(parentManifest);
    parentBuilder.setIntent({ create: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture' });
    parentBuilder.sign(signer, { path: SOURCE, mimeType: 'image/jpeg' }, { path: CHAIN_PARENT_TMP });

    const parentIngredient = JSON.stringify({
        title: 'chain-parent.jpg',
        format: 'image/jpeg',
        relationship: 'parentOf',
    });
    const parentAsset = { path: CHAIN_PARENT_TMP, mimeType: 'image/jpeg' };

    // c2pa-rs validates the ingredient reference inside the automatically
    // generated c2pa.opened action. Generate that action once, then reuse its
    // hashed ingredient reference in a single actions assertion. Keeping
    // opened first in one assertion matters for older c2pa-wasm validators,
    // which reject the same actions split across c2pa.actions.v2 instances.
    const probeBuilder = await Builder.newAsync();
    probeBuilder.setIntent('edit');
    await probeBuilder.addIngredient(parentIngredient, parentAsset);
    probeBuilder.sign(signer, parentAsset, { path: CHAIN_PROBE_TMP });
    const probeReader = await Reader.fromAsset({ path: CHAIN_PROBE_TMP, mimeType: 'image/jpeg' });
    if (!probeReader) throw new Error('chain probe did not yield a C2PA reader');
    const probeStore = probeReader.json();
    const probeActive = probeStore.manifests[probeStore.active_manifest];
    const opened = (probeActive.assertions || [])
        .filter((a) => a.label === 'c2pa.actions.v2')
        .flatMap((a) => (a.data && a.data.actions) || [])
        .find((a) => a.action === 'c2pa.opened');
    if (!opened) throw new Error('chain probe did not generate c2pa.opened');
    const openedForInput = JSON.parse(JSON.stringify(opened, (key, value) => {
        if (typeof value === 'string' && value.startsWith("b64'") && value.endsWith("'")) {
            return Array.from(Buffer.from(value.slice(4, -1), 'base64'));
        }
        return value;
    }));

    const childManifest = baseManifest('chain.jpg');
    childManifest.assertions = [
        {
            label: 'c2pa.actions.v2',
            data: {
                allActionsIncluded: true,
                actions: [openedForInput, { action: 'c2pa.color_adjustments' }],
            },
        },
    ];
    const childBuilder = await Builder.withJsonAsync(childManifest);
    await childBuilder.addIngredient(parentIngredient, parentAsset);
    childBuilder.sign(signer, parentAsset, { path: CHAIN_OUT });
    await readAndReport(CHAIN_OUT, 'chain.jpg');
}

async function main() {
    const force = process.argv.includes('--force');
    if (!force && existsSync(MODERN_OUT) && existsSync(CHAIN_OUT)) {
        console.log('fixtures/modern-ai.jpg and fixtures/chain.jpg already exist — pass --force to rebuild');
        return;
    }
    verifyPinnedCerts();
    const signer = testSigner();
    try {
        await makeModernAi(signer);
        await makeChain(signer);
    } finally {
        await rm(CHAIN_PARENT_TMP, { force: true }).catch(() => {});
        await rm(CHAIN_PROBE_TMP, { force: true }).catch(() => {});
    }
}

main().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
