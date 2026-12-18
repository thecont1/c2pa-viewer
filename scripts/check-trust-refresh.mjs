#!/usr/bin/env bun
// check-trust-refresh.mjs — validate refreshed trust metadata against the
// vendored bytes and render the hash/count evidence a trust-refresh PR must
// carry for human review.
//
// The cryptographic control here is deliberately narrow and explicit: every
// sha256 in trust/meta.json must be the sha256 of the file it names, every
// PEM cert_count must be the certificate count in that file, and the compact
// CPL/soft-binding lookups must be derived from the vendored upstream bytes.
// The workflow fails before opening a PR if any of those assertions break.
//
// Usage:
//   bun scripts/check-trust-refresh.mjs \
//     --before /tmp/trust-meta-before.json \
//     --after trust/meta.json \
//     --trust-dir trust \
//     --markdown /tmp/trust-refresh-evidence.md

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cplProducts, sbAlgorithms } from './trust-distill.mjs';

export const TRUST_LIST_SPECS = [
    {
        key: 'c2pa',
        label: 'C2PA trust list',
        file: 'C2PA-TRUST-LIST.pem',
        countKey: 'cert_count',
        countLabel: 'certificates',
        countKind: 'pem',
    },
    {
        key: 'tsa',
        label: 'C2PA TSA trust list',
        file: 'C2PA-TSA-TRUST-LIST.pem',
        countKey: 'cert_count',
        countLabel: 'certificates',
        countKind: 'pem',
    },
    {
        key: 'itl',
        label: 'Interim trust list',
        file: 'ITL-anchors.pem',
        countKey: 'cert_count',
        countLabel: 'certificates',
        countKind: 'pem',
    },
    {
        key: 'config',
        label: 'trust store config',
        file: 'store.cfg',
    },
    {
        key: 'cpl',
        label: 'conforming products list',
        file: 'conforming-products-list.json',
        countKey: 'record_count',
        countLabel: 'records',
        countKind: 'json-array',
        distilledFile: 'conforming-products.json',
        distilledProductCountKey: 'conformant_generator_products',
        distilledKind: 'cpl',
    },
    {
        key: 'softbinding',
        label: 'soft-binding algorithm list',
        file: 'softbinding-algorithm-list.json',
        countKey: 'algorithm_count',
        countLabel: 'algorithms',
        countKind: 'json-array',
        distilledFile: 'softbinding-algorithms.json',
        distilledKind: 'softbinding',
    },
];

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const certCount = (text) => (text.match(/-----BEGIN CERTIFICATE-----/g) || []).length;

function readJson(path) {
    return JSON.parse(readFileSync(path, 'utf8'));
}

