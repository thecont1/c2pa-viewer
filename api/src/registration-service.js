// Manifest-only registration — storage, budgets, receipts and withdrawal
// around the admission decision in registration.js. No engine or bundled
// trust-file imports live here: the engine and the trust inputs are passed
// in, so the unit suite runs this exact code against a real SQLite database
// and the production wasm engine (scripts/registration-test.mjs).
//
// Routes (registration-routes.js binds them):
//   POST   /v1/manifests                       register a bare store
//   DELETE /v1/manifests/{manifestId}          withdraw it
//   GET    /v1/manifests/{manifestId}/receipts repository receipt
//   POST   /v1/manifests/{manifestId}/receipts verify a receipt

import { problem } from './errors.js';
import { receiptIssuer, receiptsAvailable, signReceipt, verifyReceiptJws } from './receipts.js';
import { indexManifestStore, withdrawManifestStore } from './resolution.js';
import { admitStore, ABSOLUTE_MAX_STORE_BYTES, MAX_ACTIVE_REGISTRARS } from './registration.js';

const DEFAULT_PER_IP = 200;
const DEFAULT_GLOBAL = 20000;
const RECEIPT_TYP = 'manifest-receipt+jwt';
const RECEIPT_TYPE = 'org.c2pa.manifest-receipt';
const RECEIPT_CONTEXT = { c2pa: 'https://c2pa.org/ns/', receipt: 'https://c2pa.org/ns/manifest-receipt#' };
const MANIFEST_ID = /^[0-9a-f]{64}$/;
// The withdrawal secret as presented: URL-safe text carrying at least 192
// bits when generated as base64url of random bytes.
const WITHDRAWAL_SECRET = /^[A-Za-z0-9_-]{32,128}$/;

export function registrationEnabled(env = {}) {
    return String(env.REGISTRATION_ENABLED || '').toLowerCase() === 'true';
}

function intVar(env, name, fallback) {
    const v = parseInt(env[name] || '', 10);
    return Number.isInteger(v) && v > 0 ? v : fallback;
}

async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Increment-then-read in one atomic upsert (the free-recovery pattern): the
// returned count is post-increment, so the caller that crosses the cap is
// the one refused.
async function bumpCounter(db, day, key) {
    const row = await db.prepare(
        `INSERT INTO registration_counters (day, key, count) VALUES (?, ?, 1)
         ON CONFLICT(day, key) DO UPDATE SET count = count + 1
         RETURNING count`
    ).bind(day, key).first();
    return row ? Number(row.count) : 1;
}

export async function activeRegistrars(db) {
    const rows = await db.prepare(
        `SELECT id, name, scope, cert_pem, profile, max_store_bytes, daily_cap
           FROM sb_registrars WHERE status = 'active'
          ORDER BY created_at, id LIMIT ?`
    ).bind(MAX_ACTIVE_REGISTRARS).all();
    return rows.results || [];
}

// Read at most `cap` bytes of a request body. A declared length over the cap
// is refused before a byte is read; an undeclared or understated one is
// refused as soon as the stream crosses it. Returns null when over the cap.
export async function readCapped(request, cap) {
    const declared = Number(request.headers.get('content-length') || 0);
    if (declared > cap) return null;
    if (!request.body) return new Uint8Array(0);
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > cap) {
            try { await reader.cancel(); } catch { }
            return null;
        }
        chunks.push(value);
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const chunk of chunks) { out.set(chunk, off); off += chunk.byteLength; }
    return out;
}

// ---------------------------------------------------------------- receipts --

// The repository receipt (C2PA 2.5 Soft Binding API, c2pa.manifestReceipt):
// proof that this repository holds the store. The proof is a compact JWS
// under the same ES256 key and JWKS as verification receipts, told apart by
// its typ header. `row` is the sb_manifests row.
export async function repositoryReceipt(env, row) {
    const issuer = receiptIssuer(env);
    const jws = await signReceipt(env, {
        manifest_id: row.manifest_id,
        // manifest_id IS the SHA-256 of the store bytes; stated separately so
        // a holder of the receipt needs no knowledge of this registry's
        // identifier scheme to check a store against it.
        store_sha256: row.manifest_id,
        store_bytes: row.store_bytes,
        origin: row.origin,
        first_seen_at: row.first_seen_at,
        ...(row.registered_at ? { registered_at: row.registered_at } : {}),
        ...(row.registrar_id ? { registrar_id: row.registrar_id } : {}),
    }, { typ: RECEIPT_TYP });
    if (!jws) return null;
    return {
        '@context': RECEIPT_CONTEXT,
        '@type': RECEIPT_TYPE,
        repository: { uri: `${issuer}/v1`, manifestId: row.manifest_id },
        anchor: {
            uri: `${issuer}/v1/manifests/${row.manifest_id}/receipts`,
            proof: { alg: 'ES256', value: jws, jwks_uri: `${issuer}/v1/jwks.json` },
        },
    };
}

