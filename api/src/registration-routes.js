// HTTP bindings for manifest-only registration. Everything decided here is
// transport: the feature flag, body caps, header extraction. The logic lives
// in registration-service.js (storage, budgets, receipts) and registration.js
// (admission), both engine-free and unit-tested outside workerd.

import { problem } from './errors.js';
import { wasmEngine } from './engine-wasm.js';
import { TRUST_ANCHORS } from './trust-info.js';
import { ABSOLUTE_MAX_STORE_BYTES } from './registration.js';
import {
    registrationEnabled, readCapped, registerStore, withdrawStore, getReceipt, verifyReceipt,
} from './registration-service.js';

const MAX_RECEIPT_BODY_BYTES = 16 * 1024;

function deps(c) {
    return {
        env: c.env,
        db: c.env.DB,
        bucket: c.env.MANIFESTS_BUCKET,
        engine: wasmEngine,
        algorithms: (TRUST_ANCHORS.softbinding && TRUST_ANCHORS.softbinding.algorithms) || {},
        trustConfig: TRUST_ANCHORS.config,
    };
}

// The flag closes registration only: POST answers 404 and capabilities omits
// storeManifests — the two must never disagree.
function disabled() {
    return problem(404, 'not_found', { detail: 'Manifest registration is not enabled on this deployment.' });
}

export async function registerManifestHandler(c) {
    if (!registrationEnabled(c.env)) return disabled();
    const contentType = c.req.header('content-type') || '';
    // Only read a body that claims to be a manifest store.
    const isStore = contentType.split(';')[0].trim().toLowerCase() === 'application/c2pa';
    const bytes = isStore ? await readCapped(c.req.raw, ABSOLUTE_MAX_STORE_BYTES) : new Uint8Array(0);
    return registerStore(deps(c), {
        contentType,
        bytes,
        ip: c.req.header('cf-connecting-ip') || 'unknown',
        returnReceipt: c.req.query('returnReceipt') === 'true',
    });
}

// Withdrawal is deliberately not behind the flag. Switching registration off
// is the emergency stop, and it must not take away a maker's right to remove
// what is already registered.
export async function withdrawManifestHandler(c) {
    return withdrawStore(deps(c), {
        manifestId: c.req.param('manifestId'),
        authorization: c.req.header('authorization') || '',
    });
}

// Receipts attest that the repository holds a store, whichever way it
// arrived, so these two routes are not behind the registration flag.
export async function getManifestReceiptHandler(c) {
    return getReceipt(deps(c), c.req.param('manifestId'));
}

export async function verifyManifestReceiptHandler(c) {
    const contentType = (c.req.header('content-type') || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
        return problem(415, 'unsupported_media_type', { detail: 'POST the receipt as application/json.' });
    }
    const bytes = await readCapped(c.req.raw, MAX_RECEIPT_BODY_BYTES);
    if (bytes === null) return problem(413, 'payload_too_large', { detail: 'A receipt may not exceed 16 KiB.' });
    let receipt;
    try {
        receipt = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
        return problem(400, 'invalid_request', { detail: 'The request body is not valid JSON.' });
    }
    return verifyReceipt(deps(c), c.req.param('manifestId'), receipt);
}
