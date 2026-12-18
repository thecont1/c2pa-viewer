// Regression checks for soft-binding declaration extraction (plan 5.1).
// Mirrors the Rust unit tests in api/container-rs/src/soft_bindings.rs —
// the two implementations must not drift.

import { extractSoftBindings } from '../packages/core/src/soft-bindings.js';

let failures = 0;
function check(name, condition, detail = '') {
    if (condition) {
        console.log(`ok  ${name}`);
    } else {
        failures += 1;
        console.error(`FAIL  ${name}  ${detail}`);
    }
}

const index = { algorithms: { 'com.adobe.trustmark.Q': { id: 4, type: 'watermark', media: ['image'] } } };

{
    const out = extractSoftBindings({ assertions: [] }, index);
    check('no declarations yields empty array', Array.isArray(out) && out.length === 0);
}
{
    // the canonical spec form: the bound action carries an explicit
    // parameters.relatedAssertions reference to the binding assertion
    const out = extractSoftBindings({
        assertions: [
            { label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [{ scope: {}, value: [1, 2, 3] }] } },
        ],
        actions: [{ action: 'c2pa.watermarked.bound', parameters: { relatedAssertions: [{ url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding' }] } }],
    }, index);
    check('listed watermark binding extracts', out.length === 1
        && out[0].alg === 'com.adobe.trustmark.Q'
        && out[0].list_id === 4
        && out[0].type === 'watermark'
        && out[0].listed === true
        && out[0].block_count === 1
        && out[0].watermarked_action === 'bound', JSON.stringify(out[0]));
}
{
    // the terse-producer form: no relatedAssertions, so the record
    // establishes no link — the binding row carries no action and the
    // action surfaces as its own row
    const out = extractSoftBindings({
        assertions: [
            { label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [{ scope: {}, value: [1, 2, 3] }] } },
        ],
        actions: [{ action: 'c2pa.watermarked.bound' }],
    }, index);
    check('unreferenced action stays separate from the binding', out.length === 2
        && out[0].alg === 'com.adobe.trustmark.Q'
        && out[0].watermarked_action === null
        && out[1].alg === null
        && out[1].watermarked_action === 'bound', JSON.stringify(out));
}
{
    // the review scenario: an unbound action preceding a bound action that
    // references the assertion must not paint the binding unbound
    const out = extractSoftBindings({
        assertions: [
            { label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [{ scope: {}, value: [1, 2, 3] }] } },
        ],
        actions: [
            { action: 'c2pa.watermarked.unbound' },
            { action: 'c2pa.watermarked.bound', parameters: { relatedAssertions: [{ url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding' }] } },
        ],
    }, index);
    check('unbound first action never paints the binding', out.length === 2
        && out[0].watermarked_action === 'bound'
        && out[1].watermarked_action === 'unbound'
        && out[1].alg === null, JSON.stringify(out));
}
{
    // instance-suffixed references hit only the named assertion
    const out = extractSoftBindings({
        assertions: [
            { label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [] } },
            { label: 'c2pa.soft-binding__1', data: { alg: 'com.adobe.trustmark.P', blocks: [] } },
        ],
        actions: [{ action: 'c2pa.watermarked.bound', parameters: { relatedAssertions: [{ url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding__1' }] } }],
    }, index);
    check('instance-suffixed reference hits only the named assertion', out.length === 2
        && out[0].watermarked_action === null
        && out[1].watermarked_action === 'bound', JSON.stringify(out));
}
{
    // legacy references attribute; a bound reference outranks legacy
    const legacyOnly = extractSoftBindings({
        assertions: [{ label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [] } }],
        actions: [{ action: 'c2pa.watermarked', parameters: { relatedAssertions: [{ url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding' }] } }],
    }, index);
    check('legacy reference attributes as legacy', legacyOnly.length === 1 && legacyOnly[0].watermarked_action === 'legacy');
    const both = extractSoftBindings({
        assertions: [{ label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [] } }],
        actions: [
            { action: 'c2pa.watermarked', parameters: { relatedAssertions: [{ url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding' }] } },
            { action: 'c2pa.watermarked.bound', parameters: { relatedAssertions: [{ url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding' }] } },
        ],
    }, index);
    check('bound outranks legacy on the same row', both.length === 1 && both[0].watermarked_action === 'bound');
}
{
    const out = extractSoftBindings({
        assertions: [{ label: 'c2pa.soft-binding', data: { alg: 'com.example.unknown', blocks: [] } }],
    }, index);
    check('unlisted alg is reported not dropped', out.length === 1 && out[0].listed === false && out[0].list_id === null);
}
{
    const out = extractSoftBindings({
        assertions: [],
        actions: [{ action: 'c2pa.watermarked.unbound' }],
    }, index);
    check('unbound action without assertion is a valid standalone declaration', out.length === 1
        && out[0].alg === null && out[0].watermarked_action === 'unbound');
}
{
    // the spec's assertion.action.softBindingMissing case — invalid claim,
    // but the declaration happened and extraction reports it
    const out = extractSoftBindings({
        assertions: [],
        actions: [{ action: 'c2pa.watermarked.bound' }],
    }, index);
    check('bound action without assertion still surfaces', out.length === 1
        && out[0].alg === null && out[0].watermarked_action === 'bound');
}
{
    const out = extractSoftBindings({
        assertions: [],
        actions: [{ action: 'c2pa.watermarked' }],
    }, index);
    check('legacy watermarked action maps legacy', out.length === 1 && out[0].watermarked_action === 'legacy');
}
{
    // Instanced assertion labels (c2pa.soft-binding__1) still extract.
    const out = extractSoftBindings({
        assertions: [
            { label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [] } },
            { label: 'c2pa.soft-binding__1', data: { alg: 'com.example.second', blocks: [{}] } },
        ],
        actions: [],
    }, index);
    check('instanced soft-binding labels all extract', out.length === 2 && out[1].alg === 'com.example.second' && out[1].block_count === 1);
}
{
    // Degrades cleanly without the vendored list: extraction survives,
    // only the listing metadata is absent.
    const out = extractSoftBindings({
        assertions: [{ label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [] } }],
    }, null);
    check('missing algorithm index degrades to unlisted', out.length === 1 && out[0].listed === false && out[0].list_id === null);
}

// — instance representation and manifest-identity cases (review batch) —
{
    // the SDK's split representation: base label + separate positive
    // instance. The reference targets the second assertion only.
    const out = extractSoftBindings({
        assertions: [
            { label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [] } },
            { label: 'c2pa.soft-binding', instance: 1, data: { alg: 'com.adobe.trustmark.P', blocks: [] } },
        ],
        actions: [{ action: 'c2pa.watermarked.bound', parameters: { relatedAssertions: [{ url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding__1' }] } }],
    }, index, 'self');
    check('split label-and-instance matches the suffixed reference', out.length === 2
        && out[0].watermarked_action === null
        && out[1].watermarked_action === 'bound', JSON.stringify(out));
}
{
    // a zero instance is not a spec suffix: the assertion IS the bare label
    const out = extractSoftBindings({
        assertions: [
            { label: 'c2pa.soft-binding', instance: 0, data: { alg: 'com.adobe.trustmark.Q', blocks: [] } },
        ],
        actions: [{ action: 'c2pa.watermarked.bound', parameters: { relatedAssertions: [{ url: 'self#jumbf=c2pa.assertions/c2pa.soft-binding' }] } }],
    }, index, 'self');
    check('non-positive instance does not suffix the join key', out.length === 1
        && out[0].watermarked_action === 'bound', JSON.stringify(out));
}
{
    // absolute reference scoped to the active manifest attributes
    const out = extractSoftBindings({
        assertions: [
            { label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [] } },
        ],
        actions: [{ action: 'c2pa.watermarked.bound', parameters: { relatedAssertions: [{ url: 'self#jumbf=/c2pa/self/c2pa.assertions/c2pa.soft-binding' }] } }],
    }, index, 'self');
    check('absolute reference to the active manifest attributes', out.length === 1
        && out[0].watermarked_action === 'bound', JSON.stringify(out));
}
{
    // the same trailing label in a FOREIGN manifest asserts nothing locally
    const out = extractSoftBindings({
        assertions: [
            { label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [] } },
        ],
        actions: [{ action: 'c2pa.watermarked.bound', parameters: { relatedAssertions: [{ url: 'self#jumbf=/c2pa/urn:uuid:foreign/c2pa.assertions/c2pa.soft-binding' }] } }],
    }, index, 'self');
    check('foreign-manifest reference never attributes', out.length === 2
        && out[0].watermarked_action === null
        && out[1].watermarked_action === 'bound'
        && out[1].alg === null, JSON.stringify(out));
}
{
    // a bare label is not a reference — no attribution
    const out = extractSoftBindings({
        assertions: [
            { label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [] } },
        ],
        actions: [{ action: 'c2pa.watermarked.bound', parameters: { relatedAssertions: [{ url: 'c2pa.soft-binding' }] } }],
    }, index, 'self');
    check('unparseable reference never attributes', out.length === 2
        && out[0].watermarked_action === null, JSON.stringify(out));
}

if (failures) {
    console.error(`${failures} softbinding regression check(s) failed`);
    process.exit(1);
}
console.log('softbinding regression passed');
