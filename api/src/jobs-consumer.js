// Queue consumer for asynchronous verification jobs. One consumer handles
// three message families on c2pa-verify-jobs:
//   {type:'job'}                    — URL-input job accepted by POST /jobs
//   {type:'webhook'}                — terminal callback delivery attempt
//   R2 object-create event object   — direct upload completed in uploads/

import { toApiResult, redactGpsDeep } from '../../packages/core/src/index.js';
import { resolveMime, buildMiniBody, emptyCrjson, VIEWER_BASE } from './verify.js';
import { signReceipt, receiptClaims, receiptsAvailable } from './receipts.js';
import { MAX_JOB_BYTES, problemPayload, jobPayload, getJobRow, ResultExpiredError } from './jobs.js';
import { TRUST_ANCHORS } from './trust-info.js';
import { isBlockedHost } from '../../packages/core/src/ssrf.js';
import { SANDBOX_SHA256 } from './sandbox-hashes.js';
import { indexFromContainerResult } from './resolution.js';

const ENGINE_INFO = { name: 'c2pa-node', version: '0.12.1' };
const PART_BYTES = 8 * 1024 * 1024;
// Sniff window for format detection. ISO-BMFF compatible brands start at
// byte 16 and the ftyp box can carry several of them, so a 12-byte head can
// never see an avif compatible brand — the scan window must cover realistic
// brand lists, and 256 bytes is what the detectors scan.
const SNIFF_BYTES = 256;
const BROWSER_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
};
const WEBHOOK_DELAYS = [60, 300, 1800];

function nowIso() { return new Date().toISOString(); }

class TerminalJobError extends Error {
    constructor(status, code, detail, extra = {}) {
        super(detail);
        this.problem = problemPayload(status, code, detail, extra);
    }
}

function terminalFromApiError(e) {
    const msg = e && e.message ? e.message : String(e);
    if (e && e.kind === 'too_large') return new TerminalJobError(413, 'payload_too_large', msg, { max_job_bytes: MAX_JOB_BYTES });
    if (e && e.kind === 'upstream') return new TerminalJobError(502, 'upstream_fetch_failed', msg);
    if (e && e.kind === 'unsupported') return new TerminalJobError(415, 'unsupported_media_type', msg);
    return new TerminalJobError(422, 'invalid_request', msg);
}

// ------------------------------------------------------------- upstream --

async function openUpstream(urlString, env) {
    let current;
    try { current = new URL(urlString); } catch {
        throw new TerminalJobError(422, 'invalid_request', 'url is not a valid URL');
    }
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
        throw new TerminalJobError(422, 'invalid_request', 'only http(s) urls are allowed');
    }

    const allowLocal = env.ALLOW_LOCAL_UPSTREAM === '1';
    for (let hop = 0; hop <= 5; hop++) {
        if (!allowLocal && isBlockedHost(current.hostname)) {
            throw new TerminalJobError(422, 'invalid_request', `host not allowed: ${current.hostname}`);
        }
        let resp;
        try {
            resp = await fetch(current.toString(), {
                headers: { ...BROWSER_HEADERS, Referer: `${current.protocol}//${current.host}/` },
                redirect: 'manual',
                signal: AbortSignal.timeout(5 * 60 * 1000),
            });
        } catch (e) {
            throw new TerminalJobError(502, 'upstream_fetch_failed', `upstream fetch failed: ${e && e.message ? e.message : String(e)}`);
        }
        if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
            try { current = new URL(resp.headers.get('location'), current); } catch {
                throw new TerminalJobError(502, 'upstream_fetch_failed', 'upstream redirect target is not a valid URL');
            }
            if (current.protocol !== 'http:' && current.protocol !== 'https:') {
                throw new TerminalJobError(502, 'upstream_fetch_failed', 'upstream redirected to a non-http(s) URL');
            }
            if (hop === 5) break;
            continue;
        }
        if (resp.status < 200 || resp.status >= 300) {
            throw new TerminalJobError(502, 'upstream_fetch_failed', `upstream returned HTTP ${resp.status}`);
        }
        return { resp, finalUrl: current.toString() };
    }
    throw new TerminalJobError(502, 'upstream_fetch_failed', 'too many redirects (max 5)');
}

