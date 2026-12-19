#!/usr/bin/env bun
// Regression cases for the digital-source-type classifier.
// The four headline bugs from the Phase 1 audit must stay fixed, and partial
// generative edits must not be reported as whole-asset synthesis.

import { classifyDigitalSource } from '../packages/core/src/dst.js';
import { detectFormat } from '../packages/core/src/detect.js';
import { extractXmpLineage } from '../packages/core/src/xmp-lineage.js';
import { readFile } from 'node:fs/promises';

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
check('dng parent ingredient alone is not camera raw', dng.digital_source_type.basis === 'none'
    && dng.digital_source_type.code === null
    && dng.digital_source_type.label === 'Not declared');

const dngComponent = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'frame.dng', relationship: 'componentOf' }],
});
check('dng componentOf ingredient is not a camera verdict', dngComponent.digital_source_type.basis === 'none' && dngComponent.digital_source_type.label === 'Not declared');

const dngParent = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'frame.dng', relationship: 'parentOf' }],
});
check('dng explicit parentOf ingredient alone is not camera raw', dngParent.digital_source_type.basis === 'none' && dngParent.digital_source_type.label === 'Not declared');

const rawExt = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'application/octet-stream', title: 'frame.raw', relationship: 'parentOf' }],
});
check('generic .raw title with opaque format is not camera raw', rawExt.digital_source_type.basis === 'none' && rawExt.digital_source_type.label === 'Not declared');

const rafBareFormat = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'raf', relationship: 'parentOf' }],
});
check('bare raf parent ingredient is camera raw', rafBareFormat.digital_source_type.basis === 'ingredient' && rafBareFormat.digital_source_type.label === 'Digital Camera (RAW)');

const rafTitle = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'application/octet-stream', title: 'DSCF0001.RAF', relationship: 'parentOf' }],
});
check('raf filename parent ingredient is camera raw', rafTitle.digital_source_type.basis === 'ingredient' && rafTitle.digital_source_type.label === 'Digital Camera (RAW)');

const dngRawLineage = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'frame.dng', relationship: 'parentOf' }],
}, {
    asset_binding_validated: true,
    xmp_lineage: {
        preserved_file_name: 'DSCF0001.RAF',
        history: [{ action: 'converted', parameters: 'from image/x-fuji-raw to image/dng' }],
    },
});
check('dng parent with camera-native raw conversion lineage is camera raw', dngRawLineage.digital_source_type.basis === 'ingredient' && dngRawLineage.digital_source_type.label === 'Digital Camera (RAW)');

const dngUnvalidatedLineage = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'frame.dng', relationship: 'parentOf' }],
}, {
    asset_binding_validated: false,
    xmp_lineage: {
        preserved_file_name: 'DSCF0001.RAF',
        history: [{ action: 'converted', parameters: 'from image/x-fuji-raw to image/dng' }],
    },
});
check('unvalidated asset binding disables xmp corroboration', dngUnvalidatedLineage.digital_source_type.basis === 'none' && dngUnvalidatedLineage.digital_source_type.label === 'Not declared');

const dngJpegLineage = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'frame.dng', relationship: 'parentOf' }],
}, {
    asset_binding_validated: true,
    xmp_lineage: {
        history: [{ action: 'converted', parameters: 'from image/jpeg to image/dng' }],
    },
});
check('dng parent with jpeg conversion lineage is not camera raw', dngJpegLineage.digital_source_type.basis === 'none' && dngJpegLineage.digital_source_type.label === 'Not declared');

const dngPreservedRawWithoutConversion = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'frame.dng', relationship: 'parentOf' }],
}, {
    asset_binding_validated: true,
    xmp_lineage: {
        preserved_file_name: 'DSCF0001.RAF',
        history: [],
    },
});
check('camera-native preserved raw filename without conversion history is eligible',
    dngPreservedRawWithoutConversion.digital_source_type.basis === 'ingredient'
    && dngPreservedRawWithoutConversion.digital_source_type.label === 'Digital Camera (RAW)');

