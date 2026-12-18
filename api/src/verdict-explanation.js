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
    if (successes.length > 0) return { outcome: 'pass', successes, failures: [] };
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
    else if (original.answer === 'partial') {
        parts.push('a signed declaration says the content is a composite that includes AI-generated material — not whole-asset generation');
    } else if (original.answer === 'no') {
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
    const aiIngredients = q.ai_ingredients || {};
    if (aiIngredients.answer === 'yes') {
        const titles = Array.isArray(aiIngredients.ingredients) ? aiIngredients.ingredients.filter(Boolean) : [];
        parts.push(`AI involvement is declared at the ingredient level${titles.length ? ` (${titles.join(', ')})` : ''} — AI material went into this content without the whole asset being AI-generated`);
    }
    const disclosed = Array.isArray(ai.disclosures) ? ai.disclosures.length : 0;
    if (disclosed > 0) {
        const models = ai.disclosures.map((d) => d && d.model_name).filter(Boolean);
        parts.push(`${disclosed} AI disclosure assertion${disclosed === 1 ? '' : 's'}${models.length ? ` naming ${models.join(', ')}` : ''}`);
    }
    if (!parts.length) return 'no signed AI involvement evidence is declared';
    // A declaration is only as good as the credential carrying it. When the
    // chain root failed validation (or its state is unknown), the answers
    // above are accurately REPORTED but must not read as validated evidence.
    const established = (q.established && q.established.answer) || null;
    const qualified = established === 'invalid' || established === 'unknown';
    const framing = qualified
        ? 'These declarations are present in the credential, but the credential did not validate — treat them as unverified claims, not signed evidence.'
        : 'This reflects signed provenance evidence, not an independent detection.';
    return `Signed evidence: ${parts.join('; ')}. ${framing}`;
}

