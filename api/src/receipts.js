// receipts.js — signed verification receipts (plan item 4.3, "Attest").
//
// An optional JWS (compact serialization, ES256) over the verdict context:
//   { verified_at, asset_sha256, verification_engine, trust_list_snapshot,
//     tsa_list_snapshot, validation_policy, result }
// plus standard iss/iat metadata. Newsrooms and agents verify historical
// verdicts independently against the public JWKS at GET /v1/jwks.json —
// no trust in this service's availability or honesty required after issuance.
//
// This is distinct from C2PA's c2pa.repository-receipt (which evidences that
// a repository ingested a manifest); here the verifier attests its own verdict.
//
// Key management: the EC P-256 private key lives in the RECEIPT_SIGNING_KEY
// secret as JWK JSON (generate with scripts/keygen-receipt.mjs). The kid is
// the RFC 7638 thumbprint of the public key, so key rotation is
// self-describing: verify-side needs nothing but the JWKS document.
// Rotation: receipts have no expiration, so the JWKS document must keep
// resolving kids of already-issued receipts after the signing key rotates.
// RECEIPT_RETIRED_KEYS carries a JSON array of the retired keys' public
// halves (the operator copies the public fields of the old JWK at rotation
// time); they are published alongside the active key but never sign.

const ALG = 'ES256';
const DEFAULT_RECEIPT_ISSUER = 'https://c2pa.creds.im';

function isLoopbackHostname(hostname) {
    const h = String(hostname || '').toLowerCase();
    if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '[::1]') return true;
    // 127.0.0.0/8 is loopback only as a complete dotted-quad IPv4 address —
    // a prefix test would also match hostnames like 127.attacker.example,
    // which resolve anywhere. Non-canonical forms (octal, hex, shortforms)
    // are not loopback here: what is not recognisably loopback stays https-only.
    const octets = h.split('.');
    if (octets.length !== 4 || octets[0] !== '127') return false;
    return octets.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255);
}

// The issuer is part of the receipt's evidence identity. It is configurable
// because a receipt minted on one hostname must not claim another, but it is
// still constrained to an origin-shaped URL: recipients should be able to
// associate iss with the verifying service rather than an arbitrary string.
export function receiptIssuer(env = {}) {
    const configured = typeof env.RECEIPT_ISSUER === 'string' ? env.RECEIPT_ISSUER.trim() : '';
    const issuer = configured || DEFAULT_RECEIPT_ISSUER;
    let url;
    try {
        url = new URL(issuer);
    } catch {
        throw new Error('RECEIPT_ISSUER must be an absolute URL');
    }
    const secure = url.protocol === 'https:';
    const loopbackHttp = url.protocol === 'http:' && isLoopbackHostname(url.hostname);
    if (!secure && !loopbackHttp) {
        throw new Error('RECEIPT_ISSUER must be an https URL (http is allowed only for loopback development)');
    }
    if (url.pathname !== '/') {
        throw new Error('RECEIPT_ISSUER must be an origin without a path');
    }
    if (url.username || url.password || url.search || url.hash) {
        throw new Error('RECEIPT_ISSUER must not include credentials, query, or fragment');
    }
    return url.origin;
}