// Stream an upstream response into R2 through multipart upload. R2 requires
// known-length streams; buffering one uniform 8 MiB part at a time keeps the
// Worker's memory bounded while supporting chunked/no-content-length upstreams.
async function streamUpstreamToR2(env, key, resp, contentType, capBytes = MAX_JOB_BYTES) {
    const declared = Number(resp.headers.get('content-length') || 0);
    if (declared > capBytes) {
        try { await resp.body.cancel(); } catch { }
        throw new TerminalJobError(413, 'payload_too_large', `upstream asset exceeds the asynchronous verification cap (content-length ${declared})`, { max_job_bytes: capBytes });
    }
    if (!resp.body) throw new TerminalJobError(502, 'upstream_fetch_failed', 'upstream response had no body');

    const upload = await env.JOBS_BUCKET.createMultipartUpload(key, {
        httpMetadata: { contentType: contentType || 'application/octet-stream' },
    });
    const parts = [];
    const reader = resp.body.getReader();
    const buf = new Uint8Array(PART_BYTES);
    let off = 0, total = 0, partNumber = 1;
    const head = new Uint8Array(SNIFF_BYTES);
    let headLen = 0;

    async function flushPart() {
        if (off === 0) return;
        const bytes = buf.slice(0, off);
        parts.push(await upload.uploadPart(partNumber++, bytes));
        off = 0;
    }

    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            let pos = 0;
            total += value.byteLength;
            if (total > capBytes) {
                try { await reader.cancel(); } catch { }
                throw new TerminalJobError(413, 'payload_too_large', 'asset exceeds the admitted asynchronous verification cap', { max_job_bytes: capBytes });
            }
            const headNeed = Math.min(SNIFF_BYTES - headLen, value.byteLength);
            if (headNeed > 0) { head.set(value.subarray(0, headNeed), headLen); headLen += headNeed; }
            while (pos < value.byteLength) {
                const n = Math.min(PART_BYTES - off, value.byteLength - pos);
                buf.set(value.subarray(pos, pos + n), off);
                off += n; pos += n;
                if (off === PART_BYTES) await flushPart();
            }
        }
        await flushPart();
        if (total === 0) throw new TerminalJobError(422, 'invalid_request', 'asset is empty');
        await upload.complete(parts);
        return { size: total, head: head.slice(0, headLen) };
    } catch (e) {
        try { await upload.abort(); } catch { }
        throw e;
    }
}

// --------------------------------------------------------------- state --

async function claimProcessing(env, row, token) {
    if (row.status === 'processing' && row.processing_token === token) return true;
    if (row.status !== 'queued' && row.status !== 'awaiting_upload') return false;
    const now = nowIso();
    const r = await env.DB.prepare(
        `UPDATE jobs SET status='processing', processing_token=?, updated_at=? WHERE job_id=? AND status=?`
    ).bind(token, now, row.job_id, row.status).run();
    return (r.meta && r.meta.changes) === 1;
}

async function incrementUsageBytes(env, keyId, bytes) {
    if (!bytes) return;
    try {
        await env.DB.prepare('UPDATE usage SET bytes_total = bytes_total + ?, updated_at = ? WHERE key_id = ? AND month = ?')
            .bind(bytes, nowIso(), keyId, new Date().toISOString().slice(0, 7)).run();
    } catch (e) { console.error('usage byte increment failed:', e); }
}

async function maybeEnqueueWebhook(env, row) {
    if (!row.webhook_url || row.webhook_enqueued_at) return;
    if (row.status !== 'succeeded' && row.status !== 'failed') return;
    await env.JOBS_QUEUE.send({ type: 'webhook', job_id: row.job_id, attempt: 1 });
    await env.DB.prepare('UPDATE jobs SET webhook_enqueued_at=?, updated_at=? WHERE job_id=?')
        .bind(nowIso(), nowIso(), row.job_id).run();
    row.webhook_enqueued_at = nowIso();
}

