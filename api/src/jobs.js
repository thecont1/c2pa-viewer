// Async verification job API — POST /v1/jobs and GET /v1/jobs/{job_id}.
// The heavy pipeline itself lives in jobs-consumer.js; this module owns the
// request/response contract, validation, persistence and idempotency.

import { AwsClient } from 'aws4fetch';
import { ApiError, problem, buildProblemPayload } from './errors.js';
import { parseInclude, parseTrust, parseStripGps, parseFormat, parseReceipt, apiErrorResponse, displayNameFromUrl } from './verify.js';
import { validateAssetUrl } from './urlfetch.js';
import { isBlockedHost } from '../../packages/core/src/ssrf.js';
import { chargeQuota, reserveQuota, commitQuota, releaseQuota, quotaLimited } from './quota.js';
import { reserveCreds, commitCreds, releaseCreds, BillingError, billingProblem } from './creds-billing.js';
import { receiptsAvailable } from './receipts.js';

export const MAX_JOB_BYTES = 1024 * 1024 * 1024; // 1 GiB — absolute architectural ceiling
// Default per-job cap for async verification. Async verification costs an
// order of magnitude more per unit than sync, and cost scales with asset
// size (container memory-seconds + R2 storage) — so the default matches the
// sync cap. keys.max_job_bytes (NULL = default) holds privately negotiated
// larger caps; cap_bytes on the job row snapshots the effective cap at
// creation so the consumer enforces exactly what was admitted.
export const DEFAULT_JOB_CAP = 20 * 1024 * 1024; // 20 MiB
export const JOB_BUCKET = 'c2pa-verify-jobs';
const UPLOAD_EXPIRY_SECONDS = 3600;
const JOB_CREATE_FIELDS = new Set(['url', 'filename', 'mime', 'size_bytes', 'webhook_url', 'include', 'trust', 'strip_gps', 'format', 'receipt']);

function nowIso() { return new Date().toISOString(); }

// Stored job errors are problem+json payloads (not Responses); the factory is
// shared with errors.js so a title/type change reaches both polling and REST
// error responses.
export function problemPayload(status, code, detail, extra = {}) {
    return buildProblemPayload(status, code, detail, extra);
}

function validateHttpCallback(urlString, field, env) {
    let url;
    try { url = new URL(urlString); } catch {
        throw new ApiError('invalid', `${field} is not a valid URL`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new ApiError('invalid', `${field} must be an http(s) URL`);
    }
    if (env.ALLOW_LOCAL_UPSTREAM !== '1' && isBlockedHost(url.hostname)) {
        throw new ApiError('ssrf', `${field} host not allowed: ${url.hostname}`);
    }
    return url.toString();
}

// Validate and normalize the JobCreate body. Throws ApiError with the same
// kind mapping used by /v1/verify so REST errors stay consistent.
export function validateJobCreate(body, env, capBytes = DEFAULT_JOB_CAP) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ApiError('invalid', 'JSON body must be an object');
    }
    for (const key of Object.keys(body)) {
        if (!JOB_CREATE_FIELDS.has(key)) throw new ApiError('invalid', `unknown field: ${key}`);
    }

    let url = null;
    if (body.url !== undefined && body.url !== null) {
        if (typeof body.url !== 'string') throw new ApiError('invalid', 'url must be a string');
        url = validateAssetUrl(body.url, env).toString();
    }
    if (body.filename !== undefined && typeof body.filename !== 'string') {
        throw new ApiError('invalid', 'filename must be a string');
    }
    if (body.mime !== undefined && typeof body.mime !== 'string') {
        throw new ApiError('invalid', 'mime must be a string');
    }

    const mime = typeof body.mime === 'string' && body.mime.trim()
        ? body.mime.trim().toLowerCase()
        : null;
    if (mime && !mime.startsWith('image/') && mime !== 'application/octet-stream') {
        throw new ApiError('unsupported', `declared content-type is not an image type: ${mime}`);
    }

    let sizeBytes = null;
    if (body.size_bytes !== undefined && body.size_bytes !== null) {
        if (!Number.isInteger(body.size_bytes) || body.size_bytes < 0) {
            throw new ApiError('invalid', 'size_bytes must be a non-negative integer');
        }
        sizeBytes = body.size_bytes;
        if (sizeBytes > capBytes) {
            throw new ApiError('too_large', `asset exceeds the asynchronous verification cap of ${capBytes} bytes`);
        }
    }

    let webhookUrl = null;
    if (body.webhook_url !== undefined && body.webhook_url !== null) {
        if (typeof body.webhook_url !== 'string') throw new ApiError('invalid', 'webhook_url must be a string');
        webhookUrl = validateHttpCallback(body.webhook_url, 'webhook_url', env);
    }

    const include = parseInclude(body.include).join(',');
    const trust = parseTrust(body.trust);
    const stripGps = parseStripGps(body.strip_gps);
    const format = parseFormat(body.format);
    const receipt = parseReceipt(body.receipt);
    if (receipt && format !== 'full') {
        throw new ApiError('invalid', 'receipts attest the VerifyResult verdict and require format=full');
    }

    const filename = body.filename || (url ? displayNameFromUrl(url) : 'image');
    return {
        url,
        filename,
        mime,
        size_bytes: sizeBytes,
        webhook_url: webhookUrl,
        include,
        trust,
        strip_gps: stripGps,
        format,
        receipt,
        source: {
            ...(url ? { url } : {}),
            filename,
            ...(mime ? { mime } : {}),
            ...(sizeBytes !== null ? { size_bytes: sizeBytes } : {}),
        },
    };
}

