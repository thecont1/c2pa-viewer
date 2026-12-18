#!/usr/bin/env node
// make-watermarked-fixture.mjs — generate the TM3 end-to-end fixture: an
// image that carries a REAL TrustMark-Q watermark in its pixels AND a signed
// soft-binding declaration whose block value matches the embedded payload.
//
//   node scripts/make-watermarked-fixture.mjs          (run with node, not bun)
//
// Prerequisite: the watermarked source pixels, produced by the spike encoder:
//   cd spikes/trustmark && cargo build --release
//   ./target/release/trustmark-spike encode ../../fixtures/DSCF9243.jpg /tmp/wm-base.png \
//     1001100000011010100100000110011101010011011101000010010001000 BCH_5 Q
//   sips -s format jpeg -s formatOptions 85 /tmp/wm-base.png --out /tmp/wm-q85.jpg
//
// The payload bits are the spike's deterministic seed-42 BCH_5 identifier.
// The block value follows Adobe's reference encoding (c2pa_watermark_example.py):
// ASCII bytes of "<encoding>*<bits>" inside the CBOR bstr.

import { readFileSync, statSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Builder, LocalSigner, Reader } from '@contentauth/c2pa-node';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');
const SRC = '/tmp/wm-q85.jpg';
const OUT = resolve(ROOT, 'fixtures/watermarked.jpg');

const PAYLOAD_BITS = '1001100000011010100100000110011101010011011101000010010001000';

function testSigner() {
    return LocalSigner.newSigner(
        readFileSync(resolve(ROOT, 'fixtures/certs/es256.pub')),
        readFileSync(resolve(ROOT, 'fixtures/certs/es256.pem')),
        'es256',
    );
}

// The skip guard comes first: an existing output must not require the
// temporary source — on a fresh checkout /tmp/wm-q85.jpg is long gone while
// the committed fixture is right there. The source is required only when
// actually regenerating.
if (existsSync(OUT) && !process.argv.includes('--force')) {
    console.log('fixtures/watermarked.jpg exists — pass --force to regenerate');
    process.exit(0);
}
if (!existsSync(SRC)) {
    console.error(`${SRC} missing — encode the watermark first (see header)`);
    process.exit(1);
}

// Adobe's reference encoding: "<encoding>*<bitstring>" as ASCII bytes.
const referenceEncoding = `BCH_5*${PAYLOAD_BITS}`;
const valueBytes = Array.from(Buffer.from(referenceEncoding, 'ascii'));

const softBinding = {
    alg: 'com.adobe.trustmark.Q',
    blocks: [{ scope: {}, value: valueBytes }],
    name: 'trustmark q watermark',
};

const actions = {
    allActionsIncluded: true,
    actions: [
        { action: 'c2pa.created', digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture' },
        { action: 'c2pa.watermarked.bound' },
    ],
};

const manifest = {
    vendor: 'c2pa-viewer-test',
    claim_generator: 'c2pa-viewer-test/phase5-watermarked-fixture',
    claim_generator_info: [{ name: 'c2pa-viewer-test', version: '0.12.1' }],
    title: 'watermarked.jpg',
    format: 'image/jpeg',
    instance_id: randomUUID(),
    ingredients: [],
    assertions: [
        { label: 'c2pa.actions.v2', data: actions },
        { label: 'c2pa.soft-binding', data: softBinding },
    ],
    resources: { resources: {} },
};

const signer = testSigner();
const builder = await Builder.withJsonAsync(manifest);
builder.sign(signer, { path: SRC, mimeType: 'image/jpeg' }, { path: OUT });

const reader = await Reader.fromAsset({ path: OUT, mimeType: 'image/jpeg' });
const store = reader.json();
const active = store.manifests?.[store.active_manifest] || {};
console.log('labels:', JSON.stringify((active.assertions || []).map((a) => a.label)));
console.log('validation_status:', JSON.stringify(store.validation_status || []));
console.log('size:', statSync(OUT).size, 'sha256:', createHash('sha256').update(readFileSync(OUT)).digest('hex'));
