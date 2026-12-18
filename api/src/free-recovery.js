// The free public recovery lane (Phase 7). Unauthenticated, same-origin-only
// access to stripped-manifest recovery for the internet at large — the
// social-service half of the access boundary in TECH-SPEC.md. Jobs created
// here are ordinary jobs rows owned by the synthetic 'free_recovery_lane'
// key seeded in migration 0012, so verification, indexing, recovery and
// metering are all inherited from the standard pipeline unchanged.
//
// Budget enforcement is layered:
//   1. per-IP daily allowance (FREE_RECOVERY_PER_IP, default 10)
//   2. global daily budget (FREE_RECOVERY_GLOBAL, default 200) — the wallet
//      backstop: no matter how distributed an attack is, free container time
//      per UTC day is hard-capped
//   3. the synthetic key's monthly quota as a second backstop
//   4. byte cap (FREE_RECOVERY_MAX_BYTES, default 10 MiB) enforced both at
//      the endpoint and structurally via keys.max_job_bytes
//
// Same-origin vetting mirrors functions/api/img.js: browser-set fetch
// metadata cannot be forged by a mass-embedding third-party site, and no
// CORS headers are emitted, so the endpoint is unusable cross-origin from
// browsers. Scripted abuse with forged headers is bounded by layer 2.

import { ApiError, problem } from './errors.js';
import { createJobRecord, jobPayload, getJobRow } from './jobs.js';
import { apiErrorResponse } from './verify.js';

const FREE_KEY_ID = 'free_recovery_lane';
const DEFAULT_PER_IP = 10;
const DEFAULT_GLOBAL = 200;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

function intVar(env, name, fallback) {
    const v = parseInt(env[name] || '', 10);
    return Number.isInteger(v) && v > 0 ? v : fallback;
}

function isFirstPartyRequest(request) {
    const secFetchSite = request.headers.get('sec-fetch-site');
    if (secFetchSite === 'same-origin') return true;
    const referer = request.headers.get('referer');
    if (!referer) return false;
    try {
        return new URL(referer).host === new URL(request.url).host;
    } catch {
        return false;
    }
}

function utcDay() {
    return new Date().toISOString().slice(0, 10);
}

async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Increment-then-read in one atomic upsert. The RETURNING count is the
// post-increment value, so exceeding the cap means this caller caused the
// overflow and is rejected. Small overruns under concurrency are accepted:
// they cost a few free jobs, never unbounded spend — the global counter is
// the same shape, so the worst case is bounded there too.
async function bumpCounter(db, day, key) {
    const row = await db.prepare(
        `INSERT INTO free_recovery_counters (day, key, count) VALUES (?, ?, 1)
         ON CONFLICT(day, key) DO UPDATE SET count = count + 1
         RETURNING count`
    ).bind(day, key).first();
    return row ? Number(row.count) : 1;
}

async function freeKeyRow(db) {
    const row = await db.prepare('SELECT * FROM keys WHERE id = ?').bind(FREE_KEY_ID).first();
    if (!row) throw new Error('free_recovery_lane key row missing — migration 0012 not applied');
    return row;
}

