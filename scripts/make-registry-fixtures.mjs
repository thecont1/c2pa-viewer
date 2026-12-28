#!/usr/bin/env node
// make-registry-fixtures.mjs — bare manifest stores for the manifest-only
// registration lane (docs/REGISTRATION-PLAN.md), plus the watermarked image
// pair the end-to-end recovery gate needs.
//
//   node scripts/make-registry-fixtures.mjs [--force]      (node, not bun)
//
// Prerequisite — the TrustMark-P source pixels, from the spike encoder:
//   cd spikes/trustmark && cargo build --release
//   ./target/release/trustmark-spike encode ../../fixtures/A.jpg /tmp/reg-p.png \
//     0110100111010001011100101001110100010111001010011010001011101 BCH_5 P
//   sips -s format jpeg -s formatOptions 90 /tmp/reg-p.png --out /tmp/reg-p-q90.jpg
//
// Every store is signed with the public c2pa-js TEST certificate
// (fixtures/certs) — the registrar the unit and contract suites enrol. The
// "unknown signer" negative is signed with a throwaway chain generated here
// and discarded, so no second key ever lands in the repository.
//
// The stores are EXTRACTED from the signed JPEG's APP11 segments rather than
// produced by a sidecar signing mode: the registry promises to index exactly
// the bytes a generator embeds, so the fixtures are exactly those bytes.

import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { Builder, LocalSigner, Reader } from '@contentauth/c2pa-node';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = '/tmp/reg-p-q90.jpg';
const OUT_DIR = resolve(ROOT, 'fixtures/registry');
const PAYLOAD_BITS = '0110100111010001011100101001110100010111001010011010001011101';
const FORCE = process.argv.includes('--force');
// The withdrawal secret of every fixture store that carries a commitment.
// Public by design: it exists so tests can withdraw what they register.
export const FIXTURE_WITHDRAWAL_SECRET = 'registry-fixture-withdrawal-secret-0001';
const WITHDRAWAL_HASH = createHash('sha256').update(FIXTURE_WITHDRAWAL_SECRET, 'utf8').digest('hex');

if (existsSync(join(OUT_DIR, 'minimal-p.c2pa')) && !FORCE) {
    console.log('fixtures/registry exists — pass --force to regenerate');
    process.exit(0);
}
if (!existsSync(SRC)) {
    console.error(`${SRC} missing — encode the watermark first (see header)`);
    process.exit(1);
}
mkdirSync(OUT_DIR, { recursive: true });

const sha256Bytes = (bytes) => Array.from(createHash('sha256').update(bytes).digest());
const ascii = (s) => Array.from(Buffer.from(s, 'ascii'));

// The embedded manifest store, reassembled from the JPEG's APP11 (JUMBF)
// segments: each carries CI 'JP', En, a sequence number Z and a repeated
// LBox/TBox header that only the first segment's copy keeps.
export function extractJumbf(jpeg) {
    let off = 2;
    const parts = [];
    while (off + 4 <= jpeg.length && jpeg[off] === 0xff) {
        const marker = jpeg[off + 1];
        if (marker === 0xda || marker === 0xd9) break;
        const len = jpeg.readUInt16BE(off + 2);
        if (marker === 0xeb) {
            const seg = jpeg.subarray(off + 4, off + 2 + len);
            if (seg[0] === 0x4a && seg[1] === 0x50) parts.push({ z: seg.readUInt32BE(4), seg });
        }
        off += 2 + len;
    }
    parts.sort((a, b) => a.z - b.z);
    return Buffer.concat(parts.map((p, i) => (i === 0 ? p.seg.subarray(8) : p.seg.subarray(16))));
}

const testSigner = () => LocalSigner.newSigner(
    readFileSync(resolve(ROOT, 'fixtures/certs/es256.pub')),
    readFileSync(resolve(ROOT, 'fixtures/certs/es256.pem')),
    'es256',
);

