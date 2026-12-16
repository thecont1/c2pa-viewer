#!/usr/bin/env bun
// Claim-generator v2 display and the manifest chain walk. No browser, no port.

import { claimGeneratorDisplay, manifestChain, normalizeClaimGeneratorInfo } from '../packages/core/src/c2pa.js';
import { formatProvenanceForWeb } from '../packages/core/src/c2pa.js';

let failed = 0;
function check(name, cond) {
    if (cond) console.log(`ok  ${name}`);
    else { failed += 1; console.error(`FAIL ${name}`); }
}

const info = normalizeClaimGeneratorInfo([
    { name: 'c2pa cawg test', version: '0.58.0', 'org.contentauth.c2pa_rs': '0.58.0' },
]);
check('info keeps name and version', info.length === 1 && info[0].name === 'c2pa cawg test' && info[0].version === '0.58.0');
check('info display', claimGeneratorDisplay(info) === 'c2pa cawg test 0.58.0');

const rows = formatProvenanceForWeb({
    basic_info: { claim_generator: null, claim_generator_info: info },
    signature_info: {},
    validation_state: 'Valid',
    actions: [],
    actions_completeness: null,
});
check('missing v1 string still emits a Claim Generator row', rows.some((row) => row.name === 'Claim Generator' && row.generator === 'c2pa cawg test 0.58.0'));

const v1 = formatProvenanceForWeb({
    basic_info: {
        claim_generator: 'make_test_images/0.26.0 c2pa-rs/0.26.0',
        claim_generator_info: info,
    },
    signature_info: {},
    validation_state: 'Valid',
    actions: [],
});
const genRows = v1.filter((row) => row.name === 'Claim Generator');
check('v1 string wins over claim_generator_info', genRows.length === 1 && genRows[0].generator.startsWith('Make Test Images'));

const chain = manifestChain({
    active_manifest: 'outer',
    manifests: {
        outer: {
            title: 'outer.jpg',
            claim_generator: 'outer/1',
            ingredients: [{ title: 'parent.jpg', format: 'image/jpeg', relationship: 'parentOf', active_manifest: 'parent' }],
        },
        parent: {
            title: 'parent.jpg',
            claim_generator: null,
            ingredients: [],
            validation_state: 'Invalid',
        },
    },
});
check('chain walks the parent hop', chain.length === 2 && chain[0].label === 'outer' && chain[1].label === 'parent' && chain[1].via === 'parentOf' && chain[1].depth === 1);

const missing = manifestChain({
    active_manifest: 'only',
    manifests: {
        only: {
            title: 'only.jpg',
            ingredients: [{ title: 'gone.jpg', relationship: 'parentOf', active_manifest: 'gone' }],
        },
    },
});
check('missing hop is recorded', missing.length === 2 && missing[1].missing === true && missing[1].label === 'gone');

