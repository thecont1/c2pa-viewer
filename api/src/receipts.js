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

const ALG = 'ES256';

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

async function loadReceiptKey(env) {
    const raw = env.RECEIPT_SIGNING_KEY;
    if (!raw) return null;
    if (cachedKey && cachedKeyRaw === raw) return cachedKey;
    let jwk;
    try {
        jwk = JSON.parse(raw);
    } catch {
        console.error('RECEIPT_SIGNING_KEY is not valid JSON');
        return null;
    }
    if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.d) {
        console.error('RECEIPT_SIGNING_KEY must be an EC P-256 private JWK');
        return null;
    }
    try {
        const privateKey = await crypto.subtle.importKey(
            'jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
        );
        const publicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
        const kid = await jwkThumbprint(publicJwk);
        cachedKey = { privateKey, publicJwk, kid };
        cachedKeyRaw = raw;
        return cachedKey;
    } catch (e) {
        console.error('RECEIPT_SIGNING_KEY import failed:', e && e.message ? e.message : e);
        return null;
    }
}

export async function receiptsAvailable(env) {
    return (await loadReceiptKey(env)) !== null;
}

// Public JWKS document — only the public half, never the private key.
// Returns null when no key is configured; the route then 404s because there
// is nothing to publish.
export async function jwksDocument(env) {
    const key = await loadReceiptKey(env);
    if (!key) return null;
    return {
        keys: [{
            kty: key.publicJwk.kty,
            crv: key.publicJwk.crv,
            x: key.publicJwk.x,
            y: key.publicJwk.y,
            kid: key.kid,
            alg: ALG,
            use: 'sig',
        }],
    };
}

// Sign one verification receipt. `claims` carries the evidence fields; this
// function owns only the standard metadata (iss/iat) and the compact JWS
// assembly. WebCrypto ECDSA already returns the raw r‖s concatenation JOSE
// expects — no DER transcoding needed.
export async function signReceipt(env, claims) {
    const key = await loadReceiptKey(env);
    if (!key) return null;
    const now = Math.floor(Date.now() / 1000);
    const payload = {
        iss: 'https://c2pa.creds.im',
        iat: now,
        ...claims,
    };
    const header = { alg: ALG, kid: key.kid, typ: 'verification-receipt+jwt' };
    const signingInput = `${b64urlText(JSON.stringify(header))}.${b64urlText(JSON.stringify(payload))}`;
    const signature = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        key.privateKey,
        new TextEncoder().encode(signingInput),
    );
    return `${signingInput}.${b64url(signature)}`;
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
