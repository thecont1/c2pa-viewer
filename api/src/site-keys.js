import { problem } from './errors.js';
import { generateKey, sha256HexText, parseJsonArray } from './keys-mw.js';

const DEFAULT_MONTHLY_CAP = 2500;
const MAX_MONTHLY_CAP = 1_000_000;

function monthNow() { return new Date().toISOString().slice(0, 7); }
function nowIso() { return new Date().toISOString(); }
function changesOf(result) { return Number(result && result.meta && result.meta.changes || 0); }
function activeSql() {
    return `SELECT id, key_hash, display_prefix, allowed_origins, quota_monthly, created_at, rotated_at
            FROM keys WHERE creds_account_id = ? AND revoked_at IS NULL`;
}
function publicMetadata(row, usage = null) {
    return {
        display_prefix: row.display_prefix,
        origins: parseJsonArray(row.allowed_origins),
        monthly_cap: Number(row.quota_monthly),
        usage: usage || null,
        created_at: row.created_at,
        rotated_at: row.rotated_at,
    };
}

async function identifyAccount(c) {
    const billing = c.env.BILLING;
    if (!billing || typeof billing.identify !== 'function') {
        return { error: problem(503, 'billing_unavailable', { detail: 'creds.im billing is unavailable — retry shortly.' }) };
    }
    let result;
    try {
        result = await billing.identify(c.get('presentedKey'));
    } catch (e) {
        console.error('billing identify failed:', e);
        return { error: problem(503, 'billing_unavailable', { detail: 'creds.im billing is unavailable — retry shortly.' }) };
    }
    if (!result || result.ok !== true) {
        const status = result && result.status;
        if (status === 401) return { error: problem(401, 'unauthorized', { detail: 'Unknown or invalid creds.im API key.' }) };
        if (status === 403) return { error: problem(403, 'forbidden', { detail: 'This creds.im account is not active.' }) };
        return { error: problem(503, 'billing_unavailable', { detail: 'creds.im billing is unavailable — retry shortly.' }) };
    }
    return { accountId: result.accountId };
}

async function getActiveKey(env, accountId) {
    return env.DB.prepare(`${activeSql()} AND display_prefix GLOB 'c2pa_pub_*' LIMIT 1`).bind(accountId).first();
}

async function quotaCounter(env, keyId, month, op) {
    if (!env.QUOTA_COUNTER) throw new Error('QUOTA_COUNTER binding is not configured');
    const stub = env.QUOTA_COUNTER.get(env.QUOTA_COUNTER.idFromName(keyId));
    const response = await stub.fetch('https://quota-counter/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key_id: keyId, month, op }),
    });
    if (!response.ok) throw new Error(`QuotaCounter ${op} failed: ${response.status}`);
    const result = await response.json();
    if (!result || result.ok !== true || (result.month && result.month !== month)) throw new Error(`QuotaCounter ${op} returned an invalid result`);
    return result;
}

async function usageSnapshot(env, row) {
    const month = monthNow();
    const state = await quotaCounter(env, row.id, month, 'peek');
    return { month, verify_count: Number(state.consumed || 0), in_flight: Number(state.active || 0) };
}

async function currentMonthCarry(env, accountId, month) {
    const previous = await env.DB.prepare(
        `SELECT id FROM keys WHERE creds_account_id = ? AND display_prefix GLOB 'c2pa_pub_*' AND revoked_at IS NOT NULL`,
    ).bind(accountId).all();
    let carried = 0;
    for (const old of previous.results || []) {
        // The finalized DO state is authoritative for accepted work. Its
        // finalize operation flushes the ledger before returning consumed.
        const finalized = await quotaCounter(env, old.id, month, 'finalize');
        if (Number(finalized.active || 0) > 0) {
            const error = new Error('a previous site key still has in-flight verification work');
            error.status = 409;
            throw error;
        }
        const ledger = await env.DB.prepare(
            'SELECT verify_count FROM usage WHERE key_id = ? AND month = ?',
        ).bind(old.id, month).first();
        carried = Math.max(carried, Number(finalized.consumed || 0), Number(ledger && ledger.verify_count || 0));
    }
    return carried;
}

