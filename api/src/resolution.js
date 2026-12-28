// Soft Binding Resolution API (Phase 6) — C2PA 2.5, Decoupled.html.
//
// creds.im operates a spec-conformant manifest repository: watermark or
// fingerprint lookup keys resolve to stored manifest stores, so a stripped
// asset's provenance can be recovered by any conformant client — including
// this deployment's own container recovery lane.
//
//   GET /v1/matches/byBinding?alg&value[&maxResults]   — lookup      (PUBLIC)
//   GET /v1/manifests/{manifestId}                     — store fetch (PUBLIC)
//   GET /v1/services/supportedAlgorithms|status|capabilities        (PUBLIC)
//   GET /.well-known/c2pa-soft-binding-resolution      — discovery   (PUBLIC)
//
//   POST   /v1/manifests                — register a bare store      (flagged)
//   DELETE /v1/manifests/{manifestId}   — withdraw it                (always on)
//   GET|POST /v1/manifests/{manifestId}/receipts — repository receipt (PUBLIC)
//
// A store enters the index two ways, and only these two:
//
//   verification  as a side effect of verifying an asset that carries it,
//                 once the verifier has validated the claim signature
//   registration  presented bare through POST /v1/manifests, signed by an
//                 ENROLLED certificate and meeting the minimal-content
//                 profile (registration.js) — live only when
//                 REGISTRATION_ENABLED is "true"
//
// POST/PUT /bindings is not offered at all. That is the registry's abuse
// boundary: every binding in the index is a declaration inside a signed
// store this deployment validated, and resolution consumers validate every
// candidate independently regardless.

import { receiptIssuer } from './receipts.js';

import { problem } from './errors.js';

const SB_SPEC_VERSION = '2.5.0';
// How long a withdrawn store may linger in a shared cache, in seconds.
const WITHDRAWABLE_MAX_AGE = 300;

// ---------------------------------------------------------------- lookups --

// GET /v1/matches/byBinding — zero or more matches is a success, per spec.
// value arrives base64-encoded exactly as the spec defines; it is stored and
// compared in that form verbatim, so no decoding ambiguity exists anywhere
// in the lookup path.
export async function byBindingHandler(c) {
    const alg = c.req.query('alg');
    const value = c.req.query('value');
    if (!alg || !value) {
        return problem(400, 'invalid_request', {
            detail: 'alg and value query parameters are both required',
        });
    }
    // Cheap input sanity: base64 alphabet, bounded length. Values in the
    // wild are tens of bytes; 4 KiB of base64 is far past any legitimate
    // binding and keeps the index scan bounded.
    if (value.length > 4096 || !/^[A-Za-z0-9+/=_-]+$/.test(value)) {
        return problem(400, 'invalid_request', { detail: 'value is not valid base64' });
    }
    const maxResults = Math.min(
        Math.max(parseInt(c.req.query('maxResults') || '10', 10) || 10, 1),
        100
    );

    const rows = await c.env.DB.prepare(
        `SELECT b.manifest_id FROM sb_bindings b
         WHERE b.alg = ? AND b.value_b64 = ?
         ORDER BY b.created_at DESC LIMIT ?`
    ).bind(alg, value, maxResults).all();

    // endpoint is omitted for every match — absence means "available from
    // this same service", per the spec.
    return c.json({
        matches: (rows.results || []).map((r) => ({ manifestId: r.manifest_id })),
    });
}

// GET /v1/manifests/{manifestId} — the spec's one mandatory fetch route.
// Content type is application/c2pa: the stored JUMBF manifest store bytes.
export async function fetchManifestHandler(c) {
    const id = c.req.param('manifestId');
    if (!id || !/^[0-9a-f]{64}$/.test(id)) {
        return problem(404, 'not_found', { detail: 'No manifest with that identifier.' });
    }
    const row = await c.env.DB.prepare(
        'SELECT object_key, origin, withdraw_hash FROM sb_manifests WHERE manifest_id = ?'
    ).bind(id).first();
    if (!row) {
        return problem(404, 'not_found', { detail: 'No manifest with that identifier.' });
    }
    const obj = await c.env.MANIFESTS_BUCKET.get(row.object_key);
    if (!obj) {
        // Index row without its bytes is an operational inconsistency — the
        // honest answer is degraded-state 404, not a phantom success.
        return problem(404, 'not_found', { detail: 'Manifest bytes are unavailable.' });
    }
    // The bytes behind an id never change, but a store its maker can
    // withdraw must stop being served soon after withdrawal. One found by
    // verification can still be registered and then withdrawn, and a cached
    // response cannot be recalled — so only a registered store without a
    // commitment, which can never be withdrawn, is cached as immutable.
    const permanent = row.origin === 'registration' && !row.withdraw_hash;
    return new Response(obj.body, {
        headers: {
            'content-type': 'application/c2pa',
            'cache-control': permanent
                ? 'public, max-age=31536000, immutable'
                : `public, max-age=${WITHDRAWABLE_MAX_AGE}`,
        },
    });
}