// A throwaway CA + leaf with the claim-signing profile c2pa-rs demands
// (digitalSignature, critical emailProtection EKU, no CA bit).
function throwawaySigner() {
    const dir = mkdtempSync(join(tmpdir(), 'reg-unknown-'));
    const run = (args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
    try {
        run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'ca.key']);
        run(['req', '-x509', '-new', '-key', 'ca.key', '-sha256', '-days', '3650', '-subj', '/C=US/O=Unenrolled Test CA/CN=Unenrolled Root',
            '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-out', 'ca.pem']);
        run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'leaf.ec.key']);
        run(['pkcs8', '-topk8', '-nocrypt', '-in', 'leaf.ec.key', '-out', 'leaf.key']);
        run(['req', '-new', '-key', 'leaf.key', '-subj', '/C=US/O=Unenrolled Generator/CN=Unenrolled Signer', '-out', 'leaf.csr']);
        writeFileSync(join(dir, 'ext.cnf'), [
            'basicConstraints=critical,CA:FALSE',
            'keyUsage=critical,digitalSignature',
            'extendedKeyUsage=critical,emailProtection',
            'subjectKeyIdentifier=hash',
            'authorityKeyIdentifier=keyid',
        ].join('\n'));
        run(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '3650', '-sha256', '-extfile', 'ext.cnf', '-out', 'leaf.pem']);
        const chain = Buffer.concat([readFileSync(join(dir, 'leaf.pem')), readFileSync(join(dir, 'ca.pem'))]);
        return LocalSigner.newSigner(chain, readFileSync(join(dir, 'leaf.key')), 'es256');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

const context = (settings) => ({ toJson: async () => JSON.stringify(settings) });
const NO_THUMBNAILS = { builder: { thumbnail: { enabled: false } } };