function isHexSha256(value) {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

// Validate the after-refresh metadata against the files that will actually be
// committed. Returns an array of human-readable errors; empty means valid.
export function validateTrustMeta(meta, trustDir) {
    const errors = [];
    if (!meta || typeof meta !== 'object' || !meta.lists || typeof meta.lists !== 'object') {
        return ['trust metadata is missing the lists object'];
    }

    const expectedFiles = new Set(['meta.json']);
    for (const spec of TRUST_LIST_SPECS) {
        expectedFiles.add(spec.file);
        if (spec.distilledFile) expectedFiles.add(spec.distilledFile);
    }
    try {
        for (const name of readdirSync(trustDir)) {
            if (!expectedFiles.has(name)) errors.push(`trust directory contains unexpected file ${name}`);
        }
    } catch (e) {
        errors.push(`cannot read trust directory: ${e && e.message ? e.message : e}`);
        return errors;
    }

    for (const spec of TRUST_LIST_SPECS) {
        const entry = meta.lists[spec.key];
        if (!entry || typeof entry !== 'object') {
            errors.push(`${spec.key}: missing lists.${spec.key} metadata`);
            continue;
        }
        if (!isHexSha256(entry.sha256)) {
            errors.push(`${spec.key}: sha256 is missing or not lowercase hex`);
        }

        let bytes;
        const filePath = join(trustDir, spec.file);
        try {
            bytes = readFileSync(filePath);
        } catch (e) {
            errors.push(`${spec.key}: cannot read ${spec.file}: ${e && e.message ? e.message : e}`);
            continue;
        }

        const actualSha256 = sha256(bytes);
        if (entry.sha256 !== actualSha256) {
            errors.push(`${spec.key}: meta sha256 ${entry.sha256 || '(missing)'} does not match ${spec.file} sha256 ${actualSha256}`);
        }

        if (spec.countKind === 'pem') {
            const actualCount = certCount(bytes.toString('utf8'));
            if (entry[spec.countKey] !== actualCount) {
                errors.push(`${spec.key}: meta ${spec.countKey} ${entry[spec.countKey]} does not match PEM certificate count ${actualCount}`);
            }
        } else if (spec.countKind === 'json-array') {
            try {
                const records = JSON.parse(bytes.toString('utf8'));
                const actualCount = Array.isArray(records) ? records.length : null;
                if (actualCount === null) {
                    errors.push(`${spec.key}: ${spec.file} is not a JSON array`);
                } else if (entry[spec.countKey] !== actualCount) {
                    errors.push(`${spec.key}: meta ${spec.countKey} ${entry[spec.countKey]} does not match JSON record count ${actualCount}`);
                }
            } catch (e) {
                errors.push(`${spec.key}: cannot parse ${spec.file}: ${e && e.message ? e.message : e}`);
            }
        }

        if (spec.distilledFile) {
            try {
                const distilled = readJson(join(trustDir, spec.distilledFile));
                if (distilled.source_sha256 !== actualSha256) {
                    errors.push(`${spec.key}: ${spec.distilledFile} source_sha256 ${distilled.source_sha256 || '(missing)'} does not match upstream sha256 ${actualSha256}`);
                }
                if (spec.distilledProductCountKey) {
                    const productCount = distilled.products && typeof distilled.products === 'object'
                        ? Object.keys(distilled.products).length
                        : null;
                    if (productCount === null || entry[spec.distilledProductCountKey] !== productCount) {
                        errors.push(`${spec.key}: meta ${spec.distilledProductCountKey} ${entry[spec.distilledProductCountKey]} does not match distilled product count ${productCount}`);
                    }
                }
                // Hash and count agreement is not enough: the distilled lookup
                // is what verifiers actually read, so its projected content
                // must be what the vendored source produces. Rebuild the
                // projection with the shared transform and compare — an
                // altered value with an intact hash and count is tampering or
                // corruption, not a refresh.
                if (spec.distilledKind && distilled.source_sha256 === actualSha256) {
                    const records = JSON.parse(bytes.toString('utf8'));
                    const rebuilt = spec.distilledKind === 'cpl' ? cplProducts(records) : sbAlgorithms(records);
                    const committed = spec.distilledKind === 'cpl' ? distilled.products : distilled.algorithms;
                    if (!deepEqualCanonical(rebuilt, committed)) {
                        errors.push(`${spec.key}: ${spec.distilledFile} content does not match the projection of its vendored source — the lookup is not an honest distillation`);
                    }
                }
            } catch (e) {
                errors.push(`${spec.key}: cannot validate ${spec.distilledFile}: ${e && e.message ? e.message : e}`);
            }
        }
    }

    return errors;
}

// Order-insensitive deep equality for the distilled lookups: objects compare
// by key set and per-key values, arrays in order. JSON values only — the
// distilled files are JSON by construction.
function deepEqualCanonical(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
        return a.every((v, i) => deepEqualCanonical(v, b[i]));
    }
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqualCanonical(a[k], b[k]));
}

function display(value) {
    if (value === null || value === undefined || value === '') return '—';
    // One-line values only: this markdown is generated from upstream-controlled
    // metadata and must not be able to reshape the PR body structure. Pipe is
    // replaced with a visually similar Unicode character because even pipe
    // inside a code span can disturb GitHub table parsing.
    return String(value).replace(/\s+/g, ' ').replaceAll('|', '∣');
}