// ------------------------------------------------------------- service ----

export async function supportedAlgorithmsHandler(c) {
    // The registry resolves whatever it has indexed — support is data-driven,
    // not a fixed list. The distinct indexed algs ARE the honest answer.
    const rows = await c.env.DB.prepare(
        'SELECT DISTINCT alg FROM sb_bindings ORDER BY alg'
    ).all();
    const algs = (rows.results || []).map((r) => ({ alg: r.alg }));
    return c.json({ watermarks: algs, fingerprints: [] });
}

export async function serviceStatusHandler(c) {
    return c.json({ status: 'ok', timestamp: new Date().toISOString() });
}

export async function capabilitiesHandler(c) {
    // supportedCapabilities lists the OPTIONAL capabilities only (2.5:
    // queryByContent, queryByReference, storeManifests, storeBindings);
    // byBinding query and manifest fetch are the mandatory core and are not
    // named. storeManifests covers both POST and DELETE /manifests, so it
    // appears only while registration is open; withdrawal keeps answering
    // when it is closed.
    // storeBindings is never offered: a binding enters this registry only as
    // a declaration inside a signed store, never as a bare assertion that
    // some value belongs to some manifest.
    const enabled = String(c.env.REGISTRATION_ENABLED || '').toLowerCase() === 'true';
    return c.json({
        c2paSpecificationVersion: SB_SPEC_VERSION,
        supportedCapabilities: enabled ? ['storeManifests'] : [],
    });
}

export async function wellKnownHandler(c) {
    // Discovery must advertise the canonical service origin, never the
    // request's: clients that trust this document call whatever origin it
    // carries, so deriving it from Host would let any alias or scheme
    // mismatch redirect the ecosystem's resolution traffic. The receipt
    // issuer IS this deployment's canonical origin — one config surface,
    // already validated (absolute, https outside loopback, origin-only).
    const api = `${receiptIssuer(c.env)}/v1`;
    return c.json({
        apiEndpoint: api,
        c2paSpecificationVersion: SB_SPEC_VERSION,
        capabilitiesEndpoint: `${api}/services/capabilities`,
        statusEndpoint: `${api}/services/status`,
    });
}

// ------------------------------------------------------- registry writes --