async function manifestRow(db, manifestId) {
    return db.prepare(
        `SELECT manifest_id, store_bytes, origin, registrar_id, first_seen_at, registered_at, withdraw_hash
           FROM sb_manifests WHERE manifest_id = ?`
    ).bind(manifestId).first();
}

// ------------------------------------------------------------ registration --

// registerStore — POST /v1/manifests.
//   deps: { env, db, bucket, engine, algorithms, trustConfig }
//   req:  { contentType, bytes (null when over the transport cap), ip, returnReceipt }
export async function registerStore(deps, req) {
    const { env, db, bucket, engine, algorithms, trustConfig } = deps;
    const contentType = (req.contentType || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/c2pa') {
        return problem(415, 'unsupported_media_type', {
            detail: 'POST the C2PA Manifest Store bytes with Content-Type: application/c2pa.',
        });
    }
    if (req.bytes === null) {
        return problem(413, 'payload_too_large', {
            detail: `A registered manifest store may not exceed ${ABSOLUTE_MAX_STORE_BYTES} bytes.`,
            max_store_bytes: ABSOLUTE_MAX_STORE_BYTES,
        });
    }
    if (req.returnReceipt && !(await receiptsAvailable(env))) {
        return problem(503, 'receipts_not_configured', {
            detail: 'Repository receipts are not configured on this deployment. Retry without returnReceipt.',
        });
    }

    // Per-address allowance first: it counts attempts, so retrying a refused
    // store does not help, and it bounds the engine time one address can buy.
    const day = new Date().toISOString().slice(0, 10);
    const perIp = intVar(env, 'REGISTRATION_PER_IP', DEFAULT_PER_IP);
    let ipCount;
    try {
        ipCount = await bumpCounter(db, day, `ip:${await sha256Hex(req.ip || 'unknown')}`);
    } catch (e) {
        console.error('registration counter failure:', e);
        return problem(503, 'internal_error', { detail: 'Registration is temporarily unavailable — retry shortly.' });
    }
    if (ipCount > perIp) {
        return problem(429, 'registration_allowance_exhausted', {
            detail: `This address has used its ${perIp} registrations for today (UTC).`,
        });
    }

    const admitted = await admitStore({
        engine,
        storeBytes: req.bytes,
        registrars: await activeRegistrars(db),
        algorithms,
        trustConfig,
    });
    if (!admitted.ok) {
        const { status, code, detail, ok, ...extra } = admitted;
        return problem(status, code, { detail, ...extra });
    }

    // Registrar and global budgets count admitted stores only — a flood of
    // refused submissions must not be able to spend an enrolled generator's
    // day, or the deployment's.
    const registrarCap = Number(admitted.registrar.daily_cap) || 0;
    const globalCap = intVar(env, 'REGISTRATION_GLOBAL', DEFAULT_GLOBAL);
    try {
        if (await bumpCounter(db, day, `registrar:${admitted.registrar.id}`) > registrarCap) {
            return problem(429, 'registration_budget_exhausted', {
                detail: 'This generator has used its registrations for today (UTC).',
            });
        }
        if (await bumpCounter(db, day, 'global') > globalCap) {
            return problem(429, 'registration_budget_exhausted', {
                detail: 'Today’s registration budget is spent — the service resets at midnight UTC.',
            });
        }
    } catch (e) {
        console.error('registration counter failure:', e);
        return problem(503, 'internal_error', { detail: 'Registration is temporarily unavailable — retry shortly.' });
    }

    const indexed = await indexManifestStore(db, bucket, req.bytes, admitted.declarations, admitted.meta, {
        registrar_id: admitted.registrar.id,
        profile: admitted.profile,
        withdraw_hash: admitted.withdrawalCommitment,
    });
    if (!indexed) return problem(500, 'internal_error', { detail: 'The store could not be indexed.' });
    // Answer from what is stored, not from what was submitted. A row missing
    // here means a withdrawal landed after indexing finished.
    const row = indexed.withdrawn ? null : await manifestRow(db, indexed.manifest_id);
    if (!row) {
        return problem(410, 'gone', {
            detail: 'This manifest store was withdrawn by its maker and cannot be registered again.',
        });
    }

    console.log(JSON.stringify({
        event: 'manifest_registered',
        manifest_id: indexed.manifest_id,
        registrar_id: admitted.registrar.id,
        already_registered: indexed.already_registered,
        store_bytes: req.bytes.length,
    }));

    const body = {
        manifestId: indexed.manifest_id,
        alreadyRegistered: indexed.already_registered,
        withdrawable: !!row.withdraw_hash,
        profile: admitted.profile,
    };
    if (req.returnReceipt) {
        const receipt = await repositoryReceipt(env, row);
        if (receipt) body.receipt = receipt;
    }
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
}