const dngJpegLineageRawName = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'frame.dng', relationship: 'parentOf' }],
}, {
    asset_binding_validated: true,
    xmp_lineage: {
        preserved_file_name: 'DSCF0001.RAF',
        history: [{ action: 'converted', parameters: 'from image/jpeg to image/dng' }],
    },
});
check('jpeg-to-dng history vetoes a preserved raw filename',
    dngJpegLineageRawName.digital_source_type.basis === 'none'
    && dngJpegLineageRawName.digital_source_type.label === 'Not declared');

const dngConflictingLineage = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'frame.dng', relationship: 'parentOf' }],
}, {
    asset_binding_validated: true,
    xmp_lineage: {
        preserved_file_name: 'DSCF0001.RAF',
        history: [
            { action: 'converted', parameters: 'from image/x-fuji-raw to image/dng' },
            { action: 'converted', parameters: 'from image/jpeg to image/dng' },
        ],
    },
});
check('jpeg-to-dng history dominates conflicting raw lineage',
    dngConflictingLineage.digital_source_type.basis === 'none'
    && dngConflictingLineage.digital_source_type.label === 'Not declared');

const dngBareJpegLineageRawName = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'frame.dng', relationship: 'parentOf' }],
}, {
    asset_binding_validated: true,
    xmp_lineage: {
        preserved_file_name: 'DSCF0001.RAF',
        history: [{ action: 'converted', parameters: 'from JPEG to DNG' }],
    },
});
check('bare jpeg-to-dng history vetoes a preserved raw filename',
    dngBareJpegLineageRawName.digital_source_type.basis === 'none'
    && dngBareJpegLineageRawName.digital_source_type.label === 'Not declared');

const rawTitledDngWithoutBinding = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'original.RAF', relationship: 'parentOf' }],
});
check('dng format dominates a raw filename without validated lineage',
    rawTitledDngWithoutBinding.digital_source_type.basis === 'none'
    && rawTitledDngWithoutBinding.digital_source_type.label === 'Not declared');

const rawTitledDngWithLineage = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/x-adobe-dng', title: 'original.RAF', relationship: 'parentOf' }],
}, {
    asset_binding_validated: true,
    xmp_lineage: {
        history: [{ action: 'converted', parameters: 'from image/x-fuji-raw to image/dng' }],
    },
});
check('raw-titled dng still qualifies through validated raw lineage',
    rawTitledDngWithLineage.digital_source_type.basis === 'ingredient'
    && rawTitledDngWithLineage.digital_source_type.label === 'Digital Camera (RAW)');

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

const signedAiEdit = classifyDigitalSource({
    assertions: [{
        label: 'c2pa.actions.v2',
        data: { actions: [{
            action: 'c2pa.drawing',
            softwareAgent: { name: 'Adobe Remove Object', version: '1' },
            parameters: { 'com.adobe.acr': 'Healing', 'com.adobe.acr.value': 'Healing changed, Uses GenAI' },
            digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia',
        }] },
    }],
});
check('signed AI edit action becomes a signed partial hint',
    signedAiEdit.digital_source_type.basis === 'none'
    && signedAiEdit.inferred_hints[0]?.code === 'compositeWithTrainedAlgorithmicMedia'
    && signedAiEdit.inferred_hints[0]?.basis === 'signed_action'
    && signedAiEdit.inferred_hints[0]?.reason === 'edit_action');

const trainedEdit = classifyDigitalSource({
    assertions: [{
        label: 'c2pa.actions.v2',
        data: { actions: [{
            action: 'c2pa.edited',
            digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
        }] },
    }],
});
check('trained generation on an edit normalizes to a partial hint',
    trainedEdit.inferred_hints[0]?.code === 'compositeWithTrainedAlgorithmicMedia'
    && trainedEdit.inferred_hints[0]?.basis === 'signed_action');

