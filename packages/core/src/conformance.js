// Conformance-grade trust extras: Conforming Products List join, revocation
// diagnostics, and C2PA 2.5 bounded process timestamps. Mirror:
// api/container-rs/src/conformance.rs — output must be identical, same key
// order.

// ---------------------------------------------------------------------------
// Conforming Products List join
// ---------------------------------------------------------------------------

// The join key is the signing certificate's subject common name because that
// is all either engine exposes of the leaf subject. A match is a display aid
// ("this product is on the CPL"), never a validation input: it is computed
// only when the signer chain is Trusted, i.e. the CN is CA-verified. Self-
// signed or untrusted credentials can carry any CN, so nothing is reported
// for them. Compact index shape comes from scripts/update-trust-lists.mjs.
export function conformingProduct(cplIndex, signatureInfo, trustState) {
    if (trustState !== 'Trusted') return null;
    const products = cplIndex && cplIndex.products;
    if (!products || typeof products !== 'object') return null;
    const cn = signatureInfo && typeof signatureInfo.common_name === 'string'
        ? signatureInfo.common_name.trim().toLowerCase()
        : '';
    if (!cn) return null;
    // Own-property only: a signer named "constructor" must not match the
    // object's prototype chain into a false CPL listing.
    if (!Object.prototype.hasOwnProperty.call(products, cn)) return null;
    const hit = products[cn];
    if (!hit) return null;
    return {
        name: hit.name ?? null,
        organization: hit.organization ?? null,
        assurance_level: typeof hit.assurance_level === 'number' ? hit.assurance_level : null,
        record_count: typeof hit.record_count === 'number' ? hit.record_count : null,
        matched_by: 'signer_common_name',
    };
}

// ---------------------------------------------------------------------------
// Revocation diagnostics
// ---------------------------------------------------------------------------

// Neither engine performs live OCSP fetching (the sync lane cannot afford
// network egress, and verification-time fetches would be an SSRF/privacy
// surface). Embedded COSE OCSP staples and c2pa.certificate-status assertions
// can still produce definitive codes. c2pa-wasm 0.11.6 emits no ocsp codes
// at all; c2pa-rs reports signingCredential.ocsp.skipped when it did not
// check. Both cases mean the same thing here: not checked, and the status
// field already says so — like cawg.x509.signature.validated, ocsp.skipped
// is a non-portable engine artifact, so it is excluded from detail_codes in
// both engines to keep their outputs byte-identical.
const OCSP_PREFIX = 'signingCredential.ocsp.';

export function extractRevocation(store) {
    const active = store && store.validation_results && store.validation_results.activeManifest;
    const codes = [];
    if (active && typeof active === 'object') {
        for (const bucket of ['success', 'informational', 'failure']) {
            for (const entry of active[bucket] || []) {
                const code = entry && typeof entry.code === 'string' ? entry.code : null;
                if (!code || !code.startsWith(OCSP_PREFIX) || code === OCSP_PREFIX + 'skipped') continue;
                if (!codes.includes(code)) codes.push(code);
            }
        }
    }
    const has = (suffix) => codes.includes(OCSP_PREFIX + suffix);
    let status = 'not_checked';
    if (has('revoked')) status = 'revoked';
    else if (has('unknown') || has('inaccessible')) status = 'unknown';
    else if (has('notRevoked')) status = 'not_revoked';
    return { status, detail_codes: codes };
}

// ---------------------------------------------------------------------------
// Bounded process timestamps (C2PA 2.5)
// ---------------------------------------------------------------------------

// processStart/processEnd in assertion metadata bound the process a signed
// assertion describes. Values are RFC 3339 strings; a bare tdate means an
// absolute time, the map form may declare a lower/upper bound. Extraction
// only — validation of consistency is the engine's job.
function boundedTime(raw) {
    if (typeof raw === 'string') return { value: raw, type: 'absolute' };
    if (raw && typeof raw === 'object' && typeof raw.value === 'string') {
        // The spec default is absolute ONLY when the type is omitted — a
        // present but unrecognized type is not an absolute timestamp, and
        // publishing it as one would invent precision the signer never
        // declared. The invalid endpoint is omitted; a valid endpoint on
        // the same assertion survives because each field parses independently.
        if (!('timeStampType' in raw)) return { value: raw.value, type: 'absolute' };
        if (raw.timeStampType === 'absolute' || raw.timeStampType === 'lowerBound' || raw.timeStampType === 'upperBound') {
            return { value: raw.value, type: raw.timeStampType };
        }
        return null;
    }
    return null;
}

export function extractBoundedTimes(store) {
    const manifest = store && store.manifests && store.active_manifest
        ? (typeof store.manifests.get === 'function' ? store.manifests.get(store.active_manifest) : store.manifests[store.active_manifest])
        : null;
    if (!manifest) return null;
    const ranges = [];
    for (const assertion of manifest.assertions || []) {
        const metadata = assertion && assertion.data && assertion.data.metadata;
        if (!metadata || typeof metadata !== 'object') continue;
        const start = boundedTime(metadata.processStart);
        const end = boundedTime(metadata.processEnd);
        if (!start && !end) continue;
        ranges.push({
            label: typeof assertion.label === 'string' ? assertion.label : null,
            start: start ? start.value : null,
            start_type: start ? start.type : null,
            end: end ? end.value : null,
            end_type: end ? end.type : null,
        });
    }
    if (!ranges.length) return null;
    return { ranges };
}
