// creds-integration.mjs — SPEC-2 item C cross-worker integration check.
//
// Boots creds-billing and c2pa-verify-api `wrangler dev --local` together so
// the api's BILLING service binding resolves through the local dev registry,
// seeds two creds accounts + keys directly in creds-billing's local D1,
// funds one wallet through a locally signed Stripe webhook (no test-only
// backdoors — the real /v1/webhooks/stripe route + signature verify), then
// asserts the metering contract:
//
//   1. POST /v1/verify with a funded creds_live_ key -> 200, and the wallet
//      spend is exactly 400 micros (verify_sync), drawn free-first.
//   2. POST /v1/verify with an unfunded creds_live_ key whose free allowance
//      cannot cover the estimate -> 402 insufficient_credits.
//   3. POST /v1/verify with a well-formed but unknown creds_live_ key -> 401.
//   4. Create a linked c2pa_pub_ site key, verify a URL through the embed lane,
//      and assert the wallet receipt is verify_embed; disallowed origins and
//      byte uploads must neither verify nor commit a spend.
//
// FREE_MONTHLY_MICROS is pinned to 300 for the creds-billing dev instance so
// the free-first split is observable (300 free + 100 paid = 400 charged) and
// an unfunded account cannot cover a 400-micro estimate. Everything runs
// against local Miniflare state; nothing touches the network beyond the two
// loopback dev servers.

import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const API_DIR = join(ROOT, 'api');
const BILLING_DIR = process.env.CREDS_BILLING_DIR || '/Users/home/DEV/websites/creds-billing';
const FIXTURES = join(ROOT, 'fixtures');
const LOG_DIR = join(ROOT, '.logs');

const BILLING_WRANGLER = join(BILLING_DIR, 'node_modules/.bin/wrangler');
const API_WRANGLER = join(ROOT, 'node_modules/.bin/wrangler');

const PORT_BILLING = 8921;
const PORT_API = 8922;
const PORT_UPSTREAM = 8923;
const BASE_BILLING = `http://localhost:${PORT_BILLING}`;
const BASE_API = `http://localhost:${PORT_API}`;
const BASE_UPSTREAM = `http://127.0.0.1:${PORT_UPSTREAM}`;

const FREE_MONTHLY_MICROS = 300; // < 400 so unfunded accounts 402 immediately

let failures = 0;
const rows = [];
const logLines = [];
function row(name, pass, detail = '') {
    rows.push({ name, pass, detail });
    const line = `${pass ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`;
    console.log(line);
    logLines.push(line);
    if (!pass) failures++;
}
function info(line) {
    console.log(line);
    logLines.push(line);
}

// ------------------------------------------------------------- utilities --

const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
function credsKey() {
    const buf = new Uint8Array(64);
    crypto.getRandomValues(buf);
    let secret = '';
    for (const b of buf) {
        if (b >= 248) continue;
        secret += BASE62[b % 62];
        if (secret.length === 32) break;
    }
    while (secret.length < 32) secret += BASE62[crypto.getRandomValues(new Uint8Array(1))[0] % 62];
    return `creds_live_${secret}`;
}

async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function billingD1(args) {
    const res = spawnSync(BILLING_WRANGLER, ['d1', 'execute', 'creds-billing', '--local', ...args], {
        cwd: BILLING_DIR, encoding: 'utf8',
    });
    if (res.status !== 0) throw new Error(`creds-billing d1 execute failed: ${res.stdout}\n${res.stderr}`);
    return res.stdout;
}

function devVars() {
    const file = join(BILLING_DIR, '.dev.vars');
    const out = {};
    if (!existsSync(file)) return out;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
        if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
    return out;
}

async function portFree(port) {
    try {
        await fetch(`http://localhost:${port}/health`, { signal: AbortSignal.timeout(600) });
        return false;
    } catch { return true; }
}