// -------------------------------------------------------------- withdrawal --

// withdrawStore — DELETE /v1/manifests/{manifestId}, authorised by the
// secret whose SHA-256 the maker signed into the store.
export async function withdrawStore({ db, bucket }, { manifestId, authorization }) {
    if (!manifestId || !MANIFEST_ID.test(manifestId)) {
        return problem(404, 'not_found', { detail: 'No manifest with that identifier.' });
    }
    const m = /^Bearer\s+(\S+)$/i.exec(authorization || '');
    if (!m || !WITHDRAWAL_SECRET.test(m[1])) {
        return problem(401, 'unauthorized', {
            detail: 'Present the withdrawal secret as Authorization: Bearer <secret>.',
            headers: { 'www-authenticate': 'Bearer' },
        });
    }
    const outcome = await withdrawManifestStore(db, bucket, manifestId, m[1]);
    if (outcome === 'not_found') {
        return problem(404, 'not_found', { detail: 'No manifest with that identifier.' });
    }
    if (outcome === 'not_withdrawable') {
        return problem(403, 'forbidden', {
            detail: 'This registry holds no withdrawal commitment for the store. A store is withdrawable once its maker has registered it and it carries an im.creds.withdrawal assertion.',
        });
    }
    if (outcome === 'forbidden') {
        return problem(403, 'forbidden', { detail: 'The secret does not match the store’s withdrawal commitment.' });
    }
    console.log(JSON.stringify({ event: 'manifest_withdrawn', manifest_id: manifestId }));
    return new Response(null, { status: 204 });
}

// ------------------------------------------------------- receipt endpoints --

export async function getReceipt({ env, db }, manifestId) {
    if (!manifestId || !MANIFEST_ID.test(manifestId)) {
        return problem(404, 'not_found', { detail: 'No manifest with that identifier.' });
    }
    const row = await manifestRow(db, manifestId);
    if (!row) return problem(404, 'not_found', { detail: 'No manifest with that identifier.' });
    const receipt = await repositoryReceipt(env, row);
    if (!receipt) {
        return problem(404, 'not_found', { detail: 'Repository receipts are not configured on this deployment.' });
    }
    return new Response(JSON.stringify({ ...receipt, verified: true }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
}

// verifyReceipt — POST …/receipts. Answers whether the presented receipt was
// issued by this repository for this manifest AND the store is still held.
// A receipt for a withdrawn store is authentic history, not current fact:
// the manifest is gone, so the route answers 404 like every other read.
export async function verifyReceipt({ env, db }, manifestId, receipt) {
    if (!manifestId || !MANIFEST_ID.test(manifestId)) {
        return problem(404, 'not_found', { detail: 'No manifest with that identifier.' });
    }
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)
        || receipt['@type'] !== RECEIPT_TYPE
        || !receipt.repository || typeof receipt.repository !== 'object'
        || !receipt.anchor || typeof receipt.anchor !== 'object'
        || !receipt.anchor.proof || typeof receipt.anchor.proof !== 'object') {
        return problem(400, 'invalid_request', { detail: 'The request body is not a C2PA manifest receipt.' });
    }
    if (!(await manifestRow(db, manifestId))) {
        return problem(404, 'not_found', { detail: 'No manifest with that identifier.' });
    }

    const issuer = receiptIssuer(env);
    let error = null;
    if (receipt.repository.manifestId !== manifestId) {
        error = 'The supplied receipt manifestId does not match the requested manifestId';
    } else if (receipt.repository.uri !== `${issuer}/v1`) {
        error = 'The receipt was not issued by this repository';
    } else {
        const verified = await verifyReceiptJws(env, receipt.anchor.proof.value, { typ: RECEIPT_TYP });
        if (!verified) error = 'The receipt proof does not verify against this repository’s published keys';
        else if (verified.payload.manifest_id !== manifestId || verified.payload.iss !== issuer) {
            error = 'The receipt proof was issued for a different manifest';
        }
    }
    const body = {
        '@context': receipt['@context'] ?? RECEIPT_CONTEXT,
        '@type': RECEIPT_TYPE,
        repository: { uri: String(receipt.repository.uri ?? ''), manifestId: String(receipt.repository.manifestId ?? '') },
        anchor: { uri: String(receipt.anchor.uri ?? ''), proof: receipt.anchor.proof },
        verified: !error,
        ...(error ? { error } : {}),
    };
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
}
