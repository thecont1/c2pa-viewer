#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { toApiResult } from '../packages/core/src/api-result.js';

const base64 = (bytes) => Buffer.from(bytes).toString('base64');
const pngPreview = 'iVBORw0KGgo=';
const jpegPreview = base64([0xff, 0xd8, 0xff, 0xdb]);
const svgPreview = base64(Buffer.from('<svg onload="alert(1)"></svg>'));

const analysis = {
  asset: { sha256: 'a'.repeat(64), mime: 'image/jpeg', bytes: 12 },
  exif: {
    width: 640,
    height: 480,
    exif: { Make: 'Canon' },
    iptc: { title: 'Sample' },
    photography: { camera_make: 'Canon' },
    gps: null,
  },
  c2pa: {
    trust: { state: null, basis: null },
    c2pa_data: null,
    thumbnails: {
      claim_thumbnail: pngPreview,
      ingredient_thumbnails: [
        { data_base64: jpegPreview, ingredient_index: 2, title: 'Original capture', relationship: 'componentOf' },
        { data_base64: svgPreview, mime: 'image/svg+xml', ingredient_index: 4, title: 'Untrusted preview' },
      ],
    },
  },
  validation: null,
};

const defaultResult = toApiResult(analysis, { id: 'ver_test', engine: { name: 'fixture', version: '1' } });
assert.equal(defaultResult.status, 'no_manifest');
assert.deepEqual(defaultResult.metadata.photography, { camera_make: 'Canon' });
assert.equal(defaultResult.thumbnails.claim_thumbnail.mime, 'image/png');
assert.equal(defaultResult.thumbnails.claim_thumbnail.data_base64, pngPreview);
assert.deepEqual(defaultResult.thumbnails.ingredient_thumbnails, [
  { mime: 'image/jpeg', data_base64: jpegPreview, ingredient_index: 2, title: 'Original capture', relationship: 'componentOf' },
  { mime: 'application/octet-stream', data_base64: svgPreview, ingredient_index: 4, title: 'Untrusted preview' },
]);

const narrowResult = toApiResult(analysis, { include: ['exif', 'iptc'] });
assert.equal('thumbnails' in narrowResult, false);
assert.deepEqual(narrowResult.metadata.iptc, { title: 'Sample' });
assert.equal(defaultResult.trust.tsa_applied, false);
assert.deepEqual(defaultResult.trust.trust_list_uris, []);
assert.deepEqual(defaultResult.trust.warnings, []);
assert.equal(defaultResult.engine.trust_lists.tsa.sequence_number, null);

for (const [trustState, expected] of [
  ['Trusted', 'trusted'],
  ['Valid', 'valid_untrusted'],
  ['Invalid', 'invalid'],
  [null, 'no_manifest'],
]) {
  const c2pa = { ...analysis.c2pa, trust: { state: trustState }, c2pa_data: trustState ? {} : null };
  assert.equal(toApiResult({ ...analysis, c2pa }, {}).status, expected, `status for trust=${trustState}`);
}

const chainNodes = [
  {
    label: 'root', depth: 0, via: null, title: 'root.jpg', claim_generator: 'root/1',
    signer: { issuer: 'CA', common_name: 'Signer', signed_at: '2024-01-01T00:00:00Z' },
    signature: 'valid', signer_trust: 'trusted', failure_codes: [], missing: false, ingredients: [],
  },
];
const deltas = [{ ingredient_assertion_uri: 'self#jumbf=ingredient', success: [], informational: [], failure: [] }];
const chainAnalysis = {
  ...analysis,
  c2pa: {
    ...analysis.c2pa,
    c2pa_data: {
      basic_info: {}, signature_info: {}, author_info: {}, actions: [], ingredients: [],
      ai_disclosure: { disclosures: [], questions: { publisher_disclosure: { answer: 'not_declared', count: 0 } } },
      linked_resources: { all_uris_included: true, check: 'not_performed', resources: [] },
      identity: [{ label: 'cawg.identity', sig_type: 'cawg.x509.cose', kind: 'x509', referenced_assertions: [], named_actor: null, outcome: 'untrusted', codes: ['cawg.x509.credential.untrusted'] }],
      revocation: { status: 'not_checked', detail_codes: [] },
      conforming_product: { name: 'Pixel Camera', organization: 'Google LLC', assurance_level: 2, record_count: 3, matched_by: 'signer_common_name' },
      bounded_times: { ranges: [{ label: 'c2pa.actions.v2', start: '2026-03-03T14:00:00Z', start_type: 'lowerBound', end: null, end_type: null }] },
    },
    chain: chainNodes,
  },
  validation: {
    state: 'Valid',
    results: { success: [], informational: [], failure: [] },
    ingredient_deltas: deltas,
  },
  manifest: { label: 'root' },
};
const chainResult = toApiResult(chainAnalysis, { include: ['chain'] });
assert.deepEqual(chainResult.manifests, chainNodes);
assert.deepEqual(chainResult.ingredient_validation, deltas);
assert.equal('chain' in chainResult.active_manifest, false);
assert.equal('ingredient_deltas' in chainResult.validation, false);
assert.equal(chainResult.active_manifest.ai_disclosure.questions.publisher_disclosure.answer, 'not_declared');
assert.equal(chainResult.active_manifest.linked_resources.check, 'not_performed');
assert.equal(chainResult.active_manifest.identity[0].outcome, 'untrusted');
assert.equal(chainResult.active_manifest.revocation.status, 'not_checked');
assert.equal(chainResult.active_manifest.conforming_product.name, 'Pixel Camera');
assert.equal(chainResult.active_manifest.bounded_times.ranges[0].start_type, 'lowerBound');
const chainlessResult = toApiResult(chainAnalysis, { include: ['exif'] });
assert.equal('manifests' in chainlessResult, false);
assert.equal('ingredient_validation' in chainlessResult, false);

// — durability passthrough (TM4): the container's detection correlation
// survives the projection; engines that never detect emit null.
{
  const withDurability = {
    ...chainAnalysis,
    durability: {
      bindings: [{ alg: 'com.adobe.trustmark.Q', detection: 'matched', payload_bits: 61, detail: 'x' }],
      detector: { name: 'trustmark', version: '0.5.0', mode: 'decode-only' },
    },
  };
  const r1 = toApiResult(withDurability, { include: ['exif'] });
  assert.equal(r1.durability.bindings[0].detection, 'matched');
  const r2 = toApiResult(chainAnalysis, { include: ['exif'] });
  assert.equal(r2.durability, null);
}

console.log('api-result: default thumbnails, narrow include, chain gating, AI/linked-resource/identity exposure, trust metadata defaults, MIME safety, durability passthrough, and status mapping pass');
