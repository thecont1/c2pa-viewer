#!/usr/bin/env node
// make-softbinding-fixture.mjs — generate the Phase 5 soft-binding fixture.
//
//   node scripts/make-softbinding-fixture.mjs
//
// NOTE: run with node, not bun — c2pa-node is a neon native module and
// bun's cache ships a mismatched binary on this machine.
//
// Signing is non-deterministic (timestamps and manifest UUIDs), so the
// workflow is: run once, commit the bytes, do not regenerate in tests.
// Certificate provenance is identical to make-modern-fixtures.mjs —
// fixtures/certs/es256.{pem,pub} are pinned upstream test credentials.

import { readFileSync, statSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { Builder, LocalSigner, Reader } from '@contentauth/c2pa-node';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, 'fixtures/softbinding.jpg');

function sha256File(path) {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
}
const sha256Bytes = (bytes) => Array.from(createHash('sha256').update(bytes).digest());

function testSigner() {
    return LocalSigner.newSigner(
        readFileSync(resolve(ROOT, 'fixtures/certs/es256.pub')),
        readFileSync(resolve(ROOT, 'fixtures/certs/es256.pem')),
        'es256',
    );
}

// A spec-valid pairing: the watermarked.bound action declares watermark
// insertion for the purpose of creating a soft binding, and the
// c2pa.soft-binding assertion carries the algorithm declaration the action
// requires (its absence would be assertion.action.softBindingMissing).
const softBinding = {
    alg: 'com.adobe.trustmark.Q',
    blocks: [{ scope: {}, value: sha256Bytes('fixture watermark payload block') }],
    name: 'fixture trustmark binding',
};

const actions = {
    allActionsIncluded: true,
    actions: [
        { action: 'c2pa.created', digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture' },
        {
            // The spec links a bound action to its soft-binding assertion
            // through parameters.relatedAssertions — without the explicit
            // reference the record establishes no attribution.
            action: 'c2pa.watermarked.bound',
            parameters: {
                relatedAssertions: [{
                    url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding',
                    // HashedUri requires a hash field structurally. The correct
                    // value is the claim's salted assertion hash, which c2pa-rs
                    // never exposes through its public API — so this is the
                    // sha256 of the empty string as a recognizable placeholder.
                    // Validation passes because c2pa-rs 0.92.x resolves the
                    // reference by URL without verifying the hash content, and
                    // nothing in the extraction pipeline consumes the hash.
                    hash: sha256Bytes(Buffer.alloc(0)),
                }],
            },
        },
    ],
};

const manifest = {
    vendor: 'c2pa-viewer-test',
    claim_generator: 'c2pa-viewer-test/phase5-softbinding-fixture',
    claim_generator_info: [{ name: 'c2pa-viewer-test', version: '0.12.1' }],
    title: 'softbinding.jpg',
    format: 'image/jpeg',
    instance_id: randomUUID(),
    ingredients: [],
    assertions: [
        { label: 'c2pa.actions.v2', data: actions },
        { label: 'c2pa.soft-binding', data: softBinding },
    ],
    resources: { resources: {} },
};

if (existsSync(OUT) && !process.argv.includes('--force')) {
    console.log('fixtures/softbinding.jpg exists — pass --force to regenerate');
    process.exit(0);
}

const signer = testSigner();
const builder = await Builder.withJsonAsync(manifest);
builder.sign(signer, { path: resolve(ROOT, 'fixtures/A.jpg'), mimeType: 'image/jpeg' }, { path: OUT });

const reader = await Reader.fromAsset({ path: OUT, mimeType: 'image/jpeg' });
const store = reader.json();
const active = store.manifests?.[store.active_manifest] || {};
console.log('labels:', JSON.stringify((active.assertions || []).map((a) => a.label)));
console.log('validation_status:', JSON.stringify(store.validation_status || []));
console.log('size:', statSync(OUT).size, 'sha256:', sha256File(OUT));
