#!/usr/bin/env bun
// make-ingredient-related-fixture.mjs — generate fixtures/ingredient-related.jpg.
//
//   bun scripts/make-ingredient-related-fixture.mjs
//   bun scripts/make-ingredient-related-fixture.mjs --force
//
// The fixture exists for one evidence-recovery path: C2PA permits an
// ingredient assertion to reference c2pa.ai-disclosure.ingredient through
// relatedAssertions, but the pinned engine's high-level Ingredient projection
// drops that field on read, so the container recovers it from the raw
// assertion boxes (api/container-rs/src/jumbf.rs). Only a signed fixture can
// prove that recovery — injected-JSON tests cannot.
//
// Two deliberate fixture shapes, both forced by the same engine limitation:
//
//   1. The ingredient label is unversioned `c2pa.ingredient`. c2pa-rs writes
//      custom assertions through UserCbor, which hardcodes version None, so no
//      public API can emit a versioned custom ingredient assertion — the
//      versioned labels in real assets come from the engine's own ingredient
//      path, which in turn cannot carry relatedAssertions because the
//      Ingredient struct lacks the field. The recovery path under test is
//      identical either way: matching is by exact label within the manifest.
//
//   2. The relatedAssertions entries carry a convention hash — sha256 of the
//      canonical JSON payload, the same convention scripts/make-modern-fixtures.mjs
//      already uses — not the engine's salted assertion-box hash, which is
//      computed inside signing and cannot be known beforehand. Nothing in the
//      engine or in this project validates ingredient-level reference hashes;
//      the reference URL is the evidence under test.
//
// Signing is non-deterministic (timestamps, UUIDs, and ECDSA nonces), so the
// normal workflow is: run once, commit the bytes, and do not regenerate as
// part of the test suite. --force rebuilds the output.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Builder, LocalSigner, Reader } from '@contentauth/c2pa-node';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = resolve(ROOT, 'fixtures/A.jpg');
const OUT = resolve(ROOT, 'fixtures/ingredient-related.jpg');
const CERT_SHA256 = {
    'es256.pem': 'f547ec8dbf24e50b51cf9924e58c250d246ed8844304408a072801fcf70a95d7',
    'es256.pub': '2bf499037fd1fa7d803e3052c7b4ef6a0e67564aa2b805c0d7ae64d25a13c07b',
};
const DIGITAL_CAPTURE = 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture';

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

async function main() {
    const force = process.argv.includes('--force');
    if (!force && existsSync(OUT)) {
        console.log('fixtures/ingredient-related.jpg already exists — pass --force to rebuild');
        return;
    }
    verifyPinnedCerts();
    const signer = testSigner();

    const disclosure = {
        modelType: 'c2pa.types.model',
        modelName: 'Test Diffusion 1',
        modelIdentifier: 'pkg:generic/test-diffusion@1',
        contentProfile: { humanOversightLevel: 'human_validated' },
        scientificDomain: ['cs.CV'],
    };
    const disclosureLabel = 'c2pa.ai-disclosure.ingredient';
    // The asset-level action history is complete and non-AI: nothing but the
    // ingredient reference may feed the ingredient AI answer, so a positive
    // answer can only have come through recovered relatedAssertions.
    const ingredient = {
        'dc:title': 'ai-layer.png',
        'dc:format': 'image/png',
        relationship: 'inputTo',
        instanceID: `xmp.iid:${randomUUID()}`,
        relatedAssertions: [{
            url: `self#jumbf=c2pa.assertions/${disclosureLabel}`,
            alg: 'sha256',
            hash: sha256Bytes(JSON.stringify(disclosure)),
        }],
    };
    const manifest = {
        vendor: 'c2pa-viewer-test',
        claim_generator: 'c2pa-viewer-test/ingredient-related-fixture',
        claim_generator_info: [{ name: 'c2pa-viewer-test', version: '0.12.1' }],
        title: 'ingredient-related.jpg',
        format: 'image/jpeg',
        instance_id: randomUUID(),
        ingredients: [],
        assertions: [
            { label: 'c2pa.actions.v2', data: {
                allActionsIncluded: true,
                actions: [{ action: 'c2pa.created', digitalSourceType: DIGITAL_CAPTURE }],
            } },
            { label: disclosureLabel, data: disclosure },
            { label: 'c2pa.ingredient.v3', data: ingredient },
        ],
        resources: { resources: {} },
    };
    const builder = await Builder.withJsonAsync(manifest);
    builder.sign(signer, { path: SOURCE, mimeType: 'image/jpeg' }, { path: OUT });

    const reader = await Reader.fromAsset({ path: OUT, mimeType: 'image/jpeg' });
    if (!reader) throw new Error('signed output did not yield a C2PA reader');
    const store = reader.json();
    const active = store.manifests?.[store.active_manifest] || {};
    const labels = (active.assertions || []).map((a) => a.label);
    if (!labels.includes(disclosureLabel)) throw new Error(`signed output lost the disclosure assertion: ${labels}`);
    const ingredientRow = (active.ingredients || [])[0];
    if (!ingredientRow) throw new Error('signed output lost the ingredient');
    if (ingredientRow.relatedAssertions) throw new Error('engine projection unexpectedly retains relatedAssertions — re-evaluate whether jumbf recovery is still needed');
    const unexpected = (store.validation_status || []).filter((s) => s.code !== 'signingCredential.untrusted');
    if (unexpected.length) throw new Error(`unexpected validation statuses: ${JSON.stringify(unexpected)}`);
    console.log(`ingredient-related.jpg: output=${OUT}`);
    console.log(`ingredient-related.jpg: size_bytes=${statSync(OUT).size} sha256=${sha256File(OUT)}`);
    console.log(`ingredient-related.jpg: ingredient_label=${ingredientRow.label} validation_state=${store.validation_state}`);
}

main().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
