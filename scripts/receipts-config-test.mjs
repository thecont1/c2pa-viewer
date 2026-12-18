#!/usr/bin/env bun
// receipts-config-test.mjs — focused unit coverage for receipt issuer and
// fail-closed signing-key configuration validation.

import { jwksDocument, receiptIssuer, signReceipt, validateReceiptConfiguration } from '../api/src/receipts.js';

let failures = 0;
function check(name, pass, detail = '') {
    console.log(`${pass ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!pass) failures++;
}

async function expectReject(name, fn, pattern) {
    try {
        await fn();
        check(name, false, 'expected rejection, got success');
    } catch (e) {
        const message = e && e.message ? e.message : String(e);
        check(name, pattern.test(message), message.slice(0, 120));
    }
}

function payloadOf(jws) {
    return JSON.parse(Buffer.from(jws.split('.')[1], 'base64url').toString('utf8'));
}

const keypair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
);
const privateJwk = JSON.stringify(await crypto.subtle.exportKey('jwk', keypair.privateKey));
const retiredPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
);
const retiredPublicJwk = await crypto.subtle.exportKey('jwk', retiredPair.publicKey);
const retiredKeysJson = JSON.stringify([retiredPublicJwk]);
const mismatchedJwk = JSON.parse(privateJwk);
{
    const other = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
    );
    const otherPublic = await crypto.subtle.exportKey('jwk', other.publicKey);
    mismatchedJwk.x = otherPublic.x;
    mismatchedJwk.y = otherPublic.y;
}

check('absent receipt key is an intentional unavailable feature, not a startup error',
    (await validateReceiptConfiguration({})) === false);

{
    const originalError = console.error;
    console.error = () => {};
    try {
        await expectReject('malformed receipt key JSON fails closed',
            () => validateReceiptConfiguration({ RECEIPT_SIGNING_KEY: 'not-json' }),
            /configured but invalid/);
        await expectReject('empty receipt key value is misconfiguration, not intentional absence',
            () => validateReceiptConfiguration({ RECEIPT_SIGNING_KEY: '' }),
            /configured but invalid/);
        await expectReject('receipt key without private/public EC material fails closed',
            () => validateReceiptConfiguration({ RECEIPT_SIGNING_KEY: JSON.stringify({ kty: 'EC', crv: 'P-256' }) }),
            /configured but invalid/);
        await expectReject('receipt key with mismatched public coordinates fails closed',
            () => validateReceiptConfiguration({ RECEIPT_SIGNING_KEY: JSON.stringify(mismatchedJwk) }),
            /configured but invalid/);
    } finally {
        console.error = originalError;
    }
}

await expectReject('non-URL receipt issuer fails closed',
    () => validateReceiptConfiguration({ RECEIPT_SIGNING_KEY: privateJwk, RECEIPT_ISSUER: 'not-a-url' }),
    /absolute URL/);
await expectReject('non-loopback http receipt issuer fails closed',
    () => validateReceiptConfiguration({ RECEIPT_SIGNING_KEY: privateJwk, RECEIPT_ISSUER: 'http://verifier.example.test' }),
    /https URL/);
await expectReject('receipt issuer with query fails closed',
    () => validateReceiptConfiguration({ RECEIPT_SIGNING_KEY: privateJwk, RECEIPT_ISSUER: 'https://verifier.example.test/?x=1' }),
    /query/);
await expectReject('receipt issuer with a path fails closed',
    () => validateReceiptConfiguration({ RECEIPT_SIGNING_KEY: privateJwk, RECEIPT_ISSUER: 'https://verifier.example.test/api' }),
    /without a path/);

check('valid private JWK passes configuration validation',
    (await validateReceiptConfiguration({ RECEIPT_SIGNING_KEY: privateJwk })) === true);
check('custom https issuer passes configuration validation',
    (await validateReceiptConfiguration({ RECEIPT_SIGNING_KEY: privateJwk, RECEIPT_ISSUER: 'https://verifier.example.test' })) === true);
check('loopback http issuer is allowed for local development',
    receiptIssuer({ RECEIPT_ISSUER: 'http://localhost:8787' }) === 'http://localhost:8787');
check('dotted-quad loopback IPv4 issuer is allowed for local development',
    receiptIssuer({ RECEIPT_ISSUER: 'http://127.0.0.1:8787' }) === 'http://127.0.0.1:8787');
check('non-standard 127/8 loopback IPv4 issuer is allowed for local development',
    receiptIssuer({ RECEIPT_ISSUER: 'http://127.53.1.1:8787' }) === 'http://127.53.1.1:8787');
await expectReject('a hostname merely beginning with 127. is not loopback',
    () => receiptIssuer({ RECEIPT_ISSUER: 'http://127.attacker.example.test' }),
    /https URL/);
await expectReject('a numeric hostname outside 127/8 is not loopback',
    () => receiptIssuer({ RECEIPT_ISSUER: 'http://128.0.0.1' }),
    /https URL/);
check('receipt issuer is canonicalized as an origin',
    receiptIssuer({ RECEIPT_ISSUER: 'https://Verifier.EXAMPLE.test/' }) === 'https://verifier.example.test',
    receiptIssuer({ RECEIPT_ISSUER: 'https://Verifier.EXAMPLE.test/' }));

const custom = await signReceipt(
    { RECEIPT_SIGNING_KEY: privateJwk, RECEIPT_ISSUER: 'https://verifier.example.test' },
    { result: 'trusted' },
);
check('signed receipt uses the configured issuer',
    payloadOf(custom).iss === 'https://verifier.example.test',
    payloadOf(custom).iss);

const fallback = await signReceipt({ RECEIPT_SIGNING_KEY: privateJwk }, { result: 'trusted' });
check('signed receipt defaults to the production issuer',
    payloadOf(fallback).iss === 'https://c2pa.creds.im',
    payloadOf(fallback).iss);

const retiredOnly = await jwksDocument({ RECEIPT_RETIRED_KEYS: retiredKeysJson });
check('JWKS publishes retired public keys even when active signing is disabled',
    !!retiredOnly && retiredOnly.keys.length === 1 && typeof retiredOnly.keys[0].kid === 'string'
        && retiredOnly.keys[0].kid.length > 0
        && retiredOnly.keys[0].x === retiredPublicJwk.x && !('d' in retiredOnly.keys[0]),
    retiredOnly ? `keys=${retiredOnly.keys.length}` : 'null document');

const activeAndRetired = await jwksDocument({ RECEIPT_SIGNING_KEY: privateJwk, RECEIPT_RETIRED_KEYS: retiredKeysJson });
check('JWKS publishes active and retired public keys without private scalars',
    !!activeAndRetired && activeAndRetired.keys.length === 2
        && activeAndRetired.keys.every((entry) => entry.use === 'sig' && !('d' in entry)),
    activeAndRetired ? `keys=${activeAndRetired.keys.length}` : 'null document');

check('JWKS is absent only when neither active nor retired keys exist',
    (await jwksDocument({})) === null);

if (failures) {
    console.error(`receipts-config: ${failures} failure(s)`);
    process.exit(1);
}
console.log('receipts-config: all pass');