function startWrangler(wranglerBin, cwd, port, extraArgs, configPath) {
    const args = ['dev', '--local'];
    if (configPath) args.push('-c', configPath);
    args.push('--port', String(port), ...extraArgs);
    const child = spawn(wranglerBin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    child.log = '';
    child.stdout.on('data', (d) => { child.log += d; });
    child.stderr.on('data', (d) => { child.log += d; });
    return child;
}

async function waitHealth(child, base, timeoutMs = 120000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        if (child.exitCode !== null) throw new Error(`wrangler exited early (code ${child.exitCode})\n${child.log.slice(-2000)}`);
        try {
            const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
            if (r.ok) return;
        } catch { }
        await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`wrangler dev did not become healthy in time\n${child.log.slice(-2000)}`);
}

function stopChild(child) {
    return new Promise((res) => {
        if (!child || child.exitCode !== null || child.killed) return res();
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { } res(); }, 8000);
        child.once('exit', () => { clearTimeout(t); res(); });
        try { child.kill('SIGTERM'); } catch { res(); }
    });
}

async function req(method, url, { key, body, raw, form, headers = {} } = {}) {
    const h = { ...headers };
    if (key) h.authorization = `Bearer ${key}`;
    let payload;
    if (raw !== undefined) {
        payload = raw;
    } else if (form !== undefined) {
        payload = form;
    } else if (body !== undefined) {
        h['content-type'] = 'application/json';
        payload = JSON.stringify(body);
    }
    const resp = await fetch(url, { method, headers: h, body: payload });
    let json = null;
    try { json = await resp.json(); } catch { }
    return { status: resp.status, json, headers: resp.headers };
}

// Stripe webhook signature: t=<unix>,v1=<hex hmac-sha256(secret, `${t}.${body}`)>
function stripeSignature(secret, rawBody, timestampSec) {
    const t = timestampSec || Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
    return `t=${t},v1=${v1}`;
}

// ------------------------------------------------------------- seeding ----

async function seedAccount(tag) {
    const accountId = `acct_integration_${tag}_${randomUUID().slice(0, 8)}`;
    const keyId = `key_integration_${tag}_${randomUUID().slice(0, 8)}`;
    const plaintext = credsKey();
    const keyHash = await sha256Hex(plaintext);
    const displayPrefix = `creds_live_${plaintext.slice('creds_live_'.length, 'creds_live_'.length + 8)}`;
    const now = new Date().toISOString();
    billingD1(['--command',
        `INSERT INTO accounts (id, email, status, billing_mode, created_at) VALUES ('${accountId}', 'integration-${tag}@example.com', 'active', 'prepaid', '${now}');` +
        `INSERT INTO api_keys (id, account_id, key_hash, display_prefix, name, created_at) VALUES ('${keyId}', '${accountId}', '${keyHash}', '${displayPrefix}', 'creds-integration', '${now}');`,
    ]);
    return { accountId, keyId, plaintext, displayPrefix };
}

// --------------------------------------------------------------- main ----