function validateOrigins(value) {
    if (!Array.isArray(value) || value.length < 1 || value.length > 50) return null;
    const normalized = [];
    for (const raw of value) {
        if (typeof raw !== 'string' || raw.length > 300) return null;
        let url;
        try { url = new URL(raw); } catch { return null; }
        if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.origin !== raw) return null;
        if (url.protocol === 'https:') {
            normalized.push(raw);
            continue;
        }
        if (url.protocol !== 'http:') return null;
        const host = url.hostname.toLowerCase();
        const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
        if (!loopback) return null;
        normalized.push(raw);
    }
    return [...new Set(normalized)];
}

function validateCap(value) {
    const cap = Number(value);
    return Number.isSafeInteger(cap) && cap >= 1 && cap <= MAX_MONTHLY_CAP ? cap : null;
}

async function jsonBody(c) {
    try {
        const body = await c.req.json();
        return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
    } catch { return null; }
}

async function findOrCreate(c, accountId) {
    let active = await getActiveKey(c.env, accountId);
    if (active) return { row: active, created: false };

    let carry;
    try {
        carry = await currentMonthCarry(c.env, accountId, monthNow());
    } catch (e) {
        console.error('site key quota carry failed:', e);
        if (e.status === 409) return { error: problem(409, 'conflict', { detail: 'a previous site key still has verification work in flight — retry shortly.' }) };
        return { error: problem(503, 'billing_unavailable', { detail: 'site-key quota state is unavailable; creation was stopped to protect the monthly cap.' }) };
    }

    const { plaintext, displayPrefix } = generateKey('pub');
    const keyHash = await sha256HexText(plaintext);
    const id = crypto.randomUUID();
    const now = nowIso();
    const month = monthNow();
    try {
        const statements = [c.env.DB.prepare(
            `INSERT INTO keys (id, key_hash, display_prefix, name, type, tier, scopes, quota_monthly, allowed_origins, created_at, creds_account_id)
             VALUES (?, ?, ?, 'site embed', 'browser', 'free', '["verify"]', ?, '[]', ?, ?)`,
        ).bind(id, keyHash, displayPrefix, DEFAULT_MONTHLY_CAP, now, accountId)];
        if (carry > 0) {
            statements.push(c.env.DB.prepare(
                `INSERT INTO usage (key_id, month, verify_count, bytes_total, updated_at)
                 VALUES (?, ?, ?, 0, ?)
                 ON CONFLICT (key_id, month) DO UPDATE SET verify_count = MAX(verify_count, excluded.verify_count), updated_at = excluded.updated_at`,
            ).bind(id, month, carry, now));
        }
        await c.env.DB.batch(statements);
        active = await getActiveKey(c.env, accountId);
        return { row: active, created: true, plaintext };
    } catch (e) {
        // The partial UNIQUE index is the concurrency authority. A losing
        // create returns metadata for the winner, never its plaintext.
        if (String(e).includes('UNIQUE') || String(e).includes('constraint')) {
            active = await getActiveKey(c.env, accountId);
            if (active) return { row: active, created: false };
        }
        console.error('site key creation failed:', e);
        return { error: problem(500, 'internal_error', { detail: 'site-key creation failed.' }) };
    }
}

export async function siteKeysGetHandler(c) {
    const identity = await identifyAccount(c);
    if (identity.error) return identity.error;
    let row;
    try { row = await getActiveKey(c.env, identity.accountId); }
    catch (e) {
        console.error('site key lookup failed:', e);
        return problem(500, 'internal_error', { detail: 'site-key store unavailable.' });
    }
    if (!row) return Response.json({ site_key: null });
    try {
        return Response.json({ site_key: publicMetadata(row, await usageSnapshot(c.env, row)) });
    } catch (e) {
        console.error('site key usage lookup failed:', e);
        return problem(503, 'billing_unavailable', { detail: 'site-key usage is unavailable — retry shortly.' });
    }
}

export async function siteKeysPostHandler(c) {
    const identity = await identifyAccount(c);
    if (identity.error) return identity.error;
    let result;
    try { result = await findOrCreate(c, identity.accountId); }
    catch (e) {
        console.error('site key create failed:', e);
        return problem(500, 'internal_error', { detail: 'site-key creation failed.' });
    }
    if (result.error) return result.error;
    return Response.json({
        site_key: publicMetadata(result.row),
        ...(result.created ? { key: result.plaintext } : { key: null, notice: 'An active site key already exists. Rotate it to reveal new key material.' }),
    }, { status: result.created ? 201 : 200 });
}

