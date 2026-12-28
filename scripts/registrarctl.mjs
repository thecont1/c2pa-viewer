#!/usr/bin/env bun
// registrarctl — enrol the signing certificates whose manifest stores
// POST /v1/manifests accepts (docs/REGISTRATION-PLAN.md, decision D1).
//
//   bun scripts/registrarctl.mjs enrol --id manorama --name "Manorama" \
//        --cert path/to/cert.pem --scope issuer|leaf \
//        [--max-bytes 32768] [--daily 5000] [--notes "…"] [--remote]
//   bun scripts/registrarctl.mjs list [--remote]
//   bun scripts/registrarctl.mjs suspend --id manorama [--remote]
//   bun scripts/registrarctl.mjs resume  --id manorama [--remote]
//
// Scope decides what the certificate enrols:
//   issuer  the certificate is an issuing CA; every leaf it issued may
//           register. Use when a generator signs with per-device or
//           short-lived leaves under its own CA.
//   leaf    the certificate is one end-entity certificate; only stores
//           signed by exactly that certificate may register.
//
// Enrolment is separate from the C2PA trust lists on purpose: being trusted
// by the ecosystem does not make a signer a registrar here, and a registrar
// here need not be on any list. The file may hold a chain; the FIRST
// certificate in it is the one enrolled.
//
// Commands run against the local dev database by default; --remote writes to
// production D1. Rows are data, not schema — the tables themselves come only
// from api/migrations (AGENTS.md). Registration stays closed until
// REGISTRATION_ENABLED is "true" in api/wrangler.jsonc, whatever is enrolled.
//
// Suspending a registrar stops new registrations at once. Stores it already
// registered stay: they were admitted under a valid enrolment, and removal
// is the maker's decision (withdrawal), not a side effect of key hygiene.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { X509Certificate, createHash } from 'node:crypto';
import { MAX_ACTIVE_REGISTRARS } from '../api/src/registration.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API_DIR = join(ROOT, 'api');
const DB_NAME = 'c2pa-verify-api';
const PROFILES = ['share-minimal-v1'];

function parseArgs(argv) {
    const args = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) { args._.push(a); continue; }
        const key = a.slice(2);
        if (key === 'remote' || key === 'local') args[key] = true;
        else args[key] = argv[++i];
    }
    return args;
}

function die(msg) {
    console.error(`error: ${msg}`);
    process.exit(1);
}

const q = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replaceAll("'", "''")}'`);

