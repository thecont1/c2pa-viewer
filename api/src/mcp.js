// Phase 2 MCP endpoint — stateless Streamable HTTP at /mcp.
//
// Authentication happens in Hono before this module delegates to the Agents
// SDK handler. The handler is constructed per request so the server factory
// closes over that request's authenticated key row, key kind, env,
// execution context and trust anchors. Ordinary tools/resources do not need
// handler-level notifications, so the per-request handler lifetime is safe
// (and is explicitly supported for this stateless use case).

import { McpServer } from '@modelcontextprotocol/server';
import { createMcpHandler } from 'agents/mcp/server';
import * as z from 'zod/v4';

import { authenticateBearer } from './auth.js';
import { reserveQuota, releaseQuota } from './quota.js';
import { reserveCreds, releaseCreds, BillingError } from './creds-billing.js';
import { problem } from './errors.js';
import {
    runVerification,
    decodeBase64,
    displayNameFromUrl,
} from './verify.js';
import { fetchAsset } from './urlfetch.js';
import { explainValidationCode } from './validation-codes.js';
import { explainVerdict } from './verdict-explanation.js';
import { trustListsPayload } from './trust-info.js';
import { createJobRecord, getJobRow, jobPayload, ResultExpiredError } from './jobs.js';

const SERVER_INSTRUCTIONS = [
    'This server verifies C2PA provenance in image files using the same engine and trust lists as the c2pa-verify REST API.',
    'Verification answers whether a file carries a structurally valid, cryptographically intact, and optionally trusted C2PA manifest; it does not determine whether the image itself is real, authentic, or unmanipulated in a broader journalistic sense.',
    'Use verify_image for the compact high-frequency trust card and verify_image_detailed when you need validation buckets, provenance rows, metadata, ingredients, or the raw manifest.',
    'Use explain_validation_code to interpret validator codes and list_trust_lists or trust://current to inspect the trust-list revision in force.',
    'For large assets or non-blocking work, use submit_verification_job and then poll get_verification_job; direct-upload jobs return a one-hour presigned PUT URL.',
].join(' ');

const TRUST_PROFILES = ['c2pa', 'c2pa_and_itl'];
const INCLUDE_VALUES = ['exif', 'iptc', 'gps', 'thumbnails', 'raw_manifest', 'chain'];

const verifyInputSchema = z.strictObject({
    url: z.string().url().optional()
        .describe('HTTP(S) URL of the image to fetch server-side and verify. Mutually exclusive with data.'),
    data: z.string().min(1).optional()
        .describe('Base64-encoded image bytes. Requires mime and is mutually exclusive with url.'),
    mime: z.string().min(1).optional()
        .describe('Declared MIME type for data input, for example image/jpeg.'),
    trust: z.enum(TRUST_PROFILES).optional()
        .describe('Trust profile. c2pa_and_itl (default) also honors the interim trust list; c2pa uses only the official C2PA trust list.'),
});

const verifyDetailedInputSchema = z.strictObject({
    url: z.string().url().optional()
        .describe('HTTP(S) URL of the image to fetch server-side and verify. Mutually exclusive with data.'),
    data: z.string().min(1).optional()
        .describe('Base64-encoded image bytes. Requires mime and is mutually exclusive with url.'),
    mime: z.string().min(1).optional()
        .describe('Declared MIME type for data input, for example image/jpeg.'),
    trust: z.enum(TRUST_PROFILES).optional()
        .describe('Trust profile. c2pa_and_itl (default) also honors the interim trust list; c2pa uses only the official C2PA trust list.'),
    include: z.array(z.enum(INCLUDE_VALUES)).optional()
        .describe('Optional detail sections to include. Defaults to exif and iptc, matching the REST API.'),
    strip_gps: z.boolean().optional()
        .describe('When true (default), GPS coordinates are stripped from the result even when gps is included.'),
    receipt: z.boolean().optional()
        .describe('When true, attach a signed verification receipt (compact JWS, ES256) attesting the verdict context; verify it against the public keys at GET /v1/jwks.json.'),
});

