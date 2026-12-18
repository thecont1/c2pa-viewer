// recovery-ux-test.mjs — viewer recovery UX verification (Phase 7).
//
// The full recovery path (click → real job → real container) is
// production-only, like all job execution. What this harness pins is the
// viewer's half of the contract: the real viewer, the real stripped
// fixture, real local wasm verification — with the /v1/recovery API seam
// mocked at the transport layer. Every UX state is asserted: the offer,
// the pending state, the recovered rendering (which must reuse the full
// provenance pipeline), the honest negatives, and both quota failures.
//
// Run: bun scripts/recovery-ux-test.mjs

import { readFileSync } from 'node:fs';
import { join, dirname, resolve, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8395;

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.wasm': 'application/wasm',
    '.pem': 'text/plain; charset=utf-8',
    '.cfg': 'text/plain; charset=utf-8',
    '.json': 'application/json',
};

function startServer() {
    return Bun.serve({
        port: PORT,
        hostname: '127.0.0.1',
        async fetch(req) {
            const url = new URL(req.url);
            let path = decodeURIComponent(url.pathname);
            if (path === '/') path = '/index.html';
            const file = normalize(join(ROOT, path));
            if (!file.startsWith(ROOT + '/') && file !== ROOT) {
                return new Response('forbidden', { status: 403 });
            }
            try {
                const data = readFileSync(file);
                const type = MIME[extname(file).toLowerCase()] || 'application/octet-stream';
                return new Response(data, { headers: { 'content-type': type } });
            } catch {
                return new Response('not found', { status: 404 });
            }
        },
    });
}

// Real provenance rows from the watermarked fixture golden — the API
// projection passes rows through verbatim, so these are exactly what a
// recovered result carries.
const golden = JSON.parse(readFileSync(join(ROOT, 'fixtures/golden-v2/watermarked.jpg.c2paMetadata.json'), 'utf8'));

function recoveredResultPayload() {
    return {
        id: null,
        engine: { name: 'c2pa-node', version: '0.12.1', trust_lists: golden.trust.lists },
        status: 'valid_untrusted',
        trust: { basis: 'none', trust_list_snapshot: null, tsa_list_snapshot: null, tsa_applied: false, trust_list_uris: [], warnings: [] },
        validation: { state: 'Valid', success: [], informational: [], failure: [] },
        active_manifest: {
            label: 'c2pa-test',
            claim_generator: 'c2pa-viewer-test 0.12.1',
            claim_generator_info: [],
            signer: { issuer: null, common_name: 'C2PA Test Signing Cert', serial_number: null, signed_at: '2026-02-01T10:00:00Z' },
            digital_source_type: golden.digital_source_type,
            inferred_hints: [],
            actions_completeness: golden.actions_completeness,
            ai_disclosure: golden.ai_disclosure,
            linked_resources: null,
            identity: [],
            revocation: null,
            conforming_product: null,
            bounded_times: null,
            soft_bindings: golden.soft_bindings || [],
            author: null,
            actions: [],
            ingredients: [],
        },
        provenance: golden.provenance.map((row) => row && row.name === 'Verification'
            ? { ...row, verification: 'Asset Binding Failed' }
            : row),
        metadata: { dimensions: { width: 800, height: 600 } },
        asset: { sha256: '00', mime: 'image/jpeg', bytes: 1234, width: 800, height: 600 },
        thumbnails: {},
        durability: {
            bindings: [{
                alg: 'com.adobe.trustmark.Q',
                detection: 'matched',
                payload_bits: 61,
                detail: 'decoded payload exactly matches every declared block in the signed record',
                blocks: [{ index: 0, scope: 'whole', verdict: 'matched', hamming_distance: 0 }],
                coverage: { total: 1, matched: 1 },
            }],
            detector: { name: 'trustmark', version: '0.5.0', mode: 'decode-only' },
        },
        recovery: null,
    };
}

