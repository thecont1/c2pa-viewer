// hdr-toggle-test.mjs — pins the Ultra HDR display-mode toggle: detection of
// gain-mapped JPEGs, the HD header button, and the byte-level correctness of
// the SDR rendition extraction. The synthetic fixture is crafted in-test
// from a repo JPEG by injecting the hdrgm XMP packet, an MPF directory and a
// trailing secondary image — exactly the structural arrangement of a real
// Ultra HDR file — so no large binary fixture is committed and no external
// tooling is needed.

import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8398;
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.wasm': 'application/wasm', '.pem': 'text/plain', '.cfg': 'text/plain', '.json': 'application/json' };

let failures = 0;
function row(name, cond, detail = '') {
    if (cond) console.log(`pass  ${name}`);
    else { failures++; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

// — craft the synthetic Ultra HDR JPEG —
function craftSyntheticUhdr(baseBytes) {
    const xmpPayload = Buffer.concat([
        Buffer.from('http://ns.adobe.com/xap/1.0/\x00', 'latin1'),
        Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description rdf:about="" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0"/></rdf:RDF></x:xmpmeta>'),
    ]);
    const xmpSeg = Buffer.concat([Buffer.from([0xFF, 0xE1, (xmpPayload.length + 2) >> 8, (xmpPayload.length + 2) & 0xFF]), xmpPayload]);
    const mpfPayload = Buffer.concat([Buffer.from('MPF\x00', 'latin1'), Buffer.alloc(80)]);
    const mpfSeg = Buffer.concat([Buffer.from([0xFF, 0xE2, (mpfPayload.length + 2) >> 8, (mpfPayload.length + 2) & 0xFF]), mpfPayload]);
    const gainmap = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0xFF, 0xD9]);
    return Buffer.concat([baseBytes.subarray(0, 2), xmpSeg, mpfSeg, baseBytes.subarray(2), gainmap]);
}

const server = Bun.serve({
    port: PORT, hostname: '127.0.0.1',
    async fetch(req) {
        const url = new URL(req.url);
        let path = decodeURIComponent(url.pathname);
        if (path === '/') path = '/index.html';
        try {
            return new Response(readFileSync(normalize(join(ROOT, path))), {
                headers: { 'content-type': MIME[extname(path).toLowerCase()] || 'application/octet-stream' },
            });
        } catch {
            return new Response('not found', { status: 404 });
        }
    },
});

const tmp = mkdtempSync(join(tmpdir(), 'hdr-toggle-'));
const base = readFileSync(join(ROOT, 'fixtures/gps.jpg'));
const synthPath = join(tmp, 'synth-uhdr.jpg');
writeFileSync(synthPath, craftSyntheticUhdr(base));

console.log('== HDR toggle harness ==');
const browser = await chromium.launch();
try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

    // — non-HDR image: no button —
    await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.locator('#fileInput').setInputFiles(join(ROOT, 'fixtures/gps.jpg'));
    await page.waitForSelector('#mainImage[style*="block"]', { timeout: 60000 });
    await page.waitForTimeout(2000);
    row('plain jpeg: HD button stays hidden', await page.evaluate(() => {
        const b = document.getElementById('hdrToggle');
        return b && getComputedStyle(b).display === 'none';
    }));

    // — synthetic Ultra HDR: full toggle behaviour —
    await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.locator('#fileInput').setInputFiles(synthPath);
    await page.waitForSelector('#mainImage[style*="block"]', { timeout: 60000 });
    await page.waitForFunction(() => {
        const b = document.getElementById('hdrToggle');
        return b && getComputedStyle(b).display !== 'none';
    }, { timeout: 15000 });
    row('ultra hdr: HD button appears', true);

    const origSrc = await page.evaluate(() => document.getElementById('mainImage').src);
    await page.click('#hdrToggle');
    await page.waitForFunction(() => document.getElementById('mainImage').src.startsWith('blob:'), { timeout: 10000 });
    row('toggle: image swaps to the stripped blob', true);

    const info = await page.evaluate(async () => {
        const img = document.getElementById('mainImage');
        await new Promise((res) => { if (img.complete && img.naturalWidth) return res(); img.onload = res; img.onerror = res; });
        const bytes = new Uint8Array(await (await fetch(img.src)).arrayBuffer());
        const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 120000)));
        return {
            decodes: img.naturalWidth > 0,
            soi: bytes[0] === 0xFF && bytes[1] === 0xD8,
            eoi: bytes[bytes.length - 2] === 0xFF && bytes[bytes.length - 1] === 0xD9,
            clean: !head.includes('hdrgm') && !head.includes('MPF'),
            exif: bytes[6] === 0x45 && bytes[7] === 0x78, // 'Ex' of Exif\0\0 in first APP1
        };
    });
    row('stripped copy decodes as an image', info.decodes);
    row('stripped copy is a complete JPEG', info.soi && info.eoi);
    row('hdr signalling and gain map are gone', info.clean);
    row('EXIF survives stripping (orientation)', info.exif, JSON.stringify(info));

    row('state: pressed with dynamic label', await page.evaluate(() => {
        const b = document.getElementById('hdrToggle');
        return b.getAttribute('aria-pressed') === 'true' && b.getAttribute('aria-label') === 'Show HDR version';
    }));

    await page.click('#hdrToggle');
    await page.waitForFunction((orig) => document.getElementById('mainImage').src === orig, origSrc, { timeout: 10000 });
    row('toggle back: original rendition restored', true);
    row('state: unpressed again', await page.evaluate(() => document.getElementById('hdrToggle').getAttribute('aria-pressed') === 'false'));

    // — reset hides the button —
    await page.click('#resetBtn');
    await page.waitForTimeout(500);
    row('reset: button hidden again', await page.evaluate(() => {
        const b = document.getElementById('hdrToggle');
        return getComputedStyle(b).display === 'none';
    }));
} finally {
    await browser.close();
    server.stop(true);
}

console.log(failures ? `\nhdr-toggle: ${failures} FAILURES` : '\nhdr-toggle: all rows pass');
process.exit(failures ? 1 : 0);
