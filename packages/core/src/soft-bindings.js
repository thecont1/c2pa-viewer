// Soft-binding declaration extraction (C2PA 2.5 §16.3.7, plan item 5.1).
//
// Two distinct signed declarations matter for durability:
//   - the c2pa.soft-binding ASSERTION records the algorithm and binding value
//     blocks — the manifest's machine-readable link to a watermark/fingerprint
//   - the c2pa.watermarked[.bound|.unbound] ACTION records that watermarking
//     happened — bound means the watermark was inserted for the purpose of
//     creating a soft binding, unbound means without one (spec action table)
//
// Detection and recovery are NOT this layer: these entries are declarations
// in the signed record. Whether the watermark actually survives in the pixels
// is the TrustMark detector's question (TM3), and whether anything is
// recoverable is the resolver's (Phase 6).
//
// alg/type/list_id come from the vendored soft binding algorithm list. An
// unlisted alg is reported with listed: false — the spec says generators
// SHOULD use listed algorithms, it does not make unlisted ones invalid.

import { displayAssertionLabel } from './assertion-labels.js';

const WATERMARKED_ACTIONS = new Map([
    ['c2pa.watermarked.bound', 'bound'],
    ['c2pa.watermarked.unbound', 'unbound'],
    ['c2pa.watermarked', 'legacy'],
]);

function watermarkedKind(action) {
    return WATERMARKED_ACTIONS.get(action && action.action) || null;
}

// Assertion labels inside a relatedAssertions hashed URI, with the
// manifest identity validated BEFORE attribution. Two reference shapes are
// local to the manifest under extraction:
//
//   self#jumbf=c2pa.assertions/<label>                    — relative
//   self#jumbf=/c2pa/<manifest>/c2pa.assertions/<label>   — absolute
//
// The absolute form names its manifest, and the trailing label is evidence
// only when that manifest IS the active one: a reference into a foreign
// manifest whose trailing label happens to match a local binding asserts
// nothing about the local assertion. Unparseable references never attribute
// either — the action still surfaces as its own row, so nothing is hidden.
// The parsing rule is identical in both lanes.
function localAssertionLabel(url, activeManifest) {
    if (typeof url !== 'string' || !url) return null;
    const jumbfAt = url.indexOf('jumbf=');
    const path = (jumbfAt === -1 ? url : url.slice(jumbfAt + 6)).replace(/\/+$/, '');
    // Relative: c2pa.assertions/<label> with no further structure.
    if (path.startsWith('c2pa.assertions/')) {
        const rest = path.slice('c2pa.assertions/'.length);
        return rest && !rest.includes('/') ? rest : null;
    }
    // Absolute: /c2pa/<manifest>/c2pa.assertions/<label> — exactly those
    // four segments, and the manifest must be the active one.
    const segments = path.split('/');
    if (segments.length === 5
        && segments[0] === ''
        && segments[1] === 'c2pa'
        && segments[3] === 'c2pa.assertions'
        && segments[2] && segments[4]) {
        return activeManifest && activeManifest === segments[2] ? segments[4] : null;
    }
    return null;
}

function actionRelatedLabels(action, activeManifest) {
    const refs = action && action.parameters && Array.isArray(action.parameters.relatedAssertions)
        ? action.parameters.relatedAssertions : [];
    return refs.map((ref) => localAssertionLabel(ref && ref.url, activeManifest)).filter(Boolean);
}

// Both lanes already flatten the actions assertions into c2pa_data.actions
// with the v2-supersedes-v1 selection applied — reading that array keeps
// this extraction inherently consistent across engines.
function actionList(c2paData) {
    return Array.isArray(c2paData && c2paData.actions) ? c2paData.actions : [];
}

// Assertion labels carry an instance suffix (c2pa.soft-binding__1) when a
// manifest has more than one of the same kind.
function baseLabel(label) {
    return String(label || '').replace(/__\d+$/, '');
}

export function extractSoftBindings(c2paData, algorithmIndex, activeManifest = null) {
    const algorithms = (algorithmIndex && algorithmIndex.algorithms) || {};

    // Collect the soft-binding assertions with their full instance-aware
    // labels first — row identity IS the assertion label, and attribution
    // matches on it exactly (c2pa.soft-binding__1 is a different assertion
    // than c2pa.soft-binding).
    const rows = [];
    for (const assertion of (c2paData && c2paData.assertions) || []) {
        if (!assertion || baseLabel(displayAssertionLabel(assertion)) !== 'c2pa.soft-binding') continue;
        const data = assertion.data;
        const alg = data && typeof data.alg === 'string' ? data.alg : null;
        // Own-property only: the algorithm name is signed-but-attacker-
        // controlled content, and "constructor" must not list as a match.
        const listing = alg && Object.prototype.hasOwnProperty.call(algorithms, alg) ? algorithms[alg] : null;
        const blocks = data && Array.isArray(data.blocks) ? data.blocks : [];
        rows.push({
            // The join key is the instance-aware display label — idempotent
            // for projections that already fold the instance in, since a
            // suffixed label passes through unchanged.
            label: displayAssertionLabel(assertion),
            row: {
                alg: data && typeof data === 'object' ? alg : null,
                list_id: listing && typeof listing.id === 'number' ? listing.id : null,
                type: listing && typeof listing.type === 'string' ? listing.type : null,
                listed: !!listing,
                name: data && typeof data.name === 'string' ? data.name : null,
                block_count: blocks.length,
                watermarked_action: null,
            },
        });
    }

    // Attribute actions to binding rows ONLY through explicit
    // parameters.relatedAssertions references — ordering or co-presence in
    // the same manifest establishes nothing. Unbound actions are never
    // attributed: the kind means watermarking without a soft binding, so
    // attaching one to a binding row would contradict the declaration. An
    // action referencing an absent assertion never attributes either (the
    // spec rejects such claims as malformed, but extraction still reports
    // what the record says).
    const unattributed = [];
    for (const action of actionList(c2paData)) {
        const kind = watermarkedKind(action);
        if (!kind) continue;
        let attributed = false;
        if (kind !== 'unbound') {
            const refs = actionRelatedLabels(action, activeManifest);
            for (const entry of rows) {
                if (!refs.includes(entry.label)) continue;
                // A bound reference outranks a legacy one; otherwise the
                // first attribution stands.
                if (entry.row.watermarked_action === null
                    || (kind === 'bound' && entry.row.watermarked_action === 'legacy')) {
                    entry.row.watermarked_action = kind;
                }
                attributed = true;
            }
        }
        if (!attributed) unattributed.push(kind);
    }

    const bindings = rows.map((entry) => entry.row);

    // Actions the record does not link to any binding still appear — as
    // their own rows, never smeared across binding rows. An unbound-only
    // action with no assertion is a VALID declaration (unbound means
    // watermarking without a soft binding); a bound or legacy action with
    // no assertion is the spec's assertion.action.softBindingMissing case —
    // either way the declaration happened and extraction reports it.
    for (const kind of unattributed) {
        bindings.push({
            alg: null, list_id: null, type: null, listed: false,
            name: null, block_count: 0, watermarked_action: kind,
        });
    }

    return bindings;
}
