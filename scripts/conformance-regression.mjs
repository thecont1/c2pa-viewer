#!/usr/bin/env bun
// Regression cases for the Conforming Products List join, revocation
// diagnostics, and bounded process timestamps. Mirror:
// api/container-rs/src/conformance.rs tests — same inputs, same expectations.

import { conformingProduct, extractRevocation, extractBoundedTimes } from '../packages/core/src/conformance.js';

let failed = 0;
function check(name, cond) {
    if (cond) console.log(`ok  ${name}`);
    else { failed += 1; console.error(`FAIL ${name}`); }
}

// ---------------------------------------------------- conforming product --

const index = { products: { 'pixel camera': { name: 'Pixel Camera', organization: 'Google LLC', assurance_level: 2, record_count: 3 } } };
const sig = { common_name: 'Pixel Camera' };

const hit = conformingProduct(index, sig, 'Trusted');
check('trusted signer joins on common name', hit
    && hit.name === 'Pixel Camera'
    && hit.organization === 'Google LLC'
    && hit.assurance_level === 2
    && hit.record_count === 3
    && hit.matched_by === 'signer_common_name');
check('hit key order is stable', JSON.stringify(Object.keys(hit)) === JSON.stringify(['name', 'organization', 'assurance_level', 'record_count', 'matched_by']));
check('valid-but-untrusted signer does not join', conformingProduct(index, sig, 'Valid') === null);
check('missing trust state does not join', conformingProduct(index, sig, null) === null);
check('unknown common name does not join', conformingProduct(index, { common_name: 'nobody' }, 'Trusted') === null);
check('case-insensitive common name joins', conformingProduct(index, { common_name: '  PIXEL CAMERA ' }, 'Trusted') !== null);
check('missing index does not join', conformingProduct(null, sig, 'Trusted') === null);
check('empty index does not join', conformingProduct({}, sig, 'Trusted') === null);
check('missing common name does not join', conformingProduct(index, {}, 'Trusted') === null);

// ----------------------------------------------------------- revocation ---

function storeWithFailure(codes) {
    return {
        validation_results: {
            activeManifest: {
                failure: codes.map((code) => ({ code })),
            },
        },
    };
}

const skippedOnly = extractRevocation(storeWithFailure(['signingCredential.ocsp.skipped']));
check('ocsp.skipped means not_checked', skippedOnly.status === 'not_checked');
check('ocsp.skipped is excluded from detail_codes (non-portable engine artifact)', skippedOnly.detail_codes.length === 0);
check('no ocsp codes means not_checked', extractRevocation(storeWithFailure([])).status === 'not_checked');
check('missing validation results means not_checked', extractRevocation({}).status === 'not_checked');
check('notRevoked maps to not_revoked', extractRevocation(storeWithFailure(['signingCredential.ocsp.notRevoked'])).status === 'not_revoked');
check('revoked beats notRevoked', extractRevocation(storeWithFailure(['signingCredential.ocsp.notRevoked', 'signingCredential.ocsp.revoked'])).status === 'revoked');
check('unknown beats notRevoked', extractRevocation(storeWithFailure(['signingCredential.ocsp.notRevoked', 'signingCredential.ocsp.unknown'])).status === 'unknown');
check('inaccessible maps to unknown', extractRevocation(storeWithFailure(['signingCredential.ocsp.inaccessible'])).status === 'unknown');
const detail = extractRevocation({
    validation_results: {
        activeManifest: {
            success: [{ code: 'signingCredential.ocsp.notRevoked' }],
            failure: [{ code: 'signingCredential.ocsp.notRevoked' }, { code: 'other.code' }],
        },
    },
});
check('detail_codes dedupe across buckets and skip non-ocsp codes', JSON.stringify(detail.detail_codes) === JSON.stringify(['signingCredential.ocsp.notRevoked']));
check('revocation key order is stable', JSON.stringify(Object.keys(detail)) === JSON.stringify(['status', 'detail_codes']));

