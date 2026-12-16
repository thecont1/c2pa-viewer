// verdict-explanation.js — the reasoning path behind a VerifyResult verdict.
//
// verify_image_detailed and get_verification_job attach this derivation so
// agents never reimplement the interpretation: which signature validated,
// whether the asset still matches what was signed, which trust list snapshot
// matched, which ingredient or revocation check failed, and what the AI
// involvement evidence says. Pure function of the public VerifyResult shape —
// no engine involvement, no additional verification work.
//
// The central distinction a verdict alone cannot express: a tampered asset
// still carries a cryptographically VALID claim signature — what failed is
// the asset binding (assertion.dataHash.mismatch). Flattening both into
// "invalid" destroys the difference between "content modified after signing"
// and "signature forged/broken", so each check reports its own outcome.

import { explainValidationCode } from './validation-codes.js';

function dedupeEvidence(entries) {
    const seen = new Set();
    const out = [];
    for (const e of entries || []) {
        if (!e || typeof e.code !== 'string') continue;
        const key = `${e.code}${e.url || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(e.url ? { code: e.code, explanation: e.explanation ?? null, url: e.url } : { code: e.code, explanation: e.explanation ?? null });
    }
    return out;
}

function byPrefix(entries, prefix) {
    return dedupeEvidence((entries || []).filter((e) => e && typeof e.code === 'string' && e.code.startsWith(prefix)));
}

function checkOutcome(successEntries, failureEntries, prefix) {
    const failures = byPrefix(failureEntries, prefix);
    if (failures.length > 0) return { outcome: 'fail', failures };
    const successes = byPrefix(successEntries, prefix);
    if (successes.length > 0) return { outcome: 'pass', successes };
    return { outcome: 'not_checked', failures: [], successes: [] };
}

function interpretFailures(failureEntries) {
    return dedupeEvidence(failureEntries).map((e) => {
        const curated = explainValidationCode(e.code);
        return {
            code: e.code,
            severity: curated.severity,
            title: curated.title,
            explanation: e.explanation ?? curated.explanation,
            ...(e.url ? { url: e.url } : {}),
        };
    });
}

function aiEvidenceSummary(ai) {
    if (!ai || typeof ai !== 'object') return null;
    const q = ai.questions || {};
    const parts = [];
    const original = q.original_generated || {};
    if (original.answer === 'yes') parts.push('a signed declaration says the content was originally AI-generated');
    else if (original.answer === 'no') {
        const declared = original.basis === 'signed_action' || original.basis === 'signed_metadata';
        parts.push(declared
            ? 'a signed declaration says the content was not originally AI-generated'
            : 'signed ingredient-chain evidence indicates the content was not originally AI-generated');
    }
    const edits = q.subsequent_ai_edits || {};
    if (edits.answer === 'yes') {
        const actions = Array.isArray(edits.actions) && edits.actions.length ? ` (${edits.actions.join(', ')})` : '';
        parts.push(`subsequent AI edits are declared${actions}`);
    } else if (edits.answer === 'no') {
        parts.push('the signer declares no subsequent AI edits');
    }
    const disclosed = Array.isArray(ai.disclosures) ? ai.disclosures.length : 0;
    if (disclosed > 0) {
        const models = ai.disclosures.map((d) => d && d.model_name).filter(Boolean);
        parts.push(`${disclosed} AI disclosure assertion${disclosed === 1 ? '' : 's'}${models.length ? ` naming ${models.join(', ')}` : ''}`);
    }
    if (!parts.length) return 'no signed AI involvement evidence is declared';
    return `Signed evidence: ${parts.join('; ')}. This reflects signed provenance evidence, not an independent detection.`;
}

export function explainVerdict(result) {
    if (!result || typeof result !== 'object' || !result.validation || !('active_manifest' in result)) return null;

    const status = result.status;
    const validation = result.validation || {};
    const success = validation.success || [];
    const failure = validation.failure || [];
    const manifest = result.active_manifest || null;
    const trust = result.trust || {};

    // -- manifest presence --------------------------------------------------
    const manifestPresent = !!manifest;
    const checks = [{
        check: 'manifest_present',
        outcome: manifestPresent ? 'pass' : 'fail',
        detail: manifestPresent
            ? `The asset embeds a signed C2PA manifest (label ${manifest.label || 'unknown'}).`
            : 'The asset embeds no signed C2PA manifest — there is no cryptographic provenance to evaluate.',
    }];

    // -- claim signature ----------------------------------------------------
    const sig = checkOutcome(success, failure, 'claimSignature.');
    const signer = manifest && manifest.signer ? manifest.signer : null;
    checks.push({
        check: 'claim_signature',
        outcome: manifestPresent ? sig.outcome : 'not_applicable',
        detail: sig.outcome === 'pass'
            ? `The claim signature cryptographically validates${signer && signer.common_name ? ` — signed by ${signer.common_name}` : ''}${signer && signer.signed_at ? ` at ${signer.signed_at}` : ''}.`
            : sig.outcome === 'fail'
                ? 'The claim signature does not validate — the signed claim bytes were altered after signing or the signature is malformed.'
                : manifestPresent ? 'No claim-signature validation evidence was emitted.' : 'No manifest, so no signature to validate.',
        evidence: [...(sig.successes || []), ...(sig.failures || [])],
        signer: signer ? {
            common_name: signer.common_name ?? null,
            issuer: signer.issuer ?? null,
            signed_at: signer.signed_at ?? null,
        } : null,
    });

    // -- asset binding ------------------------------------------------------
    const binding = checkOutcome(success, failure, 'assertion.dataHash.');
    checks.push({
        check: 'asset_binding',
        outcome: manifestPresent ? binding.outcome : 'not_applicable',
        detail: binding.outcome === 'pass'
            ? 'The asset bytes still match the hash the signer bound — the content has not been modified since signing.'
            : binding.outcome === 'fail'
                ? 'The asset bytes no longer match the signed hash — the content was modified after signing. The signature itself may still validate; what broke is the binding between it and these bytes.'
                : manifestPresent ? 'No asset-binding evidence was emitted.' : 'No manifest, so no binding to evaluate.',
        evidence: [...(binding.successes || []), ...(binding.failures || [])],
    });

    // -- assertion integrity --------------------------------------------------
    const assertions = checkOutcome(success, failure, 'assertion.hashedURI.');
    checks.push({
        check: 'assertion_integrity',
        outcome: manifestPresent ? assertions.outcome : 'not_applicable',
        detail: assertions.outcome === 'pass'
            ? 'Every hashed assertion in the store matches its signed hash — no assertion was added, removed or altered after signing.'
            : assertions.outcome === 'fail'
                ? 'At least one assertion does not match its signed hash — the manifest store was tampered with after signing.'
                : manifestPresent ? 'No assertion-integrity evidence was emitted.' : 'No manifest, so no assertions to evaluate.',
        evidence: [...(assertions.successes || []), ...(assertions.failures || [])],
    });

    // -- timestamp ------------------------------------------------------------
    const ts = checkOutcome(success, failure, 'timeStamp.');
    const tsTrusted = byPrefix(success, 'timeStamp.trusted').length > 0;
    checks.push({
        check: 'timestamp',
        outcome: manifestPresent ? ts.outcome : 'not_applicable',
        detail: ts.outcome === 'pass'
            ? `The embedded timestamp validates${tsTrusted ? ' and its TSA certificate chains to a trusted authority, so the signing time is independently attested' : ' against the claim, but the timestamping authority is not on a trusted TSA list — the signing time is the signer\'s own claim'} .`
            : ts.outcome === 'fail'
                ? 'The embedded timestamp does not validate.'
                : manifestPresent ? 'No timestamp evidence was emitted.' : 'No manifest, so no timestamp to evaluate.',
        evidence: [...(ts.successes || []), ...(ts.failures || [])],
    });

    // -- signer trust ---------------------------------------------------------
    const cred = checkOutcome(success, failure, 'signingCredential.');
    const trusted = byPrefix(success, 'signingCredential.trusted').length > 0;
    const basis = trust.basis ?? null;
    const matchedList = trusted
        ? (basis === 'interim_trust_list' ? 'interim_trust_list' : basis === 'c2pa' ? 'c2pa_trust_list' : basis)
        : null;
    const warnings = Array.isArray(trust.warnings) ? trust.warnings : [];
    checks.push({
        check: 'signer_trust',
        outcome: !manifestPresent ? 'not_applicable' : trusted ? 'pass' : cred.failures.length > 0 ? 'fail' : 'not_checked',
        detail: trusted
            ? `The signer's certificate chain matches the ${matchedList === 'interim_trust_list' ? 'Interim Trust List' : 'C2PA trust list'} (snapshot ${trust.trust_list_snapshot || 'unknown'}).`
            : cred.failures.length > 0
                ? `The signer's certificate chain does not match any trust list in force (C2PA snapshot ${trust.trust_list_snapshot || 'unknown'} consulted). The signature can still be cryptographically valid — trust is about who the signer is, not whether the bytes verify.`
                : manifestPresent ? 'No signer-trust evidence was emitted.' : 'No manifest, so no signer to trust-evaluate.',
        evidence: [...(cred.successes || []), ...(cred.failures || [])],
        basis,
        matched_list: matchedList,
        trust_list_snapshot: trust.trust_list_snapshot ?? null,
        tsa_list_snapshot: trust.tsa_list_snapshot ?? null,
        tsa_applied: trust.tsa_applied ?? null,
        warnings,
    });

    // -- ingredients (multi-hop chain) -----------------------------------------
    // Node 0 of the chain IS the active manifest — its own state is already
    // covered by the signature/binding checks. This check is about PARENT
    // manifests reached through ingredients: a tampered parent must surface
    // here even when the outermost signature is fine.
    const ingredientValidation = Array.isArray(result.ingredient_validation) ? result.ingredient_validation : null;
    const chainNodes = Array.isArray(result.manifests) ? result.manifests : null;
    const parentNodes = chainNodes ? chainNodes.slice(1) : [];
    const hasIngredientData = (ingredientValidation && ingredientValidation.length > 0) || parentNodes.length > 0;
    if (chainNodes || ingredientValidation) {
        const ingFailures = [];
        for (const item of ingredientValidation || []) {
            for (const e of item.failure || []) ingFailures.push(e);
        }
        const invalidParents = parentNodes.filter((n) => n && n.signature === 'invalid');
        if (!hasIngredientData) {
            checks.push({
                check: 'ingredients',
                outcome: 'not_applicable',
                detail: 'Single-manifest asset — there are no parent ingredients whose provenance needs independent validation.',
                evidence: [],
                chain_length: chainNodes ? chainNodes.length : null,
            });
        } else {
            const outcome = ingFailures.length > 0 || invalidParents.length > 0 ? 'fail' : 'pass';
            checks.push({
                check: 'ingredients',
                outcome,
                detail: outcome === 'pass'
                    ? `Every parent manifest in the provenance chain (${parentNodes.length} parent${parentNodes.length === 1 ? '' : 's'}) validates against its own signer.`
                    : `${invalidParents.length || 'At least one'} parent manifest(s) fail validation — a parent ingredient's provenance is broken even though the outermost signature may be fine.`,
                evidence: dedupeEvidence(ingFailures),
                chain_length: chainNodes ? chainNodes.length : null,
            });
        }
    } else {
        checks.push({
            check: 'ingredients',
            outcome: 'not_checked',
            detail: 'Ingredient-level chain validation is only present when the chain section is requested (include=chain).',
            evidence: [],
            chain_length: null,
        });
    }

    // -- revocation -------------------------------------------------------------
    const revocation = manifest && manifest.revocation ? manifest.revocation : null;
    const revStatus = revocation ? revocation.status : null;
    checks.push({
        check: 'revocation',
        outcome: !manifestPresent ? 'not_applicable'
            : revStatus === 'revoked' ? 'fail'
                : revStatus === 'not_revoked' ? 'pass'
                    : 'not_checked',
        detail: revStatus === 'revoked'
            ? 'The signing credential is REVOKED — treat every signature it produced as untrustworthy regardless of cryptographic validity.'
            : revStatus === 'not_revoked'
                ? 'The signing credential was checked and is not revoked.'
                : revStatus === 'unknown'
                    ? 'Revocation was checked but the result was indeterminate.'
                    : 'Revocation was not checked — neither verification engine performs live OCSP fetching, so a revoked signer would NOT be detected. This is a known verification boundary.',
        evidence: revocation && Array.isArray(revocation.detail_codes) ? revocation.detail_codes.map((code) => ({ code, explanation: null })) : [],
    });

    // -- durability (TrustMark watermark correlation) ------------------------------
    // Container-lane detection only. The verdict here is the CORRELATION
    // between the signed declaration and the pixels — extraction alone
    // false-positives on ~5% of arbitrary content and is never evidence.
    const durability = result.durability || null;
    if (durability && Array.isArray(durability.bindings) && durability.bindings.length > 0) {
        const states = durability.bindings.map((b) => (b && b.detection) || 'unknown');
        const matched = states.filter((st) => st === 'matched').length;
        const lost = durability.bindings.filter((b) => b && b.detection === 'not_detected');
        const mismatched = durability.bindings.filter((b) => b && b.detection === 'mismatch');
        const degraded = durability.bindings.filter((b) => b && ['decoder_unavailable', 'undecodable_asset', 'unsupported_variant', 'unverifiable_declaration'].includes(b.detection));
        const outcome = lost.length > 0 || mismatched.length > 0 ? 'fail'
            : degraded.length > 0 && matched === 0 ? 'not_checked'
                : 'pass';
        const parts = [];
        if (matched > 0) parts.push(`${matched} declared watermark${matched === 1 ? '' : 's'} physically verified in the pixels — the durable provenance layer is intact`);
        if (lost.length > 0) parts.push(`${lost.length} declared watermark${lost.length === 1 ? ' does' : 's do'} not survive in the pixels — stripped by downstream processing, or never honestly embedded`);
        if (mismatched.length > 0) parts.push(`${mismatched.length} decode but match no declared block — re-watermarked, damaged, or coincidental extraction`);
        if (degraded.length > 0) parts.push(`${degraded.length} could not be checked (${degraded.map((b) => b.detection).join(', ')})`);
        checks.push({
            check: 'durability',
            outcome: manifestPresent ? outcome : 'not_applicable',
            detail: parts.join('; ') + '.',
            evidence: durability.bindings.map((b) => ({
                code: `durability.${b.detection || 'unknown'}`,
                explanation: b.detail ?? null,
            })),
        });
    } else {
        checks.push({
            check: 'durability',
            outcome: 'not_applicable',
            detail: durability === null
                ? 'No watermark detection was performed — either the signed record declares no trustmark-family soft binding, or the verifying engine lane cannot detect (the synchronous lane never does).'
                : 'The signed record declares no watermark bindings to verify.',
            evidence: [],
        });
    }

    // -- recovery (stripped-manifest resolution) --------------------------------
    // Jobs/container lane only. Recovery is the inverse evidence chain of
    // durability: a decoded payload is never proof — it is a lookup key —
    // and only cryptographic validation of a registry-resolved manifest
    // attaches provenance to a stripped asset. None of the non-recovered
    // outcomes is evidence AGAINST the asset: unresolved means "never seen
    // here, or noise", not culpability — so they grade not_applicable with
    // the honest narrative in the detail rather than fail.
    const recovery = result.recovery || null;
    if (recovery && typeof recovery === 'object' && recovery.status) {
        const recOutcome = recovery.status === 'recovered' ? 'pass' : 'not_applicable';
        const details = {
            recovered: 'Embedded credentials were stripped downstream, but the watermark in the pixels resolved to a manifest whose claim signature validates — the original provenance is recovered and cryptographically sound. The hard binding mismatch is expected: recompression is what destroys embedded manifests.',
            resolved_unvalidated: 'A watermark payload decodes and resolves to registered manifests, but none validates cryptographically — the resolution is noise, collision, or a poisoned registry entry. This is not evidence about the asset either way.',
            unresolved: 'A watermark payload decodes from the pixels — this asset was very likely signed at some point — but no manifest in the resolution registry declares it. The record may never have been verified here, or the decode may be coincidental noise.',
            no_lookup_keys: 'Watermark decode output was not registry-shaped; nothing could be looked up.',
        };
        checks.push({
            check: 'recovery',
            outcome: recOutcome,
            detail: details[recovery.status] || recovery.detail || 'Recovery was not conclusive.',
            evidence: recovery.manifest_id ? [{ code: 'recovery.manifest', explanation: `recovered manifest ${recovery.manifest_id}` }] : [],
        });
    } else {
        checks.push({
            check: 'recovery',
            outcome: 'not_applicable',
            detail: 'No recovery was attempted — the asset carries embedded credentials, nothing watermark-shaped decoded, or the verifying engine lane cannot decode (the synchronous lane never does).',
            evidence: [],
        });
    }

    // -- verdict summary ---------------------------------------------------------
    const failedChecks = checks.filter((chk) => chk.outcome === 'fail').map((chk) => chk.check);
    let summary;
    if (status === 'no_manifest') {
        if (recovery && recovery.status === 'recovered') {
            summary = 'No embedded credentials — but provenance RECOVERED: the asset was stripped downstream (platform re-save, screenshot, or metadata-dropping pipeline), and the watermark surviving in the pixels resolved to a cryptographically sound signed record. Treat the recovered provenance as the asset\'s history; note that the bytes have been transformed since signing.';
        } else if (recovery && recovery.status === 'unresolved') {
            summary = 'No signed provenance embedded — however, a watermark payload decodes from the pixels, so this asset was very likely signed once. The record is not in the resolution registry: it may never have been verified through this service, or the decode is coincidental noise.';
        } else {
            summary = 'No signed provenance: the asset embeds no C2PA manifest, so there is nothing to verify — absence of credentials is not evidence of anything.';
        }
    } else if (status === 'trusted') {
        summary = `Trusted: the claim signature validates, the asset matches its signed hash, and the signer chains to a recognized trust list.${warnings.length ? ` Caveat: ${warnings.map((w) => w.message || w.code).join('; ')}` : ''}`;
    } else if (status === 'valid_untrusted') {
        const why = cred.failures.length > 0
            ? 'the signer is not on any trust list in force'
            : 'no trust-list evidence was emitted';
        summary = `Cryptographically valid but untrusted: the signature and asset binding verify, but ${why}. Provenance is intact; the signer\'s identity is simply not vouched for.`;
    } else if (status === 'invalid') {
        const reasons = [];
        if (failedChecks.includes('asset_binding')) reasons.push('the asset was modified after signing (hash binding mismatch)');
        if (failedChecks.includes('claim_signature')) reasons.push('the claim signature itself does not validate');
        if (failedChecks.includes('assertion_integrity')) reasons.push('the manifest store was tampered with');
        if (failedChecks.includes('ingredients')) reasons.push('a parent ingredient manifest fails validation');
        if (failedChecks.includes('revocation')) reasons.push('the signing credential is revoked');
        summary = `Invalid: ${reasons.length ? reasons.join('; ') : 'validation failed'}.`;
    } else {
        summary = `Verdict: ${status}.`;
    }

    // -- AI involvement evidence ---------------------------------------------------
    const ai = manifest && manifest.ai_disclosure ? manifest.ai_disclosure : null;
    const aiEvidence = ai ? {
        summary: aiEvidenceSummary(ai),
        questions: ai.questions || null,
        disclosures: Array.isArray(ai.disclosures) ? ai.disclosures : [],
    } : null;

    const conforming = manifest && manifest.conforming_product ? manifest.conforming_product : null;

    return {
        verdict: status,
        summary,
        checks,
        validation_failures: interpretFailures(failure),
        ai_evidence: aiEvidence,
        conforming_product: conforming,
    };
}