async function main() {
    if (!existsSync(BILLING_WRANGLER)) throw new Error(`creds-billing wrangler not found at ${BILLING_WRANGLER}`);
    if (!existsSync(API_WRANGLER)) throw new Error(`c2pa-viewer wrangler not found at ${API_WRANGLER}`);
    const vars = devVars();
    if (!vars.STRIPE_WEBHOOK_SECRET) {
        throw new Error('STRIPE_WEBHOOK_SECRET missing from creds-billing/.dev.vars — cannot sign the funding webhook');
    }

    for (const port of [PORT_BILLING, PORT_API, PORT_UPSTREAM]) {
        if (!(await portFree(port))) throw new Error(`port ${port} already in use`);
    }

    info('== creds-billing local D1: migrate + seed ==');
    billingD1(['--file', 'migrations/0001_init.sql']);
    const { applyLocalMigrations } = await import('./migrate-local.mjs');
    applyLocalMigrations(API_DIR);
    const funded = await seedAccount('funded');
    const broke = await seedAccount('broke');
    const image = readFileSync(join(FIXTURES, 'C.jpg'));
    info(`seeded funded account ${funded.accountId} key ${funded.displayPrefix}…`);
    info(`seeded unfunded account ${broke.accountId} key ${broke.displayPrefix}…`);

    info('== boot creds-billing wrangler dev --local ==');
    const childBilling = startWrangler(BILLING_WRANGLER, BILLING_DIR, PORT_BILLING,
        ['--var', `FREE_MONTHLY_MICROS:${FREE_MONTHLY_MICROS}`]);
    let childApi = null;
    let fixtureServer = null;
    try {
        await waitHealth(childBilling, BASE_BILLING);
        info('creds-billing healthy');

        info('== boot c2pa-verify-api wrangler dev --local (containerless config) ==');
        const { writeContainerlessWranglerConfig } = await import('./containerless-config.mjs');
        const genConfig = await writeContainerlessWranglerConfig(API_DIR);
        childApi = startWrangler(API_WRANGLER, API_DIR, PORT_API,
            ['--var', 'ALLOW_LOCAL_UPSTREAM:1'], genConfig);
        await waitHealth(childApi, BASE_API);
        info('c2pa-verify-api healthy');

        fixtureServer = Bun.serve({
            port: PORT_UPSTREAM,
            hostname: '127.0.0.1',
            fetch(request) {
                if (new URL(request.url).pathname !== '/C.jpg') return new Response('not found', { status: 404 });
                return new Response(image, { headers: { 'content-type': 'image/jpeg' } });
            },
        });

        // Give the dev-registry binding a moment to connect, then fund the
        // first account through the real signed webhook route.
        info('== fund funded account via locally signed Stripe webhook ==');
        const sessionId = `cs_test_integration_${randomUUID().slice(0, 8)}`;
        const event = {
            id: `evt_integration_${randomUUID().slice(0, 8)}`,
            object: 'event',
            type: 'checkout.session.completed',
            created: Math.floor(Date.now() / 1000),
            data: {
                object: {
                    id: sessionId,
                    object: 'checkout.session',
                    payment_status: 'paid',
                    currency: 'usd',
                    amount_total: 500, // starter pack = $5 -> 5,000,000 micros
                    customer: `cus_integration_${randomUUID().slice(0, 8)}`,
                    customer_details: { email: 'integration-funded@example.com' },
                    payment_intent: `pi_integration_${randomUUID().slice(0, 8)}`,
                    metadata: {
                        pack_id: 'starter',
                        account_id: funded.accountId,
                        flow: 'account',
                    },
                },
            },
        };
        const rawBody = JSON.stringify(event);
        const fund = await req('POST', `${BASE_BILLING}/v1/webhooks/stripe`, {
            raw: rawBody,
            headers: {
                'content-type': 'application/json',
                'Stripe-Signature': stripeSignature(vars.STRIPE_WEBHOOK_SECRET, rawBody),
            },
        });
        row('stripe webhook funds wallet', fund.status === 200 && fund.json && fund.json.handled === true,
            `status=${fund.status} ${JSON.stringify(fund.json).slice(0, 200)}`);

        const verifyBody = { data: image.toString('base64'), mime: 'image/jpeg' };

        info('== 1. funded creds key: POST /v1/verify ==');
        const okVerify = await req('POST', `${BASE_API}/v1/verify`, { key: funded.plaintext, body: verifyBody });
        row('funded creds_live_ key verifies → 200', okVerify.status === 200,
            `status=${okVerify.status} ${okVerify.json && okVerify.json.code ? `code=${okVerify.json.code}` : `status_field=${okVerify.json && okVerify.json.status}`}`);

        info('== wallet spend assertion (expect exactly 400 micros, free-first) ==');
        const usage = await req('GET', `${BASE_BILLING}/v1/usage`, { key: funded.plaintext });
        const spends = (usage.json && usage.json.spends) || [];
        const c2paSpends = spends.filter((s) => s.service === 'c2pa');
        const spend = c2paSpends.find((s) => s.op === 'verify_sync');
        row('usage endpoint reachable', usage.status === 200, `status=${usage.status}`);
        row('exactly one c2pa verify_sync spend of 400 micros',
            c2paSpends.length === 1 && spend && spend.amountMicros === 400,
            JSON.stringify(c2paSpends).slice(0, 300));
        row('charged free-first (300 free + 100 paid)',
            !!spend && spend.fromFreeMicros === FREE_MONTHLY_MICROS && spend.fromPaidMicros === 400 - FREE_MONTHLY_MICROS,
            spend ? `fromFree=${spend.fromFreeMicros} fromPaid=${spend.fromPaidMicros}` : 'no spend row');

        info('== 1b. publishable site key: URL-only verify_embed path ==');
        const createSiteKey = await req('POST', `${BASE_API}/v1/site-keys`, {
            key: funded.plaintext,
            body: {},
        });
        const publishableKey = createSiteKey.json && createSiteKey.json.key;
        row('site-key creation returns one c2pa_pub_ key',
            createSiteKey.status === 201 && typeof publishableKey === 'string'
            && /^c2pa_pub_[A-Za-z0-9]{32}$/.test(publishableKey),
            `status=${createSiteKey.status} key_returned=${typeof publishableKey === 'string'}`);

        const allowedOrigin = 'https://embed.integration.example';
        const sourceUrl = `${BASE_UPSTREAM}/C.jpg`;
        const updateSiteKey = await req('POST', `${BASE_API}/v1/site-keys/update`, {
            key: funded.plaintext,
            body: { origins: [allowedOrigin], monthly_cap: 10_000 },
        });
        const updatedSiteKey = updateSiteKey.json && updateSiteKey.json.site_key;
        row('site-key update applies exact origin and monthly cap',
            updateSiteKey.status === 200 && updatedSiteKey
            && updatedSiteKey.origins.includes(allowedOrigin) && updatedSiteKey.monthly_cap === 10_000,
            `status=${updateSiteKey.status} monthly_cap=${updatedSiteKey && updatedSiteKey.monthly_cap}`);

        let embedResult = null;
        if (publishableKey) {
            embedResult = await req('POST', `${BASE_API}/v1/verify`, {
                key: publishableKey,
                body: { url: sourceUrl },
                headers: { origin: allowedOrigin },
            });
        }
        row('publishable key verifies allowed URL and reflects ACAO',
            !!embedResult && embedResult.status === 200 && embedResult.json
            && embedResult.json.status === 'valid_untrusted'
            && embedResult.headers.get('access-control-allow-origin') === allowedOrigin,
            `status=${embedResult && embedResult.status} verdict=${embedResult && embedResult.json && embedResult.json.status}`);

        const siteMetadata = await req('GET', `${BASE_API}/v1/site-keys`, { key: funded.plaintext });
        const siteRow = siteMetadata.json && siteMetadata.json.site_key;
        row('site-key metadata reports one consumed embed verification without plaintext',
            siteMetadata.status === 200 && siteRow && siteRow.usage
            && siteRow.usage.verify_count === 1 && !Object.hasOwn(siteMetadata.json, 'key'),
            `status=${siteMetadata.status} usage=${siteRow && siteRow.usage && siteRow.usage.verify_count}`);

        const embedUsage = await req('GET', `${BASE_BILLING}/v1/usage`, { key: funded.plaintext });
        const embedSpends = ((embedUsage.json && embedUsage.json.spends) || [])
            .filter((s) => s.service === 'c2pa' && s.op === 'verify_embed');
        row('wallet receipt records exactly one 400-micro verify_embed spend',
            embedUsage.status === 200 && embedSpends.length === 1 && embedSpends[0].amountMicros === 400,
            JSON.stringify(embedSpends).slice(0, 250));

        if (publishableKey) {
            const badOrigin = await req('POST', `${BASE_API}/v1/verify`, {
                key: publishableKey,
                body: { url: sourceUrl },
                headers: { origin: 'https://not-allowed.integration.example' },
            });
            row('disallowed publishable origin is rejected before verification',
                badOrigin.status === 403 && badOrigin.json && badOrigin.json.code === 'forbidden',
                `status=${badOrigin.status} code=${badOrigin.json && badOrigin.json.code}`);

            const dataUpload = await req('POST', `${BASE_API}/v1/verify`, {
                key: publishableKey,
                body: verifyBody,
                headers: { origin: allowedOrigin },
            });
            row('publishable key rejects JSON byte upload',
                dataUpload.status === 403 && dataUpload.json && dataUpload.json.code === 'forbidden',
                `status=${dataUpload.status} code=${dataUpload.json && dataUpload.json.code}`);

            const form = new FormData();
            form.append('file', new Blob([image], { type: 'image/jpeg' }), 'C.jpg');
            const multipartUpload = await req('POST', `${BASE_API}/v1/verify`, {
                key: publishableKey,
                form,
                headers: { origin: allowedOrigin },
            });
            row('publishable key rejects multipart byte upload',
                multipartUpload.status === 403 && multipartUpload.json && multipartUpload.json.code === 'forbidden',
                `status=${multipartUpload.status} code=${multipartUpload.json && multipartUpload.json.code}`);

            const afterRejectedInputs = await req('GET', `${BASE_API}/v1/site-keys`, { key: funded.plaintext });
            const afterRejectedRow = afterRejectedInputs.json && afterRejectedInputs.json.site_key;
            const afterRejectedUsage = await req('GET', `${BASE_BILLING}/v1/usage`, { key: funded.plaintext });
            const afterRejectedEmbedSpends = ((afterRejectedUsage.json && afterRejectedUsage.json.spends) || [])
                .filter((s) => s.service === 'c2pa' && s.op === 'verify_embed');
            row('rejected origin and uploads consume no quota or wallet spend',
                afterRejectedRow && afterRejectedRow.usage && afterRejectedRow.usage.verify_count === 1
                && afterRejectedEmbedSpends.length === 1,
                `quota=${afterRejectedRow && afterRejectedRow.usage && afterRejectedRow.usage.verify_count} embed_spends=${afterRejectedEmbedSpends.length}`);
        }

        info('== 2. unfunded creds key: POST /v1/verify → 402 ==');
        const brokeVerify = await req('POST', `${BASE_API}/v1/verify`, { key: broke.plaintext, body: verifyBody });
        row('unfunded creds_live_ key → 402 insufficient_credits',
            brokeVerify.status === 402 && brokeVerify.json && brokeVerify.json.code === 'insufficient_credits',
            `status=${brokeVerify.status} body=${JSON.stringify(brokeVerify.json).slice(0, 250)}`);
        row('402 carries available_micros',
            brokeVerify.json && typeof brokeVerify.json.available_micros === 'number',
            `available_micros=${brokeVerify.json && brokeVerify.json.available_micros}`);

        const brokeUsage = await req('GET', `${BASE_BILLING}/v1/usage`, { key: broke.plaintext });
        const brokeSpends = ((brokeUsage.json && brokeUsage.json.spends) || []).filter((s) => s.service === 'c2pa');
        row('failed authorize charged nothing', brokeSpends.length === 0,
            `spends=${JSON.stringify(brokeSpends).slice(0, 200)}`);

        info('== 3. bogus creds_live_ key: POST /v1/verify → 401 ==');
        const bogusVerify = await req('POST', `${BASE_API}/v1/verify`, { key: credsKey(), body: verifyBody });
        row('unknown creds_live_ key → 401 unauthorized',
            bogusVerify.status === 401 && bogusVerify.json && bogusVerify.json.code === 'unauthorized',
            `status=${bogusVerify.status} body=${JSON.stringify(bogusVerify.json).slice(0, 250)}`);
    } finally {
        info('== teardown ==');
        if (fixtureServer) fixtureServer.stop(true);
        await stopChild(childApi);
        await stopChild(childBilling);
        if (childApi && childApi.log) {
            logLines.push('--- c2pa api wrangler tail ---');
            logLines.push(childApi.log.split('\n').slice(-15).join('\n'));
        }
        if (childBilling && childBilling.log) {
            logLines.push('--- creds-billing wrangler tail ---');
            logLines.push(childBilling.log.split('\n').slice(-15).join('\n'));
        }
    }

    mkdirSync(LOG_DIR, { recursive: true });
    const logPath = join(LOG_DIR, 'creds-integration.log');
    writeFileSync(logPath, `${logLines.join('\n')}\n\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURES`}\n`);
    console.log(`\nlog written to ${logPath}`);
    console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('creds-integration failed:', e);
    logLines.push(`FATAL ${e.stack || e}`);
    try {
        mkdirSync(LOG_DIR, { recursive: true });
        writeFileSync(join(LOG_DIR, 'creds-integration.log'), logLines.join('\n') + '\n');
    } catch { }
    process.exit(1);
});
