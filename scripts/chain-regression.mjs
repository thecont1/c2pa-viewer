#!/usr/bin/env bun
// Claim-generator v2 display and the manifest chain walk. No browser, no port.

import { claimGeneratorDisplay, hasValidAssetBinding, manifestChain, normalizeClaimGeneratorInfo } from '../packages/core/src/c2pa.js';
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
                label: 'c2pa.ingredient',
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

// — unattributed current failure fails closed —
// The ingredient reference omits its label (a projection shape that occurs
// when the ingredient assertion is not reflected as a labeled reference),
// while the store-level ingredientDeltas carry a CURRENT failure for an
// ingredient assertion of the parent. The exact assertion edge is invisible,
// so the failure cannot be attributed to a specific hop — but it validates
// SOME child of the parent, and the unlabeled reference is the suspect.
// Chosen behavior: fail closed. Ambiguity never resolves in favor of
// validity — the child's recorded valid signature must not be presented as
// current truth.
const ambiguousStore = {
    active_manifest: 'outer',
    validation_results: {
        activeManifest: {
            success: [{ code: 'claimSignature.validated' }],
            informational: [],
            failure: [],
        },
        ingredientDeltas: [{
            ingredientAssertionURI: 'self#jumbf=/c2pa/outer/c2pa.assertions/c2pa.ingredient',
            validationDeltas: {
                success: [],
                informational: [],
                failure: [{
                    code: 'assertion.dataHash.mismatch',
                    url: 'self#jumbf=/c2pa/outer/c2pa.assertions/c2pa.ingredient',
                    explanation: 'hash mismatch in the ingredient assertion',
                }],
            },
        }],
    },
    manifests: {
        outer: {
            title: 'outer.jpg',
            claim_generator: 'outer/1',
            signature_info: { issuer: 'Root CA', common_name: 'Root Signer', time: '2024-01-02T03:04:05Z' },
            ingredients: [{
                title: 'child.jpg',
                // label deliberately omitted — the projection shape under test
                relationship: 'parentOf',
                active_manifest: 'child',
                validation_results: {
                    activeManifest: {
                        success: [{ code: 'claimSignature.validated' }],
                        informational: [],
                        failure: [],
                    },
                },
            }],
        },
        child: {
            title: 'child.jpg',
            claim_generator: 'child/1',
            signature_info: { issuer: 'Child CA', common_name: 'Child Signer', time: '2024-01-01T03:04:05Z' },
            ingredients: [],
        },
    },
};
const ambiguousChain = manifestChain(ambiguousStore);
check('unattributed current failure fails closed: child recorded valid is not current truth',
    ambiguousChain.length === 2 && ambiguousChain[1].signature === 'invalid'
    && ambiguousChain[1].failure_codes.includes('assertion.dataHash.mismatch'),
    JSON.stringify(ambiguousChain[1] && { signature: ambiguousChain[1].signature, failures: ambiguousChain[1].failure_codes }));

// control: when the parent DOES carry a reference claiming the entry's exact
// assertion label, attribution is exact — an unrelated unlabeled sibling hop
// is not poisoned by another edge's failure.
const exoneratedStore = JSON.parse(JSON.stringify(ambiguousStore));
exoneratedStore.manifests.outer.ingredients.push({
    title: 'sibling.jpg',
    label: 'c2pa.ingredient',
    relationship: 'parentOf',
    active_manifest: 'sibling',
    validation_results: {
        activeManifest: {
            success: [{ code: 'claimSignature.validated' }],
            informational: [],
            failure: [],
        },
    },
});
exoneratedStore.manifests.sibling = {
    title: 'sibling.jpg',
    claim_generator: 'sibling/1',
    signature_info: { issuer: 'Sibling CA', common_name: 'Sibling Signer', time: '2024-01-01T03:04:05Z' },
    ingredients: [],
};
const exoneratedChain = manifestChain(exoneratedStore);
const childNode = exoneratedChain.find((n) => n.label === 'child');
const siblingNode = exoneratedChain.find((n) => n.label === 'sibling');
check('exact attribution exonerates the unlabeled sibling hop',
    childNode && childNode.signature !== 'invalid'
    && siblingNode && siblingNode.signature === 'invalid'
    && siblingNode.failure_codes.includes('assertion.dataHash.mismatch'),
    JSON.stringify({ child: childNode && childNode.signature, sibling: siblingNode && siblingNode.signature }));


