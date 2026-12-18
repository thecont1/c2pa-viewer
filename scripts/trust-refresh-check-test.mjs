#!/usr/bin/env bun
// trust-refresh-check-test.mjs — unit coverage for the workflow helper that
// validates trust refresh metadata and renders its review evidence.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';

import { buildRefreshReport, validateTrustMeta } from './check-trust-refresh.mjs';

let failures = 0;
function check(name, pass, detail = '') {
    console.log(`${pass ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!pass) failures++;
}

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function fakePem(count) {
    return Array.from({ length: count }, (_, i) => `-----BEGIN CERTIFICATE-----\nfake-${i}\n-----END CERTIFICATE-----\n`).join('');
}

function writeFakeTrust(dir) {
    const files = {
        'C2PA-TRUST-LIST.pem': fakePem(2),
        'C2PA-TSA-TRUST-LIST.pem': fakePem(1),
        'ITL-anchors.pem': fakePem(3),
        'store.cfg': 'test-config\n',
        'conforming-products-list.json': JSON.stringify([{ id: 1 }, { id: 2 }]),
        'softbinding-algorithm-list.json': JSON.stringify([{ alg: 'a' }, { alg: 'b' }, { alg: 'c' }]),
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);

    const cplSha = sha256(files['conforming-products-list.json']);
    const sbSha = sha256(files['softbinding-algorithm-list.json']);
    writeFileSync(join(dir, 'conforming-products.json'), JSON.stringify({ source_sha256: cplSha, products: { example: {} } }));
    writeFileSync(join(dir, 'softbinding-algorithms.json'), JSON.stringify({ source_sha256: sbSha, algorithms: { a: {}, b: {}, c: {} } }));

    const meta = {
        fetched_at: '2026-01-01T00:00:00.000Z',
        lists: {
            c2pa: {
                sha256: sha256(files['C2PA-TRUST-LIST.pem']),
                cert_count: 2,
                sequence_number: 8,
                issued_at: '2026-01-01T00:00:00Z',
                next_update: '2026-02-01T00:00:00Z',
                commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            },
            tsa: { sha256: sha256(files['C2PA-TSA-TRUST-LIST.pem']), cert_count: 1 },
            itl: { sha256: sha256(files['ITL-anchors.pem']), cert_count: 3 },
            config: { sha256: sha256(files['store.cfg']) },
            cpl: {
                sha256: cplSha,
                record_count: 2,
                conformant_generator_products: 1,
            },
            softbinding: {
                sha256: sbSha,
                algorithm_count: 3,
            },
        },
    };
    writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    return meta;
}

const dir = mkdtempSync(join(tmpdir(), 'trust-refresh-check-'));
try {
    const meta = writeFakeTrust(dir);

    const validErrors = validateTrustMeta(meta, dir);
    check('well-formed refreshed metadata validates against vendored bytes',
        validErrors.length === 0, validErrors.join('; '));

    writeFileSync(join(dir, 'unexpected.pem'), 'unexpected');
    const unexpectedErrors = validateTrustMeta(meta, dir);
    check('unexpected vendored trust file is rejected',
        unexpectedErrors.some((e) => e.includes('unexpected file unexpected.pem')),
        unexpectedErrors.join('; '));
    rmSync(join(dir, 'unexpected.pem'));

    const badHash = structuredClone(meta);
    badHash.lists.c2pa.sha256 = '0'.repeat(64);
    const badHashErrors = validateTrustMeta(badHash, dir);
    check('metadata/file sha256 mismatch is rejected',
        badHashErrors.some((e) => e.includes('c2pa: meta sha256')),
        badHashErrors.join('; '));

    const badCount = structuredClone(meta);
    badCount.lists.itl.cert_count = 2;
    const badCountErrors = validateTrustMeta(badCount, dir);
    check('metadata/PEM certificate-count mismatch is rejected',
        badCountErrors.some((e) => e.includes('itl: meta cert_count')),
        badCountErrors.join('; '));

    writeFileSync(join(dir, 'softbinding-algorithms.json'), JSON.stringify({ source_sha256: '0'.repeat(64), algorithms: {} }));
    const badDistilledErrors = validateTrustMeta(meta, dir);
    check('distilled lookup/source hash mismatch is rejected',
        badDistilledErrors.some((e) => e.includes('softbinding-algorithms.json source_sha256')),
        badDistilledErrors.join('; '));
    writeFileSync(join(dir, 'softbinding-algorithms.json'), JSON.stringify({ source_sha256: meta.lists.softbinding.sha256, algorithms: { a: {}, b: {}, c: {} } }));

    const before = structuredClone(meta);
    before.lists.c2pa.sha256 = '1'.repeat(64);
    before.lists.c2pa.cert_count = 1;
    before.lists.c2pa.sequence_number = 7;
    const report = buildRefreshReport(before, meta);
    check('report carries full before/after hashes',
        report.includes('1'.repeat(64)) && report.includes(meta.lists.c2pa.sha256));
    check('report carries explicit certificate-count delta',
        report.includes('1 → 2 (+1) certificates'), report.split('\n').find((line) => line.includes('c2pa —')) || '');
    check('report carries sequence transition',
        report.includes('`7` → `8`'));

    const workflow = parseYaml(readFileSync(new URL('../.github/workflows/trust-refresh.yml', import.meta.url), 'utf8'));
    const steps = workflow.jobs.refresh.steps.map((step) => step.name);
    const refreshAt = steps.indexOf('Refresh trust lists');
    const validateAt = steps.indexOf('Validate refreshed trust evidence');
    const commitAt = steps.indexOf('Commit refreshed trust lists');
    check('workflow validates refreshed evidence after refresh and before commit',
        refreshAt !== -1 && validateAt !== -1 && commitAt !== -1 && refreshAt < validateAt && validateAt < commitAt,
        `order=${refreshAt},${validateAt},${commitAt}`);
    const prStep = workflow.jobs.refresh.steps.find((step) => step.name === 'Open trust refresh PR');
    check('workflow PR body embeds the generated hash/count evidence',
        !!(prStep && prStep.run && prStep.run.includes('/tmp/trust-refresh-evidence.md')));
} finally {
    rmSync(dir, { recursive: true, force: true });
}

if (failures) {
    console.error(`trust-refresh-check: ${failures} failure(s)`);
    process.exit(1);
}
console.log('trust-refresh-check: all pass');
