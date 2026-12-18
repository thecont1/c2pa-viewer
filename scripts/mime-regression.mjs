#!/usr/bin/env bun
// MIME-resolution regression coverage for image formats admitted by the API.

import { resolveMime } from '../api/src/verify.js';

let failures = 0;
function check(name, pass, detail = '') {
    console.log(`${pass ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!pass) failures++;
}

function bmff(major, compatible = []) {
    const size = 16 + compatible.length * 4;
    const out = [size >>> 24, (size >>> 16) & 255, (size >>> 8) & 255, size & 255];
    const bytes = (s) => Array.from(s).map((c) => c.charCodeAt(0));
    out.push(...bytes('ftyp'), ...bytes(major), 0, 0, 0, 0);
    for (const brand of compatible) out.push(...bytes(brand));
    return new Uint8Array(out);
}

check('AVIF major brand resolves to image/avif',
    resolveMime(bmff('avif'), 'application/octet-stream', 'x.bin') === 'image/avif');
check('AVIF compatible brand resolves to image/avif',
    resolveMime(bmff('mif1', ['mif1', 'avif']), 'application/octet-stream', 'x.bin') === 'image/avif');
check('AVIF filename fallback resolves to image/avif',
    resolveMime(new Uint8Array([1, 2, 3]), 'application/octet-stream', 'photo.avif') === 'image/avif');
check('AVIF content type remains image/avif',
    resolveMime(new Uint8Array([1, 2, 3]), 'image/avif', 'x.bin') === 'image/avif');
check('HEIF major brand is not mislabeled as AVIF',
    resolveMime(bmff('heic', ['mif1', 'heic']), 'application/octet-stream', 'x.bin') !== 'image/avif');
check('JPEG magic still wins over an octet-stream hint',
    resolveMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'application/octet-stream', 'x.bin') === 'image/jpeg');

if (failures) {
    console.error(`mime regression: ${failures} failure(s)`);
    process.exit(1);
}
console.log('mime regression passed');