// — Map-backed manifest stores index references identically —
// lookupManifest already reads either backing; the indexing logic must too,
// or a Map-backed store silently enumerates zero references and every
// current failure attribution is dropped. The test store carries real
// ingredientDeltas with exact assertion attribution: broken indexing drops
// the failure entirely and the sibling reads valid — so this comparison is
// not vacuous.
{
    const plain = manifestChain(exoneratedStore);
    const plainSibling = plain.find((n) => n.label === 'sibling');
    const mapStore = { ...exoneratedStore, manifests: new Map(Object.entries(exoneratedStore.manifests)) };
    const mapped = manifestChain(mapStore);
    const mappedSibling = mapped.find((n) => n.label === 'sibling');
    check('Map-backed store indexes references for failure attribution',
        mappedSibling && plainSibling
        && mappedSibling.signature === 'invalid' && plainSibling.signature === 'invalid'
        && JSON.stringify(mappedSibling.failure_codes) === JSON.stringify(plainSibling.failure_codes),
        JSON.stringify(mappedSibling && { signature: mappedSibling.signature, failures: mappedSibling.failure_codes }));
}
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

// ---------------------------------------------------------------------------
// Recorded-vs-current reconciliation: ingredientDeltas must dominate the
// stored snapshot. Constructed against the c2pa-rs serialization contract:
//   ingredientAssertionURI = self#jumbf=/c2pa/<parent-label>/c2pa.assertions/c2pa.ingredient[.vN][__k]
//   failure status urls    = self#jumbf=/c2pa/<hop-label>/...
// ---------------------------------------------------------------------------

const deltaStore = {
    active_manifest: 'outer',
    validation_results: {
        activeManifest: {
            success: [{ code: 'claimSignature.validated' }, { code: 'signingCredential.trusted' }],
            informational: [],
            failure: [],
        },
        ingredientDeltas: [
            {
                ingredientAssertionURI: 'self#jumbf=/c2pa/outer/c2pa.assertions/c2pa.ingredient',
                validationDeltas: {
                    success: [],
                    informational: [],
                    failure: [{
                        code: 'claimSignature.mismatch',
                        url: 'self#jumbf=/c2pa/parent/c2pa.signature',
                    }],
                },
            },
        ],
    },
    manifests: {
        outer: {
            title: 'outer.jpg',
            ingredients: [{
                title: 'parent.jpg',
                relationship: 'parentOf',
                active_manifest: 'parent',
                validation_results: {
                    activeManifest: {
                        // the recorded snapshot says everything was fine at sign time
                        success: [{ code: 'claimSignature.validated' }, { code: 'signingCredential.trusted' }],
                        informational: [],
                        failure: [],
                    },
                },
            }],
        },
        parent: { title: 'parent.jpg', ingredients: [] },
    },
};
const deltaChain = manifestChain(deltaStore);
check('assertion-matched current failure invalidates the hop', deltaChain[1].signature === 'invalid');
check('current failure surfaces in hop failure_codes', deltaChain[1].failure_codes.includes('claimSignature.mismatch'));
check('root hop is untouched by ingredient deltas', deltaChain[0].signature === 'valid' && deltaChain[0].signer_trust === 'trusted');

// assertion identity: the second ingredient carries the c2pa.ingredient.v3__1
// assertion label — a failure on it must not bleed into the first ingredient's hop.
const twoIngredientStore = {
    active_manifest: 'outer',
    validation_results: {
        activeManifest: { success: [{ code: 'claimSignature.validated' }], failure: [] },
        ingredientDeltas: [
            {
                ingredientAssertionURI: 'self#jumbf=/c2pa/outer/c2pa.assertions/c2pa.ingredient.v3__1',
                validationDeltas: {
                    success: [], informational: [],
                    failure: [{ code: 'assertion.dataHash.mismatch', url: 'self#jumbf=/c2pa/second/c2pa.assertions/c2pa.dataHash' }],
                },
            },
        ],
    },
    manifests: {
        outer: {
            title: 'outer.jpg',
            ingredients: [
                {
                    title: 'first.jpg', label: 'c2pa.ingredient.v3', relationship: 'componentOf', active_manifest: 'first',
                    validation_results: { activeManifest: { success: [{ code: 'claimSignature.validated' }], failure: [] } },
                },
                {
                    title: 'second.jpg', label: 'c2pa.ingredient.v3__1', relationship: 'componentOf', active_manifest: 'second',
                    validation_results: { activeManifest: { success: [{ code: 'claimSignature.validated' }], failure: [] } },
                },
            ],
        },
        first: { title: 'first.jpg', ingredients: [] },
        second: { title: 'second.jpg', ingredients: [] },
    },
};
const twoChain = manifestChain(twoIngredientStore);
const firstHop = twoChain.find((n) => n.label === 'first');
const secondHop = twoChain.find((n) => n.label === 'second');
check('unmatched sibling hop keeps its recorded validity', firstHop && firstHop.signature === 'valid');
check('assertion-matched sibling is invalidated', secondHop && secondHop.signature === 'invalid');