const enhancedEdit = classifyDigitalSource({
    assertions: [{
        label: 'c2pa.actions.v2',
        data: { actions: [{
            action: 'c2pa.edited',
            digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/algorithmicallyEnhanced',
        }] },
    }],
});
check('signed AI enhancement stays an enhancement hint',
    enhancedEdit.inferred_hints[0]?.code === 'algorithmicallyEnhanced'
    && enhancedEdit.inferred_hints[0]?.basis === 'signed_action');

const captureEdit = classifyDigitalSource({
    assertions: [{
        label: 'c2pa.actions.v2',
        data: { actions: [{
            action: 'c2pa.edited',
            digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture',
        }] },
    }],
});
check('non-AI edit source types produce no inferred hint', captureEdit.inferred_hints.length === 0);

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


// — review rows: ingredient relationship + camera-raw precision (CR #26) —
const inputToDeclared = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/jpeg', title: 'ai-layer.png', relationship: 'inputTo', digitalSourceType: 'trainedAlgorithmicMedia' }],
});
check('inputTo declared type never headlines', inputToDeclared.digital_source_type.basis === 'none');
const parentDeclared = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/jpeg', title: 'original.jpg', relationship: 'parentOf', digitalSourceType: 'digitalCapture' }],
});
check('parentOf declared type still headlines', parentDeclared.digital_source_type.code === 'digitalCapture' && parentDeclared.digital_source_type.basis === 'ingredient');
const componentDeclared = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'image/jpeg', title: 'piece.jpg', relationship: 'componentOf', digitalSourceType: 'digitalCapture' }],
});
check('componentOf declared type never headlines', componentDeclared.digital_source_type.basis === 'none');
const rawVideo = classifyDigitalSource({
    assertions: [],
    ingredients: [{ format: 'video/x-raw', title: 'clip.mov', relationship: 'parentOf' }],
});
check('raw video is not a camera-raw verdict', rawVideo.digital_source_type.code !== 'digitalCapture' && rawVideo.digital_source_type.basis === 'none');
// — review rows: AVIF detection (CR #26) —
const avifMagic = new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]);
check('avif ftyp brand detected', detectFormat(avifMagic, '', 'x.bin') === 'AVIF');
const avisBrand = new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x73]);
check('avis sequences brand detected', detectFormat(avisBrand, '', 'x.bin') === 'AVIF');
const heicBrand = new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);
let heicThrew = false;
try { detectFormat(heicBrand, '', 'x.bin'); } catch (e) { heicThrew = e.code === 'unsupported_format'; }
check('heic is not avif and stays unsupported', heicThrew);
check('avif content-type accepted', detectFormat(new Uint8Array([1, 2, 3]), 'image/avif', 'x.bin') === 'AVIF');
check('avif path accepted', detectFormat(new Uint8Array([1, 2, 3]), '', 'photo.avif') === 'AVIF');
const avifCompatible = new Uint8Array([
    0, 0, 0, 32, 102, 116, 121, 112, 109, 105, 102, 49,
    0, 0, 0, 0, 109, 105, 102, 49, 97, 118, 105, 102,
]);
check('avif compatible brand detected', detectFormat(avifCompatible, 'application/octet-stream', 'x.bin') === 'AVIF');

const nullFlatDst = classifyDigitalSource({
    assertions: [
        { label: 'stds.iptc.photo-metadata', data: { digitalSourceType: null, 'Iptc4xmpExt:DigitalSourceType': 'digitalCapture' } },
    ],
});
check('unusable flat source type does not hide a namespaced declaration', nullFlatDst.digital_source_type.code === 'digitalCapture' && nullFlatDst.digital_source_type.basis === 'signed_metadata');

