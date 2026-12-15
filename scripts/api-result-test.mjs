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

for (const [trustState, expected] of [
  ['Trusted', 'trusted'],
  ['Valid', 'valid_untrusted'],
  ['Invalid', 'invalid'],
  [null, 'no_manifest'],
]) {
  const c2pa = { ...analysis.c2pa, trust: { state: trustState }, c2pa_data: trustState ? {} : null };
  assert.equal(toApiResult({ ...analysis, c2pa }, {}).status, expected, `status for trust=${trustState}`);
}

console.log('api-result: default thumbnails, narrow include, MIME safety, and status mapping pass');