const verdictStore = {
    active_manifest: 'outer',
    validation_results: {
        activeManifest: {
            success: [{ code: 'claimSignature.validated' }, { code: 'signingCredential.trusted' }],
            informational: [],
            failure: [],
        },
    },
    manifests: {
        outer: {
            title: 'outer.jpg',
            claim_generator: 'outer/1',
            signature_info: { issuer: 'Root CA', common_name: 'Root Signer', time: '2024-01-02T03:04:05Z' },
            ingredients: [{
                title: 'parent.jpg',
                relationship: 'parentOf',
                active_manifest: 'parent',
                validation_results: {
                    activeManifest: {
                        success: [{ code: 'claimSignature.validated' }],
                        informational: [],
                        failure: [{ code: 'assertion.dataHash.mismatch' }],
                    },
                },
            }],
        },
        parent: {
            title: 'parent.jpg',
            claim_generator: 'parent/1',
            signature_info: { issuer: 'Parent CA', common_name: 'Parent Signer', time: '2024-01-01T03:04:05Z' },
            ingredients: [],
        },
    },
};
const verdictChain = manifestChain(verdictStore);
check('node key order is stable', JSON.stringify(Object.keys(verdictChain[0])) === JSON.stringify(['label', 'depth', 'via', 'title', 'claim_generator', 'signer', 'signature', 'signer_trust', 'failure_codes', 'missing', 'ingredients']));
check('trusted root verdict', verdictChain[0].signature === 'valid' && verdictChain[0].signer_trust === 'trusted' && verdictChain[0].failure_codes.length === 0);
check('root signer fields', verdictChain[0].signer && verdictChain[0].signer.issuer === 'Root CA' && verdictChain[0].signer.common_name === 'Root Signer' && verdictChain[0].signer.signed_at === '2024-01-02T03:04:05Z');
check('tampered parent verdict', verdictChain[1].signature === 'invalid' && verdictChain[1].signer_trust === 'unknown' && verdictChain[1].failure_codes.length === 1 && verdictChain[1].failure_codes[0] === 'assertion.dataHash.mismatch');
check('parent signer fields', verdictChain[1].signer && verdictChain[1].signer.common_name === 'Parent Signer');

const legacyStore = {
    active_manifest: 'outer',
    validation_results: { activeManifest: { success: [{ code: 'claimSignature.validated' }], failure: [] } },
    manifests: {
        outer: {
            title: 'outer.jpg',
            ingredients: [{
                title: 'legacy.jpg',
                relationship: 'parentOf',
                active_manifest: 'legacy',
                validation_status: [{ code: 'claimSignature.validated' }, { code: 'signingCredential.untrusted' }],
            }],
        },
        legacy: { title: 'legacy.jpg', ingredients: [] },
    },
};
const legacyChain = manifestChain(legacyStore);
check('legacy validation_status path', legacyChain[1].signature === 'valid' && legacyChain[1].signer_trust === 'untrusted' && legacyChain[1].failure_codes.length === 1 && legacyChain[1].failure_codes[0] === 'signingCredential.untrusted');

check('missing hop verdict fields', missing[1].signer === null && missing[1].signature === 'unknown' && missing[1].signer_trust === 'unknown' && missing[1].failure_codes.length === 0);

const cawgLegacy = manifestChain({
    active_manifest: 'cawg',
    validation_results: {
        activeManifest: {
            success: [{ code: 'claimSignature.validated' }],
            failure: [
                { code: 'signingCredential.untrusted', url: 'self#jumbf=/c2pa/urn:c2pa:id/c2pa.signature' },
                { code: 'signingCredential.untrusted', url: 'self#jumbf=/c2pa/urn:c2pa:id/c2pa.assertions/cawg.identity' },
            ],
        },
    },
    manifests: { cawg: { title: 'cawg.jpg', ingredients: [] } },
});
check('legacy CAWG untrusted code is normalized', cawgLegacy[0].signature === 'valid' && cawgLegacy[0].signer_trust === 'untrusted' && JSON.stringify(cawgLegacy[0].failure_codes) === JSON.stringify(['signingCredential.untrusted', 'cawg.x509.credential.untrusted']));

const cawgModern = manifestChain({
    active_manifest: 'cawg-modern',
    validation_results: {
        activeManifest: {
            success: [{ code: 'claimSignature.validated' }],
            failure: [{ code: 'signingCredential.untrusted' }, { code: 'cawg.x509.credential.untrusted' }],
        },
    },
    manifests: { 'cawg-modern': { title: 'cawg-modern.jpg', ingredients: [] } },
});
check('CAWG failure does not invalidate claim signature', cawgModern[0].signature === 'valid' && cawgModern[0].signer_trust === 'untrusted' && JSON.stringify(cawgModern[0].failure_codes) === JSON.stringify(['signingCredential.untrusted', 'cawg.x509.credential.untrusted']));

if (failed) {
    console.error(`${failed} failed`);
    process.exit(1);
}
console.log('chain regression passed');
