// verdict-explanation-test.mjs — regression for the MCP reasoning-path builder.
//
// Synthetic VerifyResult inputs exercise each branch: the trusted/untrusted/
// invalid/no_manifest verdicts, the signature-valid-but-binding-broken
// distinction (the central nuance), chain parents, revocation states and AI
// evidence. Run directly or through `bun run test`.

import { explainVerdict } from '../api/src/verdict-explanation.js';

let failures = 0;
function check(name, cond, detail = '') {
    console.log(`${cond ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!cond) failures++;
}

function entry(code, explanation = null, url = null) {
    return { code, explanation: explanation || code, ...(url ? { url } : {}) };
}

function baseResult(overrides = {}) {
    return {
        id: 'ver_test',
        status: 'valid_untrusted',
        trust: { basis: 'none', trust_list_snapshot: 'sha256:abc', tsa_list_snapshot: null, tsa_applied: false, warnings: [] },
        validation: {
            state: 'Valid',
            success: [
                entry('claimSignature.validated'),
                entry('claimSignature.insideValidity'),
                entry('assertion.dataHash.match'),
                entry('assertion.hashedURI.match'),
                entry('timeStamp.validated'),
                entry('timeStamp.trusted'),
            ],
            failure: [entry('signingCredential.untrusted')],
            informational: [],
        },
        active_manifest: {
            label: 'urn:test',
            signer: { common_name: 'Test Signer', issuer: 'Test CA', signed_at: '2024-01-01T00:00:00Z' },
            revocation: { status: 'not_checked', detail_codes: [] },
            ai_disclosure: null,
            conforming_product: null,
        },
        provenance: [],
        metadata: {},
        asset: { sha256: 'x', mime: 'image/jpeg', bytes: 1 },
        ...overrides,
    };
}

// — valid untrusted baseline —
{
    const ex = explainVerdict(baseResult());
    check('baseline verdict mirrors status', ex.verdict === 'valid_untrusted');
    check('baseline claim_signature passes', ex.checks.find((c) => c.check === 'claim_signature').outcome === 'pass');
    check('baseline asset_binding passes', ex.checks.find((c) => c.check === 'asset_binding').outcome === 'pass');
    check('baseline signer_trust fails with untrusted cred', ex.checks.find((c) => c.check === 'signer_trust').outcome === 'fail');
    check('baseline summary explains untrusted', /valid but untrusted/i.test(ex.summary));
    check('baseline revocation not_checked', ex.checks.find((c) => c.check === 'revocation').outcome === 'not_checked');
    check('baseline single manifest ingredients not_applicable',
        ex.checks.find((c) => c.check === 'ingredients').outcome === 'not_applicable'
            || ex.checks.find((c) => c.check === 'ingredients').outcome === 'not_checked');
    check('failures carry curated severity', ex.validation_failures[0].severity === 'warning' || ex.validation_failures[0].severity === 'error',
        `severity=${ex.validation_failures[0].severity}`);
}

// — trusted —
{
    const r = baseResult({
        status: 'trusted',
        trust: { basis: 'interim_trust_list', trust_list_snapshot: 'sha256:abc', tsa_list_snapshot: null, tsa_applied: false, warnings: [] },
    });
    r.validation.success.push(entry('signingCredential.trusted'));
    r.validation.failure = [];
    const ex = explainVerdict(r);
    const trust = ex.checks.find((c) => c.check === 'signer_trust');
    check('trusted signer_trust passes', trust.outcome === 'pass');
    check('trusted matched_list is interim', trust.matched_list === 'interim_trust_list');
    check('trusted summary says trusted', /^Trusted:/.test(ex.summary));
}

// — tampered: signature valid but binding broken (the central nuance) —
{
    const r = baseResult({ status: 'invalid' });
    r.validation.success = r.validation.success.filter((e) => e.code !== 'assertion.dataHash.match');
    r.validation.failure.push(entry('assertion.dataHash.mismatch'));
    const ex = explainVerdict(r);
    check('tampered claim_signature still passes', ex.checks.find((c) => c.check === 'claim_signature').outcome === 'pass');
    check('tampered asset_binding fails', ex.checks.find((c) => c.check === 'asset_binding').outcome === 'fail');
    check('tampered summary names modification after signing', /modification after signing/.test(ex.summary), ex.summary.slice(0, 80));
    check('tampered summary does not blame ingredients', !/ingredient/i.test(ex.summary));
}

// — no manifest —
{
    const r = baseResult({ status: 'no_manifest', active_manifest: null, validation: { state: 'Invalid', success: [], failure: [], informational: [] } });
    const ex = explainVerdict(r);
    check('no_manifest manifest check fails', ex.checks.find((c) => c.check === 'manifest_present').outcome === 'fail');
    check('no_manifest other checks not_applicable', ex.checks.find((c) => c.check === 'claim_signature').outcome === 'not_applicable');
    check('no_manifest summary explains absence', /No signed provenance/.test(ex.summary));
}

// — chain with invalid parent — split into single-cause cases so the
// outcome attribution is precise: a chain-recorded signature failure alone,
// then a current ingredient-validation failure alone, then both as the
// combined control.
{
    const r = baseResult();
    r.manifests = [
        { label: 'urn:active', signature: 'valid', signer_trust: 'untrusted', failure_codes: [] },
        { label: 'urn:parent', signature: 'invalid', signer_trust: 'untrusted', failure_codes: ['claimSignature.mismatch'] },
    ];
    r.ingredient_validation = [{ success: [entry('ingredient.manifest.validated')], failure: [] }];
    const ex = explainVerdict(r);
    const ing = ex.checks.find((c) => c.check === 'ingredients');
    check('invalid parent signature alone → ingredients fail', ing.outcome === 'fail');
    check('chain fail detail mentions parent', /parent/i.test(ing.detail));
}
{
    const r = baseResult();
    r.manifests = [
        { label: 'urn:active', signature: 'valid', signer_trust: 'untrusted', failure_codes: [] },
        { label: 'urn:parent', signature: 'valid', signer_trust: 'untrusted', failure_codes: [] },
    ];
    r.ingredient_validation = [{ success: [], failure: [entry('ingredient.manifest.invalid')] }];
    const ex = explainVerdict(r);
    const ing = ex.checks.find((c) => c.check === 'ingredients');
    check('ingredient validation failure alone → ingredients fail', ing.outcome === 'fail');
}
{
    const r = baseResult();
    r.manifests = [
        { label: 'urn:active', signature: 'valid', signer_trust: 'untrusted', failure_codes: [] },
        { label: 'urn:parent', signature: 'invalid', signer_trust: 'untrusted', failure_codes: ['claimSignature.mismatch'] },
    ];
    r.ingredient_validation = [{ success: [], failure: [entry('ingredient.manifest.invalid')] }];
    const ex = explainVerdict(r);
    const ing = ex.checks.find((c) => c.check === 'ingredients');
    check('combined parent + ingredient failure → ingredients fail', ing.outcome === 'fail');
}

// — chain all valid —
{
    const r = baseResult();
    r.manifests = [
        { label: 'urn:active', signature: 'valid', signer_trust: 'untrusted', failure_codes: [] },
        { label: 'urn:parent', signature: 'valid', signer_trust: 'untrusted', failure_codes: [] },
    ];
    r.ingredient_validation = [{ success: [entry('ingredient.manifest.validated')], failure: [] }];
    const ex = explainVerdict(r);
    check('chain valid parents → ingredients pass', ex.checks.find((c) => c.check === 'ingredients').outcome === 'pass');
}

// — revocation states —
{
    for (const [status, expected] of [['revoked', 'fail'], ['not_revoked', 'pass'], ['unknown', 'not_checked']]) {
        const r = baseResult();
        r.active_manifest.revocation = { status, detail_codes: [] };
        const ex = explainVerdict(r);
        check(`revocation ${status} → ${expected}`, ex.checks.find((c) => c.check === 'revocation').outcome === expected);
    }
    const r = baseResult();
    r.active_manifest.revocation = { status: 'revoked', detail_codes: [] };
    const ex = explainVerdict(r);
    check('revoked detail says revoked plainly', /REVOKED/.test(ex.checks.find((c) => c.check === 'revocation').detail));
}

// — AI evidence —
{
    const r = baseResult();
    r.active_manifest.ai_disclosure = {
        disclosures: [{ label: 'c2pa.ai-disclosure', model_name: 'Firefly v2' }],
        questions: {
            original_generated: { answer: 'yes', basis: 'signed_action' },
            subsequent_ai_edits: { answer: 'no' },
        },
    };
    const ex = explainVerdict(r);
    check('ai evidence summary names generation', /originally AI-generated/.test(ex.ai_evidence.summary));
    check('ai evidence names the model', /Firefly v2/.test(ex.ai_evidence.summary));
    check('ai evidence flagged as evidence not detection', /signed provenance evidence, not an independent detection/.test(ex.ai_evidence.summary));
}
{
    const r = baseResult();
    r.active_manifest.ai_disclosure = {
        disclosures: [],
        questions: {
            original_generated: { answer: 'no', basis: 'ingredient', code: 'digitalCapture' },
        },
    };
    const ex = explainVerdict(r);
    check('ingredient-grade no does not claim a signed declaration', /ingredient-chain evidence indicates/.test(ex.ai_evidence.summary)
        && !/signed declaration says the content was not/.test(ex.ai_evidence.summary));
}
{
    const r = baseResult();
    r.active_manifest.ai_disclosure = {
        disclosures: [],
        questions: {
            original_generated: { answer: 'no', basis: 'signed_action', code: 'digitalCapture' },
        },
    };
    const ex = explainVerdict(r);
    check('signed-action no keeps declaration framing', /signed declaration says the content was not originally AI-generated/.test(ex.ai_evidence.summary));
}
{
    const r = baseResult();
    r.active_manifest.ai_disclosure = { disclosures: [], questions: {} };
    const ex = explainVerdict(r);
    check('empty disclosure → honest no-evidence line', /no signed AI involvement evidence/.test(ex.ai_evidence.summary));
}

// — non-verify shapes pass through as null —
check('null input → null', explainVerdict(null) === null);
check('mini-shaped input → null', explainVerdict({ status: 'Unverified', trust: {} }) === null);
check('crjson-shaped input → null', explainVerdict({ '@context': {}, manifests: [] }) === null);

// — conforming product passthrough —
{
    const r = baseResult();
    r.active_manifest.conforming_product = { name: 'Pixel Camera', organization: 'Google LLC', assurance_level: 2 };
    const ex = explainVerdict(r);
    check('conforming product passes through', ex.conforming_product && ex.conforming_product.name === 'Pixel Camera');
}

// — durability correlation reasoning —
function durabilityCheck(ex) {
    return ex.checks.find((c) => c.check === 'durability');
}
{
    const r = baseResult();
    r.durability = {
        bindings: [{ alg: 'com.adobe.trustmark.Q', detection: 'matched', payload_bits: 61, detail: 'decoded payload exactly matches a declared block in the signed record' }],
        detector: { name: 'trustmark', version: '0.5.0', mode: 'decode-only' },
    };
    const ex = explainVerdict(r);
    const chk = durabilityCheck(ex);
    check('matched watermark → pass', chk.outcome === 'pass', chk.detail.slice(0, 60));
    check('matched detail narrates physical verification', /physically verified in the pixels/.test(chk.detail));
}
{
    const r = baseResult();
    r.durability = {
        bindings: [{ alg: 'com.adobe.trustmark.Q', detection: 'not_detected', detail: 'no watermark of this variant survives in the pixels' }],
        detector: { name: 'trustmark', version: '0.5.0', mode: 'decode-only' },
    };
    const chk = durabilityCheck(explainVerdict(r));
    check('lost watermark → fail with strip-aware narrative', chk.outcome === 'fail' && /stripped by downstream processing, or never honestly embedded/.test(chk.detail), chk.detail.slice(0, 70));
}
{
    const r = baseResult();
    r.durability = {
        bindings: [{ alg: 'com.adobe.trustmark.Q', detection: 'mismatch', hamming_distance: 9, payload_bits: 61, detail: 'x' }],
        detector: { name: 'trustmark', version: '0.5.0', mode: 'decode-only' },
    };
    const chk = durabilityCheck(explainVerdict(r));
    check('mismatch → fail', chk.outcome === 'fail' && /match no declared block/.test(chk.detail));
}
{
    const r = baseResult();
    r.durability = null;
    const chk = durabilityCheck(explainVerdict(r));
    check('null durability → not_applicable, never noise', chk.outcome === 'not_applicable' && /No watermark detection was performed/.test(chk.detail));
}
{
    const r = baseResult();
    r.durability = {
        bindings: [{ alg: 'com.adobe.trustmark.F', detection: 'unsupported_variant', detail: 'no published models' }],
        detector: { name: 'trustmark', version: '0.5.0', mode: 'decode-only' },
    };
    const chk = durabilityCheck(explainVerdict(r));
    check('unsupported variant alone → not_checked not fail', chk.outcome === 'not_checked', chk.detail.slice(0, 60));
}
{
    const r = baseResult();
    r.durability = {
        bindings: [{ alg: 'com.adobe.trustmark.Q', detection: 'not_checked', detail: 'image dimensions exceed the input safety cap' }],
        detector: { name: 'trustmark', version: '0.5.0', mode: 'decode-only' },
    };
    const chk = durabilityCheck(explainVerdict(r));
    check('deliberate not_checked durability → not_checked never fail', chk.outcome === 'not_checked' && chk.evidence[0].code === 'durability.not_checked');
}

// — recovery resolution reasoning —
function recoveryCheck(ex) {
    return ex.checks.find((c) => c.check === 'recovery');
}
{
    const r = baseResult();
    r.status = 'no_manifest';
    r.recovery = {
        status: 'recovered',
        manifest_id: 'a'.repeat(64),
        alg: 'com.adobe.trustmark.Q',
        candidates_tested: 1,
        candidates_validated: [{ manifest_id: 'a'.repeat(64), hard_binding_validated: false, validation: { state: 'Invalid', success_codes: ['claimSignature.validated'] } }],
        detail: 'x',
        validation: { state: 'Invalid', success_codes: ['claimSignature.validated'] },
        recovered_result: null,
    };
    const ex = explainVerdict(r);
    const chk = recoveryCheck(ex);
    check('recovered → pass', chk.outcome === 'pass', chk.detail.slice(0, 60));
    check('recovered detail names the mechanism', /watermark in the pixels resolved/.test(chk.detail));
    check('no_manifest + recovered reframes the summary', /provenance RECOVERED/.test(ex.summary), ex.summary.slice(0, 80));
}
{
    const r = baseResult();
    r.status = 'no_manifest';
    r.recovery = {
        status: 'unresolved',
        manifest_id: null,
        alg: null,
        candidates_tested: 0,
        candidates_validated: [],
        detail: 'x',
        validation: null,
        recovered_result: null,
    };
    const ex = explainVerdict(r);
    const chk = recoveryCheck(ex);
    check('unresolved → not_applicable, never fail', chk.outcome === 'not_applicable');
    // The lookup-key framing: the decode is registry input, the search is
    // unresolved — and nothing implies a signing history the noise floor
    // cannot support. The noise caveat is retained either way.
    check('unresolved detail frames decode as lookup key without implying signing history',
        /lookup key/.test(chk.detail) && /unresolved/.test(chk.detail) && !/very likely signed/.test(chk.detail));
    check('unresolved detail retains the noise caveat', /noise/.test(chk.detail));
    check('unresolved summary carries the nuance without implying signing history',
        /lookup key/.test(ex.summary) && /noise/.test(ex.summary) && !/very likely signed/.test(ex.summary), ex.summary.slice(0, 90));
}
{
    const r = baseResult();
    r.status = 'no_manifest';
    r.recovery = {
        status: 'resolved_unvalidated',
        manifest_id: null,
        alg: null,
        candidates_tested: 2,
        candidates_validated: [],
        detail: 'x',
        validation: null,
        recovered_result: null,
    };
    const chk = recoveryCheck(explainVerdict(r));
    check('resolved_unvalidated → not_applicable with noise framing', chk.outcome === 'not_applicable' && /noise, collision, or a poisoned registry entry/.test(chk.detail));
}
{
    const r = baseResult();
    r.recovery = null;
    const chk = recoveryCheck(explainVerdict(r));
    check('null recovery → not_applicable', chk.outcome === 'not_applicable' && /No recovery was attempted/.test(chk.detail));
}


// — review-precision rows: the honesty regressions behind each fix —
{
    // A degraded binding alongside a matched one must not grade pass, and
    // the detail must not claim the layer is intact.
    const r = baseResult();
    r.durability = {
        bindings: [
            { alg: 'com.adobe.trustmark.Q', detection: 'matched', detail: 'x' },
            { alg: 'com.adobe.trustmark.B', detection: 'decoder_unavailable', detail: 'y' },
        ],
        detector: { name: 'trustmark', version: '0.5.0', mode: 'decode-only' },
    };
    const chk = durabilityCheck(explainVerdict(r));
    check('mixed matched+degraded → not_checked', chk.outcome === 'not_checked', chk.detail.slice(0, 70));
    check('mixed detail does not claim intact', !/intact/.test(chk.detail));
}
{
    // assertion.missing must fail integrity even when another reference matches.
    const r = baseResult();
    r.validation.failure.push(entry('assertion.missing'));
    const ex = explainVerdict(r);
    const chk = ex.checks.find((c) => c.check === 'assertion_integrity');
    check('assertion.missing fails integrity despite matches', chk.outcome === 'fail');
    check('missing-only failure does not allege tampering', /absent from the store/.test(chk.detail) && !/tampered/.test(chk.detail), chk.detail.slice(0, 90));
}
{
    // bmffHash mismatch must surface in the binding check, not not_checked.
    const r = baseResult();
    r.validation.success = r.validation.success.filter((e) => e.code !== 'assertion.dataHash.match');
    r.validation.failure.push(entry('assertion.bmffHash.mismatch'));
    const ex = explainVerdict(r);
    check('bmffHash mismatch fails the binding check', ex.checks.find((c) => c.check === 'asset_binding').outcome === 'fail');
}
{
    // malformed binding: unevaluable, never "modified after signing".
    const r = baseResult();
    r.validation.success = r.validation.success.filter((e) => e.code !== 'assertion.dataHash.match');
    r.validation.failure.push(entry('assertion.dataHash.malformed'));
    const ex = explainVerdict(r);
    const chk = ex.checks.find((c) => c.check === 'asset_binding');
    check('malformed binding fails without claiming modification', chk.outcome === 'fail' && /could not be evaluated/.test(chk.detail), chk.detail.slice(0, 80));
}
{
    // ocsp.revoked alone must not read as a trust-list miss.
    const r = baseResult();
    r.validation.failure = [entry('signingCredential.ocsp.revoked')];
    const ex = explainVerdict(r);
    const chk = ex.checks.find((c) => c.check === 'signer_trust');
    check('revoked credential fails trust without trust-list framing', chk.outcome === 'fail' && !/does not match any trust list/.test(chk.detail), chk.detail.slice(0, 90));
}
{
    // a missing parent hop must not pass the chain check.
    const r = baseResult();
    r.manifests = [
        { label: 'urn:active', signature: 'valid', signer_trust: 'untrusted', failure_codes: [] },
        { label: 'urn:gone', signature: 'unknown', signer_trust: 'unknown', failure_codes: [], missing: true },
    ];
    const ex = explainVerdict(r);
    const chk = ex.checks.find((c) => c.check === 'ingredients');
    check('missing parent → not_checked, never pass', chk.outcome === 'not_checked', chk.detail.slice(0, 90));
}
{
    // claimSignature.missing must say so, not "bytes altered".
    const r = baseResult();
    r.validation.success = r.validation.success.filter((e) => e.code !== 'claimSignature.validated');
    r.validation.failure.push(entry('claimSignature.missing'));
    const ex = explainVerdict(r);
    const chk = ex.checks.find((c) => c.check === 'claim_signature');
    check('missing signature detail names the absence', /no embedded signature/.test(chk.detail), chk.detail.slice(0, 80));
}
{
    // partial composite + ingredient evidence must reach the summary.
    const r = baseResult();
    r.active_manifest.ai_disclosure = {
        disclosures: [],
        questions: {
            original_generated: { answer: 'partial', basis: 'signed_action', code: 'compositeWithTrainedAlgorithmicMedia' },
            ai_ingredients: { answer: 'yes', ingredients: ['firefly-layer.png'] },
        },
    };
    const ex = explainVerdict(r);
    check('partial composite is narrated as composite', /composite that includes AI-generated material/.test(ex.ai_evidence.summary), ex.ai_evidence.summary.slice(0, 100));
    check('ingredient-level AI is narrated', /ingredient level/.test(ex.ai_evidence.summary));
}
{
    // declarations under an invalid credential must be qualified as unverified.
    const r = baseResult();
    r.active_manifest.ai_disclosure = {
        disclosures: [],
        questions: {
            original_generated: { answer: 'yes', basis: 'signed_action' },
            established: { answer: 'invalid' },
        },
    };
    const ex = explainVerdict(r);
    check('invalid credential qualifies the declarations', /unverified claims, not signed evidence/.test(ex.ai_evidence.summary), ex.ai_evidence.summary.slice(-110));
}
{
    // A signing-credential success without failures must not make the
    // valid_untrusted summary read a missing failures array.
    const r = baseResult();
    r.validation.failure = [];
    r.validation.success.push(entry('signingCredential.ocsp.notRevoked'));
    const ex = explainVerdict(r);
    check('passing credential check does not throw in valid_untrusted summary', !!ex && /no trust-list evidence was emitted/.test(ex.summary), ex.summary.slice(0, 100));
}
{
    // A revoked credential is a credential-validity failure, not evidence
    // about trust-list membership.
    const r = baseResult();
    r.validation.failure = [entry('signingCredential.ocsp.revoked')];
    const ex = explainVerdict(r);
    check('revoked credential summary does not claim a trust-list miss', !/not on any trust list/.test(ex.summary) && /revoked/.test(ex.summary), ex.summary.slice(0, 110));
}
{
    // Malformed bindings are unevaluable, not proof of modification.
    const r = baseResult({ status: 'invalid' });
    r.validation.success = r.validation.success.filter((e) => e.code !== 'assertion.dataHash.match');
    r.validation.failure.push(entry('assertion.dataHash.malformed'));
    const ex = explainVerdict(r);
    check('malformed binding summary does not claim modification', !/modification after signing/.test(ex.summary) && /could not be evaluated/.test(ex.summary), ex.summary.slice(0, 120));
}
{
    // A missing assertion is an incomplete store, not proof of tampering.
    const r = baseResult({ status: 'invalid' });
    r.validation.failure.push(entry('assertion.missing'));
    const ex = explainVerdict(r);
    check('missing assertion summary does not claim tampering', !/tampered/.test(ex.summary) && /absent from the store/.test(ex.summary), ex.summary.slice(0, 120));
}
{
    // Outside-validity is a certificate-window failure, not damaged bytes.
    const r = baseResult({ status: 'invalid' });
    r.validation.success = r.validation.success.filter((e) => e.code !== 'claimSignature.validated');
    r.validation.failure.push(entry('claimSignature.outsideValidity'));
    const ex = explainVerdict(r);
    const chk = ex.checks.find((c) => c.check === 'claim_signature');
    check('outside-validity detail names certificate window', /validity period|validity window/.test(chk.detail) && !/bytes were altered/.test(chk.detail), chk.detail.slice(0, 110));
    check('outside-validity invalid summary preserves cause', /outside the credential validity period/.test(ex.summary), ex.summary.slice(0, 120));
}

console.log(failures ? `\nverdict-explanation: ${failures} FAILURES` : '\nverdict-explanation: all pass');
process.exit(failures ? 1 : 0);