export function explainVerdict(result) {
    if (!result || typeof result !== 'object' || !result.validation || !('active_manifest' in result)) return null;

    const status = result.status;
    const validation = result.validation || {};
    const success = validation.success || [];
    const failure = validation.failure || [];
    const informational = validation.informational || [];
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
                ? (() => {
                    const codes = (sig.failures || []).map((f) => f.code);
                    if (codes.some((c) => c === 'claimSignature.missing')) {
                        return 'The claim carries no embedded signature to validate — nothing cryptographic vouches for this manifest at all.';
                    }
                    if (codes.some((c) => c === 'claimSignature.outsideValidity')) {
                        return 'The claim signature was created outside the signing credential’s validity period — the signing-time evidence conflicts with the certificate window, so the signature cannot be relied on as a normal valid signature.';
                    }
                    const algFailure = codes.find((c) => c === 'algorithm.unsupported' || c.endsWith('.algorithm.unsupported'));
                    if (algFailure && !codes.some((c) => c === 'claimSignature.mismatch')) {
                        const where = (sig.failures.find((f) => f.code === algFailure) || {}).url || '';
                        const scope = where.includes('cawg') ? 'the CAWG identity credential' : where.includes('assertions') ? 'an assertion hash' : 'the claim signature';
                        return `The signature could not be verified because ${scope} uses an algorithm this verifier does not implement — this is a verifier boundary, not evidence of tampering.`;
                    }
                    return 'The claim signature does not validate — the signed claim bytes were altered after signing or the signature is malformed.';
                })()
                : manifestPresent ? 'No claim-signature validation evidence was emitted.' : 'No manifest, so no signature to validate.',
        evidence: [...(sig.successes || []), ...(sig.failures || [])],
        signer: signer ? {
            common_name: signer.common_name ?? null,
            issuer: signer.issuer ?? null,
            signed_at: signer.signed_at ?? null,
        } : null,
    });

    // -- asset binding ------------------------------------------------------
    // Hard bindings come in several assertion families: dataHash (JPEG/PNG
    // byte ranges), bmffHash (ISO-BMFF video), box/collection hashes. All of
    // them are the same evidentiary thing — the binding between the signed
    // claim and the asset bytes — so the check matches the whole family.
    const isBindingCode = (e) => e && typeof e.code === 'string' && /^assertion\.[a-zA-Z]+Hash\./.test(e.code);
    const bindingFail = dedupeEvidence((failure || []).filter(isBindingCode));
    const bindingPass = dedupeEvidence((success || []).filter(isBindingCode));
    const bindingMalformed = bindingFail.filter((e) => e.code.endsWith('.malformed'));
    const binding = bindingFail.length > 0
        ? { outcome: 'fail', failures: bindingFail, successes: bindingPass }
        : bindingPass.length > 0
            ? { outcome: 'pass', failures: [], successes: bindingPass }
            : { outcome: 'not_checked', failures: [], successes: [] };
    checks.push({
        check: 'asset_binding',
        outcome: manifestPresent ? binding.outcome : 'not_applicable',
        detail: binding.outcome === 'pass'
            ? 'The asset bytes covered by the signed hash still match it — the signed content has not been modified within the ranges the binding covers.'
            : binding.outcome === 'fail'
                ? bindingMalformed.length > 0 && bindingMalformed.length === bindingFail.length
                    ? 'The signed hash binding could not be evaluated — the binding assertion is malformed, so neither integrity nor modification can be established from it.'
                    : 'The asset bytes fail to verify against the signed hash — consistent with modification after signing, though a malformed or partial binding can produce the same failure. The signature itself may still validate; what failed is the binding between it and these bytes.'
                : manifestPresent ? 'No asset-binding evidence was emitted.' : 'No manifest, so no binding to evaluate.',
        evidence: [...(binding.successes || []), ...(binding.failures || [])],
    });

    // -- assertion integrity --------------------------------------------------
    const assertions = checkOutcome(success, failure, 'assertion.hashedURI.');
    // assertion.missing is not under the hashedURI prefix, but a reference
    // that resolves to nothing is exactly an integrity failure — a match on
    // one reference must never pass the check while another is absent.
    const missingRefs = dedupeEvidence((failure || []).filter((e) => e && e.code === 'assertion.missing'));
    const assertionFailures = assertions.failures || [];
    const integrityOutcome = assertionFailures.length > 0 || missingRefs.length > 0
        ? 'fail'
        : assertions.outcome;
    const integrityEvidence = [...(assertions.successes || []), ...assertionFailures, ...missingRefs];
    checks.push({
        check: 'assertion_integrity',
        outcome: manifestPresent ? integrityOutcome : 'not_applicable',
        detail: integrityOutcome === 'pass'
            ? 'Every assertion reference that was checked matches its signed hash — within the validated references, nothing was added, removed or altered after signing.'
            : integrityOutcome === 'fail'
                ? missingRefs.length > 0 && assertionFailures.length === 0
                    ? 'The claim references an assertion that is absent from the store — the store is incomplete relative to what was signed, whether through later stripping or incorrect production.'
                    : 'At least one assertion does not match its signed hash or is missing from the store — the store no longer corresponds to what was signed.'
                : manifestPresent ? 'No assertion-integrity evidence was emitted.' : 'No manifest, so no assertions to evaluate.',
        evidence: integrityEvidence,
    });

    // -- timestamp ------------------------------------------------------------
    const ts = checkOutcome(success, failure, 'timeStamp.');
    const tsTrusted = byPrefix(success, 'timeStamp.trusted').length > 0;
    // Informational timeStamp codes are evidence too: a token that was
    // checked and rejected (timeStamp.mismatch) is a different finding from
    // no token at all, and the detail must not claim "no evidence" for it.
    // The outcome stays not_checked — informational entries neither pass nor
    // fail validation — and a valid timestamp in the success bucket always
    // wins the detail because ts.outcome is pass in that case.
    const tsRejected = ts.outcome === 'not_checked' && byPrefix(informational, 'timeStamp.').length > 0;
    checks.push({
        check: 'timestamp',
        outcome: manifestPresent ? ts.outcome : 'not_applicable',
        detail: ts.outcome === 'pass'
            ? `The embedded timestamp validates${tsTrusted ? ' and its TSA certificate chains to a trusted authority, so the signing time is independently attested' : ' against the claim, but the timestamping authority is not on a trusted TSA list — the signing time is the signer\'s own claim'} .`
            : ts.outcome === 'fail'
                ? 'The embedded timestamp does not validate.'
                : tsRejected
                    ? 'A timestamp token is embedded but was rejected — it does not validate against the claim, so no trustworthy signing-time evidence stands.'
                    : manifestPresent ? 'No timestamp evidence was emitted.' : 'No manifest, so no timestamp to evaluate.',
        evidence: [...(ts.successes || []), ...(ts.failures || [])],
    });

    // -- signer trust ---------------------------------------------------------
    // Trust-list membership and credential validity are separate questions.
    // signingCredential.untrusted is the explicit trust-list miss; revocation
    // and expiry failures say nothing about list membership — a revoked
    // credential can belong to a listed signer — so they must never be
    // narrated as a trust-list miss.
    const cred = checkOutcome(success, failure, 'signingCredential.');
    const trusted = byPrefix(success, 'signingCredential.trusted').length > 0;
    const explicitMiss = byPrefix(failure, 'signingCredential.untrusted');
    const credentialValidityFailures = (cred.failures || []).filter((f) => f.code !== 'signingCredential.untrusted');
    const basis = trust.basis ?? null;
    const matchedList = trusted
        ? (basis === 'interim_trust_list' ? 'interim_trust_list' : basis === 'c2pa' ? 'c2pa_trust_list' : basis)
        : null;
    const warnings = Array.isArray(trust.warnings) ? trust.warnings : [];
    const trustOutcome = !manifestPresent ? 'not_applicable'
        : trusted ? 'pass'
            : explicitMiss.length > 0 || credentialValidityFailures.length > 0 ? 'fail'
                : 'not_checked';
    const trustDetail = trusted
        ? `The signer's certificate chain matches the ${matchedList === 'interim_trust_list' ? 'Interim Trust List' : 'C2PA trust list'} (snapshot ${trust.trust_list_snapshot || 'unknown'}).`
        : explicitMiss.length > 0
            ? `The signer's certificate chain does not match any trust list in force (C2PA snapshot ${trust.trust_list_snapshot || 'unknown'} consulted). The signature can still be cryptographically valid — trust is about who the signer is, not whether the bytes verify.`
            : credentialValidityFailures.length > 0
                ? `The signing credential itself failed validation (${credentialValidityFailures.map((f) => f.code).join(', ')}) — independent of trust-list membership, a credential in this state vouches for nothing. The signature can still be cryptographically valid.`
                : manifestPresent ? 'No signer-trust evidence was emitted.' : 'No manifest, so no signer to trust-evaluate.';
    checks.push({
        check: 'signer_trust',
        outcome: trustOutcome,
        detail: trustDetail,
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
            const validParents = parentNodes.filter((n) => n && n.signature === 'valid' && !n.missing);
            const uncheckedParents = parentNodes.filter((n) => n && (n.missing || (n.signature !== 'valid' && n.signature !== 'invalid')));
            const outcome = ingFailures.length > 0 || invalidParents.length > 0
                ? 'fail'
                : parentNodes.length > 0 && validParents.length === parentNodes.length
                    ? 'pass'
                    : 'not_checked';
            checks.push({
                check: 'ingredients',
                outcome,
                detail: outcome === 'pass'
                    ? `Every parent manifest in the provenance chain (${parentNodes.length} parent${parentNodes.length === 1 ? '' : 's'}) validates against its own signer.`
                    : outcome === 'fail'
                        ? `${invalidParents.length || 'At least one'} parent manifest(s) fail validation — a parent ingredient's provenance is broken even though the outermost signature may be fine.`
                        : `${validParents.length} of ${parentNodes.length} parent manifest${parentNodes.length === 1 ? '' : 's'} validate positively; ${uncheckedParents.length} could not be checked${uncheckedParents.some((n) => n.missing) ? ' (at least one manifest is missing from the store)' : ''} — the chain cannot be confirmed end to end.`,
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
        const partial = durability.bindings.filter((b) => b && b.detection === 'partial_match');
        const lost = durability.bindings.filter((b) => b && b.detection === 'not_detected');
        const mismatched = durability.bindings.filter((b) => b && b.detection === 'mismatch');
        const degraded = durability.bindings.filter((b) => b && ['decoder_unavailable', 'undecodable_asset', 'unsupported_variant', 'unverifiable_declaration', 'not_checked', 'unchecked_scope'].includes(b.detection));
        // "Intact" is reserved for complete coverage: every declared binding
        // matched, and a matched detection itself means every declared block
        // of that binding corroborated. A partial match is affirmative
        // evidence but never the intact claim.
        const allMatched = matched === durability.bindings.length;
        // pass is reserved for complete coverage — every declared binding
        // fully corroborated. Anything incomplete (a partial match, a
        // degraded or unchecked binding alongside matches) is honest
        // not_checked: affirmative evidence stays in the detail, but the
        // outcome never grades the layer verified while part of it is
        // uncorroborated or unevaluable.
        const outcome = lost.length > 0 || mismatched.length > 0 ? 'fail'
            : allMatched ? 'pass'
                : 'not_checked';
        const parts = [];
        if (matched > 0) {
            parts.push(allMatched
                ? `${matched} declared watermark${matched === 1 ? '' : 's'} physically verified in the pixels — the durable provenance layer is intact`
                : `${matched} of ${durability.bindings.length} declared watermarks physically verified in the pixels`);
        }
        if (partial.length > 0) {
            const coverage = partial.map((b) => {
                const cov = b && b.coverage;
                return cov && typeof cov.matched === 'number' && typeof cov.total === 'number'
                    ? `${cov.matched} of ${cov.total} blocks` : 'some blocks';
            }).join('; ');
            parts.push(`${partial.length} declared watermark${partial.length === 1 ? ' is' : 's are'} only partially verified (${coverage}) — the unchecked or unmatched blocks are not corroborated, so the durable layer is not fully intact`);
        }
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
            unresolved: 'A watermark payload decodes from the pixels and served as a registry lookup key, but the search is unresolved — no manifest in the resolution registry declares it. The record may never have been verified here, or the decode may be coincidental noise.',
            no_lookup_keys: 'Watermark decode output was not registry-shaped; nothing could be looked up.',
            check_incomplete: 'The watermark recovery sweep did not complete — a pixel-load or inference failure interrupted the check. An incomplete check is not a negative result: a watermark may or may not be present.',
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
            summary = 'No signed provenance embedded — however, a watermark payload decodes from the pixels. Used as a registry lookup key, the search is unresolved: no indexed record declares it — the record may never have been verified through this service, or the decode is coincidental noise.';
        } else if (recovery && recovery.status === 'check_incomplete') {
            summary = 'No signed provenance embedded — and the watermark recovery check did not complete, so its absence here is not evidence either way: a watermark may or may not survive in the pixels.';
        } else {
            summary = 'No signed provenance: the asset embeds no C2PA manifest, so there is nothing to verify — absence of credentials is not evidence of anything.';
        }
    } else if (status === 'trusted') {
        summary = `Trusted: the claim signature validates, the asset matches its signed hash, and the signer chains to a recognized trust list.${warnings.length ? ` Caveat: ${warnings.map((w) => w.message || w.code).join('; ')}` : ''}`;
    } else if (status === 'valid_untrusted') {
        const revoked = credentialValidityFailures.some((f) => f.code === 'signingCredential.ocsp.revoked' || f.code.endsWith('.revoked'));
        const why = explicitMiss.length > 0
            ? 'the signer is not on any trust list in force'
            : revoked
                ? 'revocation evidence says the signing credential is revoked'
                : credentialValidityFailures.length > 0
                    ? `the signing credential itself failed validation (${credentialValidityFailures.map((f) => f.code).join(', ')})`
                    : 'no trust-list evidence was emitted';
        summary = `Cryptographically valid but untrusted: the signature and asset binding verify, but ${why}. Provenance is intact; the signer\'s identity is simply not vouched for.`;
    } else if (status === 'invalid') {
        const reasons = [];
        if (failedChecks.includes('asset_binding')) {
            const codes = (binding.failures || []).map((f) => f.code);
            if (codes.some((code) => code.endsWith('.mismatch'))) {
                reasons.push('the asset bytes fail the signed hash binding — consistent with modification after signing');
            } else if (codes.some((code) => code.endsWith('.malformed'))) {
                reasons.push('the signed hash binding could not be evaluated because the binding assertion is malformed');
            } else {
                reasons.push('the asset hash binding fails validation');
            }
        }
        if (failedChecks.includes('claim_signature')) {
            const codes = (sig.failures || []).map((f) => f.code);
            if (codes.includes('claimSignature.outsideValidity')) {
                reasons.push('the claim was signed outside the credential validity period');
            } else if (codes.includes('claimSignature.missing')) {
                reasons.push('the claim carries no embedded signature');
            } else {
                reasons.push('the claim signature itself does not validate');
            }
        }
        if (failedChecks.includes('assertion_integrity')) {
            if (missingRefs.length > 0 && assertionFailures.length === 0) {
                reasons.push('the claim references an assertion that is absent from the store');
            } else if ((assertionFailures || []).some((f) => f.code.endsWith('.mismatch'))) {
                reasons.push('at least one assertion does not match its signed hash');
            } else {
                reasons.push('manifest assertion integrity fails validation');
            }
        }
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