function jobResult(recovery) {
    return {
        job_id: 'job_uxtest',
        status: 'succeeded',
        created_at: '2026-02-12T10:00:00Z',
        completed_at: '2026-02-12T10:01:00Z',
        result: {
            id: 'ver_x',
            engine: { name: 'c2pa-node', version: '0.12.1', trust_lists: golden.trust.lists },
            status: 'no_manifest',
            trust: { basis: null, trust_list_snapshot: null, tsa_list_snapshot: null, tsa_applied: false, trust_list_uris: [], warnings: [] },
            validation: { state: null, success: [], informational: [], failure: [] },
            active_manifest: null,
            provenance: [],
            metadata: { dimensions: { width: 800, height: 600 } },
            asset: { sha256: '00', mime: 'image/jpeg', bytes: 1234, width: 800, height: 600 },
            thumbnails: {},
            durability: null,
            recovery,
        },
    };
}

const rows = [];
let failures = 0;
function row(name, pass, detail = '') {
    rows.push({ name, pass });
    if (!pass) failures++;
    console.log(`${pass ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function loadViewerWithStrippedImage(page) {
    await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
    const input = page.locator('#fileInput');
    await input.setInputFiles(join(ROOT, 'fixtures/watermarked-stripped.jpg'));
    // Local wasm verification of the stripped fixture takes seconds — wait
    // for the no-credentials status that precedes the recovery offer.
    await page.waitForSelector('#ccStatusCard[data-state="none"]', { timeout: 60000 });
}

async function scenario(name, mockHandler, assertions) {
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage();
        await page.route(/\/v1\/recovery/, mockHandler);
        await loadViewerWithStrippedImage(page);
        await assertions(page);
    } finally {
        await browser.close();
    }
}

function mockRecoverOnce(resultPayload) {
    return async (route) => {
        const url = route.request().url();
        if (route.request().method() === 'POST') {
            return route.fulfill({
                status: 202,
                contentType: 'application/json',
                body: JSON.stringify({ job_id: 'job_uxtest', status: 'queued' }),
            });
        }
        return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(resultPayload),
        });
    };
}

const server = startServer();
console.log('== recovery UX harness ==');

try {
    // 1. the offer appears for a manifestless upload, with honest disclosure
    await scenario('offer', mockRecoverOnce(jobResult(null)), async (page) => {
        const panel = page.locator('#recoveryPanel');
        await panel.waitFor({ state: 'visible', timeout: 5000 });
        const text = await panel.innerText();
        row('offer: appears on manifestless upload with plain-language copy',
            text.includes('No credentials are embedded') && text.includes('stripped'),
            text.slice(0, 80));
        row('offer: upload disclosure is honest about bytes leaving the browser',
            text.includes('uploaded to c2pa.creds.im'),
            '');
        row('offer: action button present',
            await page.locator('#recoveryStartBtn').count() === 1, '');
    });

    // 2. click → pending → recovered: the full provenance pipeline renders
    await scenario('recovered', mockRecoverOnce(jobResult({
        status: 'recovered',
        manifest_id: '7d6393966c9d0cb70e5077cb1ab90a82a4535b6a10a9f1c600d9542eedf96265',
        alg: 'com.adobe.trustmark.Q',
        candidates_tested: 1,
        candidates_validated: [{ manifest_id: 'a'.repeat(64), hard_binding_validated: false, validation: null }],
        detail: null,
        validation: null,
        recovered_result: recoveredResultPayload(),
    })), async (page) => {
        await page.click('#recoveryStartBtn');
        await page.waitForFunction(() => {
            const p = document.getElementById('recoveryPanel');
            return p && p.innerText.includes('Signed original recovered');
        }, { timeout: 15000 });
        const banner = await page.locator('#recoveryPanel').innerText();
        row('recovered: banner explains stripping and cryptographic validation',
            banner.includes('stripped in transit') && banner.includes('signature checks out'),
            banner.slice(0, 100));
        row('recovered: honest framing — provenance is not embedded in this copy',
            banner.includes('not evidence embedded in this copy'), '');
        const status = await page.locator('#ccStatusCard').getAttribute('data-state');
        const statusText = await page.locator('#ccStatusValue').innerText();
        row('recovered: status card switches to recovered state',
            status === 'recovered' && statusText === 'Credentials Recovered',
            `state=${status} text=${statusText}`);
        const provenanceText = await page.locator('#provenanceList').innerText();
        row('recovered: full provenance pipeline renders the recovered rows',
            provenanceText.includes('Created') || provenanceText.includes('Claim Generator'),
            provenanceText.slice(0, 80));
        const emptyVisible = await page.locator('#provenanceEmpty').isVisible();
        row('recovered: empty provenance state is replaced by real rows', !emptyVisible, '');
        const verificationRow = page.locator('#provenanceList .provenance-item').last();
        const verificationText = await verificationRow.innerText();
        const verificationClass = await verificationRow.getAttribute('class');
        row('recovered: asset-binding failure is not dressed as a valid signature',
            verificationText.includes('Asset Binding Failed') && verificationText.includes('⚠ Verification') && verificationText.includes('The watermark is the binding') && verificationClass.includes('attention'),
            `${verificationClass} / ${verificationText.slice(0, 90)}`);
        const durabilityText = await page.locator('#credentialDurabilitySection').innerText();
        row('recovered: matched durability evidence renders in plain language',
            durabilityText.includes('Durable watermark verified') && durabilityText.includes('exactly matches'),
            durabilityText.slice(0, 120));
    });

    // 2b. mixed matched/mismatch evidence is a mismatch, not partial success.
    {
        const mixedPayload = recoveredResultPayload();
        const matched = mixedPayload.durability.bindings[0];
        mixedPayload.durability.bindings = [
            matched,
            {
                ...matched,
                detection: 'mismatch',
                detail: 'decoded payload differs from the declared block',
                blocks: [{ index: 0, scope: 'whole', verdict: 'mismatch', hamming_distance: 12 }],
                coverage: { total: 1, matched: 0 },
            },
        ];
        await scenario('mixed durability', mockRecoverOnce(jobResult({
            status: 'recovered',
            manifest_id: '7d6393966c9d0cb70e5077cb1ab90a82a4535b6a10a9f1c600d9542eedf96265',
            alg: 'com.adobe.trustmark.Q',
            candidates_tested: 1,
            candidates_validated: [{ manifest_id: 'a'.repeat(64), hard_binding_validated: false, validation: null }],
            detail: null,
            validation: null,
            recovered_result: mixedPayload,
        })), async (page) => {
            await page.click('#recoveryStartBtn');
            await page.waitForFunction(() => {
                const p = document.getElementById('recoveryPanel');
                return p && p.innerText.includes('Signed original recovered');
            }, { timeout: 15000 });
            const durabilityText = await page.locator('#credentialDurabilitySection').innerText();
            row('durability: matched plus mismatch reports the mismatch, not partial verification',
                durabilityText.includes('Watermark payload mismatch') && !durabilityText.includes('Watermark partly verified'),
                durabilityText.slice(0, 140));
        });
    }

    // 3. unresolved — honest uncertainty, never accusatory
    await scenario('unresolved', mockRecoverOnce(jobResult({
        status: 'unresolved', manifest_id: null, alg: 'com.adobe.trustmark.Q',
        candidates_tested: 0, candidates_validated: [], detail: null, validation: null, recovered_result: null,
    })), async (page) => {
        await page.click('#recoveryStartBtn');
        await page.waitForFunction(() => {
            const p = document.getElementById('recoveryPanel');
            return p && p.innerText.includes('registry search is unresolved');
        }, { timeout: 15000 });
        const text = await page.locator('#recoveryPanel').innerText();
        row('unresolved: honestly uncertain, mentions noise floor',
            text.includes('watermark') && text.includes('noise'),
            text.slice(0, 100));
    });

    // 4. no_lookup_keys — terminal negative
    await scenario('negative', mockRecoverOnce(jobResult({
        status: 'no_lookup_keys', manifest_id: null, alg: null,
        candidates_tested: 0, candidates_validated: [], detail: null, validation: null, recovered_result: null,
    })), async (page) => {
        await page.click('#recoveryStartBtn');
        await page.waitForFunction(() => {
            const p = document.getElementById('recoveryPanel');
            return p && p.innerText.includes('No evidence of prior signing');
        }, { timeout: 15000 });
        row('negative: no watermark evidence renders the honest terminal negative', true, '');
    });

    // 5. quota failures — allowance vs budget render different copy
    await scenario('allowance', async (route) => {
        return route.fulfill({
            status: 429,
            contentType: 'application/problem+json',
            body: JSON.stringify({ type: 'https://c2pa.creds.im/problems/free_allowance_exhausted', title: 'Too Many Requests', status: 429, code: 'free_allowance_exhausted' }),
        });
    }, async (page) => {
        await page.click('#recoveryStartBtn');
        await page.waitForFunction(() => {
            const p = document.getElementById('recoveryPanel');
            return p && p.innerText.includes('midnight UTC');
        }, { timeout: 10000 });
        const text = await page.locator('#recoveryPanel').innerText();
        row('allowance exhausted: copy explains the personal allowance and reset',
            text.includes('free recovery checks') && text.includes('API key'), '');
    });

    await scenario('budget', async (route) => {
        return route.fulfill({
            status: 429,
            contentType: 'application/problem+json',
            body: JSON.stringify({ type: 'https://c2pa.creds.im/problems/free_budget_exhausted', title: 'Too Many Requests', status: 429, code: 'free_budget_exhausted' }),
        });
    }, async (page) => {
        await page.click('#recoveryStartBtn');
        await page.waitForFunction(() => {
            const p = document.getElementById('recoveryPanel');
            return p && p.innerText.includes('budget is spent');
        }, { timeout: 10000 });
        row('budget exhausted: copy explains the shared daily budget', true, '');
    });

    // 5c. server-supplied error detail is text, never markup — the recovery
    // templates own escaping, so a detail string carrying HTML must render
    // inert. This is the latent-injection contract: the panel interpolates
    // copy into innerHTML and the escape must happen inside the template,
    // not depend on every call site remembering.
    await scenario('injection', async (route) => {
        if (route.request().method() === 'POST') {
            return route.fulfill({
                status: 500,
                contentType: 'application/problem+json',
                body: JSON.stringify({
                    type: 'about:blank', title: 'Internal', status: 500, code: 'internal_error',
                    detail: '<img src=x id=injectedProbe onerror="window.__inj=1">injected',
                }),
            });
        }
        return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
    }, async (page) => {
        await page.click('#recoveryStartBtn');
        await page.waitForFunction(() => {
            const p = document.getElementById('recoveryPanel');
            return p && p.innerText.includes('could not be started');
        }, { timeout: 10000 });
        const probeCount = await page.locator('#injectedProbe').count();
        row('server detail carrying markup does not inject elements',
            probeCount === 0, `injected elements=${probeCount}`);
        const executed = await page.evaluate(() => !!window.__inj);
        row('server detail carrying markup does not execute',
            !executed, '');
        const text = await page.locator('#recoveryPanel').innerText();
        row('the detail text itself still renders as visible text',
            text.includes('injected'), text.slice(0, 120));
    });

    // 6. the uri flow offers recovery too, and submits the URL rather than
    // bytes — the server fetches, nothing is uploaded. This is the
    // sharing-link path: how verification links travel the internet.
    {
        const browser = await chromium.launch();
        try {
            const page = await browser.newPage();
            let postedBody = null;
            await page.route(/\/v1\/recovery/, async (route) => {
                if (route.request().method() === 'POST') {
                    postedBody = route.request().postData();
                    return route.fulfill({
                        status: 202, contentType: 'application/json',
                        body: JSON.stringify({ job_id: 'job_uxtest', status: 'queued' }),
                    });
                }
                return route.fulfill({
                    status: 200, contentType: 'application/json',
                    body: JSON.stringify(jobResult({
                        status: 'no_lookup_keys', manifest_id: null, alg: null,
                        candidates_tested: 0, candidates_validated: [], detail: null, validation: null, recovered_result: null,
                    })),
                });
            });
            const imageUri = `http://127.0.0.1:${PORT}/fixtures/watermarked-stripped.jpg`;
            await page.goto(`http://127.0.0.1:${PORT}/index.html?uri=${encodeURIComponent(imageUri)}`, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#ccStatusCard[data-state="none"]', { timeout: 60000 });
            const panel = page.locator('#recoveryPanel');
            await panel.waitFor({ state: 'visible', timeout: 5000 });
            row('uri flow: offer appears for a manifestless shared link', true, '');
            const offerText = await panel.innerText();
            row('uri flow: disclosure is server-fetch, not upload',
                offerText.includes('fetched and checked on c2pa.creds.im') && !offerText.includes('uploaded'),
                offerText.slice(0, 120));
            await page.click('#recoveryStartBtn');
            await page.waitForFunction(() => {
                const p = document.getElementById('recoveryPanel');
                return p && p.innerText.includes('No evidence of prior signing');
            }, { timeout: 15000 });
            row('uri flow: submission posts the image URL, not bytes',
                !!postedBody && postedBody.includes('watermarked-stripped.jpg') && postedBody.includes('url'),
                (postedBody || '<none>').slice(0, 90));
        } finally {
            await browser.close();
        }
    }

    // 7. signed image never shows the offer — noise discipline
    {
        const browser = await chromium.launch();
        try {
            const page = await browser.newPage();
            await page.route(/\/v1\/recovery/, mockRecoverOnce(jobResult(null)));
            await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
            await page.locator('#fileInput').setInputFiles(join(ROOT, 'fixtures/watermarked.jpg'));
            await page.waitForSelector('#ccStatusCard:not([data-state="empty"])', { timeout: 60000 });
            await new Promise((r) => setTimeout(r, 1500));
            const visible = await page.locator('#recoveryPanel').isVisible();
            row('discipline: signed image never sees the recovery offer', !visible, '');
            const durabilityText = await page.locator('#credentialDurabilitySection').innerText();
            row('durability: signed watermarked original surfaces the declared binding',
                durabilityText.includes('Watermark declared, unchecked') && durabilityText.includes('recovery key'),
                durabilityText.slice(0, 120));
        } finally {
            await browser.close();
        }
    }

    // 7b. AI evidence explains itself before the ingredient-chain fallback.
    {
        const browser = await chromium.launch();
        try {
            const page = await browser.newPage();
            await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
            await page.waitForFunction(() => typeof updateDigitalSourceType === 'function', { timeout: 10000 });
            const aiText = await page.evaluate(() => {
                updateDigitalSourceType(
                    { code: 'digitalCapture', label: 'Digital Camera (RAW)', basis: 'ingredient' },
                    [{ code: 'compositeWithTrainedAlgorithmicMedia', label: 'Composite (AI + Camera)', basis: 'signed_action', reason: 'edit_action' }],
                );
                return document.getElementById('digitalSourceHint').textContent;
            });
            row('digital source: AI hint takes precedence over ingredient evidence in the subline',
                aiText.includes('signed edit history explicitly records generative AI') && !aiText.includes('ingredient chain'),
                aiText);
            const ingredientText = await page.evaluate(() => {
                updateDigitalSourceType(
                    { code: 'digitalCapture', label: 'Digital Camera (RAW)', basis: 'ingredient' },
                    [],
                );
                return document.getElementById('digitalSourceHint').textContent;
            });
            row('digital source: ingredient-chain subline remains when no AI hint exists',
                ingredientText.includes('signed ingredient chain'),
                ingredientText);
        } finally {
            await browser.close();
        }
    }

    // 8. signed manifest-only credentials say so proactively — the WhatsApp
    // failure mode is visible before distribution, not only after stripping.
    {
        const browser = await chromium.launch();
        try {
            const page = await browser.newPage();
            await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
            await page.locator('#fileInput').setInputFiles(join(ROOT, 'fixtures/signed-gps.jpg'));
            await page.waitForSelector('#ccStatusCard:not([data-state="empty"])', { timeout: 60000 });
            await page.waitForSelector('#credentialDurabilitySection:not([hidden])', { timeout: 10000 });
            const text = await page.locator('#credentialDurabilitySection').innerText();
            row('durability: manifest-only credentials are named before stripping happens',
                text.includes('Embedded metadata only') && text.includes('No durable watermark is declared'),
                text.slice(0, 140));
        } finally {
            await browser.close();
        }
    }
} finally {
    server.stop(true);
}

console.log(failures ? `\n${failures} recovery-ux failure(s)` : '\nrecovery-ux: all rows pass');
process.exit(failures ? 1 : 0);
