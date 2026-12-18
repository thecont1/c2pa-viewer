#!/usr/bin/env bun
// Trust canary: freezes the fixture-level trust verdicts that must not drift
// when trust lists are refreshed or verification settings change.
//
// Frozen from the pre-Phase-3 fixture corpus behavior, with the intentional
// Phase-3 ITL freeze warning added for DSCF9243.jpg (signed 2026-01-06).
// There is deliberately no fixture signed by an official-C2PA-Trust-List
// credential yet; c2pa_trust_list therefore has no positive canary case.
export const EXPECTED_TRUST_CANARY = {
    'A.jpg': { status: 'no_manifest', basis: null, warnings: [] },
    'C.jpg': { status: 'valid_untrusted', basis: 'none', warnings: [] },
    'C_with_CAWG_data.jpg': { status: 'valid_untrusted', basis: 'none', warnings: [] },
    'DSCF9243.jpg': { status: 'trusted', basis: 'interim_trust_list', warnings: ['creds.itl.post_freeze'] },
    'chain.jpg': { status: 'valid_untrusted', basis: 'none', warnings: [] },
    'cloud.jpg': { status: 'trusted', basis: 'interim_trust_list', warnings: [] },
    'gps.jpg': { status: 'no_manifest', basis: null, warnings: [] },
    'ingredient-related.jpg': { status: 'valid_untrusted', basis: 'none', warnings: [] },
    'modern-ai.jpg': { status: 'valid_untrusted', basis: 'none', warnings: [] },
    'signed-gps.jpg': { status: 'valid_untrusted', basis: 'none', warnings: [] },
    'softbinding.jpg': { status: 'valid_untrusted', basis: 'none', warnings: [] },
    'watermarked.jpg': { status: 'valid_untrusted', basis: 'none', warnings: [] },
    'watermarked-stripped.jpg': { status: 'no_manifest', basis: null, warnings: [] },
    'tampered.jpg': { status: 'invalid', basis: null, warnings: [] },
};

import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8895;
const BASE = `http://localhost:${PORT}`;
const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.png': 'image/png', '.wasm': 'application/wasm', '.pem': 'text/plain; charset=utf-8',
    '.cfg': 'text/plain; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
};

function startServer() {
    return Bun.serve({
        port: PORT,
        hostname: '127.0.0.1',
        fetch(req) {
            let path = decodeURIComponent(new URL(req.url).pathname);
            if (path.endsWith('/')) path += 'index.html';
            const file = normalize(join(ROOT, path));
            if (!file.startsWith(ROOT + '/') && file !== ROOT) return new Response('forbidden', { status: 403 });
            try {
                return new Response(readFileSync(file), { headers: { 'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream' } });
            } catch {
                return new Response('not found', { status: 404 });
            }
        },
    });
}

function statusFromTrustState(state) {
    if (state === 'Trusted') return 'trusted';
    if (state === 'Valid') return 'valid_untrusted';
    if (state === 'Invalid') return 'invalid';
    return 'no_manifest';
}

export function canaryRowFromTrust(trust) {
    return {
        status: statusFromTrustState(trust ? trust.state ?? null : null),
        basis: trust ? trust.basis ?? null : null,
        warnings: ((trust && trust.warnings) || []).map((w) => w && w.code).sort(),
    };
}

export function canaryDiffs(file, actual, expected = EXPECTED_TRUST_CANARY[file]) {
    const diffs = [];
    const sortedExpected = { ...expected, warnings: [...expected.warnings].sort() };
    for (const key of ['status', 'basis']) {
        if (actual[key] !== sortedExpected[key]) diffs.push(`${file}.${key}: expected ${sortedExpected[key]}, got ${actual[key]}`);
    }
    if (JSON.stringify(actual.warnings) !== JSON.stringify(sortedExpected.warnings)) {
        diffs.push(`${file}.warnings: expected ${JSON.stringify(sortedExpected.warnings)}, got ${JSON.stringify(actual.warnings)}`);
    }
    return diffs;
}

async function main() {
    const server = startServer();
    const browser = await chromium.launch();
    const failures = [];
    try {
        const page = await browser.newPage();
        page.setDefaultTimeout(120000);
        await page.goto(`${BASE}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => window.C2paApi && typeof window.C2paApi.c2paMetadata === 'function');
        for (const file of Object.keys(EXPECTED_TRUST_CANARY)) {
            const c2pa = await page.evaluate((uri) => window.C2paApi.c2paMetadata(uri), `${BASE}/fixtures/${file}`);
            const actual = canaryRowFromTrust(c2pa && c2pa.trust);
            const diffs = canaryDiffs(file, actual);
            if (diffs.length) failures.push(...diffs);
            else console.log(`ok       ${file} ${actual.status}/${actual.basis} warnings=${actual.warnings.join(',') || '-'}`);
        }
    } finally {
        await browser.close();
        server.stop(true);
    }
    if (failures.length) {
        for (const f of failures) console.error(`DIFF     ${f}`);
        process.exit(1);
    }
    console.log('trust canary: browser lane matches frozen fixture verdicts');
}

if (import.meta.main) await main();
