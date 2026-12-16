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
    const out = extractSoftBindings({
        assertions: [
            { label: 'c2pa.soft-binding', data: { alg: 'com.adobe.trustmark.Q', blocks: [{ scope: {}, value: [1, 2, 3] }] } },
        ],
        actions: [{ action: 'c2pa.watermarked.bound' }],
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
    check('orphaned watermarked action surfaces as broken declaration', out.length === 1
        && out[0].alg === null && out[0].watermarked_action === 'unbound');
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

if (failures) {
    console.error(`${failures} softbinding regression check(s) failed`);
    process.exit(1);
}
console.log('softbinding regression passed');