export async function getJobRow(db, jobId) {
    return db.prepare('SELECT * FROM jobs WHERE job_id = ?').bind(jobId).first();
}

async function jobRowByIdempotency(db, keyId, idempotencyKey) {
    if (!idempotencyKey) return null;
    return db.prepare('SELECT * FROM jobs WHERE key_id = ? AND idempotency_key = ? ORDER BY created_at LIMIT 1')
        .bind(keyId, idempotencyKey).first();
}

function r2SigningClient(env) {
    if (!env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) return null;
    // Lazily construct the signer only on the direct-upload path. No signing
    // client is needed for URL jobs or for any container/consumer operation.
    if (!r2SigningClient.cache) {
        r2SigningClient.cache = new AwsClient({
            accessKeyId: env.R2_ACCESS_KEY_ID,
            secretAccessKey: env.R2_SECRET_ACCESS_KEY,
            service: 's3',
            region: 'auto',
        });
    }
    return r2SigningClient.cache;
}

async function createUploadUrl(env, jobId, mime) {
    const client = r2SigningClient(env);
    const accountId = env.R2_ACCOUNT_ID;
    if (!client || !accountId) {
        throw new ApiError('not_configured', 'direct upload not yet configured');
    }
    const contentType = mime || 'application/octet-stream';
    const endpoint = new URL(`https://${accountId}.r2.cloudflarestorage.com/${JOB_BUCKET}/uploads/${encodeURIComponent(jobId)}`);
    endpoint.searchParams.set('X-Amz-Expires', String(UPLOAD_EXPIRY_SECONDS));
    const signed = await client.sign(endpoint.toString(), {
        method: 'PUT',
        headers: { 'content-type': contentType },
        aws: { signQuery: true, allHeaders: true },
    });
    return {
        url: String(signed.url),
        method: 'PUT',
        headers: { 'content-type': contentType },
        expires_at: new Date(Date.now() + UPLOAD_EXPIRY_SECONDS * 1000).toISOString(),
    };
}

async function jobCreatedPayload(env, row) {
    const source = JSON.parse(row.source || '{}');
    const upload = source.url ? null : await createUploadUrl(env, row.job_id, source.mime);
    return {
        job_id: row.job_id,
        status: source.url ? 'queued' : 'awaiting_upload',
        upload,
    };
}