async function finishJob(env, row, terminal, resultOrError, sizeBytes) {
    const now = nowIso();
    if (terminal === 'succeeded') {
        await env.JOBS_BUCKET.put(`results/${row.job_id}.json`, JSON.stringify(resultOrError), {
            httpMetadata: { contentType: 'application/json' },
        });
        await env.DB.prepare(
            `UPDATE jobs SET status='succeeded', error=NULL, size_bytes=?, processing_token=NULL, updated_at=?, completed_at=? WHERE job_id=?`
        ).bind(sizeBytes ?? row.size_bytes ?? null, now, now, row.job_id).run();
    } else {
        await env.DB.prepare(
            `UPDATE jobs SET status='failed', error=?, size_bytes=?, processing_token=NULL, updated_at=?, completed_at=? WHERE job_id=?`
        ).bind(JSON.stringify(resultOrError), sizeBytes ?? row.size_bytes ?? null, now, now, row.job_id).run();
    }
    row.status = terminal;
    row.completed_at = now;
    row.size_bytes = sizeBytes ?? row.size_bytes ?? null;
    await maybeEnqueueWebhook(env, row);
}

async function objectHeadBytes(env, key) {
    const obj = await env.JOBS_BUCKET.get(key, { range: { length: SNIFF_BYTES } });
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
}

function trustTransferJson() {
    // Transfer settings, not a baked image artifact: the container reconstructs
    // core's trust anchors from this JSON and core then builds the two c2pa-rs
    // settings objects needed for C2PA-only and C2PA+ITL reads.
    return JSON.stringify({
        version: 1,
        trust: {
            c2pa_anchors: TRUST_ANCHORS.c2pa,
            tsa_anchors: TRUST_ANCHORS.tsa,
            itl_anchors: TRUST_ANCHORS.itl,
            trust_config: TRUST_ANCHORS.config,
        },
        trust_meta: TRUST_ANCHORS.meta,
        cpl_index: TRUST_ANCHORS.cpl,
        // The algorithm index is declaration metadata, not a trust anchor,
        // but it travels the same seam: without it the container can detect
        // (the variant comes from the alg string) yet cannot say whether the
        // declared algorithm is listed — job results would read listed:false
        // where the sync lane reads true.
        softbinding_algorithms: TRUST_ANCHORS.softbinding,
    });
}

async function invokeRunner(env, row, mime, filename, version = {}) {
    const id = env.JOB_RUNNER.idFromName(row.job_id);
    const stub = env.JOB_RUNNER.get(id);
    const payload = {
        job_id: row.job_id,
        object_key: row.object_key,
        mime,
        filename,
        trust_profile: row.trust || 'c2pa_and_itl',
        settings: trustTransferJson(),
        include_crjson: (row.format || 'full') === 'crjson',
        // Object-version evidence the metadata/sniff reads were taken from.
        // A presigned PUT can be reused, replacing the object between those
        // reads and the runner's later GET; the runner refuses to verify a
        // replaced object so the result never mixes versions.
        expected_size: version.size ?? null,
        expected_etag: version.etag ?? null,
    };
    return stub.fetch('https://job-runner/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
    });
}

// Settlement for a paid obligation the deployment currently cannot honor.
// An accepted receipt job was charged at creation, so it must finish WITH
// its receipt — never failed, never succeeded without it — merely because
// signing became unavailable after acceptance. Missing signing configuration
// is transient infrastructure state, not a defect of the job: verification
// defers patiently (the row is never claimed, the retry budget is never
// burned, no compute is wasted) and the job completes normally once signing
// is restored. Charge reversal is the only other correct settlement and
// refund machinery does not exist yet. Backoff doubles per deferral, capped
// at one hour; the count rides the message because the row stays untouched.
function receiptDeferralDelaySeconds(deferCount) {
    return Math.min(60 * 2 ** Math.min(deferCount, 6), 3600);
}

