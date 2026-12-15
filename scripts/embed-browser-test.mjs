import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const html = await readFile(join(ROOT, 'tests/embed/fixture.html'));
const embedSource = await readFile(join(ROOT, 'embed/v1.js'), 'utf8');
assert.doesNotMatch(embedSource, /\beval\s*\(|new\s+Function|\.innerHTML\s*=|\bonclick\s*=/i, 'embed runtime must not use eval, innerHTML, or inline handlers');
assert.doesNotMatch(embedSource, /creds_live_/, 'browser embed must not contain or accept a server secret key');

const miniStarted = [];
let fullRequests = 0;
const server = createServer((request, response) => {
  if (request.url === '/embed/v1.js') {
    response.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
    response.end(embedSource);
    return;
  }
  if (request.url === '/fixture.html' || request.url === '/') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
    return;
  }
  response.writeHead(404).end('not found');
});

const browser = await chromium.launch({ headless: true });
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  const page = await browser.newPage();
  page.setDefaultTimeout(12_000);
  await page.route('https://c2pa.creds.im/**', async (route) => {
    const request = route.request();
    const cors = {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'authorization,content-type',
      'content-type': 'application/json',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors, body: '' });
      return;
    }
    assert.equal(request.headers().authorization, 'Bearer c2pa_pub_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    const url = new URL(request.url());
    if (url.pathname === '/v1/verify/mini') {
      miniStarted.push(Date.now());
      const imageUrl = url.searchParams.get('url');
      const state = imageUrl.endsWith('/invalid.jpg') ? 'invalid'
        : imageUrl.endsWith('/unsigned.jpg') ? 'no_manifest' : 'trusted';
      await route.fulfill({ status: 200, headers: cors, body: JSON.stringify({
        creator: 'Photo author',
        digital_source_type: 'digitalCapture',
        status: state === 'no_manifest' ? 'Unverified' : 'Authenticity Verified',
        verification_status: state,
        more: `https://c2pa.creds.im/app/?uri=${encodeURIComponent(imageUrl)}`,
      }) });
      return;
    }
    if (url.pathname === '/v1/verify' && request.method() === 'POST') {
      fullRequests += 1;
      const payload = request.postDataJSON();
      assert.equal(payload.url, 'https://assets.example/same.jpg');
      const malicious = '<img src=x onerror="window.__c2paXss=1">';
      await route.fulfill({ status: 200, headers: cors, body: JSON.stringify({
        id: 'ver_test',
        status: 'trusted',
        active_manifest: {
          claim_generator: 'Test tool',
          signer: { common_name: malicious, issuer: malicious, signed_at: '2025-01-02T03:04:05Z' },
          author: { author: [{ name: malicious }] },
          digital_source_type: { label: 'Digital capture' },
          actions: [],
          ingredients: [{ title: malicious, relationship: 'parentOf', format: 'image/jpeg' }],
        },
        provenance: [{ name: malicious, action: malicious }],
        thumbnails: { ingredient_thumbnails: [{ mime: 'image/png', data_base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' }] },
        metadata: {
          photography: { camera: malicious, capture_date: '2025-01-02' },
          dimensions: { width: 1200, height: 800 },
          iptc: { title: malicious, caption: malicious },
        },
        asset: { mime: 'image/jpeg', width: 1200, height: 800 },
      }) });
      return;
    }
    await route.fulfill({ status: 404, headers: cors, body: JSON.stringify({ detail: 'not mocked' }) });
  });

  await page.goto(`${origin}/fixture.html`);
  await page.waitForFunction(() => document.querySelectorAll('.c2pa-embed-badge').length >= 3);
  const miniDeadline = Date.now() + 10_000;
  while (miniStarted.length < 3 && Date.now() < miniDeadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(miniStarted.length, 3, 'two duplicate URLs should coalesce into one mini request');
  assert.ok(miniStarted[1] - miniStarted[0] >= 900, 'mini requests should be paced through a single queue');
  assert.ok(miniStarted[2] - miniStarted[1] >= 900, 'mini requests should remain serialized');
  assert.equal(await page.locator('.c2pa-embed-badge[data-state="trusted"]').count(), 2);
  assert.equal(await page.locator('.c2pa-embed-badge[data-state="invalid"]').count(), 1);
  assert.equal(await page.locator('.c2pa-embed-badge[data-state="no_manifest"]').count(), 0, 'ordinary unsigned images should not get a negative badge by default');

  await page.locator('.c2pa-embed-badge[data-state="trusted"]').first().click();
  await page.getByRole('dialog').waitFor();
  await page.locator('.c2pa-embed-dialog .c2pa-embed-state').waitFor();
  assert.equal(await page.locator('.c2pa-embed-dialog .c2pa-embed-state').textContent(), 'Trusted credentials');
  assert.equal(fullRequests, 1, 'full verification should occur only when the overlay opens');
  assert.equal(await page.locator('.c2pa-embed-preview[alt*="Source-image preview"]').count(), 1, 'source ingredient preview should be rendered');
  assert.ok(await page.locator('.c2pa-embed-dialog').textContent().then((value) => value.includes('<img src=x onerror=')), 'untrusted metadata should be shown as literal text');
  assert.equal(await page.locator('[onclick],[onerror],[onload]').count(), 0, 'untrusted metadata must not create executable attributes');
  assert.equal(await page.evaluate(() => window.__c2paXss || false), false, 'crafted metadata must not execute');
  assert.equal(await page.locator('body').textContent().then((value) => value.includes('creds_live_')), false, 'no server secret should appear in the page');
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('c2pa-embed-badge')), true, 'focus should return to the badge after Escape');
  assert.equal(await page.locator('[onclick],[onerror],[onload]').count(), 0);
  console.log('PASS embed browser regression: lazy badges, queue dedupe/pacing, on-demand full result, source preview, keyboard dismissal, and safe metadata rendering');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
