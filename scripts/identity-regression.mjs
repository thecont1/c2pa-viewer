#!/usr/bin/env bun
// Regression cases for CAWG identity assertion extraction. Synthetic stores
// exercise outcome branches and instance/URL scoping the single signed fixture cannot.

import { extractIdentity } from '../packages/core/src/c2pa.js';

let failed = 0;
function check(name, cond) {
    if (cond) console.log(`ok  ${name}`);
    else { failed += 1; console.error(`FAIL ${name}`); }
}

function identityData(sigType = 'cawg.x509.cose') {
    return {
        signer_payload: {
            sig_type: sigType,
            referenced_assertions: [
                { url: 'self#jumbf=c2pa.assertions/c2pa.actions.v2', hash: [1], alg: 'sha256' },
                { url: 'self#jumbf=c2pa.assertions/c2pa.hash.data', hash: [2], alg: 'sha256' },
            ],
        },
        signature: [1, 2, 3],
    };
}

function makeStore({ assertions = [], success = [], informational = [], failure = [] }) {
    return {
        active_manifest: 'm',
        validation_results: {
            activeManifest: { success, informational, failure },
        },
        manifests: {
            m: {
                title: 'm.jpg',
                ingredients: [],
                assertions,
            },
        },
    };
}

const x509 = { label: 'cawg.identity', data: identityData() };
const baseUrl = 'self#jumbf=/c2pa/urn:uuid:test/c2pa.assertions/cawg.identity';

const untrusted = extractIdentity(makeStore({
    assertions: [x509],
    success: [
        { code: 'cawg.x509.signature.validated', url: baseUrl },
        { code: 'cawg.identity.well-formed', url: baseUrl },
    ],
    failure: [{ code: 'cawg.x509.credential.untrusted', url: baseUrl }],
}));
check('x509 untrusted outcome and parsed fields', untrusted.length === 1
    && untrusted[0].sig_type === 'cawg.x509.cose'
    && untrusted[0].kind === 'x509'
    && untrusted[0].outcome === 'untrusted'
    && untrusted[0].named_actor === null
    && JSON.stringify(untrusted[0].referenced_assertions) === JSON.stringify(['c2pa.actions.v2', 'c2pa.hash.data']));
check('x509 codes omit non-portable wasm-absent signature success', JSON.stringify(untrusted[0].codes) === JSON.stringify(['cawg.identity.well-formed', 'cawg.x509.credential.untrusted']));
check('identity key order is stable', JSON.stringify(Object.keys(untrusted[0])) === JSON.stringify(['label', 'sig_type', 'kind', 'referenced_assertions', 'named_actor', 'outcome', 'codes']));

const legacyGeneric = extractIdentity(makeStore({
    assertions: [x509],
    success: [{ code: 'cawg.identity.well-formed', url: baseUrl }],
    failure: [{ code: 'signingCredential.untrusted', url: baseUrl }],
}));
check('legacy generic scoped untrusted normalizes to x509 credential code', legacyGeneric[0].outcome === 'untrusted'
    && legacyGeneric[0].codes.includes('cawg.x509.credential.untrusted'));

const trusted = extractIdentity(makeStore({
    assertions: [x509],
    success: [
        { code: 'cawg.x509.credential.trusted', url: baseUrl },
        { code: 'cawg.identity.well-formed', url: baseUrl },
    ],
}));
check('trusted x509 credential outcome', trusted[0].outcome === 'trusted');

const invalid = extractIdentity(makeStore({
    assertions: [x509],
    failure: [
        { code: 'cawg.x509.signature.mismatch', url: baseUrl },
        { code: 'cawg.x509.credential.untrusted', url: baseUrl },
    ],
}));
check('non-trust failure wins as invalid', invalid[0].outcome === 'invalid');

const wellFormed = extractIdentity(makeStore({
    assertions: [x509],
    success: [{ code: 'cawg.identity.well-formed', url: baseUrl }],
}));
check('well-formed only outcome', wellFormed[0].outcome === 'well_formed');

const unknown = extractIdentity(makeStore({ assertions: [x509] }));
check('no scoped codes is unknown', unknown[0].outcome === 'unknown' && unknown[0].codes.length === 0);

const instancedAssertion = {
    label: 'cawg.identity',
    instance: 1,
    data: identityData(),
};
const instanced = extractIdentity(makeStore({
    assertions: [instancedAssertion],
    success: [{ code: 'cawg.identity.well-formed', url: `${baseUrl}__1` }],
    failure: [{ code: 'cawg.x509.signature.mismatch', url: baseUrl }],
}));
check('instance suffix labels scope validation codes exactly', instanced[0].label === 'cawg.identity__1'
    && instanced[0].outcome === 'well_formed'
    && JSON.stringify(instanced[0].codes) === JSON.stringify(['cawg.identity.well-formed']));

const icaData = {
    issuer: 'did:web:identity.example',
    verifiedIdentities: [{
        type: 'cawg.social_media',
        name: 'Example Person',
        username: 'example',
        uri: 'https://social.example/example',
        provider: { id: 'https://social.example', name: 'Social Example' },
    }],
    c2paAsset: {
        sig_type: 'cawg.identity_claims_aggregation',
        referenced_assertions: [{ url: 'self#jumbf=c2pa.assertions/c2pa.hash.data' }],
    },
};
const ica = extractIdentity(makeStore({
    assertions: [{ label: 'cawg.identity', data: icaData }],
    success: [{ code: 'cawg.ica.credential_valid', url: baseUrl }],
}));
check('ICA kind, trusted outcome, and named actor decode', ica[0].kind === 'identity_claims_aggregation'
    && ica[0].outcome === 'trusted'
    && ica[0].named_actor.name === 'Example Person'
    && ica[0].named_actor.issuer === 'did:web:identity.example'
    && ica[0].named_actor.verified_identities[0].username === 'example'
    && ica[0].named_actor.verified_identities[0].provider.name === 'Social Example');

const otherAssertionScoped = extractIdentity(makeStore({
    assertions: [x509],
    failure: [{ code: 'cawg.x509.signature.mismatch', url: 'self#jumbf=/c2pa/urn:uuid:test/c2pa.assertions/cawg.identity__9' }],
}));
check('codes for another identity instance do not leak', otherAssertionScoped[0].outcome === 'unknown' && otherAssertionScoped[0].codes.length === 0);

const noIdentity = extractIdentity(makeStore({ assertions: [] }));
check('manifest without identity returns empty array', Array.isArray(noIdentity) && noIdentity.length === 0);
check('missing manifest returns null', extractIdentity({ manifests: {} }) === null);

if (failed) process.exit(1);
console.log('identity regression passed');
