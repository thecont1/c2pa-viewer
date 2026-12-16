// JobRunner Durable Object — owns exactly one verification container per job.
// The worker streams the R2 object through this DO as the body of one POST
// /verify; no presigned GET and no asset bytes are buffered in the DO.

import { DurableObject } from 'cloudflare:workers';

const PORT = 8080;
const INACTIVITY_TIMEOUT_MS = 2 * 60 * 1000;
const READY_ATTEMPTS = 180;
// Bounded below the 10-minute quota-reservation lifetime on purpose: the
// end-to-end span reserve -> asset fetch -> container analysis -> commit
// must close inside the reservation, or the verification outlives its token
// and the commit is rejected as expired. Container-internal analysis is
// capped at 8 minutes; this ceiling leaves transfer margin on both sides.
const VERIFY_TIMEOUT_MS = 8.5 * 60 * 1000;

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

export class JobRunner extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.starting = null;
        this.monitoring = null;
        if (ctx.container && ctx.container.running) {
            ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
            this.observeExit();
        }
    }

    observeExit() {
        if (this.monitoring || !this.ctx.container) return;
        this.monitoring = this.ctx.container.monitor()
            .then(() => console.log('job container exited'))
            .catch((e) => console.error('job container failed:', e))
            .finally(() => { this.monitoring = null; });
        this.ctx.waitUntil(this.monitoring);
    }

    async startAndWait() {
        const container = this.ctx.container;
        if (!container) throw new Error('No container is configured for JobRunner');
        if (!container.running) {
            container.start({
                image: container.images.base,
                instance: 'standard-1',
                enableInternet: false,
                env: { NODE_ENV: 'production' },
                labels: { job_runner: 'c2pa-verify' },
            });
        }
        this.observeExit();
        await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
        const port = container.getTcpPort(PORT);
        for (let i = 0; i < READY_ATTEMPTS; i++) {
            try {
                const resp = await port.fetch('http://container/health', { signal: AbortSignal.timeout(1000) });
                try { await resp.body?.cancel(); } catch { }
                if (resp.ok) return;
            } catch { }
            await sleep(500);
        }
        throw new Error('container did not become ready on port 8080');
    }

    async destroyQuietly() {
        try {
            if (this.ctx.container && this.ctx.container.running) await this.ctx.container.destroy();
        } catch (e) {
            console.error('container destroy failed:', e);
        }
    }

    // ------------------------------------------------- recovery (6.3) -----

    // Orchestrate stripped-manifest recovery around a completed /verify
    // analysis. Returns the augmented response bytes, or null when nothing
    // recovery-shaped applies (signed asset, no decode candidates, or any
    // failure — the unaugmented analysis is always a correct answer).
    async maybeRecover(spec, port, verifyBody) {
        try {
            if (!this.env.DB || !this.env.MANIFESTS_BUCKET) return null;
            const analysis = JSON.parse(new TextDecoder().decode(verifyBody));
            const candidates = analysis
                && analysis.recovery_decode
                && Array.isArray(analysis.recovery_decode.candidates)
                ? analysis.recovery_decode.candidates : null;
            if (!candidates || !candidates.length) return null;

            const recovery = await this.resolveRecovery(spec, port, candidates);
            if (!recovery) return null;
            analysis.recovery = recovery;
            // The decode-candidate material is internal query input, not
            // result data — the verdict is what matters downstream. It
            // stays in the analysis only when recovery found nothing, as
            // diagnostic detail for the unresolved grading.
            if (recovery.status !== 'unresolved') delete analysis.recovery_decode;
            return new TextEncoder().encode(JSON.stringify(analysis)).buffer;
        } catch (e) {
            console.error('recovery orchestration failed:', e && e.message ? e.message : e);
            return null;
        }
    }

    // Resolve decode candidates against the registry and validate what they
    // resolve to. Bounds are deliberate: at most 8 lookup pairs queried,
    // 5 distinct manifests considered, 3 sidecar validations run — each is
    // a full container analysis, so the worst case is bounded multiplication
    // of one job's cost, never unbounded.
    async resolveRecovery(spec, port, candidates) {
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
                const rows = await this.env.DB.prepare(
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
            const attempt = await this.validateCandidate(spec, port, hit);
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
    // registry, re-read the asset object, and have the live container run
    // the sidecar analysis. The verdict keys on claim-signature validation
    // alone — the asset hard binding is expected to fail for transformed
    // media and is reported as detail, not used as a gate.
    async validateCandidate(spec, port, hit) {
        try {
            const storeObj = await this.env.MANIFESTS_BUCKET.get(`manifests/${hit.manifest_id}.jumbf`);
            if (!storeObj) return { manifest_id: hit.manifest_id, claim_signature_validated: false, validation: null };
            const storeBytes = new Uint8Array(await storeObj.arrayBuffer());

            const assetObj = await this.env.JOBS_BUCKET.get(spec.object_key);
            if (!assetObj) return null;

            // Frame: [u64 LE store length][store bytes][asset bytes]. The
            // asset can approach the 1 GiB job cap while this isolate holds
            // a fraction of that, so the body is a pumped stream — only the
            // small store bytes are ever buffered here.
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
            this.ctx.waitUntil(pump);
            const resp = await port.fetch(upstream, { signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) });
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

    async fetch(request) {
        let spec;
        try { spec = await request.json(); } catch {
            return Response.json({ error: 'invalid JobRunner request' }, { status: 400 });
        }
        if (!spec || typeof spec.object_key !== 'string' || typeof spec.mime !== 'string') {
            return Response.json({ error: 'invalid JobRunner request' }, { status: 400 });
        }

        try {
            if (!this.starting) {
                this.starting = this.startAndWait().finally(() => { this.starting = null; });
            }
            await this.starting;

            const obj = await this.env.JOBS_BUCKET.get(spec.object_key);
            if (!obj) return Response.json({ error: 'input object missing' }, { status: 404 });

            // Verify exactly the object version the consumer's metadata reads
            // came from. Presigned PUTs are reusable, so the object may have
            // been replaced in between; 409 tells the consumer to retry rather
            // than publish a result mixing two versions.
            if (spec.expected_etag && obj.etag && spec.expected_etag !== obj.etag) {
                return Response.json({ error: `object replaced (etag ${obj.etag}, expected ${spec.expected_etag})` }, { status: 409 });
            }
            if (typeof spec.expected_size === 'number' && spec.expected_size !== obj.size) {
                return Response.json({ error: `object replaced (size ${obj.size}, expected ${spec.expected_size})` }, { status: 409 });
            }

            const headers = {
                'x-mime': spec.mime,
                'x-filename': encodeURIComponent(spec.filename || 'image'),
                'x-trust-profile': spec.trust_profile || 'c2pa_and_itl',
                'x-c2pa-settings': spec.settings || '',
                ...(spec.include_crjson ? { 'x-c2pa-include': 'crjson' } : {}),
            };
            const port = this.ctx.container.getTcpPort(PORT);
            const upstream = new Request('http://container/verify', {
                method: 'POST',
                headers,
                body: obj.body,
            });
            const resp = await port.fetch(upstream, { signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) });
            // Container responses are compact JSON even for a 1 GiB input. Read
            // fully before destroy so the response cannot be truncated mid-body.
            const body = await resp.arrayBuffer();

            // Recovery orchestration (Phase 6.3). When the asset carries no
            // embedded manifest, the container's undeclared decode sweep
            // emits lookup-key candidates — never evidence, only query
            // material. The runner resolves them against the registry it
            // shares with the verifier, fetches candidate stores, and has
            // the same live container validate each against the asset bytes.
            // Everything is additive: the original analysis is returned
            // untouched apart from the recovery section, and every failure
            // degrades to absence rather than error.
            const augmented = await this.maybeRecover(spec, port, body);
            const finalBody = augmented || body;
            return new Response(finalBody, {
                status: resp.status,
                headers: { 'content-type': resp.headers.get('content-type') || 'application/json' },
            });
        } catch (e) {
            console.error('JobRunner failed:', e && e.stack ? e.stack : e);
            return Response.json({ error: 'container runner failed' }, { status: 502 });
        } finally {
            // One container is one job. Destroy promptly for cost control rather
            // than relying only on the two-minute inactivity timeout.
            await this.destroyQuietly();
        }
    }
}
