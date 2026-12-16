#!/usr/bin/env bun
// Regression cases for the digital-source-type classifier.
// The four headline bugs from the Phase 1 audit must stay fixed, and partial
// generative edits must not be reported as whole-asset synthesis.

import { classifyDigitalSource } from '../packages/core/src/dst.js';
import { detectFormat } from '../packages/core/src/detect.js';

let failed = 0;
function check(name, cond) {
    if (cond) {
        console.log(`ok  ${name}`);
    } else {
        failed += 1;
        console.error(`FAIL ${name}`);
    }
}

const repaired = classifyDigitalSource({
    basic_info: { claim_generator: 'camera app' },
    assertions: [{
        label: 'c2pa.actions.v2',
        data: { actions: [{ action: 'c2pa.repaired', parameters: { name: 'heal' } }] },
    }],
    actions: [{ action: 'c2pa.repaired', parameters: { name: 'heal' } }],
    ingredients: [{ format: 'image/jpeg', title: 'photo.jpg' }],
});
check('repaired action is not Generative AI', repaired.digital_source_type.code !== 'trainedAlgorithmicMedia');
check('repaired action is not declared', repaired.digital_source_type.basis === 'none');
check('repaired action produces no hint', repaired.inferred_hints.length === 0);

const details = classifyDigitalSource({
    assertions: [{
        label: 'c2pa.actions.v2',
        data: { actions: [{ action: 'c2pa.color_adjustments', parameters: { details: 'shadows +1' } }] },
    }],
    ingredients: [],
});
check('details parameter is not Generative AI', details.inferred_hints.length === 0);
check('details parameter leaves the headline undeclared', details.digital_source_type.basis === 'none');

const override = classifyDigitalSource({
    basic_info: { claim_generator: 'Adobe Firefly 2.0' },
    assertions: [{
        label: 'c2pa.actions.v2',
        data: {
            actions: [{
                action: 'c2pa.created',
                digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture',
            }],
        },
    }],
    ingredients: [],
});
check('signed digitalCapture wins over a Firefly claim generator', override.digital_source_type.code === 'digitalCapture' && override.digital_source_type.basis === 'signed_action');

const png = classifyDigitalSource({
    assertions: [],
    actions: [{ action: 'c2pa.opened' }],
    ingredients: [{ format: 'image/png', title: 'layer.png' }],
});
check('png ingredient is not a digital camera', png.digital_source_type.code === null && png.digital_source_type.label === 'Not declared');

const dng = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'frame.dng' }],
});
check('dng parent ingredient is camera raw', dng.digital_source_type.basis === 'ingredient'
    && dng.digital_source_type.code === 'digitalCapture'
    && dng.digital_source_type.label === 'Digital Camera (RAW)');

const dngComponent = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'frame.dng', relationship: 'componentOf' }],
});
check('dng componentOf ingredient is not a camera verdict', dngComponent.digital_source_type.basis === 'none' && dngComponent.digital_source_type.label === 'Not declared');

const dngParent = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'frame.dng', relationship: 'parentOf' }],
});
check('dng explicit parentOf ingredient is camera raw', dngParent.digital_source_type.basis === 'ingredient' && dngParent.digital_source_type.label === 'Digital Camera (RAW)');

const rawExt = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'application/octet-stream', title: 'frame.raw', relationship: 'parentOf' }],
});
check('.raw title with opaque format is camera raw', rawExt.digital_source_type.basis === 'ingredient' && rawExt.digital_source_type.label === 'Digital Camera (RAW)');

const jpegParent = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/jpeg', title: 'scan.jpg', relationship: 'parentOf' }],
});
check('jpeg parent ingredient stays undeclared', jpegParent.digital_source_type.basis === 'none' && jpegParent.digital_source_type.label === 'Not declared');

const declaredIng = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture' }],
});
check('declared ingredient source type is ingredient basis', declaredIng.digital_source_type.basis === 'ingredient' && declaredIng.digital_source_type.label === 'Digital Camera');

const iptc = classifyDigitalSource({
    assertions: [
        { label: 'c2pa.actions.v2', data: { actions: [{ action: 'c2pa.created' }] } },
        { label: 'stds.iptc.photo-metadata', data: { 'Iptc4xmpExt:DigitalSourceType': 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture' } },
    ],
});
check('namespaced IPTC source type is signed metadata', iptc.digital_source_type.basis === 'signed_metadata' && iptc.digital_source_type.code === 'digitalCapture');

const fill = classifyDigitalSource({
    basic_info: { claim_generator: 'Adobe Firefly' },
    assertions: [{
        label: 'c2pa.actions.v2',
        data: { actions: [{ action: 'c2pa.edited', softwareAgent: 'Firefly', parameters: { description: 'generative fill' } }] },
    }],
});
check('generative fill is a partial hint, not whole-asset synthesis', fill.digital_source_type.basis === 'none' && fill.inferred_hints[0]?.code === 'compositeWithTrainedAlgorithmicMedia');

const made = classifyDigitalSource({
    basic_info: { claim_generator: 'Adobe Firefly' },
    assertions: [{
        label: 'c2pa.actions.v2',
        data: { actions: [{ action: 'c2pa.created', softwareAgent: 'Adobe Firefly' }] },
    }],
});
check('created-by Firefly is a whole-asset hint', made.inferred_hints[0]?.code === 'trainedAlgorithmicMedia' && made.inferred_hints[0]?.basis === 'heuristic');

let threw = false;
try { detectFormat(new Uint8Array([0, 1, 2, 3]), '', 'notes.txt'); } catch (e) { threw = e.code === 'unsupported_format'; }
check('unknown bytes throw unsupported_format', threw);
check('jpeg magic is still JPEG', detectFormat(new Uint8Array([0xff, 0xd8, 0xff]), '', 'x.bin') === 'JPEG');

if (failed) {
    console.error(`${failed} failed`);
    process.exit(1);
}
console.log('dst regression passed');