export async function createRecoveryHandler(c) {
    if (!isFirstPartyRequest(c.req.raw)) {
        return problem(403, 'forbidden', { detail: 'The free recovery check is available through the c2pa.creds.im viewer.' });
    }

    const maxBytes = intVar(c.env, 'FREE_RECOVERY_MAX_BYTES', DEFAULT_MAX_BYTES);
    const contentType = (c.req.header('content-type') || '').split(';')[0].trim().toLowerCase();
    const isJson = contentType === 'application/json';
    const isBytes = contentType.startsWith('image/') || contentType === 'application/octet-stream';
    if (!isJson && !isBytes) {
        return problem(415, 'unsupported_media_type', { detail: 'POST a JSON body with a url field, or the image bytes directly with an image/* content type.' });
    }

    // Byte-mode size honesty up front: reject on the declared length before
    // spending anything. The streaming write below re-counts actual bytes.
    if (isBytes) {
        const declared = Number(c.req.header('content-length') || 0);
        if (declared > maxBytes) {
            return problem(413, 'payload_too_large', { detail: `Free recovery accepts images up to ${Math.floor(maxBytes / 1024 / 1024)} MB. Larger images need an API key.` });
        }
    }

    // --- budget gates, before any job creation spend ---
    // Order is the accounting contract: the shared global budget is spent
    // ONLY by requests that pass the per-IP gate. Bumping both counters up
    // front let a single refused client burn the lane's whole day — every
    // per-IP rejection still consumed a global slot, so a retry loop at
    // request rate exhausted the distributed-attack backstop with zero jobs
    // created. The per-IP counter intentionally counts attempts (retrying
    // must not help); the global counter must count admissible requests only.
    const day = utcDay();
    const ip = c.req.header('cf-connecting-ip') || 'unknown';
    const ipKey = `ip:${await sha256Hex(ip)}`;
    const perIp = intVar(c.env, 'FREE_RECOVERY_PER_IP', DEFAULT_PER_IP);
    const globalCap = intVar(c.env, 'FREE_RECOVERY_GLOBAL', DEFAULT_GLOBAL);
    let ipCount, globalCount;
    try {
        ipCount = await bumpCounter(c.env.DB, day, ipKey);
    } catch (e) {
        console.error('free recovery counter failure:', e);
        return problem(503, 'internal_error', { detail: 'The free recovery service is temporarily unavailable — retry shortly.' });
    }
    if (ipCount > perIp) {
        return problem(429, 'free_allowance_exhausted', { detail: `The free recovery allowance is ${perIp} checks per day. For volume work, verify programmatically with an API key — https://billing.creds.im` });
    }
    try {
        globalCount = await bumpCounter(c.env.DB, day, 'global');
    } catch (e) {
        console.error('free recovery counter failure:', e);
        return problem(503, 'internal_error', { detail: 'The free recovery service is temporarily unavailable — retry shortly.' });
    }
    if (globalCount > globalCap) {
        return problem(429, 'free_budget_exhausted', { detail: 'Today’s free recovery budget is spent — the service resets at midnight UTC. Verification with an API key is never affected by the free budget.' });
    }

    // --- input normalization: build the constrained body ourselves so no
    // client-controlled fields (webhooks, receipts, include) can reach the
    // creation path ---
    let body;
    let byteStream = null;
    if (isJson) {
        let parsed;
        try {
            parsed = await c.req.json();
        } catch {
            return problem(422, 'invalid_request', { detail: 'JSON body could not be parsed.' });
        }
        if (!parsed || typeof parsed.url !== 'string' || !parsed.url.trim()) {
            return problem(422, 'invalid_request', { detail: 'Provide a url field with the image URL to check.' });
        }
        body = { url: parsed.url.trim() };
    } else {
        const sizeHeader = Number(c.req.header('content-length') || 0);
        body = {
            mime: contentType,
            ...(sizeHeader > 0 ? { size_bytes: sizeHeader } : {}),
        };
        byteStream = c.req.raw.body;
    }

    let created;
    try {
        const keyRow = await freeKeyRow(c.env.DB);
        created = await createJobRecord(c.env, keyRow, 'free', body, null, null);
    } catch (e) {
        if (e instanceof ApiError) {
            if (e.kind === 'not_configured') {
                return problem(503, 'internal_error', { detail: 'direct upload not yet configured' });
            }
            if (e.kind === 'too_large') {
                return problem(413, 'payload_too_large', {
                    detail: `Free recovery accepts images up to ${Math.floor(maxBytes / 1024 / 1024)} MB. Larger images need an API key.`,
                });
            }
            return apiErrorResponse(e);
        }
        console.error('free recovery job creation failed:', e);
        return problem(500, 'internal_error', { detail: 'The recovery check could not be started — retry shortly.' });
    }

    // Byte mode: read the request body into the job's object. The cap is
    // small (default 10 MiB), so bounded buffering is honest memory
    // economics — and workerd R2 requires a known-length body anyway, which
    // a passthrough stream cannot provide. The count is still enforced
    // during the read, so a body that lies about its length is aborted at
    // the cap rather than buffered whole. The R2 object-create event then
    // triggers the consumer — the exact contract keyed upload jobs use.
    // Order matters: the row exists before the bytes land, so the event can
    // never arrive for a missing job.
    if (byteStream) {
        const row = created.row;
        const chunks = [];
        let counted = 0;
        let overflow = false;
        const reader = byteStream.getReader();
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                counted += value.byteLength;
                if (counted > maxBytes) { overflow = true; break; }
                chunks.push(value);
            }
        } catch (e) {
            console.error('free recovery byte read failed:', e);
            await failUnstarted(c.env.DB, row.job_id, 'byte upload failed');
            return problem(502, 'internal_error', { detail: 'The image bytes could not be read — retry shortly.' });
        }
        if (overflow) {
            try { await reader.cancel(); } catch { }
            await failUnstarted(c.env.DB, row.job_id, 'asset exceeds the free recovery size cap');
            return problem(413, 'payload_too_large', { detail: `Free recovery accepts images up to ${Math.floor(maxBytes / 1024 / 1024)} MB. Larger images need an API key.` });
        }
        try {
            const bytes = new Uint8Array(counted);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            }
            await c.env.JOBS_BUCKET.put(row.object_key, bytes, {
                httpMetadata: { contentType },
            });
        } catch (e) {
            console.error('free recovery byte upload failed:', e);
            await failUnstarted(c.env.DB, row.job_id, 'byte upload failed');
            return problem(502, 'internal_error', { detail: 'The image bytes could not be stored — retry shortly.' });
        }
    }

    return Response.json(created.payload, { status: 202 });
}

async function failUnstarted(db, jobId, detail) {
    try {
        const now = new Date().toISOString();
        await db.prepare(
            `UPDATE jobs SET status='failed', error=?, updated_at=?, completed_at=? WHERE job_id=? AND status IN ('queued','awaiting_upload')`
        ).bind(JSON.stringify({ type: 'https://c2pa.creds.im/problems/internal_error', title: 'internal_error', status: 500, detail }), now, now, jobId).run();
    } catch (e) { console.error('failUnstarted failed:', e); }
}

export async function getRecoveryHandler(c) {
    if (!isFirstPartyRequest(c.req.raw)) {
        return problem(403, 'forbidden', { detail: 'The free recovery check is available through the c2pa.creds.im viewer.' });
    }
    const jobId = c.req.param('job_id');
    const row = await getJobRow(c.env.DB, jobId);
    // Ownership scoping: only rows belonging to the synthetic free key are
    // visible here, so this endpoint can never proxy a paying user's job
    // (job ids are unguessable regardless — this is belt and suspenders).
    if (!row || row.key_id !== FREE_KEY_ID) {
        return problem(404, 'job_not_found', { detail: 'Recovery check not found.' });
    }
    try {
        return Response.json(await jobPayload(c.env, row));
    } catch (e) {
        if (e && e.constructor && e.constructor.name === 'ResultExpiredError') {
            return problem(410, 'result_expired', { detail: 'The recovery result has expired — results are retained for 7 days.' });
        }
        throw e;
    }
}
