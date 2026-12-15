// creds-billing.js — client side of the creds-billing BillingRPC service
// binding (env.BILLING). Mirrors the QuotaCounter lifecycle in quota.js:
//
//   authorize  — admission hold at the reserve point; fails CLOSED
//   commit     — terminal success transition; failures only log
//   release    — failure path; failures only log
//
// The hold stashed where the quota token goes today is
// { accountId, reservationId }; commit/release take it back plus the
// service/op that was authorized. Creds keys never touch QuotaCounter or
// the c2pa usage table — the wallet ledger in creds-billing is the only
// record of their spend.

import { problem } from './errors.js';

const SERVICE = 'c2pa';
const TOP_UP_DETAIL = 'Not enough creds.im credit — top up at https://billing.creds.im';

// Carries the billing outcome that must reach the caller as a problem
// response (REST) or a tool error (MCP). `extra` members are merged into
// the problem body (e.g. available_micros on 402).
export class BillingError extends Error {
    constructor(status, code, detail, extra = {}) {
        super(detail);
        this.status = status;
        this.code = code;
        this.detail = detail;
        this.extra = extra;
    }
}

// Map a BillingRPC { ok:false, status, code, ... } result onto the API's
// problem vocabulary. 401 stays 401 (a bogus creds key must never surface
// as a credit problem), 402 carries the wallet's available balance, and
// anything unexpected fails closed as billing_unavailable.
function toBillingError(result) {
    const status = result && typeof result.status === 'number' ? result.status : 503;
    switch (status) {
        case 401:
            return new BillingError(401, 'unauthorized', 'Unknown or invalid creds.im API key.');
        case 402:
            return new BillingError(402, 'insufficient_credits', TOP_UP_DETAIL, {
                available_micros: result.availableMicros ?? null,
            });
        case 403:
            return new BillingError(403, 'forbidden', 'This creds.im key is not authorized for this operation.');
        case 400:
            // A malformed op/quantity is our bug, not the caller's — surface
            // it as a server fault rather than a billing answer.
            console.error('billing rpc rejected request:', result);
            return new BillingError(500, 'internal_error', 'Billing request was malformed.');
        default:
            return new BillingError(503, 'billing_unavailable', 'creds.im billing is unavailable — retry shortly.');
    }
}

async function call(env, method, args) {
    const billing = env && env.BILLING;
    if (!billing || typeof billing[method] !== 'function') {
        throw new BillingError(503, 'billing_unavailable', 'creds.im billing is not configured on this deployment.');
    }
    try {
        return await billing[method](...args);
    } catch (e) {
        console.error(`billing ${method} failed:`, e);
        throw new BillingError(503, 'billing_unavailable', 'creds.im billing is unavailable — retry shortly.');
    }
}

// Reserve an estimated charge for one verification. Returns
// { accountId, reservationId } — the hold the caller stashes where the
// quota token goes. Throws BillingError on every failure shape (fail
// closed, the same posture reserveQuota takes on infrastructure errors).
export async function reserveCreds(env, presentedKey, op, quantity = 1) {
    const result = await call(env, 'authorize', [presentedKey, { service: SERVICE, op, quantity }]);
    if (!result || result.ok !== true) throw toBillingError(result);
    return { accountId: result.accountId, reservationId: result.reservationId };
}

// Reserve against an account already identified by the trusted site-key
// management path. The account ID comes from the persisted browser key row,
// never from a request body or browser-supplied identifier.
export async function reserveDelegatedCreds(env, accountId, op, quantity = 1) {
    const result = await call(env, 'authorizeDelegated', [accountId, { service: SERVICE, op, quantity }]);
    if (!result || result.ok !== true) throw toBillingError(result);
    return { accountId: result.accountId, reservationId: result.reservationId };
}

// Settle a hold at its actual cost. Awaited by design — must land before
// any release attempt for the same hold. Failures only log: a lost commit
// under-charges, the same trade commitQuota makes.
export async function commitCreds(env, hold, op, quantity = 1) {
    if (!hold || !hold.reservationId || !hold.accountId) return;
    try {
        const result = await call(env, 'commit', [
            hold.reservationId,
            hold.accountId,
            { service: SERVICE, op, quantity },
        ]);
        if (!result || result.ok !== true) {
            console.error('billing commit failed:', result);
        }
    } catch (e) {
        console.error('billing commit failed:', e);
    }
}

// Drop a hold without charging. Idempotent on the billing side; failures
// only log — an unreleased reservation expires on its own TTL.
export async function releaseCreds(env, hold) {
    if (!hold || !hold.reservationId || !hold.accountId) return;
    try {
        const result = await call(env, 'release', [hold.reservationId, hold.accountId]);
        if (!result || result.ok !== true) {
            console.error('billing release failed:', result);
        }
    } catch (e) {
        console.error('billing release failed:', e);
    }
}

// Shape a BillingError as the API's problem+json response.
export function billingProblem(err) {
    const headers = err.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {};
    return problem(err.status, err.code, { detail: err.detail, headers, ...err.extra });
}