// url-scan correlation: a delta entry whose assertion URI does not identity-
// match (here: unparseable) still invalidates the hop whose manifest label
// appears in the failure url.
const urlScanStore = JSON.parse(JSON.stringify(twoIngredientStore));
urlScanStore.validation_results.ingredientDeltas[0].ingredientAssertionURI = 'self#jumbf=unexpected-format';
const urlScanChain = manifestChain(urlScanStore);
const urlSecond = urlScanChain.find((n) => n.label === 'second');
check('url scan invalidates even without an assertion match', urlSecond && urlSecond.signature === 'invalid');
const urlFirst = urlScanChain.find((n) => n.label === 'first');
check('url scan does not bleed across siblings', urlFirst && urlFirst.signature === 'valid');

// URI-only identification: the failure status url points at the parent's
// ingredient assertion (the realistic shape), never inside either child's
// manifest namespace, so only the assertion identity can correlate the delta.
// Position compression is the hazard: the unsuffixed ingredient assertion is
// absent, the survivors c2pa.ingredient.v3__1/__2 compress into array
// positions 0/1, and a positional reading of the instance number would assign
// the failure to the wrong survivor.
const compressedStore = {
    active_manifest: 'outer',
    validation_results: {
        activeManifest: { success: [{ code: 'claimSignature.validated' }], failure: [] },
        ingredientDeltas: [
            {
                ingredientAssertionURI: 'self#jumbf=/c2pa/outer/c2pa.assertions/c2pa.ingredient.v3__1',
                validationDeltas: {
                    success: [], informational: [],
                    failure: [{
                        code: 'claimSignature.mismatch',
                        url: 'self#jumbf=/c2pa/outer/c2pa.assertions/c2pa.ingredient.v3__1',
                    }],
                },
            },
        ],
    },
    manifests: {
        outer: {
            title: 'outer.jpg',
            ingredients: [
                {
                    title: 'survivor-a.jpg', label: 'c2pa.ingredient.v3__1', relationship: 'componentOf', active_manifest: 'survivorA',
                    validation_results: { activeManifest: { success: [{ code: 'claimSignature.validated' }], failure: [] } },
                },
                {
                    title: 'survivor-b.jpg', label: 'c2pa.ingredient.v3__2', relationship: 'componentOf', active_manifest: 'survivorB',
                    validation_results: { activeManifest: { success: [{ code: 'claimSignature.validated' }], failure: [] } },
                },
            ],
        },
        survivorA: { title: 'survivor-a.jpg', ingredients: [] },
        survivorB: { title: 'survivor-b.jpg', ingredients: [] },
    },
};
const compressedChain = manifestChain(compressedStore);
const survA = compressedChain.find((n) => n.label === 'survivorA');
const survB = compressedChain.find((n) => n.label === 'survivorB');
check('uri-only failure invalidates the assertion-identified hop', survA && survA.signature === 'invalid');
check('uri-only failure does not move to the compressed position sibling', survB && survB.signature === 'valid');
check('uri-only failure surfaces in failure_codes', survA && survA.failure_codes.includes('claimSignature.mismatch'));