const compactOutputSchema = z.strictObject({
    status: z.enum(['trusted', 'valid_untrusted', 'invalid', 'no_manifest']),
    trust: z.strictObject({
        state: z.enum(['Trusted', 'Valid', 'Invalid']).nullable(),
        basis: z.enum(['c2pa_trust_list', 'interim_trust_list', 'none']).nullable(),
    }),
    signer: z.strictObject({
        issuer: z.string().nullable(),
        common_name: z.string().nullable(),
        signed_at: z.string().nullable(),
    }).nullable(),
    claim_generator: z.string().nullable(),
    digital_source_type: z.strictObject({
        code: z.string().nullable(),
        label: z.string(),
        basis: z.enum(['signed_action', 'signed_metadata', 'ingredient', 'none']),
    }).nullable(),
    validation_failures: z.array(z.string()),
    asset: z.strictObject({
        sha256: z.string(),
        mime: z.string().nullable(),
        bytes: z.number().int().nonnegative(),
    }),
    thumbnail: z.boolean(),
});

// A deliberately tolerant structured representation of the REST VerifyResult.
// The authoritative field-level contract remains api/openapi.yaml; looseness
// here avoids turning additive manifest/metadata shapes into MCP errors.
const verifyResultOutputSchema = z.looseObject({
    id: z.string(),
    engine: z.looseObject({
        name: z.string(),
        version: z.string(),
        trust_lists: z.looseObject({}),
    }),
    status: z.enum(['trusted', 'valid_untrusted', 'invalid', 'no_manifest']),
    trust: z.looseObject({ basis: z.string().nullable() }),
    validation: z.looseObject({
        state: z.string().nullable(),
        success: z.array(z.unknown()),
        informational: z.array(z.unknown()),
        failure: z.array(z.unknown()),
    }),
    active_manifest: z.looseObject({}).nullable(),
    durability: z.looseObject({}).nullable()
        .describe('TrustMark watermark detection correlation — present only when the async container detected a declared trustmark-family binding. Null on the sync lane or when nothing decodable was declared. The verdict is always the correlation between declaration and pixels, never raw extraction.'),
    recovery: z.looseObject({}).nullable()
        .describe('Stripped-manifest recovery verdict — present only when the async lane decoded watermark lookup keys from an asset with no embedded manifest and resolved them against the registry. status recovered means the original provenance was cryptographically recovered; unresolved means a watermark decodes but the record is unknown to this registry. The decoded payload is a lookup key, never evidence on its own.'),
    provenance: z.array(z.unknown()),
    metadata: z.looseObject({}),
    asset: z.looseObject({
        sha256: z.string(),
        mime: z.string().nullable(),
        bytes: z.number().int().nonnegative(),
        width: z.number().int().nullable(),
        height: z.number().int().nullable(),
    }),
});


const submitJobInputSchema = z.strictObject({
    url: z.string().url().optional()
        .describe('Public HTTP(S) image URL to fetch asynchronously. Omit it to create a direct-upload job and receive a presigned PUT URL.'),
    filename: z.string().optional().describe('Display filename, used as a format hint.'),
    mime: z.string().optional().describe('Declared image MIME type for direct upload, for example image/jpeg.'),
    size_bytes: z.number().int().nonnegative().optional()
        .describe('Declared byte size. The asynchronous cap is 1 GiB.'),
    webhook_url: z.string().url().optional()
        .describe('Optional HTTP(S) callback endpoint for the terminal job event.'),
    include: z.array(z.enum(INCLUDE_VALUES)).optional()
        .describe('Optional detail sections. Defaults to exif and iptc, matching REST.'),
    trust: z.enum(TRUST_PROFILES).optional()
        .describe('Trust profile; default c2pa_and_itl.'),
    strip_gps: z.boolean().optional()
        .describe('When true (default), GPS coordinates are stripped from the result.'),
    format: z.enum(['full', 'mini', 'crjson']).optional()
        .describe('Output format of the job result. full (default) is the interpreted VerifyResult; mini is the compact verdict; crjson is the engine-native manifest-store export.'),
    receipt: z.boolean().optional()
        .describe('When true, the finished job result carries a signed verification receipt (requires format=full).'),
    idempotency_key: z.string().min(1).max(255).optional()
        .describe('Optional idempotency key. Reusing it for this API key returns the original job.'),
});

const jobCreatedOutputSchema = z.looseObject({
    job_id: z.string(),
    status: z.enum(['queued', 'awaiting_upload']),
    upload: z.looseObject({
        url: z.string(),
        method: z.literal('PUT'),
        headers: z.looseObject({}),
        expires_at: z.string(),
    }).nullable(),
});