function inlineCode(value) {
    const s = display(value);
    let longestRun = 0;
    for (const match of s.matchAll(/`+/g)) longestRun = Math.max(longestRun, match[0].length);
    const ticks = '`'.repeat(longestRun + 1);
    const needsPadding = s.startsWith('`') || s.endsWith('`') || s.startsWith(' ') || s.endsWith(' ');
    return needsPadding ? `${ticks} ${s} ${ticks}` : `${ticks}${s}${ticks}`;
}

function isBlank(value) {
    return value === null || value === undefined || value === '';
}

function transition(before, after) {
    if (isBlank(before) && isBlank(after)) return '—';
    if (before === after) return `${inlineCode(after)} (unchanged)`;
    return `${inlineCode(before)} → ${inlineCode(after)}`;
}

function countTransition(before, after) {
    const numeric = typeof before === 'number' && typeof after === 'number';
    if (!numeric) return transition(before, after);
    const delta = after - before;
    if (delta === 0) return `${after} (unchanged)`;
    return `${before} → ${after} (${delta > 0 ? '+' : ''}${delta})`;
}

function hashCell(before, after) {
    if (isBlank(before) && isBlank(after)) return '—';
    if (before === after) return `${inlineCode(after)}<br>unchanged`;
    return `${inlineCode(before)}<br>→ ${inlineCode(after)}`;
}

function shortCommit(value) {
    return typeof value === 'string' && value ? value.slice(0, 12) : value;
}

// Markdown evidence for the trust-refresh PR. Full hashes are intentional:
// they are the review anchor a maintainer can compare independently against
// the upstream source before merging machine-proposed trust material.
export function buildRefreshReport(beforeMeta, afterMeta) {
    const beforeLists = beforeMeta && beforeMeta.lists ? beforeMeta.lists : {};
    const afterLists = afterMeta && afterMeta.lists ? afterMeta.lists : {};
    const lines = [];

    lines.push('## Cryptographic refresh evidence');
    lines.push('');
    lines.push('`bun scripts/check-trust-refresh.mjs` recomputed every hash and count below from the files committed on this branch; the refresh workflow fails before opening this PR if metadata and bytes disagree. Full hashes are shown so reviewers can independently compare them with the upstream sources.');
    lines.push('');
    lines.push('| list | sha256 before → after | count before → after (Δ) |');
    lines.push('|---|---|---|');
    for (const spec of TRUST_LIST_SPECS) {
        const before = beforeLists[spec.key] || {};
        const after = afterLists[spec.key] || {};
        const count = spec.countKey
            ? `${countTransition(before[spec.countKey], after[spec.countKey])} ${spec.countLabel}`
            : '—';
        lines.push(`| ${spec.key} — ${spec.label} | ${hashCell(before.sha256, after.sha256)} | ${count} |`);
    }

    lines.push('');
    lines.push('### Sequence and upstream provenance');
    lines.push('');
    lines.push('| list | sequence | issued_at | next_update | upstream commit |');
    lines.push('|---|---|---|---|---|');
    for (const spec of TRUST_LIST_SPECS) {
        const before = beforeLists[spec.key] || {};
        const after = afterLists[spec.key] || {};
        lines.push(`| ${spec.key} | ${transition(before.sequence_number, after.sequence_number)} | ${transition(before.issued_at, after.issued_at)} | ${transition(before.next_update, after.next_update)} | ${transition(shortCommit(before.commit), shortCommit(after.commit))} |`);
    }
    lines.push('');
    return `${lines.join('\n')}\n`;
}

function cli() {
    const { values } = parseArgs({
        options: {
            before: { type: 'string' },
            after: { type: 'string' },
            'trust-dir': { type: 'string' },
            markdown: { type: 'string' },
        },
    });
    for (const required of ['before', 'after', 'trust-dir', 'markdown']) {
        if (!values[required]) throw new Error(`missing required --${required}`);
    }

    const before = readJson(values.before);
    const after = readJson(values.after);
    const errors = validateTrustMeta(after, values['trust-dir']);
    if (errors.length) {
        for (const error of errors) console.error(`trust refresh validation: ${error}`);
        process.exit(1);
    }

    writeFileSync(values.markdown, buildRefreshReport(before, after));
    console.log(`trust refresh metadata validated; evidence written to ${values.markdown}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        cli();
    } catch (e) {
        console.error(e && e.message ? e.message : e);
        process.exit(1);
    }
}
