#!/usr/bin/env bun
// Trust snapshot derivation and ITL freeze-warning unit tests. This is the
// coverage that allows golden/parity capture to normalize metadata-derived
// snapshot values: the exact derivation is pinned here instead.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    trustPresentation,
    trustListSnapshot,
    pinnedTrustListUri,
    itlFreezeWarnings,
} from '../packages/core/src/trust.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const meta = JSON.parse(readFileSync(join(ROOT, 'trust/meta.json'), 'utf8'));
const anchors = { meta };
const lists = meta.lists;

const c2paId = `sha256:${lists.c2pa.sha256}`;
const tsaId = `sha256:${lists.tsa.sha256}`;
const itlId = `sha256:${lists.itl.sha256}`;
assert.equal(trustListSnapshot(lists.c2pa), c2paId);
assert.equal(trustListSnapshot(lists.tsa), tsaId);
assert.equal(trustListSnapshot(lists.itl), itlId);

const c2paUri = lists.c2pa.commit
    ? `https://raw.githubusercontent.com/c2pa-org/conformance-public/${lists.c2pa.commit}/trust-list/C2PA-TRUST-LIST.pem`
    : lists.c2pa.source_url;
const tsaUri = lists.tsa.commit
    ? `https://raw.githubusercontent.com/c2pa-org/conformance-public/${lists.tsa.commit}/trust-list/C2PA-TSA-TRUST-LIST.pem`
    : lists.tsa.source_url;
assert.equal(pinnedTrustListUri(lists.c2pa, 'C2PA-TRUST-LIST.pem'), c2paUri);
assert.equal(pinnedTrustListUri(lists.tsa, 'C2PA-TSA-TRUST-LIST.pem'), tsaUri);

for (const profile of ['c2pa_and_itl', 'c2pa']) {
    const p = trustPresentation(anchors, profile);
    assert.equal(p.trust_list_snapshot, c2paId, `${profile} c2pa snapshot`);
    assert.equal(p.tsa_list_snapshot, null, `${profile} tsa snapshot while tsa_applied false`);
    assert.equal(p.tsa_applied, false, `${profile} tsa application gate`);
    const expectedUris = [
        { uri: c2paUri, type: 'c2pa.trustList', identifier: c2paId },
    ];
    if (profile === 'c2pa_and_itl') {
        expectedUris.push({ uri: lists.itl.source_url, type: 'org.contentauthenticity.interimTrustList', identifier: itlId });
    }
    assert.deepEqual(p.trust_list_uris, expectedUris, `${profile} uri map`);
    assert.deepEqual(p.warnings, []);
}

// Commitless upstream metadata falls back to the unpinned source URL.
const commitless = JSON.parse(JSON.stringify(meta));
commitless.lists.c2pa.commit = null;
assert.equal(pinnedTrustListUri(commitless.lists.c2pa, 'C2PA-TRUST-LIST.pem'), lists.c2pa.source_url);

const freezeWarning = {
    code: 'creds.itl.post_freeze',
    signed_at: '2026-01-01T00:00:00+00:00',
    message: 'Signed after the Interim Trust List was frozen on 1 January 2026. Trusted for legacy support only.',
};
assert.deepEqual(itlFreezeWarnings('interim_trust_list', '2026-01-01T00:00:00+00:00'), [freezeWarning]);
assert.deepEqual(itlFreezeWarnings('interim_trust_list', '2026-01-06T10:48:19+00:00'), [{ ...freezeWarning, signed_at: '2026-01-06T10:48:19+00:00' }]);
assert.deepEqual(itlFreezeWarnings('interim_trust_list', '2026-01-06 10:48:19+00:00'), [{ ...freezeWarning, signed_at: '2026-01-06 10:48:19+00:00' }]);
assert.deepEqual(itlFreezeWarnings('interim_trust_list', '2026-01-06t10:48:19+00:00'), [{ ...freezeWarning, signed_at: '2026-01-06t10:48:19+00:00' }]);
assert.deepEqual(itlFreezeWarnings('interim_trust_list', '2026-01-06T10:48:19z'), [{ ...freezeWarning, signed_at: '2026-01-06T10:48:19z' }]);
assert.deepEqual(itlFreezeWarnings('interim_trust_list', '2025-12-31T23:59:59+00:00'), []);
assert.deepEqual(itlFreezeWarnings('interim_trust_list', null), []);
assert.deepEqual(itlFreezeWarnings('interim_trust_list', 'not-a-date'), []);
assert.deepEqual(itlFreezeWarnings('interim_trust_list', '2026-01-06T10:48:19'), []);
assert.deepEqual(itlFreezeWarnings('c2pa_trust_list', '2026-01-06T10:48:19+00:00'), []);
assert.deepEqual(itlFreezeWarnings('none', '2026-01-06T10:48:19+00:00'), []);

console.log('trust snapshot derivation and ITL freeze-warning branches pass');
