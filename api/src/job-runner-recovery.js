// Recovery orchestration (Phase 6.3) — pure logic, no workers-runtime
// imports, so the flow is testable outside the Durable Object harness.
// The JobRunner DO delegates here with its live bindings; the test harness
// drives the same functions against the real local container with mocked
// D1/R2 seams.

// Orchestrate stripped-manifest recovery around a completed /verify
// analysis. Returns the augmented response bytes, or null when nothing
// recovery-shaped applies (signed asset, no decode candidates, or any
// failure — the unaugmented analysis is always a correct answer).
export async function maybeRecover({ env, spec, port, verifyBody, waitUntil }) {
    try {
        if (!env.DB || !env.MANIFESTS_BUCKET) return null;
        const analysis = JSON.parse(new TextDecoder().decode(verifyBody));
        const decode = analysis && analysis.recovery_decode && typeof analysis.recovery_decode === 'object'
            ? analysis.recovery_decode : null;
        const candidates = decode && Array.isArray(decode.candidates) ? decode.candidates : null;
        if (!candidates || !candidates.length) {
            // No payload decoded. That is a negative RESULT only when every
            // variant's inference ran to completion — a sweep degraded by
            // pixel-load or per-variant failures is an incomplete CHECK, and
            // reporting it as "nothing watermark-shaped decoded" would assert
            // evidence the sweep never gathered.
            if (decode && decode.sweep === 'incomplete') {
                const failures = Array.isArray(decode.failed_variants) ? decode.failed_variants : [];
                const reasons = [];
                if (typeof decode.decode_error === 'string' && decode.decode_error) reasons.push(decode.decode_error);
                for (const f of failures) {
                    if (f && typeof f.detail === 'string') reasons.push(`variant ${f.variant}: ${f.detail}`);
                }
                analysis.recovery = {
                    status: 'check_incomplete',
                    detail: reasons.length
                        ? `the watermark recovery sweep could not complete: ${reasons.join('; ')}`
                        : 'the watermark recovery sweep could not complete',
                };
                // The decode diagnostic stays: it IS the explanation.
                return new TextEncoder().encode(JSON.stringify(analysis)).buffer;
            }
            return null;
        }

        const recovery = await resolveRecovery({ env, spec, port, candidates, waitUntil });
        if (!recovery) return null;
        analysis.recovery = recovery;
        // The decode-candidate material is internal query input, not result
        // data — the verdict is what matters downstream. It stays in the
        // analysis only when recovery found nothing, as diagnostic detail
        // for the unresolved grading.
        if (recovery.status !== 'unresolved') delete analysis.recovery_decode;
        return new TextEncoder().encode(JSON.stringify(analysis)).buffer;
    } catch (e) {
        console.error('recovery orchestration failed:', e && e.message ? e.message : e);
        return null;
    }
}