// indexManifestStore — the registry's only ingestion path, shared by both
// origins:
//
//   verification  the verification flows (sync lane inline, jobs lane at
//                 completion) call it when an asset's manifest passed
//                 cryptographic validation AND declares soft bindings
//   registration  POST /v1/manifests calls it after registration.js admitted
//                 a bare store; `registration` then carries
//                 { registrar_id, profile, withdraw_hash }
//
// The store bytes are the raw JUMBF manifest store exactly as embedded in
// the asset; binding values are the declared block values verbatim — signed
// evidence copied, never recomputed.
//
//   declarations: [{ alg, block_values: [Uint8Array, ...] }]
//   meta: { active_label, instance_id, claim_generator, signer_cn,
//           signed_at, validation_state, trust_basis }
//
// Idempotent by construction: manifest_id is content-addressed and the
// binding primary key absorbs duplicates. A withdrawn store (sb_withdrawals)
// never re-enters, whichever origin presents it: the tombstone is checked
// before any write and again after the last one, so an ingestion racing a
// withdrawal cannot resurrect the store.
export async function indexManifestStore(db, bucket, storeBytes, declarations, meta = {}, registration = null) {
    if (!storeBytes || !storeBytes.length) return null;
    if (!Array.isArray(declarations) || !declarations.length) return null;

    const digest = await crypto.subtle.digest('SHA-256', storeBytes);
    const manifestId = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const now = new Date().toISOString();
    const objectKey = `manifests/${manifestId}.jumbf`;

    if (await isWithdrawn(db, manifestId)) {
        return { manifest_id: manifestId, bindings_indexed: 0, withdrawn: true };
    }

    // Store bytes are immutable once content-addressed — write only when absent.
    const existing = await db.prepare(
        'SELECT manifest_id, origin FROM sb_manifests WHERE manifest_id = ?'
    ).bind(manifestId).first();
    const origin = registration ? 'registration' : 'verification';
    if (!existing) {
        // The row can still appear between the read above and this insert.
        // The conflict clause then does what the branches below do: a
        // registration takes the row over, a verification leaves any
        // registration fields alone.
        await bucket.put(objectKey, storeBytes, {
            httpMetadata: { contentType: 'application/c2pa' },
        });
        await db.prepare(
            `INSERT INTO sb_manifests
               (manifest_id, object_key, store_bytes, active_label, instance_id,
                claim_generator, signer_cn, signed_at, validation_state, trust_basis,
                first_seen_at, last_seen_at, origin, registrar_id, profile,
                withdraw_hash, registered_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(manifest_id) DO UPDATE SET
                last_seen_at = excluded.last_seen_at,
                origin = CASE WHEN excluded.origin = 'registration' THEN excluded.origin ELSE origin END,
                registrar_id = CASE WHEN excluded.origin = 'registration' THEN excluded.registrar_id ELSE registrar_id END,
                profile = CASE WHEN excluded.origin = 'registration' THEN excluded.profile ELSE profile END,
                withdraw_hash = CASE WHEN excluded.origin = 'registration' THEN excluded.withdraw_hash ELSE withdraw_hash END,
                registered_at = COALESCE(registered_at, excluded.registered_at)`
        ).bind(
            manifestId, objectKey, storeBytes.length,
            meta.active_label ?? null, meta.instance_id ?? null,
            meta.claim_generator ?? null, meta.signer_cn ?? null,
            meta.signed_at ?? null, meta.validation_state ?? null,
            meta.trust_basis ?? null, now, now, origin,
            registration ? registration.registrar_id ?? null : null,
            registration ? registration.profile ?? null : null,
            registration ? registration.withdraw_hash ?? null : null,
            registration ? now : null
        ).run();
    } else if (registration) {
        // A store first found by verification, now presented through the
        // store route: it becomes a registered store. The verification-time
        // grading (validation_state, trust_basis) stays — it was established
        // against the asset, which registration never sees. withdraw_hash is
        // copied from the signed store, so setting it here is as safe as
        // setting it at first sight.
        await db.prepare(
            `UPDATE sb_manifests
                SET origin = 'registration', registrar_id = ?, profile = ?,
                    withdraw_hash = ?, registered_at = COALESCE(registered_at, ?),
                    last_seen_at = ?
              WHERE manifest_id = ?`
        ).bind(
            registration.registrar_id ?? null, registration.profile ?? null,
            registration.withdraw_hash ?? null, now, now, manifestId
        ).run();
    } else {
        await db.prepare(
            'UPDATE sb_manifests SET last_seen_at = ? WHERE manifest_id = ?'
        ).bind(now, manifestId).run();
    }

    let indexed = 0;
    for (const decl of declarations) {
        if (!decl || typeof decl.alg !== 'string' || !decl.alg) continue;
        for (const raw of decl.block_values || []) {
            if (!raw || !raw.length) continue;
            const valueB64 = base64FromBytes(raw);
            await db.prepare(
                `INSERT OR IGNORE INTO sb_bindings (alg, value_b64, manifest_id, created_at)
                 VALUES (?, ?, ?, ?)`
            ).bind(decl.alg, valueB64, manifestId, now).run();
            indexed += 1;
        }
    }

    if (await isWithdrawn(db, manifestId)) {
        await purgeManifest(db, bucket, manifestId, objectKey);
        return { manifest_id: manifestId, bindings_indexed: 0, withdrawn: true };
    }

    return {
        manifest_id: manifestId,
        bindings_indexed: indexed,
        already_present: !!existing,
        already_registered: !!existing && existing.origin === 'registration',
    };
}

async function isWithdrawn(db, manifestId) {
    const row = await db.prepare(
        'SELECT manifest_id AS withdrawn_id FROM sb_withdrawals WHERE manifest_id = ?'
    ).bind(manifestId).first();
    return !!row;
}