// -------------------------------------------------------- bounded times ---

const boundedStore = {
    active_manifest: 'm',
    manifests: {
        m: {
            assertions: [
                {
                    label: 'c2pa.actions.v2',
                    data: {
                        metadata: {
                            processStart: { value: '2026-03-03T14:00:00Z', timeStampType: 'lowerBound' },
                            processEnd: '2026-03-03T14:30:00Z',
                        },
                    },
                },
                { label: 'c2pa.hash.data', data: {} },
            ],
        },
    },
};
const bounded = extractBoundedTimes(boundedStore);
check('scalar and map forms parse', bounded
    && bounded.ranges.length === 1
    && bounded.ranges[0].label === 'c2pa.actions.v2'
    && bounded.ranges[0].start === '2026-03-03T14:00:00Z'
    && bounded.ranges[0].start_type === 'lowerBound'
    && bounded.ranges[0].end === '2026-03-03T14:30:00Z'
    && bounded.ranges[0].end_type === 'absolute');
check('range key order is stable', JSON.stringify(Object.keys(bounded.ranges[0])) === JSON.stringify(['label', 'start', 'start_type', 'end', 'end_type']));
check('no bounded times yields null', extractBoundedTimes({ active_manifest: 'm', manifests: { m: { assertions: [] } } }) === null);
check('missing manifest yields null', extractBoundedTimes({}) === null);

// A present-but-unrecognized timeStampType is NOT absolute — the spec default
// applies only to omitted types. The invalid endpoint is omitted while a
// valid endpoint on the same assertion survives.
const invalidType = extractBoundedTimes({
    active_manifest: 'm',
    manifests: {
        m: {
            assertions: [{
                label: 'c2pa.actions.v2',
                data: {
                    metadata: {
                        processStart: { value: '2026-03-03T14:00:00Z', timeStampType: 'lowerbound' },
                        processEnd: { value: '2026-03-03T14:30:00Z', timeStampType: 'upperBound' },
                    },
                },
            }],
        },
    },
});
check('unrecognized timestamp type is never published as absolute', invalidType
    && invalidType.ranges.length === 1
    && invalidType.ranges[0].start === null
    && invalidType.ranges[0].start_type === null, JSON.stringify(invalidType && invalidType.ranges[0]));
check('valid endpoint survives a sibling invalid endpoint', invalidType
    && invalidType.ranges[0].end === '2026-03-03T14:30:00Z'
    && invalidType.ranges[0].end_type === 'upperBound');
const explicitAbsolute = extractBoundedTimes({
    active_manifest: 'm',
    manifests: {
        m: {
            assertions: [{
                label: 'x',
                data: { metadata: { processStart: { value: '2026-03-03T14:00:00Z', timeStampType: 'absolute' } } },
            }],
        },
    },
});
check('explicitly absolute type parses as absolute', explicitAbsolute
    && explicitAbsolute.ranges[0].start_type === 'absolute');
const omittedType = extractBoundedTimes({
    active_manifest: 'm',
    manifests: {
        m: {
            assertions: [{
                label: 'x',
                data: { metadata: { processStart: { value: '2026-03-03T14:00:00Z' } } },
            }],
        },
    },
});
check('omitted type defaults to absolute', omittedType
    && omittedType.ranges[0].start_type === 'absolute');
const partial = extractBoundedTimes({
    active_manifest: 'm',
    manifests: { m: { assertions: [{ label: 'x', data: { metadata: { processStart: '2026-01-01T00:00:00Z' } } }] } },
});
check('start-only range keeps end null', partial.ranges[0].start_type === 'absolute'
    && partial.ranges[0].end === null
    && partial.ranges[0].end_type === null);

if (failed) {
    console.error(`${failed} conformance regression checks FAILED`);
    process.exit(1);
}
console.log('all conformance regression checks passed');