async function deferReceiptJob(env, jobId, deferCount) {
    const delay = receiptDeferralDelaySeconds(deferCount);
    console.warn(JSON.stringify({
        event: 'receipt_signing_deferred',
        job_id: jobId,
        defer_count: deferCount,
        retry_in_seconds: delay,
    }));
    await env.JOBS_QUEUE.send({ type: 'job', job_id: jobId, defer_count: deferCount + 1 }, { delaySeconds: delay });
}

async function processJob(env, jobId, token, deferCount = 0) {
    let row = await getJobRow(env.DB, jobId);
    if (!row) return;
    if (row.status === 'succeeded' || row.status === 'failed') {
        await maybeEnqueueWebhook(env, row); // recovery when terminal commit succeeded but enqueue failed
        return;
    }
    // The deferral check runs BEFORE claiming: an unclaimed row stays queued,
    // so the re-enqueued message can claim it later without any reset race.
    if (row.receipt && !(await receiptsAvailable(env))) {
        await deferReceiptJob(env, jobId, deferCount);
        return;
    }
    if (!(await claimProcessing(env, row, token))) return;
    row = await getJobRow(env.DB, jobId);
    const source = JSON.parse(row.source || '{}');
    const filename = source.filename || 'image';

    let sizeBytes = row.size_bytes || 0;
    try {
        let head;
        let declaredMime = source.mime || '';
        // Object-version evidence for the runner binding. The direct-upload
        // object can be replaced by presigned-PUT reuse between these metadata
        // reads and the runner's GET, so its etag is captured here; the url
        // path object is written once by this consumer and cannot have
        // pre-existed, so the size check alone binds it.
        let objectEtag = null;
        if (source.url) {
            const upstream = await openUpstream(source.url, env);
            const upstreamType = (upstream.resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
            if (!declaredMime) declaredMime = upstreamType;
            const stored = await streamUpstreamToR2(env, row.object_key, upstream.resp, upstreamType, row.cap_bytes || MAX_JOB_BYTES);
            sizeBytes = stored.size;
            head = stored.head;
        } else {
            const meta = await env.JOBS_BUCKET.head(row.object_key);
            if (!meta) throw new TerminalJobError(422, 'invalid_request', 'uploaded object is missing');
            objectEtag = meta.etag || null;
            sizeBytes = meta.size;
            // The admitted cap is the per-job snapshot taken at creation
            // (migration 0007: "the consumer enforces exactly what was
            // admitted"), not the 1 GiB ceiling — a 20 MiB-default job must
            // not be able to PUT a gigabyte through the presigned URL.
            const uploadCap = row.cap_bytes || MAX_JOB_BYTES;
            if (sizeBytes > uploadCap) {
                throw new TerminalJobError(413, 'payload_too_large', 'asset exceeds the admitted asynchronous verification cap', { max_job_bytes: uploadCap });
            }
            head = await objectHeadBytes(env, row.object_key);
            if (!declaredMime) declaredMime = (meta.httpMetadata && meta.httpMetadata.contentType) || '';
        }
        if (!sizeBytes) throw new TerminalJobError(422, 'invalid_request', 'asset is empty');

        // Test-key corpus boundary, checked BEFORE the expensive container run
        // (the sync path does the same at verify.js). Every corpus fixture is
        // far below 20 MiB, so anything larger can never match and fails fast;
        // small objects are hashed directly from R2. The post-analysis check
        // below stays as the belt-and-braces enforcement on the result path.
        const keyRowPre = await env.DB.prepare('SELECT display_prefix FROM keys WHERE id = ?').bind(row.key_id).first();
        const isTestKey = keyRowPre && typeof keyRowPre.display_prefix === 'string' && keyRowPre.display_prefix.startsWith('c2pa_test_');
        if (isTestKey) {
            const MAX_CORPUS_BYTES = 20 * 1024 * 1024;
            if (sizeBytes > MAX_CORPUS_BYTES) {
                throw new TerminalJobError(403, 'forbidden', 'test keys only accept the fixture corpus');
            }
            const obj = await env.JOBS_BUCKET.get(row.object_key);
            if (!obj) throw new TerminalJobError(422, 'invalid_request', 'uploaded object is missing');
            const digest = await crypto.subtle.digest('SHA-256', await obj.arrayBuffer());
            const hexDigest = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
            if (!SANDBOX_SHA256.has(hexDigest)) {
                throw new TerminalJobError(403, 'forbidden', 'test keys only accept the fixture corpus');
            }
        }

        let mime;
        try { mime = resolveMime(head || new Uint8Array(), declaredMime, filename); }
        catch (e) { throw terminalFromApiError(e); }

        const resp = await invokeRunner(env, row, mime, filename, { size: sizeBytes, etag: objectEtag });
        const text = await resp.text();
        let analysis = null;
        try { analysis = JSON.parse(text); } catch { }
        if (resp.status === 409) {
            // Object version changed underneath the job (presigned-PUT reuse).
            // Retryable: once the client stops rewriting, a later attempt binds
            // to the final version.
            throw new Error(`object version mismatch for ${row.object_key}: ${text.slice(0, 200)}`);
        }
        if (resp.status === 422) {
            throw new TerminalJobError(422, 'invalid_request', (analysis && analysis.error) || 'the asset could not be read — corrupt or unparseable input');
        }
        if (resp.status === 413) {
            throw new TerminalJobError(413, 'payload_too_large', (analysis && analysis.error) || 'asset exceeds the 1 GiB asynchronous verification cap', { max_job_bytes: MAX_JOB_BYTES });
        }
        if (!resp.ok || !analysis) {
            throw new Error(`container verification failed: HTTP ${resp.status} ${text.slice(0, 300)}`);
        }

        // Preserve the test-key corpus boundary on the async surface. The hash
        // only exists after analysis, so non-corpus input becomes a terminal
        // forbidden failure and the result is never stored or exposed.
        const keyRow = await env.DB.prepare('SELECT display_prefix FROM keys WHERE id = ?').bind(row.key_id).first();
        const isTest = keyRow && typeof keyRow.display_prefix === 'string' && keyRow.display_prefix.startsWith('c2pa_test_');
        if (isTest && !(analysis.asset && SANDBOX_SHA256.has(analysis.asset.sha256))) {
            throw new TerminalJobError(403, 'forbidden', 'test keys only accept the fixture corpus');
        }

        // Registry ingestion (Phase 6.2): when the container extracted
        // embedded store bytes and the claim signature validated, the
        // declared binding values enter the resolution index. Side effect
        // only — failures are logged inside, never fatal to the job.
        const indexed = await indexFromContainerResult(env, analysis);
        if (indexed && indexed.bindings_indexed) {
            console.log(JSON.stringify({
                event: 'registry_indexed',
                job_id: row.job_id,
                key_id: row.key_id,
                manifest_id: indexed.manifest_id,
                bindings_indexed: indexed.bindings_indexed,
            }));
        }

        let result;
        const jobFormat = row.format || 'full';
        if (jobFormat === 'crjson') {
            // Same shape rule as the sync API: the engine-native export, or
            // the empty-manifests document when the asset is unsigned. A
            // signed asset whose export failed is a terminal server-side
            // failure, never a silently empty manifests array.
            if (analysis.crjson) {
                result = row.strip_gps !== 0 ? redactGpsDeep(analysis.crjson) : analysis.crjson;
            } else if (analysis.c2pa && analysis.c2pa.c2pa_data) {
                throw new TerminalJobError(500, 'internal_error', 'crJSON export failed for a signed asset');
            } else {
                result = emptyCrjson();
            }
        } else if (jobFormat === 'mini') {
            const more = source.url
                ? `${VIEWER_BASE}${encodeURIComponent(source.url)}`
                : VIEWER_BASE;
            result = buildMiniBody(analysis, more);
        } else {
            result = toApiResult(analysis, {
                id: `ver_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`,
                engine: ENGINE_INFO,
                include: (row.include || 'exif,iptc').split(',').map((s) => s.trim()).filter(Boolean),
                strip_gps: row.strip_gps !== 0,
            });
        }
        // Receipts are minted at completion, over exactly the result about to
        // be stored — verified_at is the moment THIS verdict was reached, and
        // the webhook subsequently carries the same signed object. Creation
        // validation already restricted receipts to format=full. Signing
        // availability was checked before verification ran, so this mint
        // cannot fail for missing configuration within the same invocation;
        // if it somehow does, the settlement is the same patient deferral —
        // the row is released back to queued first so the re-enqueued
        // message can claim it — never a terminal failure that strands the
        // charge, and never a silent success without the attestation.
        if (row.receipt) {
            if (!(await receiptsAvailable(env))) {
                // Release only a claim THIS message owns: the token guard
                // keeps the update from stealing the row back when the claim
                // has since moved to another message (lease expiry plus a
                // redelivery, or operator intervention). When the row is
                // already unclaimed the update matches nothing — correct:
                // there is nothing to release — and when another message
                // owns it, that message is processing the job and must not
                // be displaced. The re-enqueue is unconditional either way:
                // an unclaimed queued row has no other handler coming.
                await env.DB.prepare(
                    `UPDATE jobs SET status='queued', processing_token=NULL, updated_at=? WHERE job_id=? AND processing_token=?`
                ).bind(nowIso(), row.job_id, token).run();
                await deferReceiptJob(env, jobId, deferCount);
                return;
            }
            result.receipt = await signReceipt(env, receiptClaims(result, { trustProfile: row.trust || 'c2pa_and_itl' }));
        }
        // TM4 metering observability: watermark detection adds real compute
        // (~100 ms CPU + ONNX memory) but only fires when declarations exist,
        // so the flat per-job charge cannot see it. Structured log for cost
        // attribution — pricing stays flat until volume justifies otherwise.
        // Recovery cost attribution (Phase 6): the sweep itself is small,
        // but each validated candidate is a full second analysis. The flat
        // per-job charge cannot see that multiplication — structured log so
        // real volume, not guesswork, drives any future pricing change.
        if (result && result.recovery && result.recovery.status) {
            console.log(JSON.stringify({
                event: 'recovery_resolution',
                job_id: row.job_id,
                key_id: row.key_id,
                status: result.recovery.status,
                candidates_tested: result.recovery.candidates_tested || 0,
            }));
        }
        if (analysis && analysis.durability && Array.isArray(analysis.durability.bindings)) {
            console.log(JSON.stringify({
                event: 'durability_detection',
                job_id: row.job_id,
                key_id: row.key_id,
                bindings: analysis.durability.bindings.length,
                outcomes: analysis.durability.bindings.map((b) => b && b.detection).filter(Boolean),
            }));
        }
        await finishJob(env, row, 'succeeded', result, sizeBytes);
        // Creds keys ('creds:<hash>' job owners) bill through the shared
        // wallet at acceptance — they never touch the c2pa usage ledger.
        if (!isTest && !String(row.key_id).startsWith('creds:')) await incrementUsageBytes(env, row.key_id, sizeBytes);
    } catch (e) {
        if (e instanceof TerminalJobError) {
            await finishJob(env, row, 'failed', e.problem, sizeBytes || null);
            return;
        }
        throw e;
    }
}

// -------------------------------------------------------------- webhook --

function hex(bytes) { return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join(''); }

async function signWebhook(secret, body, t) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return hex(await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${body}`)));
}

async function postWebhook(urlString, body, signature) {
    let current = new URL(urlString);
    for (let hop = 0; hop <= 3; hop++) {
        if (isBlockedHost(current.hostname)) throw new Error(`webhook host not allowed: ${current.hostname}`);
        const resp = await fetch(current.toString(), {
            method: 'POST',
            redirect: 'manual',
            headers: { 'content-type': 'application/json', 'x-c2pa-signature': signature },
            body,
            signal: AbortSignal.timeout(30000),
        });
        if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
            // Release the body before following the redirect — an unconsumed
            // body holds the connection and resources open.
            try { await resp.body.cancel(); } catch { }
            current = new URL(resp.headers.get('location'), current);
            if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error('webhook redirected to non-http(s) URL');
            continue;
        }
        // Only the status is used. Cancel rather than buffer: a receiver that
        // answers 2xx with a huge body must not be able to exhaust the Worker
        // memory limit after accepting the callback.
        try { await resp.body.cancel(); } catch { }
        return resp.status;
    }
    throw new Error('webhook redirected too many times');
}

async function processWebhook(env, message, body) {
    const row = await getJobRow(env.DB, body.job_id);
    if (!row || !row.webhook_url || (row.status !== 'succeeded' && row.status !== 'failed')) return;
    let jobView;
    try {
        jobView = await jobPayload(env, row);
    } catch (e) {
        // The result object can pass its 7-day retention before a webhook
        // delivery is retried far enough out — there is nothing left to send,
        // and retrying cannot bring it back. Acknowledge, don't retry.
        if (e instanceof ResultExpiredError) {
            console.warn(`webhook skipped for ${row.job_id}: result object expired`);
            return;
        }
        throw e;
    }
    const payload = {
        // api/openapi.yaml is authoritative here: even terminal failures are
        // delivered as the single documented webhook event name job.completed.
        event: 'job.completed',
        job: jobView,
    };
    const raw = JSON.stringify(payload);
    const t = Math.floor(Date.now() / 1000);
    if (!env.WEBHOOK_SIGNING_SECRET) throw new Error('WEBHOOK_SIGNING_SECRET is not configured');
    const sig = `t=${t},v1=${await signWebhook(env.WEBHOOK_SIGNING_SECRET, raw, t)}`;

    let status = 0, error = null;
    try { status = await postWebhook(row.webhook_url, raw, sig); }
    catch (e) { error = e && e.message ? e.message : String(e); }
    if (status >= 200 && status < 300) return;

    const attempt = Number(body.attempt || 1);
    const last = { status, error, at: nowIso() };
    if (attempt < 4) {
        await env.JOBS_QUEUE.send({ type: 'webhook', job_id: row.job_id, attempt: attempt + 1 }, {
            delaySeconds: WEBHOOK_DELAYS[attempt - 1] || 1800,
        });
    } else if (env.JOBS_DLQ) {
        await env.JOBS_DLQ.send({ type: 'webhook', job_id: row.job_id, attempt, last_error: last });
    }
}

// Registry indexing handoff (Phase 6.2) — the sync lane cannot extract
// manifest store bytes (wasm lane), so it enqueues declaring assets here
// for a container re-analysis whose only purpose is registry ingestion.
// The object is transient indexing material: deleted on every terminal
// outcome, never surfaced in any result. Retryable runner failures leave
// the object in place for the redelivery; objects orphaned by exhausted
// retries expire with the bucket lifecycle rules.
async function processIndexing(env, body) {
    const objectKey = body.object_key;
    if (!objectKey.startsWith('indexing/')) return;

    const meta = await env.JOBS_BUCKET.head(objectKey);
    if (!meta) return; // already processed or never landed — nothing to do
    if (!meta.size) {
        await env.JOBS_BUCKET.delete(objectKey);
        return;
    }

    // Synthetic runner binding — no job row exists for indexing work. The
    // durable-object id derives from the object key, which is unique per
    // handoff. Trust grading is irrelevant to indexing eligibility (the
    // ingestion policy keys on claim-signature validation alone).
    const row = {
        job_id: `idx-${objectKey.slice('indexing/'.length)}`,
        object_key: objectKey,
        trust: 'c2pa_and_itl',
        format: 'full',
        key_id: null,
    };
    const mime = body.mime || (meta.httpMetadata && meta.httpMetadata.contentType) || 'application/octet-stream';
    const resp = await invokeRunner(env, row, mime, body.filename || objectKey, { size: meta.size, etag: meta.etag || null });

    if (resp.status >= 500) {
        throw new Error(`indexing runner failed with ${resp.status}`);
    }

    let indexed = null;
    try {
        const analysis = JSON.parse(await resp.text());
        indexed = await indexFromContainerResult(env, analysis);
    } catch (err) {
        console.error('indexing ingestion failed:', err && err.message ? err.message : err);
    }

    await env.JOBS_BUCKET.delete(objectKey);
    console.log(JSON.stringify({
        event: 'registry_index_processed',
        object_key: objectKey,
        runner_status: resp.status,
        manifest_id: indexed && indexed.manifest_id,
        bindings_indexed: indexed ? indexed.bindings_indexed : 0,
    }));
}

async function handleMessage(env, message) {
    const body = message.body;
    if (body && body.type === 'job' && typeof body.job_id === 'string') {
        const deferCount = Number.isInteger(body.defer_count) && body.defer_count > 0 ? body.defer_count : 0;
        await processJob(env, body.job_id, message.id, deferCount);
        return;
    }
    if (body && body.type === 'webhook' && typeof body.job_id === 'string') {
        await processWebhook(env, message, body);
        return;
    }
    if (body && body.type === 'index' && typeof body.object_key === 'string') {
        await processIndexing(env, body);
        return;
    }
    // R2 event notification shape: {action,bucket,object:{key,size,...}}.
    if (body && body.object && typeof body.object.key === 'string') {
        const key = body.object.key;
        if (!key.startsWith('uploads/')) return;
        const jobId = key.slice('uploads/'.length).split('/')[0];
        if (!jobId) return;
        // The row must be read before the size gate: the enforced cap is the
        // per-job admission snapshot (cap_bytes), not the 1 GiB ceiling.
        const row = await getJobRow(env.DB, jobId);
        const notifCap = (row && row.cap_bytes) || MAX_JOB_BYTES;
        if (body.object.size > notifCap) {
            if (row && (row.status === 'succeeded' || row.status === 'failed')) {
                // Recovery path: a previous delivery committed the terminal row
                // but failed before scheduling the webhook.
                await maybeEnqueueWebhook(env, row);
                return;
            }
            if (row && row.status === 'awaiting_upload') {
                // Conditional transition: a valid replacement upload may claim
                // and complete the job concurrently. Only fail the job when the
                // row is still awaiting_upload — never clobber a terminal state
                // — and schedule the webhook only when this update won.
                const problem413 = problemPayload(413, 'payload_too_large', 'asset exceeds the admitted asynchronous verification cap', { max_job_bytes: notifCap });
                const now = nowIso();
                const r = await env.DB.prepare(
                    `UPDATE jobs SET status='failed', error=?, size_bytes=?, processing_token=NULL, updated_at=?, completed_at=? WHERE job_id=? AND status='awaiting_upload'`
                ).bind(JSON.stringify(problem413), body.object.size, now, now, row.job_id).run();
                if ((r.meta && r.meta.changes) === 1) {
                    row.status = 'failed';
                    row.completed_at = now;
                    row.size_bytes = body.object.size;
                    await maybeEnqueueWebhook(env, row);
                }
            }
            return;
        }
        await processJob(env, jobId, message.id);
    }
}

export async function jobsQueueHandler(batch, env) {
    for (const message of batch.messages) {
        try {
            await handleMessage(env, message);
            message.ack();
        } catch (e) {
            console.error('queue message failed:', e && e.stack ? e.stack : e);
            const body = message.body || {};
            // Resolve the job for both verification message families — the
            // direct-upload R2 notification carries object.key, not job_id —
            // while webhook deliveries stay out of this path entirely.
            let failedJobId = null;
            if (body.type === 'job' && typeof body.job_id === 'string') failedJobId = body.job_id;
            else if (body.object && typeof body.object.key === 'string' && body.object.key.startsWith('uploads/')) {
                failedJobId = body.object.key.slice('uploads/'.length).split('/')[0] || null;
            }
            if (failedJobId && message.attempts >= 4) {
                try {
                    const row = await getJobRow(env.DB, failedJobId);
                    // Conditional on this message still owning the processing
                    // token: without it, an exhausted redelivery could fail a
                    // job another delivery has since legitimately claimed.
                    if (row && row.status === 'processing' && row.processing_token === message.id) {
                        await finishJob(env, row, 'failed', problemPayload(500, 'internal_error', 'job processing failed after repeated attempts'), row.size_bytes || null);
                    }
                } catch (inner) { console.error('terminal failure update failed:', inner); }
            }
            message.retry({ delaySeconds: 30 });
        }
    }
}