// Runs one statement and returns its rows. --command, not --file: with
// --remote, wrangler answers a file with execution statistics instead of the
// rows, which would make every RETURNING check below pass vacuously.
function d1(sql, { remote = false } = {}) {
    const args = ['wrangler', 'd1', 'execute', DB_NAME, remote ? '--remote' : '--local', '--json', '--command', sql];
    const res = spawnSync('bunx', args, { cwd: API_DIR, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error(`wrangler d1 execute failed (exit ${res.status}):\n${res.stdout || ''}${res.stderr || ''}`);
    const out = JSON.parse(res.stdout);
    return (out[0] && out[0].results) || [];
}

// Admission reads at most MAX_ACTIVE_REGISTRARS active rows, oldest first, so
// one more would be enrolled and never consulted. The limit is part of the
// write itself: no row comes back when it would be exceeded.
const HAS_ROOM = `(SELECT COUNT(*) FROM sb_registrars WHERE status = 'active') < ${MAX_ACTIVE_REGISTRARS}`;
const LIMIT_MESSAGE = `${MAX_ACTIVE_REGISTRARS} registrars are already active, the most admission consults; suspend one first`;

export function enrolSql(r) {
    return `INSERT INTO sb_registrars (id, name, scope, cert_pem, cert_sha256, profile, max_store_bytes, daily_cap, status, created_at, notes)
        SELECT ${q(r.id)}, ${q(r.name)}, ${q(r.scope)}, ${q(r.pem)}, ${q(r.sha)}, ${q(r.profile)}, ${r.maxBytes}, ${r.daily}, 'active', ${q(r.createdAt)}, ${q(r.notes)}
         WHERE ${HAS_ROOM} RETURNING id;`;
}

export function setStatusSql(id, status) {
    // Resuming a registrar that is already active stays a no-op at the limit.
    const guard = status === 'active' ? ` AND (status = 'active' OR ${HAS_ROOM})` : '';
    return `UPDATE sb_registrars SET status = ${q(status)} WHERE id = ${q(id)}${guard} RETURNING id;`;
}

function positiveInt(raw, name, fallback) {
    if (raw === undefined) return fallback;
    if (!/^\d+$/.test(String(raw)) || Number(raw) < 1) die(`--${name} must be a positive integer`);
    return Number(raw);
}

function enrol(args) {
    const id = args.id;
    if (!id || !/^[a-z0-9][a-z0-9-]{1,47}$/.test(id)) die('--id is required: lowercase letters, digits and hyphens, 2–48 characters');
    if (!args.name) die('--name is required');
    if (!['issuer', 'leaf'].includes(args.scope)) die('--scope must be issuer or leaf');
    if (!args.cert) die('--cert <pem file> is required');
    const profile = args.profile || PROFILES[0];
    if (!PROFILES.includes(profile)) die(`--profile must be one of: ${PROFILES.join(', ')}`);
    const maxBytes = positiveInt(args['max-bytes'], 'max-bytes', 32768);
    if (maxBytes > 262144) die('--max-bytes may not exceed 262144 (the absolute store cap)');
    const daily = positiveInt(args.daily, 'daily', 5000);

    const text = readFileSync(resolve(args.cert), 'utf8');
    const pems = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
    if (!pems) die(`${args.cert} holds no PEM certificate`);
    const pem = `${pems[0].trim()}\n`;
    let x509;
    try { x509 = new X509Certificate(pem); } catch (e) { die(`certificate does not parse: ${e.message}`); }

    // The scope must match what the certificate is. An end-entity
    // certificate enrolled as an issuer admits nothing; a CA enrolled as a
    // leaf admits nothing either — both are silent misconfigurations.
    if (args.scope === 'issuer' && !x509.ca) die('--scope issuer needs a CA certificate (basicConstraints CA:TRUE); this one is an end-entity certificate');
    if (args.scope === 'leaf' && x509.ca) die('--scope leaf needs an end-entity certificate; this one is a CA');
    const now = new Date();
    if (new Date(x509.validTo) <= now) die(`certificate expired on ${x509.validTo}`);
    if (new Date(x509.validFrom) > now) die(`certificate is not valid until ${x509.validFrom}`);

    const sha = createHash('sha256').update(x509.raw).digest('hex');

    // The repository's fixture chain is the public c2pa-js test certificate:
    // its private key is in this repository and on GitHub. Enrolled in
    // production it would let anyone register anything the profile admits.
    if (args.remote) {
        const fixtureChain = readFileSync(join(ROOT, 'fixtures/certs/es256.pub'), 'utf8')
            .match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
        const fixtureShas = fixtureChain.map((c) => createHash('sha256').update(new X509Certificate(c).raw).digest('hex'));
        if (fixtureShas.includes(sha) || /FOR TESTING_ONLY/i.test(x509.subject)) {
            die('this is a public test certificate — its private key is published, so it must never be enrolled in production');
        }
    }
    const added = d1(enrolSql({
        id, name: args.name, scope: args.scope, pem, sha, profile, maxBytes, daily, createdAt: now.toISOString(), notes: args.notes,
    }), { remote: !!args.remote });
    if (!added.length) die(LIMIT_MESSAGE);

    console.log(`enrolled ${id} (${args.scope}) on ${args.remote ? 'PRODUCTION' : 'local'}`);
    console.log(`  subject      ${x509.subject.replaceAll('\n', ', ')}`);
    console.log(`  issuer       ${x509.issuer.replaceAll('\n', ', ')}`);
    console.log(`  valid until  ${x509.validTo}`);
    console.log(`  sha256       ${sha}`);
    console.log(`  profile      ${profile}, stores ≤ ${maxBytes} bytes, ≤ ${daily} registrations per UTC day`);
}

function list(args) {
    const rows = d1('SELECT id, name, scope, status, profile, max_store_bytes, daily_cap, cert_sha256, created_at FROM sb_registrars ORDER BY created_at, id;',
        { remote: !!args.remote });
    if (!rows.length) { console.log('no registrars enrolled'); return; }
    for (const r of rows) {
        console.log(`${r.id}  ${r.status}  ${r.scope}  ${r.profile}  ≤${r.max_store_bytes}B  ≤${r.daily_cap}/day  ${r.cert_sha256.slice(0, 16)}…  ${r.name}`);
    }
}

function setStatus(args, status) {
    if (!args.id) die('--id is required');
    const remote = !!args.remote;
    if (!d1(setStatusSql(args.id, status), { remote }).length) {
        const known = d1(`SELECT id FROM sb_registrars WHERE id = ${q(args.id)};`, { remote }).length;
        die(known ? LIMIT_MESSAGE : `no registrar with id ${args.id}`);
    }
    console.log(`${args.id} is now ${status} on ${args.remote ? 'PRODUCTION' : 'local'}`);
}

if (import.meta.main) {
    const args = parseArgs(process.argv.slice(2));
    const command = args._[0];
    if (command === 'enrol' || command === 'enroll') enrol(args);
    else if (command === 'list') list(args);
    else if (command === 'suspend') setStatus(args, 'suspended');
    else if (command === 'resume') setStatus(args, 'active');
    else die('usage: registrarctl enrol|list|suspend|resume — see the header of scripts/registrarctl.mjs');
}
