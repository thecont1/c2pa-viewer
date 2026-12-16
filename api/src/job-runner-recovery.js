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
        const candidates = analysis
            && analysis.recovery_decode
            && Array.isArray(analysis.recovery_decode.candidates)
            ? analysis.recovery_decode.candidates : null;
        if (!candidates || !candidates.length) return null;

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
            const rows = await env.DB.prepare(
                'SELECT DISTINCT manifest_id FROM sb_bindings WHERE alg = ? AND value_b64 = ? LIMIT 5'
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

    const sound = attempts.find((a) => a.claim_signature_validated);
    if (sound) {
        return {
            status: 'recovered',
            manifest_id: sound.manifest_id,
            alg: sound.alg,
            validation: sound.validation,
            analysis: sound.analysis,
            candidates_tested: attempts.length,
            detail: 'a manifest recovered from the registry validates cryptographically against the signed record; the watermark in the pixels is the binding to this asset',
        };
    }
    return {
        status: 'resolved_unvalidated',
        candidates_tested: attempts.length,
        attempts: attempts.map((a) => ({ manifest_id: a.manifest_id, validation: a.validation })),
        detail: 'the decoded payload resolves to registered manifests, but none validates — the resolution is noise, collision, or a poisoned entry, never evidence',
    };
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
