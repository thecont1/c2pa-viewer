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

const WATERMARKED_ACTIONS = new Map([
    ['c2pa.watermarked.bound', 'bound'],
    ['c2pa.watermarked.unbound', 'unbound'],
    ['c2pa.watermarked', 'legacy'],
]);

function watermarkedAction(actions) {
    for (const action of Array.isArray(actions) ? actions : []) {
        const kind = WATERMARKED_ACTIONS.get(action && action.action);
        if (kind) return kind;
    }
    return null;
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

export function extractSoftBindings(c2paData, algorithmIndex) {
    const algorithms = (algorithmIndex && algorithmIndex.algorithms) || {};
    const watermarked = watermarkedAction(actionList(c2paData));
    const bindings = [];

    for (const assertion of (c2paData && c2paData.assertions) || []) {
        if (!assertion || baseLabel(assertion.label) !== 'c2pa.soft-binding') continue;
        const data = assertion.data;
        if (!data || typeof data !== 'object') {
            bindings.push({
                alg: null, list_id: null, type: null, listed: false,
                name: null, block_count: 0, watermarked_action: watermarked,
            });
            continue;
        }
        const alg = typeof data.alg === 'string' ? data.alg : null;
        // Own-property only: the algorithm name is signed-but-attacker-
        // controlled content, and "constructor" must not list as a match.
        const listing = alg && Object.prototype.hasOwnProperty.call(algorithms, alg) ? algorithms[alg] : null;
        const blocks = Array.isArray(data.blocks) ? data.blocks : [];
        bindings.push({
            alg,
            list_id: listing && typeof listing.id === 'number' ? listing.id : null,
            type: listing && typeof listing.type === 'string' ? listing.type : null,
            listed: !!listing,
            name: typeof data.name === 'string' ? data.name : null,
            block_count: blocks.length,
            watermarked_action: watermarked,
        });
    }

    // A watermarked action with no soft-binding assertion is a malformed
    // manifest (assertion.action.softBindingMissing) — but the declaration
    // still happened, and hiding it would misreport the signed record.
    // Surface it as an algorithm-less entry so consumers see the broken
    // declaration for what it is.
    if (!bindings.length && watermarked) {
        bindings.push({
            alg: null, list_id: null, type: null, listed: false,
            name: null, block_count: 0, watermarked_action: watermarked,
        });
    }

    return bindings;
}