// Multi-reference merging: X is an ingredient of two different parents. The
// current failure is keyed to the reference inside parentB only, and its
// status url again identifies no child. Whichever reference the walk follows
// first, the single row for X must report the failure — the row merges the
// current failures of every incoming reference.
const multiRefStore = {
    active_manifest: 'root',
    validation_results: {
        activeManifest: { success: [{ code: 'claimSignature.validated' }], failure: [] },
        ingredientDeltas: [
            {
                ingredientAssertionURI: 'self#jumbf=/c2pa/parentB/c2pa.assertions/c2pa.ingredient.v3',
                validationDeltas: {
                    success: [], informational: [],
                    failure: [{
                        code: 'claimSignature.mismatch',
                        url: 'self#jumbf=/c2pa/parentB/c2pa.assertions/c2pa.ingredient.v3',
                    }],
                },
            },
        ],
    },
    manifests: {
        root: {
            title: 'root.jpg',
            ingredients: [
                { title: 'pa', label: 'c2pa.ingredient.v3', relationship: 'componentOf', active_manifest: 'parentA' },
                { title: 'pb', label: 'c2pa.ingredient.v3__1', relationship: 'componentOf', active_manifest: 'parentB' },
            ],
        },
        parentA: {
            title: 'pa.jpg',
            ingredients: [{
                title: 'x-via-a', label: 'c2pa.ingredient.v3', relationship: 'componentOf', active_manifest: 'X',
                validation_results: { activeManifest: { success: [{ code: 'claimSignature.validated' }], failure: [] } },
            }],
        },
        parentB: {
            title: 'pb.jpg',
            ingredients: [{
                title: 'x-via-b', label: 'c2pa.ingredient.v3', relationship: 'componentOf', active_manifest: 'X',
                validation_results: { activeManifest: { success: [{ code: 'claimSignature.validated' }], failure: [] } },
            }],
        },
        X: { title: 'x.jpg', ingredients: [] },
    },
};
const multiRefChain = manifestChain(multiRefStore);
const multiXRows = multiRefChain.filter((n) => n.label === 'X');
check('multi-referenced manifest rows exactly once', multiXRows.length === 1);
check('row merges the failure of the reference the walk did not follow first',
    multiXRows.length === 1 && multiXRows[0].signature === 'invalid' && multiXRows[0].failure_codes.includes('claimSignature.mismatch'));

// Same graph, failure keyed to the reference inside parentA instead: merging
// must be symmetric, not an artifact of which parent carries the delta.
const multiRefFlipped = JSON.parse(JSON.stringify(multiRefStore));
multiRefFlipped.validation_results.ingredientDeltas[0].ingredientAssertionURI = 'self#jumbf=/c2pa/parentA/c2pa.assertions/c2pa.ingredient.v3';
multiRefFlipped.validation_results.ingredientDeltas[0].validationDeltas.failure[0].url = 'self#jumbf=/c2pa/parentA/c2pa.assertions/c2pa.ingredient.v3';
const flippedChain = manifestChain(multiRefFlipped);
const flippedX = flippedChain.filter((n) => n.label === 'X');
check('row merges the failure of the first-followed reference too',
    flippedX.length === 1 && flippedX[0].signature === 'invalid');

// A failure keyed to no reference of X at all must not reach its row: merging
// widens within the incoming references, never beyond them.
const multiRefClean = JSON.parse(JSON.stringify(multiRefStore));
multiRefClean.validation_results.ingredientDeltas[0].ingredientAssertionURI = 'self#jumbf=/c2pa/root/c2pa.assertions/c2pa.ingredient.v3';
multiRefClean.validation_results.ingredientDeltas[0].validationDeltas.failure[0].url = 'self#jumbf=/c2pa/root/c2pa.assertions/c2pa.ingredient.v3';
const cleanX = manifestChain(multiRefClean).filter((n) => n.label === 'X');
check('failure on an unrelated reference does not reach the row',
    cleanX.length === 1 && cleanX[0].signature === 'valid');

// trust dominance: recorded trusted + current untrusted resolves untrusted.
const trustStore = JSON.parse(JSON.stringify(deltaStore));
trustStore.validation_results.ingredientDeltas[0].validationDeltas.failure = [
    { code: 'signingCredential.untrusted', url: 'self#jumbf=/c2pa/parent/c2pa.signature' },
];
const trustChain = manifestChain(trustStore);
check('current untrusted dominates recorded trusted', trustChain[1].signer_trust === 'untrusted');
check('tolerated untrusted failure does not invalidate signature', trustChain[1].signature === 'valid');

// no current failure -> stored success stands (the pre-fix behavior is the
// correct behavior in the absence of contradicting current evidence).
const cleanStore = JSON.parse(JSON.stringify(deltaStore));
cleanStore.validation_results.ingredientDeltas[0].validationDeltas.failure = [];
const cleanChain = manifestChain(cleanStore);
check('stored success stands when no current failure exists', cleanChain[1].signature === 'valid' && cleanChain[1].signer_trust === 'trusted');

