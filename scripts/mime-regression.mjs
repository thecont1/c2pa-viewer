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

// — box-boundary correctness: the compatible-brand scan must not leave the
// declared ftyp box —
function bmffExtended(major, compatible = []) {
    // size32 = 1 sentinel, 64-bit largesize, major at 16, brands at 24
    const size = 24 + compatible.length * 4;
    const bytes = (s) => Array.from(s).map((c) => c.charCodeAt(0));
    const out = [0, 0, 0, 1, ...bytes('ftyp')];
    out.push(0, 0, 0, 0, (size >>> 24) & 255, (size >>> 16) & 255, (size >>> 8) & 255, size & 255);
    out.push(...bytes(major), 0, 0, 0, 0);
    for (const brand of compatible) out.push(...bytes(brand));
    return new Uint8Array(out);
}

check('AVIF compatible brand in an extended-size box resolves',
    resolveMime(bmffExtended('mif1', ['mif1', 'avif']), 'application/octet-stream', 'x.bin') === 'image/avif');
check('AVIF major brand in an extended-size box resolves',
    resolveMime(bmffExtended('avif'), 'application/octet-stream', 'x.bin') === 'image/avif');

// a declared box that ends before the avif bytes: the brand belongs to the
// FOLLOWING box and must not count as evidence for this one
function truncatedThenAvif() {
    const bytes = (s) => Array.from(s).map((c) => c.charCodeAt(0));
    // ftyp box declares size 16 (header + major + minor, no compatibles)...
    const out = [0, 0, 0, 16, ...bytes('ftyp'), ...bytes('mif1'), 0, 0, 0, 0];
    // ...then a second box carries the bytes 'avif' where its own data starts
    out.push(0, 0, 0, 12, ...bytes('avif'), 0, 0, 0, 0);
    return new Uint8Array(out);
}
check('brand bytes in a following box are not scanned',
    resolveMime(truncatedThenAvif(), 'application/octet-stream', 'x.bin') !== 'image/avif');

// a declared size shorter than the box header is malformed: no scan at all
function malformedTinyBox() {
    const bytes = (s) => Array.from(s).map((c) => c.charCodeAt(0));
    const out = [0, 0, 0, 8, ...bytes('ftyp'), ...bytes('mif1'), 0, 0, 0, 0, ...bytes('avif')];
    return new Uint8Array(out);
}
check('malformed short box does not scan',
    resolveMime(malformedTinyBox(), 'application/octet-stream', 'x.bin') !== 'image/avif');

// size zero means the box runs to end-of-file: the window is in scope
function zeroSizeAvif() {
    const bytes = (s) => Array.from(s).map((c) => c.charCodeAt(0));
    return new Uint8Array([0, 0, 0, 0, ...bytes('ftyp'), ...bytes('mif1'), 0, 0, 0, 0, ...bytes('avif')]);
}
check('size-zero box scans to end of window',
    resolveMime(zeroSizeAvif(), 'application/octet-stream', 'x.bin') === 'image/avif');

if (failures) {
    console.error(`mime regression: ${failures} failure(s)`);
    process.exit(1);
}
console.log('mime regression passed');
