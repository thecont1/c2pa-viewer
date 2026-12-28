// c2pa-verify-api — Phase 1 sync API MVP.
//
//   POST /v1/verify       — multipart | JSON base64 | JSON url, full VerifyResult
//   GET  /v1/verify/mini  — compact trust card for a url
//   GET  /v1/trust-lists  — vendored trust-list provenance        (PUBLIC)
//   GET  /v1/openapi.json — the OpenAPI 3.1 document              (PUBLIC)
//   GET  /health          — ops liveness (not part of the public contract)
//
// POST /v1/jobs + GET /v1/jobs/{job_id} are the Phase 3 async surface.

import { Hono } from 'hono';
import { parse as parseYaml } from 'yaml';

import { authMw, rateLimitMw, publicRateLimitMw, quotaMw } from './auth.js';
import { corsMw, dashboardCorsMw, preflightMw } from './cors.js';
import { verifyHandler, miniHandler } from './verify.js';
import { createJobHandler, getJobHandler } from './jobs.js';
import { getKeyHandler, getUsageHandler, rotateKeyHandler, revokeKeyHandler, listJobsHandler } from './keyman.js';
import { siteKeysGetHandler, siteKeysPostHandler, siteKeysUpdateHandler, siteKeysRotateHandler, siteKeysRevokeHandler } from './site-keys.js';
import { jobsQueueHandler } from './jobs-consumer.js';
import { JobRunner } from './job-runner.js';
import { QuotaCounter } from './quota-do.js';
import { mcpAuthMw, mcpHandler, mcpOptionsHandler } from './mcp.js';
import { problem } from './errors.js';
import {
    byBindingHandler,
    fetchManifestHandler,
    supportedAlgorithmsHandler,
    serviceStatusHandler,
    capabilitiesHandler,
    wellKnownHandler,
} from './resolution.js';
import { createRecoveryHandler, getRecoveryHandler } from './free-recovery.js';
import {
    registerManifestHandler,
    withdrawManifestHandler,
    getManifestReceiptHandler,
    verifyManifestReceiptHandler,
} from './registration-routes.js';
import { TRUST_ANCHORS, trustListsPayload } from './trust-info.js';
import { jwksDocument, validateReceiptConfiguration } from './receipts.js';
import openapiYaml from '../openapi.yaml';

// Parsed/validated once per isolate. Worker secrets are request-scoped, so
// "startup" here means the first request an isolate serves; the middleware
// below deliberately includes /health, making a malformed receipt secret a
// failed deployment health check rather than a lazy per-request receipt error.
let startupPromise = null;
function startup(env = {}) {
    if (!startupPromise) {
        startupPromise = (async () => {
            await validateReceiptConfiguration(env);
            return { openapiDoc: parseYaml(openapiYaml) };
        })().catch((e) => {
            startupPromise = null; // retry on next request
            throw e;
        });
    }
    return startupPromise;
}

const app = new Hono();

// Validate isolate configuration and stash trust anchors for every request.
app.use('*', async (c, next) => {
    await startup(c.env);
    c.set('trustAnchors', TRUST_ANCHORS);
    await next();
});

// Preflight is unauthenticated by nature (no Authorization header on
// OPTIONS), so it must be handled before the auth chain.
app.options('/v1/*', preflightMw);

app.get('/health', (c) => c.json({ ok: true }));

// Phase 2 stateless MCP endpoint. The MCP handler owns /mcp CORS and body
// parsing; the per-key browser-CORS middleware intentionally does not apply.
// Rate limiting is per authenticated HTTP request (as on REST); verification
// quota/usage is tool-aware inside the verify tools.
app.options('/mcp', mcpOptionsHandler);
app.get('/mcp', mcpAuthMw, rateLimitMw, mcpHandler);
app.post('/mcp', mcpAuthMw, rateLimitMw, mcpHandler);
app.delete('/mcp', mcpAuthMw, rateLimitMw, mcpHandler);

// Protected endpoints. corsMw is outermost so rate/quota errors still carry
// ACAO when the key's origin is allowed; it applies the headers after the
// chain completes, keyed off what authMw stashed.
app.post('/v1/verify', corsMw, authMw, rateLimitMw, quotaMw, verifyHandler);
app.get('/v1/verify/mini', corsMw, authMw, rateLimitMw, quotaMw, miniHandler);
// Quota on job creation is enforced inside createJobRecord — after the
// idempotent-replay lookup — so a replay can recover its job even at quota.
app.post('/v1/jobs', corsMw, authMw, rateLimitMw, createJobHandler);
app.get('/v1/jobs/:job_id', corsMw, authMw, rateLimitMw, getJobHandler);

