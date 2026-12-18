// trust-distill.mjs — the distillation transforms shared by the trust-list
// refresh (scripts/update-trust-lists.mjs) and its validator
// (scripts/check-trust-refresh.mjs). Both MUST use the same projection:
// the validator rebuilds the lookup from the vendored source and compares
// contents, so any drift between the two implementations is a false alarm
// or a missed tamper. Pure functions, no IO.

// Distill the full CPL into the compact lookup the verifiers bundle:
// lowercased product CN -> best record. Assurance level wins; ties break
// toward the newer conformance date.
export function cplProducts(records) {
    const groups = new Map();
    for (const record of Array.isArray(records) ? records : []) {
        const product = record && record.product;
        if (!product || product.productType !== 'generatorProduct') continue;
        if (record.status !== 'conformant') continue;
        const dn = product.DN || {};
        const cn = typeof dn.CN === 'string' ? dn.CN.trim() : '';
        if (!cn) continue;
        const entry = {
            name: cn,
            organization: typeof dn.O === 'string' && dn.O.trim() ? dn.O.trim() : null,
            assurance_level: product.assurance && typeof product.assurance.maxAssuranceLevel === 'number'
                ? product.assurance.maxAssuranceLevel
                : null,
            conformance_date: record.dates && typeof record.dates.conformance === 'string' ? record.dates.conformance : null,
        };
        const key = cn.toLowerCase();
        const existing = groups.get(key);
        if (!existing) {
            groups.set(key, { best: entry, count: 1 });
            continue;
        }
        existing.count += 1;
        const cur = existing.best;
        const betterAssurance = (entry.assurance_level ?? -1) > (cur.assurance_level ?? -1);
        const tieNewer = entry.assurance_level === cur.assurance_level
            && String(entry.conformance_date || '') > String(cur.conformance_date || '');
        if (betterAssurance || tieNewer) existing.best = entry;
    }
    const products = {};
    for (const [key, group] of [...groups.entries()].sort()) {
        products[key] = {
            name: group.best.name,
            organization: group.best.organization,
            assurance_level: group.best.assurance_level,
            record_count: group.count,
        };
    }
    return products;
}

// Distill the soft binding algorithm list into the compact lookup the
// verifiers bundle: alg name -> list identity.
export function sbAlgorithms(records) {
    const algorithms = {};
    for (const record of Array.isArray(records) ? records : []) {
        const alg = record && typeof record.alg === 'string' ? record.alg : null;
        if (!alg) continue;
        algorithms[alg] = {
            id: typeof record.identifier === 'number' ? record.identifier : null,
            type: typeof record.type === 'string' ? record.type : null,
            media: Array.isArray(record.decodedMediaTypes) ? record.decodedMediaTypes : [],
        };
    }
    return algorithms;
}
