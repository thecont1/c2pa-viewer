#!/usr/bin/env bun
// make-signed-gps-fixture.mjs — generate fixtures/signed-gps.jpg.
//
//   bun scripts/make-signed-gps-fixture.mjs
//   bun scripts/make-signed-gps-fixture.mjs --force
//
// The fixture exists for the crjson strip_gps contract: the GPS coordinates
// must be inside a SIGNED manifest assertion, not merely in unsigned image
// EXIF. gps.jpg intentionally remains unsigned and unchanged.
//
// Signing is non-deterministic (timestamps, UUIDs, and ECDSA nonces), so the
// normal workflow is: run once, commit the bytes, and do not regenerate as
// part of the test suite. --force rebuilds the output.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Builder, LocalSigner, Reader } from '@contentauth/c2pa-node';

// fileURLToPath, never .pathname: an encoded checkout path (spaces, non-ASCII)
// would resolve the fixture tree somewhere that does not exist.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = resolve(ROOT, 'fixtures/gps.jpg');
const OUT = resolve(ROOT, 'fixtures/signed-gps.jpg');
const CERT_SHA256 = {
    'es256.pem': 'f547ec8dbf24e50b51cf9924e58c250d246ed8844304408a072801fcf70a95d7',
    'es256.pub': '2bf499037fd1fa7d803e3052c7b4ef6a0e67564aa2b805c0d7ae64d25a13c07b',
};

// Bengaluru, matching the unsigned EXIF in fixtures/gps.jpg. The C2PA EXIF
// assertion uses the spec's sexagesimal string form rather than decimal JSON
// numbers, which also keeps the privacy test independent of exif parsing.
const GPS_LATITUDE = '12,58.296N';
const GPS_LONGITUDE = '77,35.676E';

function sha256File(path) {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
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

function exifAssertion() {
    return {
        '@context': {
            exif: 'http://ns.adobe.com/exif/1.0/',
            tiff: 'http://ns.adobe.com/tiff/1.0/',
        },
        'tiff:Make': 'C2PA Viewer Test',
        'exif:GPSLatitude': GPS_LATITUDE,
        'exif:GPSLongitude': GPS_LONGITUDE,
    };
}

async function readAndVerify(path) {
    const reader = await Reader.fromAsset({ path, mimeType: 'image/jpeg' });
    if (!reader) throw new Error('signed output did not yield a C2PA reader');
    const store = reader.json();
    const active = store.manifests?.[store.active_manifest] || {};
    const exif = (active.assertions || []).find((a) => a.label === 'stds.exif');
    if (!exif) throw new Error('signed output lost the stds.exif assertion');
    if (exif.data?.['exif:GPSLatitude'] !== GPS_LATITUDE || exif.data?.['exif:GPSLongitude'] !== GPS_LONGITUDE) {
        throw new Error(`signed output GPS assertion mismatch: ${JSON.stringify(exif.data)}`);
    }
    if (exif.data?.['tiff:Make'] !== 'C2PA Viewer Test') {
        throw new Error(`signed output non-GPS control field mismatch: ${JSON.stringify(exif.data)}`);
    }
    console.log(`signed-gps.jpg: output=${path}`);
    console.log(`signed-gps.jpg: size_bytes=${statSync(path).size} sha256=${sha256File(path)}`);
    console.log(`signed-gps.jpg: assertion_labels=${JSON.stringify((active.assertions || []).map((a) => a.label))}`);
    console.log(`signed-gps.jpg: validation_state=${store.validation_state}`);
}

async function main() {
    const force = process.argv.includes('--force');
    if (!force && existsSync(OUT)) {
        console.log('fixtures/signed-gps.jpg already exists — pass --force to rebuild');
        return;
    }
    verifyPinnedCerts();
    const signer = testSigner();
    const manifest = {
        vendor: 'c2pa-viewer-test',
        claim_generator: 'c2pa-viewer-test/signed-gps-fixture',
        claim_generator_info: [{ name: 'c2pa-viewer-test', version: '0.12.1' }],
        title: 'signed-gps.jpg',
        format: 'image/jpeg',
        instance_id: randomUUID(),
        ingredients: [],
        assertions: [
            { label: 'stds.exif', data: exifAssertion() },
            {
                label: 'c2pa.actions.v2',
                data: {
                    allActionsIncluded: true,
                    actions: [{
                        action: 'c2pa.created',
                        digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture',
                    }],
                },
            },
        ],
        resources: { resources: {} },
    };
    const builder = await Builder.withJsonAsync(manifest);
    builder.sign(signer, { path: SOURCE, mimeType: 'image/jpeg' }, { path: OUT });
    await readAndVerify(OUT);
}

main().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