// Shallow re-expansion: a node first reached at the depth cap is rowed but
// not expanded; a later shallower path must still reach its children. Build
// a chain deep1 -> deep2 -> ... -> X at depth 16 with X parented to Y, plus
// a direct root ingredient to X. Y must appear exactly once either way.
const deepManifests = { root: { title: 'root.jpg', ingredients: [
    { title: 'd1', relationship: 'parentOf', active_manifest: 'deep1' },
    { title: 'x-direct', relationship: 'componentOf', active_manifest: 'X' },
] } };
let prev = 'deep1';
deepManifests.deep1 = { title: 'd1', ingredients: [] };
for (let i = 1; i <= 14; i++) {
    const cur = `deep${i + 1}`;
    deepManifests[prev].ingredients = [{ title: cur, relationship: 'parentOf', active_manifest: cur }];
    deepManifests[cur] = { title: cur, ingredients: [] };
    prev = cur;
}
deepManifests[prev].ingredients = [{ title: 'x-deep', relationship: 'parentOf', active_manifest: 'X' }];
deepManifests.X = { title: 'x.jpg', ingredients: [{ title: 'y', relationship: 'parentOf', active_manifest: 'Y' }] };
deepManifests.Y = { title: 'y.jpg', ingredients: [] };
const deepChain = manifestChain({ active_manifest: 'root', manifests: deepManifests });
const yRows = deepChain.filter((n) => n.label === 'Y');
const xRows = deepChain.filter((n) => n.label === 'X');
check('deeply-then-shallowly reached node still expands', yRows.length === 1);
check('re-expanded node rows exactly once', xRows.length === 1);

function provenanceVerificationLabel(state, failureCodes, includeValidation = true) {
    const validation = includeValidation
        ? { results: { failure: failureCodes.map((code) => ({ code })) } }
        : null;
    const out = formatProvenanceForWeb({
        basic_info: {},
        signature_info: {},
        validation_state: state,
        actions: [],
        actions_completeness: null,
    }, validation);
    return out[out.length - 1] && out[out.length - 1].verification;
}

check('invalid without detail keeps the legacy signature-invalid fallback',
    provenanceVerificationLabel('Invalid', [], false) === 'Signature Invalid');
check('claim-signature failure remains signature invalid',
    provenanceVerificationLabel('Invalid', ['claimSignature.mismatch']) === 'Signature Invalid');
check('asset-binding failure is not mislabeled as a signature failure',
    provenanceVerificationLabel('Invalid', ['assertion.dataHash.mismatch']) === 'Asset Binding Failed');
check('asset-binding family recognition is not dataHash-only',
    provenanceVerificationLabel('Invalid', ['assertion.bmffHash.mismatch']) === 'Asset Binding Failed');
check('signer trust failure is distinguished from signature cryptography',
    provenanceVerificationLabel('Invalid', ['signingCredential.untrusted']) === 'Signer Not Trusted');
check('mixed signer-trust and validation failures are not mislabeled as trust-only',
    provenanceVerificationLabel('Invalid', ['assertion.hashedURI.mismatch', 'signingCredential.untrusted']) === 'Validation Failed');
check('mixed signer-trust and validation failures are order-independent',
    provenanceVerificationLabel('Invalid', ['signingCredential.untrusted', 'assertion.hashedURI.mismatch']) === 'Validation Failed');
check('other validation failure remains honestly generic',
    provenanceVerificationLabel('Invalid', ['assertion.hashedURI.mismatch']) === 'Validation Failed');

const validationWith = (success, failure = [], informational = []) => ({
    results: {
        success: success.map((code) => ({ code })),
        informational: informational.map((code) => ({ code })),
        failure: failure.map((code) => ({ code })),
    },
});
check('explicit hard-binding match is a validated asset binding',
    hasValidAssetBinding(validationWith(['assertion.dataHash.match'])) === true);
check('bmff hard-binding match is a validated asset binding',
    hasValidAssetBinding(validationWith(['assertion.bmffHash.match'])) === true);
check('absent hard-binding evidence is not a pass',
    hasValidAssetBinding(validationWith([], [])) === false);
check('a hard-binding failure dominates a recorded match',
    hasValidAssetBinding(validationWith(['assertion.dataHash.match'], ['assertion.dataHash.mismatch'])) === false);
check('additional data-hash exclusions exclude XMP lineage evidence',
    hasValidAssetBinding(validationWith(['assertion.dataHash.match'], [], ['assertion.dataHash.additionalExclusionsPresent'])) === false);

if (failed) {
    console.error(`${failed} failed`);
    process.exit(1);
}
console.log('chain regression passed');