// Shared REST/MCP creation path. Returns { statusCode, payload, row }.
// presentedKey is the raw bearer credential — required only when keyKind is
// 'creds' (the BILLING binding authorizes against it); ignored otherwise.
export async function createJobRecord(env, keyRow, keyKind, body, idempotencyKey, presentedKey) {
    // The tier gate lives in this shared creation path — the single choke
    // point both REST and MCP must pass through — so the two transports can
    // never drift into different entitlements for the same key. Async work
    // costs an order of magnitude more per verification (container time,
    // object storage, webhook delivery) and the lower tiers are priced for
    // the sync cost curve. Test keys bypass: they exist for integration
    // testing and are already confined to the fixture corpus. Creds keys
    // bypass too: their spend is metered per job through the shared wallet
    // at the verify_async rate, so the tier ladder does not apply.
    if (keyKind !== 'test' && keyKind !== 'creds' && (!keyRow || keyRow.tier !== 'sync_async')) {
        throw new ApiError('forbidden', 'async jobs require a Sync+Async tier key — sync verification (POST /v1/verify) is available on all tiers');
    }
    const capBytes = Number.isInteger(keyRow.max_job_bytes) && keyRow.max_job_bytes > 0
        ? Math.min(keyRow.max_job_bytes, MAX_JOB_BYTES)
        : DEFAULT_JOB_CAP;
    const input = validateJobCreate(body, env, capBytes);
    const idem = idempotencyKey && idempotencyKey.trim() ? idempotencyKey.trim().slice(0, 255) : null;

    if (idem) {
        const existing = await jobRowByIdempotency(env.DB, keyRow.id, idem);
        if (existing) {
            return { statusCode: 200, payload: await jobCreatedPayload(env, existing), row: existing, idempotentReplay: true };
        }
    }

    // Fail fast before any reservation or charge when the caller asked for a
    // receipt this deployment cannot mint. New submissions can still be
    // turned away for free; jobs already accepted cannot — their settlement
    // is the consumer's patient deferral, which holds the job until signing
    // is restored rather than stranding the charge.
    if (input.receipt && !(await receiptsAvailable(env))) {
        throw new ApiError('receipts_not_configured', 'verification receipts are not configured on this deployment');
    }

    // Fail fast before persisting an upload job when the optional R2 signing
    // credentials have not been configured yet.
    if (!input.url) await createUploadUrl(env, 'probe', input.mime);

    // Quota is enforced here — after the idempotent replay check above, never
    // in middleware: a replayed creation must recover the original job even
    // when the key has since reached its quota. New submissions still cannot
    // start once the quota is exhausted.
    // Reserve rather than charge up front: the charge finalizes only when the
    // job row exists. A failed insert releases the reservation, so a retry
    // after a transient D1 error is never blocked by an orphaned charge; a
    // concurrent idempotent replay releases rather than double-charging.
    let reservation = { token: null };
    let credsHold = null;
    if (keyKind === 'creds') {
        // Creds keys reserve against the shared prepaid wallet through the
        // BILLING binding — same point in the lifecycle as the quota
        // reserve below (after the idempotent replay check, before the
        // insert). BillingError propagates to the transport's mapper.
        credsHold = await reserveCreds(env, presentedKey, 'verify_async');
    } else if (keyKind !== 'test') {
        try {
            reservation = await reserveQuota(env, keyRow);
        } catch (e) {
            console.error('quota reserve failed:', e);
            throw new ApiError('internal', 'Usage store unavailable.');
        }
        if (!reservation) throw new ApiError('quota', `Monthly quota of ${keyRow.quota_monthly} verifications exhausted.`);
    }

    const jobId = `job_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`;
    const objectKey = `uploads/${jobId}`;
    const now = nowIso();
    const status = input.url ? 'queued' : 'awaiting_upload';

    // The submission charge was already counted atomically by the QuotaCounter
    // DO above (which also writes the usage ledger); the job row insert stands
    // alone. A batch failure here means an orphaned charge without a job —
    // under-counting in the customer's favor, accepted over the reverse.
    // Bytes are added when the real object size is known; refund-on-failure
    // does not exist yet. Test keys are never charged.
    const insertStmt = env.DB.prepare(
        `INSERT INTO jobs (job_id,key_id,status,idempotency_key,source,webhook_url,include,trust,strip_gps,format,receipt,error,object_key,size_bytes,cap_bytes,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
        jobId, keyRow.id, status, idem, JSON.stringify(input.source), input.webhook_url,
        input.include, input.trust, input.strip_gps ? 1 : 0, input.format, input.receipt ? 1 : 0, null, objectKey, input.size_bytes, capBytes, now, now
    );
    let row;
    let inserted = false;
    try {
        await env.DB.batch([insertStmt]);
        inserted = true;
    } catch (e) {
        if (idem) {
            const existing = await jobRowByIdempotency(env.DB, keyRow.id, idem);
            if (existing) {
                return { statusCode: 200, payload: await jobCreatedPayload(env, existing), row: existing, idempotentReplay: true };
            }
        }
        throw e;
    } finally {
        // The reservation must be released on every non-inserted path —
        // including the idempotency lookup itself throwing. The replay return
        // above is covered here as well: no charge for a replayed submission.
        if (!inserted) {
            if (keyKind === 'creds') await releaseCreds(env, credsHold);
            else await releaseQuota(env, keyRow, reservation.token);
        }
    }
    // The job exists — finalize the charge exactly once.
    if (keyKind === 'creds') {
        await commitCreds(env, credsHold, 'verify_async', 1);
    } else {
        await commitQuota(env, keyRow, reservation.token, 0);
    }

    row = await getJobRow(env.DB, jobId);
    if (input.url) {
        try {
            await env.JOBS_QUEUE.send({ type: 'job', job_id: jobId });
        } catch (e) {
            // Never delete the row after creation: a concurrent idempotent
            // replay may already have acknowledged it, and deleting would leave
            // that caller polling a 404. Mark it terminally failed instead.
            try {
                await env.DB.prepare(
                    `UPDATE jobs SET status='failed', error=?, updated_at=?, completed_at=? WHERE job_id=? AND status='queued'`
                ).bind(
                    JSON.stringify(problemPayload(500, 'internal_error', 'job dispatch failed')),
                    nowIso(), nowIso(), jobId
                ).run();
            } catch { }
            throw e;
        }
    }

    return { statusCode: 202, payload: await jobCreatedPayload(env, row), row, idempotentReplay: false };
}

export async function createJobHandler(c) {
    const ct = (c.req.header('content-type') || '').split(';')[0].trim().toLowerCase();
    if (ct !== 'application/json') {
        return problem(415, 'unsupported_media_type', { detail: `unsupported request content-type: ${ct || '(none)'} — use application/json` });
    }
    let body;
    try { body = await c.req.json(); } catch {
        return problem(422, 'invalid_request', { detail: 'malformed JSON body' });
    }
    // The sync_async tier gate lives inside createJobRecord — the single
    // choke point shared with the MCP transport — not in this handler.
    try {
        const created = await createJobRecord(
            c.env, c.get('keyRow'), c.get('keyKind'), body, c.req.header('idempotency-key'), c.get('presentedKey')
        );
        return Response.json(created.payload, { status: created.statusCode });
    } catch (e) {
        if (e instanceof BillingError) {
            return billingProblem(e);
        }
        if (e instanceof ApiError) {
            if (e.kind === 'receipts_not_configured') {
                return problem(503, 'receipts_not_configured', { detail: e.message });
            }
            if (e.kind === 'not_configured') {
                return problem(503, 'internal_error', { detail: 'direct upload not yet configured' });
            }
            if (e.kind === 'too_large') {
                return problem(413, 'payload_too_large', {
                    detail: 'The asset exceeds the 1 GiB asynchronous verification cap.',
                    max_job_bytes: MAX_JOB_BYTES,
                });
            }
            return apiErrorResponse(e);
        }
        throw e;
    }
}

// Thrown when a succeeded job's result object has passed its retention window
// (results/ expires after 7 days). The job row outlives the object copy, so
// callers must translate this into a clean "result expired" answer rather
// than a 500 — polling an old job is expected, not exceptional.
export class ResultExpiredError extends Error {
    constructor(jobId) {
        super(`result object expired for job ${jobId}`);
        this.jobId = jobId;
    }
}

function emptyLegacyAiDisclosure() {
    return {
        disclosures: [],
        questions: {
            original_generated: { answer: 'not_declared', basis: null, code: null },
            subsequent_ai_edits: { answer: 'not_declared', actions: [], agents: [] },
            ai_ingredients: { answer: 'not_declared', ingredients: [] },
            publisher_disclosure: { answer: 'not_declared', count: 0 },
            established: { answer: 'unknown' },
        },
    };
}

// Normalize full results written before the evidence fields shipped. Null or
// an empty collection asserts nothing — it is the schema-valid absence of
// evidence, not a claim about the asset. Only absent keys are filled; newly
// completed jobs keep exactly what the engine produced.
function normalizeLegacyFullResult(result) {
    if (!result || typeof result !== 'object') return;
    if (!('durability' in result)) result.durability = null;
    if (!('recovery' in result)) result.recovery = null;
    const manifest = result.active_manifest;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return;

    for (const key of ['label', 'claim_generator', 'digital_source_type', 'actions_completeness', 'linked_resources', 'revocation', 'conforming_product', 'bounded_times', 'author']) {
        if (!(key in manifest)) manifest[key] = null;
    }
    for (const key of ['inferred_hints', 'identity', 'soft_bindings', 'actions', 'ingredients']) {
        if (!(key in manifest)) manifest[key] = [];
    }
    if (!('ai_disclosure' in manifest)) manifest.ai_disclosure = emptyLegacyAiDisclosure();
    if (!manifest.signer || typeof manifest.signer !== 'object' || Array.isArray(manifest.signer)) {
        manifest.signer = { issuer: null, common_name: null, serial_number: null, signed_at: null };
    } else {
        for (const key of ['issuer', 'common_name', 'serial_number', 'signed_at']) {
            if (!(key in manifest.signer)) manifest.signer[key] = null;
        }
    }
}

// Assemble the public Job object. Reads the stored VerifyResult only for a
// succeeded job; error is the stored problem+json object for a failed job.
export async function jobPayload(env, row) {
    const out = {
        job_id: row.job_id,
        status: row.status,
        created_at: row.created_at,
        completed_at: row.completed_at || null,
    };
    if (row.status === 'succeeded') {
        const obj = await env.JOBS_BUCKET.get(`results/${row.job_id}.json`);
        if (!obj) throw new ResultExpiredError(row.job_id);
        out.result = await obj.json();
        // Rows whose format column predates the migration are full results.
        // Mini and crJSON results must pass through byte-for-byte: adding
        // VerifyResult-only evidence keys would make them fail their own
        // schemas.
        if ((row.format || 'full') === 'full') normalizeLegacyFullResult(out.result);
    }
    if (row.status === 'failed' && row.error) {
        try { out.error = JSON.parse(row.error); } catch {
            out.error = problemPayload(500, 'internal_error', 'job failed');
        }
    }
    return out;
}

export async function getJobHandler(c) {
    const jobId = c.req.param('job_id');
    const row = await getJobRow(c.env.DB, jobId);
    if (!row || row.key_id !== c.get('keyRow').id) {
        return problem(404, 'job_not_found', { detail: 'Job not found.' });
    }
    try {
        return Response.json(await jobPayload(c.env, row));
    } catch (e) {
        if (e instanceof ResultExpiredError) {
            return problem(410, 'result_expired', {
                detail: 'The verification result for this job has expired. Results are retained for 7 days after completion; the job record itself is kept for audit.',
            });
        }
        throw e;
    }
}
