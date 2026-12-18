// recovery-ranking-test.mjs — unit coverage for the recovery candidate
// ranking contract (PR #25 review F2): attribution must prefer a candidate
// whose hard binding still matches the asset bytes over claim-signature-
// only evidence, ties preserve earliest-first consideration order, and the
// whole-image watermark corroboration gate still decides soundness. The
// attack shape: a copied watermark declaration validates exactly as well
// as the genuine record — ranking and full-candidate reporting are what
// keep the copied record from silently pre-empting it.

import { rankValidatedCandidates, wholeImageBindingConfirmed } from '../api/src/job-runner-recovery.js';

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
    if (cond) { passed++; console.log(`ok  ${name}`); }
    else { failed++; console.log(`FAIL  ${name} — ${detail}`); }
}

const matchedAnalysis = { durability: { bindings: [{ detection: 'matched' }] } };
const unmatchedAnalysis = { durability: { bindings: [{ detection: 'not_detected' }] } };

function attempt(manifestId, { hard = false, validated = true, analysis = matchedAnalysis } = {}) {
    return {
        manifest_id: manifestId,
        claim_signature_validated: validated,
        hard_binding_validated: hard,
        validation: { state: validated ? 'Valid' : 'Invalid', success_codes: [] },
        analysis,
    };
}

// 1. hard-binding corroboration outranks claim-only even when considered later
{
    const ranked = rankValidatedCandidates([attempt('claim-only-first-seen'), attempt('hard-binding-later')]);
    check('claim-only candidates are sound when nothing better exists',
        ranked.length === 2 && ranked[0].manifest_id === 'claim-only-first-seen',
        JSON.stringify(ranked.map((r) => r.manifest_id)));
}
{
    const ranked = rankValidatedCandidates([
        attempt('claim-only-first-seen'),
        attempt('hard-binding-later', { hard: true }),
    ]);
    check('hard-binding candidate outranks an earlier claim-only candidate',
        ranked[0].manifest_id === 'hard-binding-later' && ranked[1].manifest_id === 'claim-only-first-seen',
        JSON.stringify(ranked.map((r) => r.manifest_id)));
}

// 2. ties preserve consideration order (registry order = earliest first_seen)
{
    const ranked = rankValidatedCandidates([
        attempt('earliest', { hard: true }),
        attempt('later', { hard: true }),
    ]);
    check('equal-evidence ties preserve consideration order',
        ranked[0].manifest_id === 'earliest' && ranked[1].manifest_id === 'later',
        JSON.stringify(ranked.map((r) => r.manifest_id)));
}

// 3. whole-image corroboration is still the soundness gate
{
    const ranked = rankValidatedCandidates([
        attempt('uncorroborated', { hard: true, analysis: unmatchedAnalysis }),
        attempt('corroborated'),
    ]);
    check('hard binding cannot rescue a candidate the watermark does not corroborate',
        ranked.length === 1 && ranked[0].manifest_id === 'corroborated',
        JSON.stringify(ranked.map((r) => r.manifest_id)));
}
{
    const ranked = rankValidatedCandidates([
        attempt('invalid-signature', { validated: false }),
    ]);
    check('cryptographically invalid candidates are never sound',
        ranked.length === 0, `ranked=${ranked.length}`);
}

// 4. empty and missing-analysis shapes do not throw
{
    check('empty attempts rank empty', rankValidatedCandidates([]).length === 0);
    check('missing analysis is not sound',
        rankValidatedCandidates([{ manifest_id: 'x', claim_signature_validated: true }]).length === 0);
}

// 5. the corroboration gate keys on matched/partial_match only
{
    check('partial_match corroborates', wholeImageBindingConfirmed({ durability: { bindings: [{ detection: 'partial_match' }] } }) === true);
    check('unverifiable_declaration does not corroborate',
        wholeImageBindingConfirmed({ durability: { bindings: [{ detection: 'unverifiable_declaration' }] } }) === false);
    check('absent bindings do not corroborate', wholeImageBindingConfirmed({}) === false);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