// Resolve decode candidates against the registry and validate what they
// resolve to. Bounds are deliberate: at most 8 lookup pairs queried, 5
// distinct manifests considered, 3 sidecar validations run — each is a full
// container analysis, so the worst case is bounded multiplication of one
// job's cost, never unbounded.
export async function resolveRecovery({ env, spec, port, candidates, waitUntil }) {
    const pairs = [];
    for (const cand of candidates.slice(0, 4)) {
        const variant = cand && typeof cand.variant === 'string' ? cand.variant : null;
        if (!variant) continue;
        const alg = `com.adobe.trustmark.${variant}`;
        for (const valueB64 of (Array.isArray(cand.lookup_values_b64) ? cand.lookup_values_b64 : []).slice(0, 2)) {
            if (typeof valueB64 === 'string' && valueB64) pairs.push({ alg, value_b64: valueB64, variant, version: cand.version || null });
            if (pairs.length >= 8) break;
        }
        if (pairs.length >= 8) break;
    }
    if (!pairs.length) return { status: 'no_lookup_keys' };

    const manifestIds = [];
    for (const pair of pairs) {
        try {
            // Earliest-first is the one ordering an attacker cannot
            // backdate: a copied-declaration collision is always registered
            // after the genuine record it copies, so ties resolve toward
            // the victim rather than the collider.
            const rows = await env.DB.prepare(
                'SELECT DISTINCT b.manifest_id, m.first_seen_at FROM sb_bindings b JOIN sb_manifests m ON m.manifest_id = b.manifest_id WHERE b.alg = ? AND b.value_b64 = ? ORDER BY m.first_seen_at ASC LIMIT 5'
            ).bind(pair.alg, pair.value_b64).all();
            for (const row of rows.results || []) {
                if (!manifestIds.some((m) => m.manifest_id === row.manifest_id)) {
                    manifestIds.push({ manifest_id: row.manifest_id, alg: pair.alg, variant: pair.variant, version: pair.version });
                }
                if (manifestIds.length >= 5) break;
            }
        } catch (e) {
            console.error('registry lookup failed:', e && e.message ? e.message : e);
        }
        if (manifestIds.length >= 5) break;
    }

    if (!manifestIds.length) {
        return {
            status: 'unresolved',
            detail: 'a watermark payload decodes from the pixels, but no manifest in this registry declares it — either never verified here, or a coincidental extraction',
        };
    }

    const attempts = [];
    for (const hit of manifestIds.slice(0, 3)) {
        const attempt = await validateCandidate({ env, spec, port, hit, waitUntil });
        if (attempt) attempts.push(attempt);
    }

    // Cryptographic validation is necessary but not sufficient: the
    // recovery claim is that the watermark binds THIS asset to the manifest,
    // and only a whole-image binding carries that claim. The sidecar
    // analysis re-runs durability correlation with scope awareness — a
    // region-scoped declaration never compares whole-image payloads, so its
    // registry match cannot produce recovered — and a collision-resolution
    // shows up as a mismatch rather than a match.
    const ranked = rankValidatedCandidates(attempts);
    const sound = ranked[0];
    if (sound) {
        // Report every validated candidate, not just the attributed one:
        // watermark payload bits are copyable, so a colliding declaration
        // can validate exactly as well as the genuine record. Ranking
        // prefers the candidate whose hard binding still matches the bytes
        // (a copied declaration cannot forge that), then earliest registry
        // order — but when several candidates validate, the attribution is
        // a preference, not a proof, and consumers must see the field.
        const validated = ranked.map((a) => ({
            manifest_id: a.manifest_id,
            hard_binding_validated: !!a.hard_binding_validated,
            validation: a.validation,
        }));
        return {
            status: 'recovered',
            manifest_id: sound.manifest_id,
            alg: sound.alg,
            validation: sound.validation,
            analysis: sound.analysis,
            candidates_tested: attempts.length,
            candidates_validated: validated,
            detail: validated.length > 1
                ? `${validated.length} registered manifests validate against this asset — attribution prefers the record corroborated by the asset’s hard binding, then earliest registration, because a copied watermark declaration cannot be distinguished by claim signature alone; all validated records are reported in candidates_validated`
                : 'a manifest recovered from the registry validates cryptographically against the signed record; the watermark in the pixels is the binding to this asset',
        };
    }
    const validatedButUnbound = attempts.some((a) => a.claim_signature_validated);
    return {
        status: 'resolved_unvalidated',
        candidates_tested: attempts.length,
        attempts: attempts.map((a) => ({ manifest_id: a.manifest_id, validation: a.validation })),
        detail: validatedButUnbound
            ? 'the decoded payload resolves to a manifest that validates cryptographically, but the watermark does not corroborate a whole-image binding to this asset — the declaration is region-scoped or the resolution is a collision, never evidence'
            : 'the decoded payload resolves to registered manifests, but none validates — the resolution is noise, collision, or a poisoned entry, never evidence',
    };
}

// The sidecar analysis confirms a whole-image binding when its durability
// correlation reports a match — scoped blocks never compare, so matched and
// partial_match are only reachable for whole-image declarations, and any
// exact-match block is a corroborated binding between this manifest and
// these pixels.
// Rank validated recovery candidates for attribution. Sound means
// cryptographically validated AND corroborated by a whole-image watermark
// binding; among sound candidates a still-matching hard binding outranks
// claim-signature-only evidence (bytes unchanged since signing is the one
// property a copied declaration cannot reproduce), and ties preserve
// consideration order — which the registry lookup fixes as earliest-first.
export function rankValidatedCandidates(attempts) {
    const sound = attempts.filter((a) => a.claim_signature_validated && wholeImageBindingConfirmed(a.analysis));
    return sound.slice().sort((x, y) => (y.hard_binding_validated ? 1 : 0) - (x.hard_binding_validated ? 1 : 0));
}