// Phase 4 self-service. Free-key signup is retired — new accounts are
// creds.im accounts at https://billing.creds.im. Everything else is keyed
// by the presented key itself and never consumes verification quota.
app.post('/v1/signup/free', dashboardCorsMw, (c) => problem(410, 'gone', {
    detail: 'Create a creds.im account at https://billing.creds.im',
}));
app.get('/v1/key', dashboardCorsMw, corsMw, authMw, rateLimitMw, getKeyHandler);
app.get('/v1/usage', dashboardCorsMw, corsMw, authMw, rateLimitMw, getUsageHandler);
app.post('/v1/key/rotate', dashboardCorsMw, corsMw, authMw, rateLimitMw, rotateKeyHandler);
app.post('/v1/key/revoke', dashboardCorsMw, corsMw, authMw, rateLimitMw, revokeKeyHandler);
app.get('/v1/jobs', dashboardCorsMw, corsMw, authMw, rateLimitMw, listJobsHandler);
app.get('/v1/site-keys', authMw, rateLimitMw, siteKeysGetHandler);
app.post('/v1/site-keys', authMw, rateLimitMw, siteKeysPostHandler);
app.post('/v1/site-keys/update', authMw, rateLimitMw, siteKeysUpdateHandler);
app.post('/v1/site-keys/rotate', authMw, rateLimitMw, siteKeysRotateHandler);
app.post('/v1/site-keys/revoke', authMw, rateLimitMw, siteKeysRevokeHandler);

// Soft Binding Resolution API (Phase 6) — the spec-conformant manifest
// repository surface. Query and fetch are public by design: resolution is
// the ecosystem's recovery mechanism, and every returned candidate is
// cryptographically validated by the consumer regardless of source.
// Free public recovery lane (Phase 7) — unauthenticated, same-origin-only,
// daily-budgeted access to stripped-manifest recovery for the internet at
// large. Intentionally outside the auth chain: the synthetic free key owns
// the jobs, and the endpoint never emits CORS headers.
app.post('/v1/recovery', createRecoveryHandler);
app.get('/v1/recovery/:job_id', getRecoveryHandler);

// Public by design, but not free of amplification control: every resolution
// read costs D1 or R2 per call, so the same per-minute budget the keyed
// surface gets applies here per client address.
app.get('/v1/matches/byBinding', publicRateLimitMw, byBindingHandler);
app.get('/v1/manifests/:manifestId', publicRateLimitMw, fetchManifestHandler);
// Store routes (C2PA 2.5 Soft Binding API, storeManifests capability):
// manifest-only registration and withdrawal. Unauthenticated at the transport
// — the credential is the store itself, signed by an enrolled certificate,
// and for withdrawal the secret its maker committed to inside it.
// REGISTRATION_ENABLED gates registration alone; withdrawal always answers.
app.post('/v1/manifests', publicRateLimitMw, registerManifestHandler);
app.delete('/v1/manifests/:manifestId', publicRateLimitMw, withdrawManifestHandler);
// Receipts attest any held store, whichever way it arrived, so they are
// public regardless of the registration flag.
app.get('/v1/manifests/:manifestId/receipts', publicRateLimitMw, getManifestReceiptHandler);
app.post('/v1/manifests/:manifestId/receipts', publicRateLimitMw, verifyManifestReceiptHandler);
app.get('/v1/services/supportedAlgorithms', publicRateLimitMw, supportedAlgorithmsHandler);
app.get('/v1/services/status', publicRateLimitMw, serviceStatusHandler);
app.get('/v1/services/capabilities', publicRateLimitMw, capabilitiesHandler);
app.get('/.well-known/c2pa-soft-binding-resolution', publicRateLimitMw, wellKnownHandler);

// Public endpoints.
app.get('/v1/trust-lists', async (c) => c.json(await trustListsPayload()));

// Public JWKS for verification receipts — the independent-verification half
// of the receipt contract. 404 when the deployment has no signing key
// configured, because then there is nothing to publish.
app.get('/v1/jwks.json', async (c) => {
    const doc = await jwksDocument(c.env);
    if (!doc) return problem(404, 'not_found', { detail: 'Verification receipts are not configured on this deployment.' });
    return c.json(doc);
});

app.get('/v1/openapi.json', async (c) => {
    const { openapiDoc } = await startup(c.env);
    return c.json(openapiDoc);
});

// Unexpected exceptions: no internals in the response, detail goes to logs.
app.onError((err, c) => {
    console.error('unhandled error:', err && err.stack ? err.stack : err);
    return problem(500, 'internal_error', { detail: 'Unexpected server error.' });
});

export { JobRunner, QuotaCounter };

export default {
    fetch: (request, env, ctx) => app.fetch(request, env, ctx),
    queue: jobsQueueHandler,
};