function b64url(bytes) {
    const bin = typeof bytes === 'string' ? bytes : String.fromCharCode(...new Uint8Array(bytes));
    return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function b64urlText(text) {
    return b64url(new TextEncoder().encode(text));
}

// RFC 7638 thumbprint of a public EC JWK — stable key id across rotation.
async function jwkThumbprint(publicJwk) {
    const canonical = JSON.stringify({ crv: publicJwk.crv, kty: publicJwk.kty, x: publicJwk.x, y: publicJwk.y });
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
    return b64url(digest);
}

// Key cache: the secret is constant per deployment, so the import happens
// once per isolate. Absent key → null (feature unavailable, not an error).
let cachedKey = null;
let cachedKeyRaw = null;

async function importReceiptKey(raw) {
    let jwk;
    try {
        jwk = JSON.parse(raw);
    } catch {
        throw new Error('RECEIPT_SIGNING_KEY is not valid JSON');
    }
    if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.d || !jwk.x || !jwk.y) {
        throw new Error('RECEIPT_SIGNING_KEY must be an EC P-256 private JWK with x, y, and d');
    }
    let privateKey;
    try {
        privateKey = await crypto.subtle.importKey(
            'jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
        );
    } catch (e) {
        throw new Error(`RECEIPT_SIGNING_KEY import failed: ${e && e.message ? e.message : e}`);
    }

    // x/y are not just metadata: they are the public half published in JWKS.
    // WebCrypto does not promise to reject a private JWK whose public
    // coordinates do not match d, so prove the pair with a sign/verify probe
    // before accepting the deployment configuration.
    const publicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
    try {
        const publicKey = await crypto.subtle.importKey(
            'jwk', publicJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'],
        );
        const probe = new TextEncoder().encode('c2pa-receipt-key-validation');
        const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, probe);
        const pairValid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, signature, probe);
        if (!pairValid) throw new Error('public coordinates do not match the private scalar');
    } catch (e) {
        throw new Error(`RECEIPT_SIGNING_KEY key-pair validation failed: ${e && e.message ? e.message : e}`);
    }

    const kid = await jwkThumbprint(publicJwk);
    return { privateKey, publicJwk, kid };
}

async function loadReceiptKey(env) {
    const raw = env.RECEIPT_SIGNING_KEY;
    if (!raw) return null;
    if (cachedKey && cachedKeyRaw === raw) return cachedKey;
    try {
        cachedKey = await importReceiptKey(raw);
        cachedKeyRaw = raw;
        return cachedKey;
    } catch (e) {
        // Never log the JWK itself — it is the private signing secret.
        console.error(e && e.message ? e.message : e);
        return null;
    }
}

export async function receiptsAvailable(env) {
    return (await loadReceiptKey(env)) !== null;
}

// Fail-closed configuration validation. Workers do not expose secrets at
// deploy/build time, so this cannot literally run in a platform startup hook;
// index.js runs it before the first request of every isolate instead. That
// makes /health fail for a malformed signing secret rather than letting the
// misconfiguration surface only when a caller asks for a receipt. Returns
// true when receipts are configured, false when intentionally absent.
export async function validateReceiptConfiguration(env = {}) {
    receiptIssuer(env);
    if (env.RECEIPT_SIGNING_KEY === undefined || env.RECEIPT_SIGNING_KEY === null) return false;
    if (!(await loadReceiptKey(env))) {
        throw new Error('RECEIPT_SIGNING_KEY is configured but invalid; refusing to start with degraded receipt signing');
    }
    return true;
}

// Retired public halves, parsed once per isolate. Anything malformed is
// dropped with a log line — a bad entry must not take down resolution of
// the good ones.
let cachedRetired = null;
let cachedRetiredRaw = null;

async function loadRetiredKeys(env) {
    const raw = env.RECEIPT_RETIRED_KEYS;
    if (!raw) return [];
    if (cachedRetired && cachedRetiredRaw === raw) return cachedRetired;
    let list;
    try {
        list = JSON.parse(raw);
    } catch {
        console.error('RECEIPT_RETIRED_KEYS is not valid JSON');
        return [];
    }
    if (!Array.isArray(list)) {
        console.error('RECEIPT_RETIRED_KEYS must be a JSON array of public JWKs');
        return [];
    }
    const out = [];
    for (const jwk of list) {
        if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
            console.error('RECEIPT_RETIRED_KEYS entry is not an EC P-256 public JWK — skipped');
            continue;
        }
        const publicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
        out.push({ publicJwk, kid: await jwkThumbprint(publicJwk) });
    }
    cachedRetired = out;
    cachedRetiredRaw = raw;
    return out;
}

function jwkEntry(publicJwk, kid) {
    return {
        kty: publicJwk.kty,
        crv: publicJwk.crv,
        x: publicJwk.x,
        y: publicJwk.y,
        kid,
        alg: ALG,
        use: 'sig',
    };
}