export async function siteKeysUpdateHandler(c) {
    const identity = await identifyAccount(c);
    if (identity.error) return identity.error;
    const body = await jsonBody(c);
    const origins = validateOrigins(body && body.origins);
    const cap = validateCap(body && body.monthly_cap);
    if (!body || !origins || cap === null) {
        return problem(422, 'invalid_request', { detail: 'origins must contain exact HTTPS origins (or loopback HTTP origins), and monthly_cap must be an integer from 1 to 1000000.' });
    }
    let row;
    try { row = await getActiveKey(c.env, identity.accountId); }
    catch (e) { return problem(500, 'internal_error', { detail: 'site-key store unavailable.' }); }
    if (!row) return problem(404, 'not_found', { detail: 'create a site key before updating it.' });
    try {
        await c.env.DB.prepare(
            'UPDATE keys SET allowed_origins = ?, quota_monthly = ? WHERE id = ? AND creds_account_id = ? AND revoked_at IS NULL',
        ).bind(JSON.stringify(origins), cap, row.id, identity.accountId).run();
        const updated = await getActiveKey(c.env, identity.accountId);
        return Response.json({ site_key: publicMetadata(updated, await usageSnapshot(c.env, updated)) });
    } catch (e) {
        console.error('site key update failed:', e);
        return problem(503, 'billing_unavailable', { detail: 'site-key update failed — retry shortly.' });
    }
}

export async function siteKeysRotateHandler(c) {
    const identity = await identifyAccount(c);
    if (identity.error) return identity.error;
    let row;
    try { row = await getActiveKey(c.env, identity.accountId); }
    catch (e) { return problem(500, 'internal_error', { detail: 'site-key store unavailable.' }); }
    if (!row) return problem(404, 'not_found', { detail: 'no active site key exists.' });
    const { plaintext, displayPrefix } = generateKey('pub');
    const keyHash = await sha256HexText(plaintext);
    const now = nowIso();
    try {
        const result = await c.env.DB.prepare(
            `UPDATE keys SET key_hash = ?, display_prefix = ?, rotated_at = ?
             WHERE id = ? AND key_hash = ? AND revoked_at IS NULL`,
        ).bind(keyHash, displayPrefix, now, row.id, row.key_hash).run();
        if (changesOf(result) !== 1) return problem(409, 'conflict', { detail: 'site key changed during rotation; retry and retrieve current metadata.' });
        const updated = await getActiveKey(c.env, identity.accountId);
        return Response.json({ key: plaintext, site_key: publicMetadata(updated), rotated_at: now });
    } catch (e) {
        console.error('site key rotation failed:', e);
        return problem(500, 'internal_error', { detail: 'site-key rotation failed.' });
    }
}

export async function siteKeysRevokeHandler(c) {
    const identity = await identifyAccount(c);
    if (identity.error) return identity.error;
    let row;
    try { row = await getActiveKey(c.env, identity.accountId); }
    catch (e) { return problem(500, 'internal_error', { detail: 'site-key store unavailable.' }); }
    if (!row) return Response.json({ revoked: true, duplicate: true });
    const month = monthNow();
    let finalized;
    try { finalized = await quotaCounter(c.env, row.id, month, 'finalize'); }
    catch (e) {
        console.error('site key revoke finalize failed:', e);
        return problem(503, 'billing_unavailable', { detail: 'site-key quota state is unavailable; revocation was stopped — retry shortly.' });
    }
    if (Number(finalized.active || 0) > 0) {
        try { await quotaCounter(c.env, row.id, month, 'unfinalize'); } catch { }
        return problem(409, 'conflict', { detail: 'verifications are in flight on this key — retry revocation in a few seconds.' });
    }
    const now = nowIso();
    try {
        const update = await c.env.DB.prepare(
            'UPDATE keys SET revoked_at = ? WHERE id = ? AND creds_account_id = ? AND revoked_at IS NULL',
        ).bind(now, row.id, identity.accountId).run();
        return Response.json({ revoked: true, duplicate: changesOf(update) === 0, display_prefix: row.display_prefix, revoked_at: now, carried_usage: Number(finalized.consumed || 0) });
    } catch (e) {
        console.error('site key revoke failed:', e);
        try { await quotaCounter(c.env, row.id, month, 'unfinalize'); } catch { }
        return problem(500, 'internal_error', { detail: 'site-key revocation failed.' });
    }
}