const jobOutputSchema = z.looseObject({
    job_id: z.string(),
    status: z.enum(['queued', 'awaiting_upload', 'processing', 'succeeded', 'failed']),
    created_at: z.string(),
    completed_at: z.string().nullable(),
});

const explainOutputSchema = z.strictObject({
    code: z.string(),
    title: z.string(),
    severity: z.enum(['info', 'warning', 'error']),
    explanation: z.string(),
    what_it_means: z.string(),
    common_causes: z.array(z.string()),
    spec_reference: z.string().optional(),
});

const trustListsOutputSchema = z.looseObject({});

function jsonResult(value) {
    return {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: value,
    };
}

function toolInputError(message) {
    // Tool-handler throws are serialized by SDK v2 as ordinary tool results
    // with isError:true. That is the model-visible recovery channel; HTTP and
    // JSON-RPC transport errors are reserved for protocol/transport failures.
    return new Error(message);
}

function sourcePresence(args) {
    return {
        hasUrl: args.url !== undefined && args.url !== null,
        hasData: args.data !== undefined && args.data !== null,
    };
}

function validateSourceArguments(args) {
    const { hasUrl, hasData } = sourcePresence(args);
    if (hasUrl === hasData) throw toolInputError('provide exactly one of data or url');
    if (hasData && (args.mime === undefined || args.mime === null || args.mime === '')) {
        throw toolInputError('data input requires mime');
    }
    if (hasUrl && args.mime !== undefined && args.mime !== null) {
        throw toolInputError('mime is only valid with data input');
    }
}

async function acquireToolInput(args, env) {
    validateSourceArguments(args);
    if (args.url !== undefined && args.url !== null) {
        const fetched = await fetchAsset(args.url, env);
        return {
            bytes: fetched.bytes,
            declaredType: fetched.contentType || '',
            filename: displayNameFromUrl(fetched.finalUrl),
        };
    }
    return {
        bytes: decodeBase64(args.data),
        declaredType: args.mime,
        filename: 'image',
    };
}

async function runMeteredVerification(args, context, resultInclude) {
    // REST performs quota before any verification work. Rate limiting is done
    // once per authenticated /mcp HTTP request in Hono middleware; the quota
    // reservation is necessarily tool-aware and therefore lives here. The
    // commit lands inside runVerification on success; every failure shape
    // releases in the finally below. Creds keys reserve/commit/release
    // against the shared wallet through the BILLING binding instead — the
    // hold {accountId, reservationId} plays the quota token's role.
    const isCreds = context.keyKind === 'creds';
    let quotaToken = null;
    let credsHold = null;
    if (isCreds) {
        try {
            credsHold = await reserveCreds(context.env, context.presentedKey, 'verify_sync');
        } catch (e) {
            if (e instanceof BillingError) throw toolInputError(e.detail);
            console.error('billing reserve failed:', e);
            throw toolInputError('Usage store unavailable.');
        }
    } else {
        let reservation;
        try {
            reservation = await reserveQuota(context.env, context.keyRow);
        } catch (e) {
            console.error('quota reserve failed:', e);
            throw toolInputError('Usage store unavailable.');
        }
        if (!reservation) throw toolInputError(`Monthly quota of ${context.keyRow.quota_monthly} verifications exhausted.`);
        quotaToken = reservation.token;
    }

    try {
        const input = await acquireToolInput(args, context.env);
        return await runVerification(context.env, context.executionCtx, context.keyRow, input.bytes, input.declaredType, {
            filename: input.filename,
            trustAnchors: context.trustAnchors,
            trust: args.trust,
            include: resultInclude,
            strip_gps: args.strip_gps,
            receipt: args.receipt === true,
            keyKind: context.keyKind,
            quotaToken: isCreds ? credsHold : quotaToken,
        });
    } finally {
        if (isCreds) await releaseCreds(context.env, credsHold);
        else await releaseQuota(context.env, context.keyRow, quotaToken);
    }
}

function trustStateFromStatus(status) {
    if (status === 'trusted') return 'Trusted';
    if (status === 'valid_untrusted') return 'Valid';
    if (status === 'invalid') return 'Invalid';
    return null;
}