// Public JWKS document — only public halves, never a private key. Retired
// keys stay published so historical receipts keep resolving after rotation;
// the active key comes first and any accidental duplicate is dropped. New
// signing and key publication are separate questions: removing the active
// private key disables signing, but must not unpublish receipts already
// issued under retired keys. Returns null only when neither source provides
// a public key.
export async function jwksDocument(env) {
    const key = await loadReceiptKey(env);
    const seen = new Set();
    const keys = [];
    if (key) {
        seen.add(key.kid);
        keys.push(jwkEntry(key.publicJwk, key.kid));
    }
    for (const retired of await loadRetiredKeys(env)) {
        if (seen.has(retired.kid)) continue;
        seen.add(retired.kid);
        keys.push(jwkEntry(retired.publicJwk, retired.kid));
    }
    return keys.length ? { keys } : null;
}

// Sign one verification receipt. `claims` carries the evidence fields; this
// function owns only the standard metadata (iss/iat) and the compact JWS
// assembly. WebCrypto ECDSA already returns the raw r‖s concatenation JOSE
// expects — no DER transcoding needed.
export async function signReceipt(env, claims, { typ = 'verification-receipt+jwt' } = {}) {
    const key = await loadReceiptKey(env);
    if (!key) return null;
    const now = Math.floor(Date.now() / 1000);
    const payload = {
        iss: receiptIssuer(env),
        iat: now,
        ...claims,
    };
    const header = { alg: ALG, kid: key.kid, typ };
    const signingInput = `${b64urlText(JSON.stringify(header))}.${b64urlText(JSON.stringify(payload))}`;
    const signature = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        key.privateKey,
        new TextEncoder().encode(signingInput),
    );
    return `${signingInput}.${b64url(signature)}`;
}

function bytesFromB64url(text) {
    const b64 = text.replaceAll('-', '+').replaceAll('_', '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

// Verify a compact JWS this deployment issued: the signature must check
// against a key this deployment publishes (active or retired) and the header
// must carry the expected typ — a verification receipt is not a repository
// receipt even though one key signs both. Returns the payload, or null for
// anything that does not verify; never throws on malformed input.
export async function verifyReceiptJws(env, jws, { typ }) {
    try {
        if (typeof jws !== 'string' || jws.length > 8192) return null;
        const parts = jws.split('.');
        if (parts.length !== 3) return null;
        const header = JSON.parse(new TextDecoder().decode(bytesFromB64url(parts[0])));
        if (!header || header.alg !== ALG || header.typ !== typ || typeof header.kid !== 'string') return null;
        const doc = await jwksDocument(env);
        const entry = doc && doc.keys.find((k) => k.kid === header.kid);
        if (!entry) return null;
        const publicKey = await crypto.subtle.importKey(
            'jwk', { kty: entry.kty, crv: entry.crv, x: entry.x, y: entry.y },
            { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'],
        );
        const valid = await crypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' }, publicKey,
            bytesFromB64url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
        );
        if (!valid) return null;
        const payload = JSON.parse(new TextDecoder().decode(bytesFromB64url(parts[1])));
        return payload && typeof payload === 'object' ? { payload, kid: header.kid } : null;
    } catch {
        return null;
    }
}

// Build the exact claim set for one finished verification. The field names
// follow the plan literally; `result` is the verdict enum, not the full
// VerifyResult — a receipt is evidence of the verdict, and a 50 KB JWS
// payload would be useless in practice.
export function receiptClaims(result, { trustProfile }) {
    const engine = result.engine || {};
    return {
        verified_at: new Date().toISOString(),
        asset_sha256: result.asset ? result.asset.sha256 : null,
        verification_engine: { name: engine.name ?? null, version: engine.version ?? null },
        trust_list_snapshot: result.trust ? (result.trust.trust_list_snapshot ?? null) : null,
        tsa_list_snapshot: result.trust ? (result.trust.tsa_list_snapshot ?? null) : null,
        validation_policy: {
            // The knobs that actually determine the verdict on this deployment.
            trust_profile: trustProfile,
            revocation_check: 'not_performed',
        },
        result: result.status,
        ...(result.id ? { verification_id: result.id } : {}),
    };
}
