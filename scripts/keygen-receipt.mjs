// keygen-receipt.mjs — generate an ES256 verification-receipt signing key.
//
//   bun scripts/keygen-receipt.mjs
//
// Prints the private JWK (set as the RECEIPT_SIGNING_KEY secret, e.g.
// `wrangler secret put RECEIPT_SIGNING_KEY` or in api/.dev.vars for local
// development) and the public JWK for reference. The public half is what
// GET /v1/jwks.json publishes; the private half must never be committed.
// Non-production-host deployments should also set RECEIPT_ISSUER to their
// own absolute HTTPS origin; it defaults to https://c2pa.creds.im.

const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
);
const privateJwk = await crypto.subtle.exportKey('jwk', privateKey);
const publicJwk = await crypto.subtle.exportKey('jwk', publicKey);

console.log('RECEIPT_SIGNING_KEY (private — secret, never commit):');
console.log(JSON.stringify(privateJwk));
console.log('\nPublic JWK (reference — the service publishes this itself):');
console.log(JSON.stringify({ kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y }));