// Remove every trace of a store except its tombstone. Bytes go first: if the
// index delete then fails, what remains is a row whose bytes are gone — fetch
// answers 404 and a retry of the withdrawal completes it. The other order
// could leave published bytes with nothing pointing at them and no way to
// find them again.
//
// Bytes go again after the tombstone commits, because an ingestion working
// from a stale read can rewrite them in between. A rewrite before the second
// delete is removed by it; one after it is removed by that ingestion's own
// final tombstone check.
async function purgeManifest(db, bucket, manifestId, objectKey) {
    await bucket.delete(objectKey);
    const statements = [
        db.prepare('INSERT OR IGNORE INTO sb_withdrawals (manifest_id, withdrawn_at) VALUES (?, ?)')
            .bind(manifestId, new Date().toISOString()),
        db.prepare('DELETE FROM sb_bindings WHERE manifest_id = ?').bind(manifestId),
        db.prepare('DELETE FROM sb_manifests WHERE manifest_id = ?').bind(manifestId),
    ];
    await db.batch(statements);
    await bucket.delete(objectKey);
}

function timingSafeEqualHex(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

// withdrawManifestStore — D2. The caller presents the secret whose SHA-256
// the maker committed to inside the signed store. Outcomes:
//   'withdrawn'         store, bindings and index row removed; tombstone set
//   'not_found'         no such store (never indexed, or already withdrawn)
//   'not_withdrawable'  the store carries no commitment this registry has
//                       seen — present it to POST /v1/manifests first
//   'forbidden'         the secret does not match the commitment
export async function withdrawManifestStore(db, bucket, manifestId, secret) {
    const row = await db.prepare(
        'SELECT object_key, withdraw_hash FROM sb_manifests WHERE manifest_id = ?'
    ).bind(manifestId).first();
    if (!row) return 'not_found';
    if (!row.withdraw_hash) return 'not_withdrawable';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
    const presented = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (!timingSafeEqualHex(presented, row.withdraw_hash)) return 'forbidden';
    await purgeManifest(db, bucket, manifestId, row.object_key);
    return 'withdrawn';
}

function base64FromBytes(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let bin = '';
    const chunk = 32768;
    for (let i = 0; i < u8.length; i += chunk) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    }
    return btoa(bin);
}

// Decode base64 into bytes — the inverse of base64FromBytes, for the
// container-emitted registry section.
function bytesFromBase64(b64) {
    const bin = atob(b64.replace(/\s+/g, ''));
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
}

// indexFromContainerResult — jobs-lane ingestion. The container emits a
// normalized registry section (raw embedded store bytes + declared binding
// values); the indexing POLICY lives here in the worker:
//
//   index exactly when the claim signature validated — the declarations are
//   then authentically signed evidence, whatever the asset-binding state.
//   A tampered asset does not poison the registry: the original watermark
//   declaration is still the correct lookup key for the original pixels.
//   An invalid claim signature means the declarations themselves are
//   unattested noise, and nothing enters.
//
// Failures are logged and swallowed: the registry is a side effect of
// verification, never a reason to fail the verification itself.
export async function indexFromContainerResult(env, analysis) {
    try {
        const reg = analysis && analysis.registry;
        if (!reg || typeof reg.store_b64 !== 'string' || !reg.store_b64) return null;

        const successes = (analysis.validation && analysis.validation.results && analysis.validation.results.success) || [];
        const signatureValidated = successes.some((code) => {
            const c = typeof code === 'string' ? code : code && code.code;
            return c === 'claimSignature.validated';
        });
        if (!signatureValidated) return null;

        const declarations = (Array.isArray(reg.declarations) ? reg.declarations : [])
            .map((d) => ({
                alg: d && d.alg,
                block_values: ((d && d.values_b64) || []).map(bytesFromBase64),
            }))
            .filter((d) => typeof d.alg === 'string' && d.block_values.length > 0);
        if (!declarations.length) return null;

        return await indexManifestStore(
            env.DB,
            env.MANIFESTS_BUCKET,
            bytesFromBase64(reg.store_b64),
            declarations,
            reg.meta || {}
        );
    } catch (err) {
        console.error('registry indexing failed:', err && err.message ? err.message : err);
        return null;
    }
}