// — resolved-action classification: template-provided source types count —
// In a projected input the resolved actions array is authoritative: the
// template is part of the signed declaration, and a raw read of the
// assertion would never see the source type it supplies.
{
    const templated = classifyDigitalSource({
        assertions: [{
            label: 'c2pa.actions.v2',
            data: {
                templates: [{
                    action: 'c2pa.created',
                    digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
                }],
                actions: [{ action: 'c2pa.created', when: '2025-01-01T00:00:00Z' }],
            },
        }],
        // the resolved projection — extraction merged the template in
        actions: [{
            action: 'c2pa.created',
            when: '2025-01-01T00:00:00Z',
            digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
        }],
        ingredients: [],
    });
    check('projected resolved actions carry template source types to the headline',
        templated.digital_source_type.code === 'trainedAlgorithmicMedia');
}
{
    // the negative control: an unprojected input (no resolved actions key)
    // falls back to the raw assertion actions — which lack the template dst
    const rawOnly = classifyDigitalSource({
        assertions: [{
            label: 'c2pa.actions.v2',
            data: {
                templates: [{
                    action: 'c2pa.created',
                    digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
                }],
                actions: [{ action: 'c2pa.created', when: '2025-01-01T00:00:00Z' }],
            },
        }],
        ingredients: [],
    });
    check('unprojected inputs keep raw-assertion selection',
        rawOnly.digital_source_type.code !== 'trainedAlgorithmicMedia');
}
{
    // v2 precedence in raw selection is preserved: v2 supersedes v1 when both exist
    const both = classifyDigitalSource({
        assertions: [
            {
                label: 'c2pa.actions',
                data: { actions: [{ action: 'c2pa.created', digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture' }] },
            },
            {
                label: 'c2pa.actions.v2',
                data: { actions: [{ action: 'c2pa.created', digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia' }] },
            },
        ],
        ingredients: [],
    });
    check('raw selection keeps v2 precedence', both.digital_source_type.code === 'trainedAlgorithmicMedia');
}

const dscfXmpLineage = await extractXmpLineage(new Uint8Array(await readFile(new URL('../fixtures/DSCF9243.jpg', import.meta.url))));
check('real Lightroom XMP exposes camera-native raw conversion lineage',
    dscfXmpLineage?.preserved_file_name === 'DSCF9243.RAF'
    && (dscfXmpLineage.history || []).some((event) => event.parameters === 'from image/x-fuji-raw to image/dng'));

function jpegWithXmp(xml) {
    const encoder = new TextEncoder();
    const header = Array.from(encoder.encode('http://ns.adobe.com/xap/1.0/\0'));
    const payloadBytes = Array.from(encoder.encode(xml));
    const payload = [...header, ...payloadBytes];
    const length = payload.length + 2;
    return new Uint8Array([
        0xff, 0xd8, 0xff, 0xe1, (length >> 8) & 0xff, length & 0xff,
        ...payload,
        0xff, 0xd9,
    ]);
}

const elementFormLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
      xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/">
      <xmpMM:PreservedFileName>DSCF0001.RAF</xmpMM:PreservedFileName>
      <crs:RawFileName>backup.dng</crs:RawFileName>
      <xmpMM:History><rdf:Seq><rdf:li>
        <stEvt:action>converted</stEvt:action>
        <stEvt:parameters>from image/jpeg to image/dng</stEvt:parameters>
      </rdf:li></rdf:Seq></xmpMM:History>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('xmp element text forms are read',
    elementFormLineage?.preserved_file_name === 'DSCF0001.RAF'
    && elementFormLineage?.raw_file_name === 'backup.dng'
    && elementFormLineage?.history?.[0]?.action === 'converted'
    && elementFormLineage?.history?.[0]?.parameters === 'from image/jpeg to image/dng');

const alternatePrefixLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:mm="http://ns.adobe.com/xap/1.0/mm/"
      xmlns:evt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
      mm:PreservedFileName="DSCF0001.RAF">
      <mm:History><rdf:Seq><rdf:li evt:action="converted" evt:parameters="from image/x-fuji-raw to image/dng"/></rdf:Seq></mm:History>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('xmp namespace uri not prefix controls acceptance',
    alternatePrefixLineage?.preserved_file_name === 'DSCF0001.RAF'
    && alternatePrefixLineage?.history?.length === 1);

const wrongNamespaceLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://evil.example/mm/"
      xmlns:stEvt="http://evil.example/resource-event#"
      xmpMM:PreservedFileName="EVIL.RAF">
      <xmpMM:History><rdf:Seq><rdf:li stEvt:action="converted" stEvt:parameters="from image/x-fuji-raw to image/dng"/></rdf:Seq></xmpMM:History>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('wrong xmp namespaces are rejected', wrongNamespaceLineage === null);

const wrongEventNamespaceLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmlns:stEvt="http://evil.example/resource-event#"
      xmpMM:PreservedFileName="DSCF0001.RAF">
      <xmpMM:History><rdf:Seq><rdf:li stEvt:action="converted" stEvt:parameters="from image/x-fuji-raw to image/dng"/></rdf:Seq></xmpMM:History>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('wrong resource-event namespace is rejected inside history',
    wrongEventNamespaceLineage?.preserved_file_name === 'DSCF0001.RAF'
    && wrongEventNamespaceLineage?.history?.length === 0);

const unrelatedListLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#">
      <rdf:Seq><rdf:li stEvt:action="converted" stEvt:parameters="from image/jpeg to image/dng"/></rdf:Seq>
      <xmpMM:PreservedFileName>DSCF0001.RAF</xmpMM:PreservedFileName>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('resource events outside xmpMM History are ignored',
    unrelatedListLineage?.preserved_file_name === 'DSCF0001.RAF'
    && unrelatedListLineage?.history?.length === 0);

const malformedLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmpMM:PreservedFileName="DSCF0001.RAF">
  </rdf:RDF>
</x:xmpmeta>`));
check('malformed xmp yields no partial lineage', malformedLineage === null);

const nestedHistoryLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#">
      <xmpMM:History><rdf:Seq>
        <rdf:li><xmpMM:History><rdf:Seq><rdf:li stEvt:action="converted" stEvt:parameters="from image/x-fuji-raw to image/dng"/></rdf:Seq></xmpMM:History></rdf:li>
        <rdf:li stEvt:action="converted" stEvt:parameters="from image/jpeg to image/dng"/>
      </rdf:Seq></xmpMM:History>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('nested history does not clear the outer history scope',
    nestedHistoryLineage?.history?.length === 1
    && nestedHistoryLineage?.history?.[0]?.parameters === 'from image/jpeg to image/dng');

const descriptionAttributeLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#">
      <xmpMM:History><rdf:Seq><rdf:li><rdf:Description stEvt:action="converted" stEvt:parameters="from image/jpeg to image/dng"/></rdf:li></rdf:Seq></xmpMM:History>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('resource-event attributes on a direct rdf description are read',
    descriptionAttributeLineage?.history?.length === 1
    && descriptionAttributeLineage?.history?.[0]?.action === 'converted'
    && descriptionAttributeLineage?.history?.[0]?.parameters === 'from image/jpeg to image/dng');

const deepEventAttributeLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
      xmlns:ext="http://example.com/deep">
      <xmpMM:History><rdf:Seq><rdf:li><rdf:Description><ext:Nested stEvt:action="converted" stEvt:parameters="from image/jpeg to image/dng"/></rdf:Description></rdf:li></rdf:Seq></xmpMM:History>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('resource-event attributes on deeper descendants are ignored',
    deepEventAttributeLineage === null);

const namespaceEquivalentWrapperLineage = await extractXmpLineage(jpegWithXmp(`<meta:xmpmeta xmlns:meta="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmpMM:PreservedFileName="DSCF0001.RAF"/>
  </rdf:RDF>
</meta:xmpmeta>`));
check('xmp wrapper prefix is namespace-equivalent',
    namespaceEquivalentWrapperLineage?.preserved_file_name === 'DSCF0001.RAF');

const wrongWrapperNamespaceLineage = await extractXmpLineage(jpegWithXmp(`<meta:xmpmeta xmlns:meta="http://evil.example/meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmpMM:PreservedFileName="EVIL.RAF"/>
  </rdf:RDF>
</meta:xmpmeta>`));
check('wrong xmp wrapper namespace is rejected', wrongWrapperNamespaceLineage === null);

const nestedResourceElementLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
      xmlns:ext="http://example.com/deep">
      <xmpMM:History><rdf:Seq><rdf:li><ext:Nested rdf:parseType="Resource">
        <stEvt:action>converted</stEvt:action>
        <stEvt:parameters>from image/x-fuji-raw to image/dng</stEvt:parameters>
      </ext:Nested></rdf:li></rdf:Seq></xmpMM:History>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('resource-event elements in deeper resources are ignored',
    nestedResourceElementLineage === null);

const descriptionElementLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#">
      <xmpMM:History><rdf:Seq><rdf:li><rdf:Description>
        <stEvt:action>converted</stEvt:action>
        <stEvt:parameters>from image/jpeg to image/dng</stEvt:parameters>
      </rdf:Description></rdf:li></rdf:Seq></xmpMM:History>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('resource-event elements on a direct rdf description are read',
    descriptionElementLineage?.history?.length === 1
    && descriptionElementLineage?.history?.[0]?.parameters === 'from image/jpeg to image/dng');

const expandedDuplicateAttributeLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:mm="http://ns.adobe.com/xap/1.0/mm/"
      xmlns:alias="http://ns.adobe.com/xap/1.0/mm/"
      mm:PreservedFileName="DSCF0001.RAF"
      alias:PreservedFileName="EVIL.RAF"/>
  </rdf:RDF>
</x:xmpmeta>`));
check('duplicate expanded attributes reject the packet', expandedDuplicateAttributeLineage === null);

const duplicateAttributeLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmpMM:PreservedFileName="DSCF0001.RAF"
      xmpMM:PreservedFileName="EVIL.RAF"/>
  </rdf:RDF>
</x:xmpmeta>`));
check('duplicate attributes reject the packet', duplicateAttributeLineage === null);

const xmlEntityLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/">
      <xmpMM:PreservedFileName>A&amp;B.RAF</xmpMM:PreservedFileName>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('predefined xml entities remain valid',
    xmlEntityLineage?.preserved_file_name === 'A&B.RAF');

const nonXmlEntityLineage = await extractXmpLineage(jpegWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/">
      <xmpMM:PreservedFileName>A&nbsp;B.RAF</xmpMM:PreservedFileName>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('non-xml entities reject the packet', nonXmlEntityLineage === null);

function pngChunk(type, payload) {
    const typeBytes = Array.from(type).map((char) => char.charCodeAt(0));
    const length = payload.length;
    return [
        (length >>> 24) & 0xff, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff,
        ...typeBytes,
        ...payload,
        0, 0, 0, 0,
    ];
}

function pngWithXmp(xml) {
    const encoder = new TextEncoder();
    const itxt = Array.from(encoder.encode(`XML:com.adobe.xmp\0\0\0\0\0${xml}`));
    const ihdr = [
        0, 0, 0, 1, 0, 0, 0, 1,
        8, 2, 0, 0, 0,
    ];
    return new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        ...pngChunk('IHDR', ihdr),
        ...pngChunk('iTXt', itxt),
        ...pngChunk('IEND', []),
    ]);
}

const pngLineage = await extractXmpLineage(pngWithXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
      xmpMM:PreservedFileName="DSCF0001.RAF">
      <xmpMM:History><rdf:Seq><rdf:li stEvt:action="converted" stEvt:parameters="from image/x-fuji-raw to image/dng"/></rdf:Seq></xmpMM:History>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`));
check('png itxt xmp payload is parsed without its header',
    pngLineage?.preserved_file_name === 'DSCF0001.RAF'
    && pngLineage?.history?.length === 1);

if (failed) {
    console.error(`${failed} failed`);
    process.exit(1);
}
console.log('dst regression passed');