export function wholeImageBindingConfirmed(analysis) {
    const bindings = analysis
        && analysis.durability
        && Array.isArray(analysis.durability.bindings)
        ? analysis.durability.bindings : [];
    return bindings.some((b) => b && (b.detection === 'matched' || b.detection === 'partial_match'));
}

// Validate one recovered candidate: fetch the store bytes from the
// registry, re-read the asset object, and have the live container run the
// sidecar analysis. The verdict keys on claim-signature validation alone —
// the asset hard binding is expected to fail for transformed media and is
// reported as detail, not used as a gate.
export async function validateCandidate({ env, spec, port, hit, waitUntil }) {
    try {
        const storeObj = await env.MANIFESTS_BUCKET.get(`manifests/${hit.manifest_id}.jumbf`);
        if (!storeObj) return { manifest_id: hit.manifest_id, claim_signature_validated: false, validation: null };
        const storeBytes = new Uint8Array(await storeObj.arrayBuffer());

        const assetObj = await env.JOBS_BUCKET.get(spec.object_key);
        if (!assetObj) return null;

        // Frame: [u64 LE store length][store bytes][asset bytes]. The asset
        // can approach the 1 GiB job cap while the calling isolate holds a
        // fraction of that, so the body is a pumped stream — only the small
        // store bytes are ever buffered here.
        const header = new Uint8Array(8);
        const view = new DataView(header.buffer);
        // Little-endian u64: the low 32 bits come FIRST.
        view.setUint32(0, storeBytes.length, true);
        view.setUint32(4, 0, true);
        const { readable, writable } = new TransformStream();
        const pump = (async () => {
            const writer = writable.getWriter();
            try {
                await writer.write(header);
                await writer.write(storeBytes);
                const reader = assetObj.body.getReader();
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    await writer.write(value);
                }
                await writer.close();
            } catch (e) {
                try { await writer.abort(e); } catch { }
            }
        })();
        if (typeof waitUntil === 'function') waitUntil(pump);

        const upstream = new Request('http://container/validate-sidecar', {
            method: 'POST',
            headers: {
                'content-length': String(8 + storeBytes.length + assetObj.size),
                'x-mime': spec.mime,
                'x-filename': encodeURIComponent(spec.filename || 'image'),
                'x-trust-profile': spec.trust_profile || 'c2pa_and_itl',
                'x-c2pa-settings': spec.settings || '',
            },
            body: readable,
        });
        const resp = await port.fetch(upstream, { signal: AbortSignal.timeout(8.5 * 60 * 1000) });
        if (resp.status !== 200) {
            return { manifest_id: hit.manifest_id, claim_signature_validated: false, validation: null };
        }
        const analysis = JSON.parse(await resp.text());
        const successes = (analysis.validation && analysis.validation.results && analysis.validation.results.success) || [];
        const codes = successes.map((c) => (typeof c === 'string' ? c : c && c.code)).filter(Boolean);
        return {
            manifest_id: hit.manifest_id,
            alg: hit.alg,
            claim_signature_validated: codes.includes('claimSignature.validated'),
            // The hard binding (asset-bytes hash family — dataHash, bmffHash,
            // boxesHash, collectionHash) matching means these exact bytes are
            // what was signed. For transformed media it is EXPECTED to fail;
            // when it matches, it is the strongest attribution evidence that
            // exists — a copied watermark declaration cannot reproduce it
            // for bytes the copier never signed.
            hard_binding_validated: codes.some((c) => /^assertion\.[a-zA-Z]+Hash\.match$/.test(c)),
            validation: {
                state: analysis.validation && analysis.validation.state,
                success_codes: codes,
            },
            analysis,
        };
    } catch (e) {
        console.error('candidate validation failed:', e && e.message ? e.message : e);
        return { manifest_id: hit.manifest_id, claim_signature_validated: false, validation: null };
    }
}