// The share-minimal-v1 shape: opened (one manifest-less parent), transcoded,
// bound watermark; one whole-image TrustMark-P binding in Adobe's reference
// encoding "<schema code>*<bits>" (c2pa_watermark_example.py — the code is
// the Encoding integer, 1 for BCH_5); neutral titles; nothing else.
function definition(over = {}) {
    const ingredientId = `xmp:iid:${randomUUID()}`;
    const binding = {
        alg: over.alg || 'com.adobe.trustmark.P',
        blocks: [{ scope: over.scope || {}, value: ascii(over.value || `1*${PAYLOAD_BITS}`) }],
    };
    const actions = [
        { action: 'c2pa.opened', parameters: { ingredientIds: [ingredientId] } },
        { action: 'c2pa.transcoded' },
    ];
    if (!over.noBoundAction) {
        actions.push({
            action: 'c2pa.watermarked.bound',
            parameters: {
                // HashedUri needs a hash structurally; c2pa-rs resolves the
                // reference by URL (see make-watermarked-fixture.mjs).
                relatedAssertions: [{ url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding', hash: sha256Bytes(Buffer.alloc(0)) }],
            },
        });
    }
    return {
        ingredientId,
        manifest: {
            claim_generator_info: [{ name: 'Manorama', version: '0.9.0' }],
            title: over.title || 'photograph.jpg',
            format: 'image/jpeg',
            instance_id: `xmp:iid:${randomUUID()}`,
            assertions: [
                { label: 'c2pa.actions.v2', data: { actions } },
                { label: 'c2pa.soft-binding', data: binding },
                // D2: the SHA-256 commitment to a device-generated secret,
                // signed with everything else.
                ...(over.withdrawal === null ? [] : [{ label: 'im.creds.withdrawal', data: over.withdrawal || { alg: 'sha256', hash: WITHDRAWAL_HASH } }]),
                ...(over.extraAssertions || []),
            ],
        },
    };
}

async function build(name, over = {}) {
    const { manifest, ingredientId } = definition(over);
    const builder = await Builder.withJsonAsync(manifest, context(over.thumbnails ? {} : NO_THUMBNAILS));
    const parent = over.parent || { path: resolve(ROOT, 'fixtures/A.jpg'), mimeType: 'image/jpeg' };
    await builder.addIngredient(
        JSON.stringify({ title: over.ingredientTitle || 'source.jpg', format: 'image/jpeg', relationship: 'parentOf', instance_id: ingredientId }),
        parent,
    );
    const signedPath = join(tmpdir(), `reg-${name}.jpg`);
    builder.sign(over.signer || testSigner(), { path: SRC, mimeType: 'image/jpeg' }, { path: signedPath });
    const signed = readFileSync(signedPath);
    const store = extractJumbf(signed);
    writeFileSync(join(OUT_DIR, `${name}.c2pa`), store);
    const reader = await Reader.fromAsset({ path: signedPath, mimeType: 'image/jpeg' });
    const json = reader.json();
    const active = json.manifests[json.active_manifest];
    console.log(`${name}.c2pa  ${store.length} bytes  manifests=${Object.keys(json.manifests).length}  state=${json.validation_state}`
        + `  labels=${active.assertions.map((a) => a.label).join(',')}  thumb=${!!active.thumbnail}`);
    return { signed, store, signedPath };
}

// ---- the admitted shape, and the image pair for the end-to-end gate ----
const good = await build('minimal-p');
writeFileSync(resolve(ROOT, 'fixtures/registry/share-copy.jpg'), good.signed);
// The attack the lane exists for: recompress the pixels so no metadata byte
// survives, leaving only the watermark.
execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', good.signedPath, '--out', resolve(ROOT, 'fixtures/registry/share-copy-recompressed.jpg')], { stdio: 'pipe' });

// The same shape declaring the value with the schema NAME rather than its
// code — both spellings exist in the wild and both must be admitted.
await build('minimal-p-named', { value: `BCH_5*${PAYLOAD_BITS}` });
// No withdrawal commitment: admitted, but not withdrawable through the API.
await build('minimal-p-permanent', { withdrawal: null, value: `1*${PAYLOAD_BITS.split('').reverse().join('')}` });

// ---- refused shapes ----
await build('neg-thumbnail', { thumbnails: true });
await build('neg-metadata', {
    extraAssertions: [{
        label: 'c2pa.metadata',
        data: {
            '@context': { exif: 'http://ns.adobe.com/exif/1.0/' },
            'exif:GPSLatitude': '12,58.2960N',
            'exif:GPSLongitude': '77,35.6760E',
        },
    }],
});
await build('neg-creative-work', {
    extraAssertions: [{
        label: 'stds.schema-org.CreativeWork',
        data: { '@context': 'https://schema.org', '@type': 'CreativeWork', author: [{ '@type': 'Person', name: 'A Named Person' }] },
    }],
});
await build('neg-custom-assertion', { extraAssertions: [{ label: 'com.example.note', data: { note: 'anything' } }] });
await build('neg-title', { title: 'IMG_2041 Anika 5th birthday.jpg' });
await build('neg-ingredient-title', { ingredientTitle: 'IMG_2041 Anika 5th birthday.jpg' });
await build('neg-bch-super', { value: `0*${PAYLOAD_BITS.slice(0, 40)}` });
await build('neg-region-scope', {
    scope: { region: { region: [{ type: 'spatial', shape: { type: 'rectangle', unit: 'pixel', origin: { x: 0, y: 0 }, width: 64, height: 64 } }] } },
});
await build('neg-wrong-bit-count', { value: `2*${PAYLOAD_BITS}` });
await build('neg-withdrawal-shape', { withdrawal: { alg: 'sha256', hash: WITHDRAWAL_HASH, note: 'anything' } });
await build('neg-unlisted-alg', { alg: 'com.example.unlisted-watermark' });
await build('neg-no-bound-action', { noBoundAction: true });
await build('neg-ingredient-manifest', { parent: { path: resolve(ROOT, 'fixtures/C.jpg'), mimeType: 'image/jpeg' } });
await build('neg-unknown-signer', { signer: throwawaySigner() });

// A tampered claim: flip one byte inside the claim box of the good store.
{
    const store = Buffer.from(good.store);
    const at = store.indexOf(Buffer.from('c2pa.claim.v2'));
    if (at < 0) throw new Error('claim box not found in the good store');
    const flip = store.indexOf(Buffer.from('Manorama'), at);
    if (flip < 0) throw new Error('claim generator text not found after the claim label');
    store[flip] ^= 0x01;
    writeFileSync(join(OUT_DIR, 'neg-tampered.c2pa'), store);
    console.log(`neg-tampered.c2pa  ${store.length} bytes  (one byte flipped at ${flip})`);
}
