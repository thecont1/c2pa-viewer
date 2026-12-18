// Instance-aware assertion label helpers, shared by the extraction
// projections (c2pa.js) and the soft-binding attribution join
// (soft-bindings.js). The SDK can represent a repeated assertion either as
// an already-suffixed label (c2pa.actions__1) or as a base label with a
// separate positive integer instance field — both forms must resolve to
// the same instance-aware display label, or distinct assertions collapse
// onto one indistinguishable join key.

// Assertion labels carry an instance suffix (c2pa.actions__1) when a
// manifest has more than one of the same kind.
export function baseAssertionLabel(label) {
    return String(label || '').replace(/__\d+$/, '');
}

export function displayAssertionLabel(assertion) {
    const label = assertion && assertion.label ? String(assertion.label) : '';
    if (/__\d+$/.test(label)) return label;
    // Only a positive instance contributes a suffix: the first occurrence
    // of a label is the bare label itself, and a non-positive instance is
    // not a spec instance suffix.
    const instance = assertion && assertion.instance;
    return Number.isInteger(instance) && instance > 0 ? `${label}__${instance}` : label;
}
