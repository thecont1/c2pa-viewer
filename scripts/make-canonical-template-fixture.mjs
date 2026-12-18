#!/usr/bin/env node
// make-canonical-template-fixture.mjs — generate the canonical-template-
// parameters fixture: an actions.v2 assertion whose template carries the
// CANONICAL `parameters` spelling (C2PA 2.x current) rather than the legacy
// `templateParameters` the pinned SDK knows.
//
//   node scripts/make-canonical-template-fixture.mjs
//
// NOTE: run with node, not bun — c2pa-node is a neon native module.
//
// Why the binary patch: c2pa-rs 0.92.x round-trips templates through a typed
// model that drops every key it does not know, so no API-driven signing can
// ever emit canonical spelling. The post-sign patch rewrites exactly one
// CBOR text key — "templateParameters" (0x72 + 18 bytes = 19 bytes) becomes
// "parameters" in non-canonical width encoding (0x7B + u64 length 10 in 8
// bytes + 10 bytes = 19 bytes) — a byte-length-exact substitution every
// spec-compliant CBOR decoder accepts. The patch necessarily invalidates
// the assertion hash: the fixture is a signed-then-modified artifact, which
// mirrors exactly what an old SDK sees when a NEWER producer's validly
// signed manifest arrives — validation state is not what this fixture tests.
// Run once, commit the bytes, do not regenerate in tests.
//
// The fixture lives in api/container-rs/tests/fixtures/ rather than
// fixtures/ because the golden and parity harnesses auto-enumerate
// fixtures/*.jpg — and the JS lane's engine drops canonical template keys
// exactly like the Rust engine did before the raw-bytes recovery, so the
// two lanes legitimately diverge on this input. The browser lane has no
// raw-box recovery (the review scoped the fix to the container lane); the
// divergence is documented, not noise to pin in goldens.

import { readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { Builder, LocalSigner } from '@contentauth/c2pa-node';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, 'api/container-rs/tests/fixtures/canonical-template.jpg');

const sha256Bytes = (bytes) => Array.from(createHash('sha256').update(bytes).digest());

function testSigner() {
    return LocalSigner.newSigner(
        readFileSync(resolve(ROOT, 'fixtures/certs/es256.pub')),
        readFileSync(resolve(ROOT, 'fixtures/certs/es256.pem')),
        'es256',
    );
}

// A templated watermarked.bound action: the template carries the binding
// reference and the generative source type; the action itself carries only
// its name and time. If template resolution works, the resolved action
// inherits parameters.relatedAssertions — and the soft-binding attribution
// chain becomes end-to-end visible.
const actions = {
    allActionsIncluded: true,
    softwareAgents: [{ name: 'TemplateSigner', version: '1.0' }],
    templates: [{
        action: 'c2pa.watermarked.bound',
        softwareAgentIndex: 0,
        templateParameters: {
            relatedAssertions: [{
                url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding',
                hash: sha256Bytes(Buffer.alloc(0)),
            }],
        },
    }],
    actions: [
        { action: 'c2pa.created', digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture' },
        { action: 'c2pa.watermarked.bound', when: '2025-01-01T00:00:00Z' },
    ],
};

const softBinding = {
    alg: 'com.adobe.trustmark.Q',
    blocks: [{ scope: {}, value: sha256Bytes('canonical template binding block') }],
    name: 'canonical template binding',
};

const manifest = {
    vendor: 'c2pa-viewer-test',
    claim_generator: 'c2pa-viewer-test/canonical-template-fixture',
    claim_generator_info: [{ name: 'c2pa-viewer-test', version: '0.12.1' }],
    title: 'canonical-template.jpg',
    format: 'image/jpeg',
    instance_id: randomUUID(),
    ingredients: [],
    assertions: [
        { label: 'c2pa.actions.v2', data: actions },
        { label: 'c2pa.soft-binding', data: softBinding },
    ],
};

if (existsSync(OUT) && !process.argv.includes('--force')) {
    console.log('api/container-rs/tests/fixtures/canonical-template.jpg exists — pass --force to regenerate');
    process.exit(0);
}

const signer = testSigner();
const builder = await Builder.withJsonAsync(manifest);
builder.sign(signer, { path: resolve(ROOT, 'fixtures/A.jpg'), mimeType: 'image/jpeg' }, { path: OUT });

// — the canonical-spelling patch —
// CBOR text(18) "templateParameters": 0x72 followed by the 18 ASCII bytes.
// Replace those 19 bytes with the equal-length non-canonical encoding of
// text(10) "parameters": 0x7B, the u64 length as eight big-endian bytes,
// then the 10 ASCII bytes.
const original = Buffer.concat([Buffer.from([0x72]), Buffer.from('templateParameters', 'ascii')]);
const replacement = Buffer.concat([
    Buffer.from([0x7b, 0, 0, 0, 0, 0, 0, 0, 10]),
    Buffer.from('parameters', 'ascii'),
]);
if (original.length !== replacement.length) throw new Error('patch length mismatch — aborting');

const bytes = readFileSync(OUT);
const occurrences = [];
for (let i = 0; i + original.length <= bytes.length; i++) {
    if (bytes.subarray(i, i + original.length).equals(original)) occurrences.push(i);
}
if (occurrences.length !== 1) {
    throw new Error(`expected exactly one templateParameters key in the signed bytes, found ${occurrences.length} — refusing to guess`);
}
const at = occurrences[0];
const patched = Buffer.concat([bytes.subarray(0, at), replacement, bytes.subarray(at + original.length)]);
writeFileSync(OUT, patched);
console.log('patched canonical key at byte', at);
console.log('size:', statSync(OUT).size, 'sha256:', createHash('sha256').update(patched).digest('hex'));