function compactTrustCard(result) {
    const manifest = result.active_manifest || null;
    const signer = manifest && manifest.signer ? {
        issuer: manifest.signer.issuer ?? null,
        common_name: manifest.signer.common_name ?? null,
        signed_at: manifest.signer.signed_at ?? null,
    } : null;
    const dst = manifest && manifest.digital_source_type ? manifest.digital_source_type : null;
    const failures = ((result.validation && result.validation.failure) || [])
        .map((entry) => entry && entry.code)
        .filter((code) => typeof code === 'string');
    const thumbs = result.thumbnails || {};
    return {
        status: result.status,
        trust: {
            state: trustStateFromStatus(result.status),
            basis: result.trust ? (result.trust.basis ?? null) : null,
        },
        signer,
        claim_generator: manifest ? (manifest.claim_generator ?? null) : null,
        digital_source_type: dst && dst.label ? {
            code: dst.code ?? null,
            label: dst.label,
            basis: dst.basis || 'none',
        } : null,
        validation_failures: failures,
        asset: {
            sha256: result.asset ? result.asset.sha256 : null,
            mime: result.asset ? result.asset.mime : null,
            bytes: result.asset ? result.asset.bytes : 0,
        },
        thumbnail: Boolean(
            thumbs.claim_thumbnail
            || (Array.isArray(thumbs.ingredient_thumbnails) && thumbs.ingredient_thumbnails.length > 0)
        ),
    };
}

function createServer(context) {
    const server = new McpServer(
        { name: 'c2pa-verify-api', version: '0.2.0' },
        { instructions: SERVER_INSTRUCTIONS },
    );

    server.registerTool(
        'verify_image',
        {
            title: 'Verify image provenance (compact)',
            description: 'Verify C2PA provenance for one image and return a token-efficient trust card. Accepts either a public HTTP(S) url or base64 data with a declared mime. This answers whether the file carries valid/trusted C2PA provenance; it does not establish whether the depicted content is real.',
            inputSchema: verifyInputSchema,
            outputSchema: compactOutputSchema,
        },
        async (args) => {
            // Include thumbnails internally only so the compact boolean is
            // accurate; the base64 payloads are stripped from the response.
            const result = await runMeteredVerification(args, context, ['thumbnails']);
            return jsonResult(compactTrustCard(result));
        },
    );

    server.registerTool(
        'verify_image_detailed',
        {
            title: 'Verify image provenance (detailed)',
            description: 'Verify C2PA provenance for one image and return the full VerifyResult object, equivalent to POST /v1/verify on the REST API, plus verdict_explanation: the reasoning path behind the verdict (which signature validated, whether the asset still matches its signed hash, which trust list snapshot matched, which ingredient or revocation check failed, and the AI involvement evidence). Use this only when the compact trust card is insufficient.',
            inputSchema: verifyDetailedInputSchema,
            outputSchema: verifyResultOutputSchema,
        },
        async (args) => {
            const result = await runMeteredVerification(args, context, args.include);
            // Additive MCP-only field: the REST VerifyResult schema is frozen
            // (additionalProperties: false), but agents consuming the detailed
            // tool get the interpretation, not just the raw buckets.
            const explanation = explainVerdict(result);
            if (explanation) result.verdict_explanation = explanation;
            return jsonResult(result);
        },
    );

    server.registerTool(
        'submit_verification_job',
        {
            title: 'Submit asynchronous image verification job',
            description: 'Create a Phase 3 asynchronous verification job. Provide url for server-side fetching (up to 1 GiB), or omit url to receive a one-hour presigned PUT upload URL. Returns immediately with job_id; poll get_verification_job for the terminal VerifyResult or problem object.',
            inputSchema: submitJobInputSchema,
            outputSchema: jobCreatedOutputSchema,
        },
        async (args) => {
            // Quota is enforced inside createJobRecord — after the idempotent
            // replay lookup — so a replayed submission recovers its job even
            // when the key has since reached its quota.
            const { idempotency_key: idempotencyKey, include, ...rest } = args;
            let created;
            try {
                created = await createJobRecord(context.env, context.keyRow, context.keyKind, {
                    ...rest,
                    ...(include ? { include: include.join(',') } : {}),
                }, idempotencyKey || null, context.presentedKey);
            } catch (e) {
                if (e instanceof BillingError) throw toolInputError(e.detail);
                throw e;
            }
            return jsonResult(created.payload);
        },
    );

    server.registerTool(
        'get_verification_job',
        {
            title: 'Get asynchronous verification job status',
            description: 'Fetch one owned asynchronous verification job by job_id. Succeeded jobs include the full VerifyResult with verdict_explanation (the reasoning path behind the verdict); failed jobs include the terminal problem+json object. Jobs owned by other API keys are indistinguishable from missing jobs.',
            inputSchema: z.strictObject({
                job_id: z.string().min(1).describe('Job id returned by submit_verification_job or POST /v1/jobs.'),
            }),
            outputSchema: jobOutputSchema,
        },
        async ({ job_id: jobId }) => {
            const row = await getJobRow(context.env.DB, jobId);
            if (!row || row.key_id !== context.keyRow.id) throw toolInputError('Job not found.');
            try {
                const payload = await jobPayload(context.env, row);
                // Same reasoning-path enrichment as verify_image_detailed.
                // Only full-format results carry the VerifyResult shape the
                // explanation derives from; mini/crjson job results pass
                // through untouched.
                if (payload && payload.result && typeof payload.result === 'object') {
                    const explanation = explainVerdict(payload.result);
                    if (explanation) payload.result.verdict_explanation = explanation;
                }
                return jsonResult(payload);
            } catch (e) {
                if (e instanceof ResultExpiredError) {
                    throw toolInputError('The verification result for this job has expired. Results are retained for 7 days after completion; the job record itself is kept for audit.');
                }
                throw e;
            }
        },
    );

    server.registerTool(
        'explain_validation_code',
        {
            title: 'Explain a C2PA validation code',
            description: 'Explain a c2pa-rs/C2PA validation status code in plain language, including severity, operational meaning, and common causes. Unknown codes return a generic info entry rather than an error.',
            inputSchema: z.strictObject({
                code: z.string().min(1).describe('Validation code, for example claimSignature.mismatch'),
            }),
            outputSchema: explainOutputSchema,
        },
        async ({ code }) => jsonResult(explainValidationCode(code)),
    );

    server.registerTool(
        'list_trust_lists',
        {
            title: 'List active trust lists',
            description: 'Return provenance and digest metadata for the trust lists currently used by this verifier. This is the same data as GET /v1/trust-lists.',
            inputSchema: z.strictObject({}),
            outputSchema: trustListsOutputSchema,
        },
        async () => jsonResult(await trustListsPayload()),
    );

    server.registerResource(
        'current-trust-lists',
        'trust://current',
        {
            title: 'Current trust lists',
            description: 'JSON summary of the active C2PA and interim trust-list revisions used by this verifier.',
            mimeType: 'application/json',
        },
        async (uri) => {
            const payload = await trustListsPayload();
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: 'application/json',
                    text: JSON.stringify(payload),
                }],
            };
        },
    );

    return server;
}

function mcpHandlerFor(c) {
    const context = {
        env: c.env,
        executionCtx: c.executionCtx,
        keyRow: c.get('keyRow'),
        keyKind: c.get('keyKind'),
        presentedKey: c.get('presentedKey'),
        trustAnchors: c.get('trustAnchors'),
    };
    return createMcpHandler(() => createServer(context), {
        route: '/mcp',
        onerror: (error) => console.error('mcp handler error:', error),
    });
}

// Bearer auth for MCP. Unlike REST, revoked credentials are intentionally
// collapsed into 401 unauthorized: the phase-2 contract requires credential
// failures at this endpoint to be a clean HTTP 401 challenge.
export async function mcpAuthMw(c, next) {
    const auth = await authenticateBearer(c.env, c.req.header('authorization'));
    if (auth.error) {
        let { status, code, detail, headers } = auth.error;
        if (auth.error.reason === 'revoked') {
            status = 401;
            code = 'unauthorized';
            headers = { 'WWW-Authenticate': 'Bearer' };
        }
        return problem(status, code, { detail, headers });
    }

    if (auth.row.type === 'browser') {
        return problem(403, 'forbidden', {
            detail: 'Browser keys may only call GET /v1/verify/mini.',
        });
    }

    c.set('keyRow', auth.row);
    c.set('keyKind', auth.kind);
    c.set('presentedKey', auth.presentedKey);
    await next();
}

// Delegate the raw Request untouched. The Agents handler owns body parsing,
// content negotiation, JSON/SSE response selection, and its wildcard CORS.
export async function mcpHandler(c) {
    return mcpHandlerFor(c).fetch(c.req.raw);
}

// OPTIONS never carries Authorization. The Agents wrapper answers preflight
// before invoking the server factory, so it is safe to delegate here without
// an authenticated context.
export async function mcpOptionsHandler(c) {
    return mcpHandlerFor(c).fetch(c.req.raw);
}
