#!/usr/bin/env bun
// Regression cases for c2pa.ai-disclosure answers and linked-resource-integrity
// extraction. Synthetic stores exercise branches the signed fixtures cannot.

import { extractAiDisclosure, extractLinkedResources } from '../packages/core/src/c2pa.js';

let failed = 0;
function check(name, cond) {
    if (cond) console.log(`ok  ${name}`);
    else { failed += 1; console.error(`FAIL ${name}`); }
}

function makeStore(manifest) {
    return {
        active_manifest: 'm',
        validation_results: {
            activeManifest: {
                success: [{ code: 'claimSignature.validated' }],
                failure: [{ code: 'signingCredential.untrusted' }],
            },
        },
        manifests: { m: { title: 'm.jpg', ingredients: [], assertions: [], ...manifest } },
    };
}

function data(overrides = {}) {
    return {
        digital_source_type: { code: null, label: 'Not declared', basis: 'none' },
        actions_completeness: { all_actions_included: null, statement: 'unknown' },
        actions: [],
        ...overrides,
    };
}

const disclosure = {
    modelType: 'c2pa.types.model',
    modelName: 'Test Diffusion 1',
    modelIdentifier: 'pkg:generic/test-diffusion@1',
    contentProfile: { humanOversightLevel: 'human_validated' },
    scientificDomain: ['cs.CV'],
};
const ref = { url: 'self#jumbf=c2pa.assertions/c2pa.ai-disclosure', hash: [1], alg: 'sha256' };
const modernStore = makeStore({
    assertions: [
        { label: 'c2pa.actions.v2', data: { allActionsIncluded: false, actions: [] } },
        { label: 'c2pa.ai-disclosure', data: disclosure },
    ],
});
const modern = extractAiDisclosure(modernStore, data({
    digital_source_type: { code: 'trainedAlgorithmicMedia', label: 'Generative AI', basis: 'signed_action' },
    actions_completeness: { all_actions_included: false, statement: 'omitted' },
    actions: [
        { action: 'c2pa.created', parameters: { relatedAssertions: [ref] }, digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia' },
        { action: 'c2pa.reviewed', parameters: {} },
    ],
}));
check('modern disclosure fields and action link', modern.disclosures.length === 1
    && modern.disclosures[0].model_name === 'Test Diffusion 1'
    && modern.disclosures[0].human_oversight_level === 'human_validated'
    && modern.disclosures[0].scientific_domain[0] === 'cs.CV'
    && modern.disclosures[0].applies_to.length === 1
    && modern.disclosures[0].applies_to[0].kind === 'action'
    && modern.disclosures[0].applies_to[0].action === 'c2pa.created'
    && modern.disclosures[0].applies_to[0].index === 0);
check('modern question answers', modern.questions.original_generated.answer === 'yes'
    && modern.questions.subsequent_ai_edits.answer === 'not_declared'
    && modern.questions.publisher_disclosure.answer === 'yes'
    && modern.questions.publisher_disclosure.count === 1
    && modern.questions.established.answer === 'valid_untrusted');
check('ai disclosure key order is stable', JSON.stringify(Object.keys(modern)) === JSON.stringify(['disclosures', 'questions'])
    && JSON.stringify(Object.keys(modern.disclosures[0])) === JSON.stringify(['label', 'model_type', 'model_name', 'model_identifier', 'human_oversight_level', 'scientific_domain', 'applies_to'])
    && JSON.stringify(Object.keys(modern.questions)) === JSON.stringify(['original_generated', 'subsequent_ai_edits', 'ai_ingredients', 'publisher_disclosure', 'established'])
    && JSON.stringify(Object.keys(modern.questions.original_generated)) === JSON.stringify(['answer', 'basis', 'code']));

const noEditsComplete = extractAiDisclosure(makeStore({}), data({
    actions_completeness: { all_actions_included: true, statement: 'complete' },
    actions: [{ action: 'c2pa.color_adjustments', parameters: {} }],
}));
check('complete history with no AI evidence answers no', noEditsComplete.questions.subsequent_ai_edits.answer === 'no');
const noEditsIncomplete = extractAiDisclosure(makeStore({}), data({
    actions_completeness: { all_actions_included: false, statement: 'omitted' },
    actions: [{ action: 'c2pa.color_adjustments', parameters: {} }],
}));
check('incomplete history with no AI evidence is not_declared', noEditsIncomplete.questions.subsequent_ai_edits.answer === 'not_declared');

const aiEdit = extractAiDisclosure(makeStore({}), data({
    actions: [
        { action: 'c2pa.opened', parameters: {} },
        { action: 'c2pa.edited', parameters: {}, digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia' },
    ],
}));
check('AI digitalSourceType on later edit answers yes', aiEdit.questions.subsequent_ai_edits.answer === 'yes'
    && JSON.stringify(aiEdit.questions.subsequent_ai_edits.actions) === JSON.stringify(['c2pa.edited']));

const aiLinkedEdit = extractAiDisclosure(makeStore({ assertions: [{ label: 'c2pa.ai-disclosure', data: disclosure }] }), data({
    actions: [{ action: 'c2pa.edited', parameters: { relatedAssertions: [ref] } }],
}));
check('related assertion on later edit answers yes', aiLinkedEdit.questions.subsequent_ai_edits.answer === 'yes'
    && aiLinkedEdit.questions.subsequent_ai_edits.actions[0] === 'c2pa.edited');

const ingredientStore = makeStore({
    assertions: [{ label: 'c2pa.ai-disclosure', data: disclosure }],
    ingredients: [{ title: 'ai-layer.png', format: 'image/png', relationship: 'componentOf', relatedAssertions: [ref] }],
});
const ingredientLinked = extractAiDisclosure(ingredientStore, data());
check('ingredient-linked disclosure applies to ingredient', ingredientLinked.disclosures[0].applies_to.length === 1
    && ingredientLinked.disclosures[0].applies_to[0].kind === 'ingredient'
    && ingredientLinked.disclosures[0].applies_to[0].title === 'ai-layer.png'
    && ingredientLinked.disclosures[0].applies_to[0].index === 0);
check('AI ingredient answer uses ingredient title', ingredientLinked.questions.ai_ingredients.answer === 'yes'
    && JSON.stringify(ingredientLinked.questions.ai_ingredients.ingredients) === JSON.stringify(['ai-layer.png']));

const aiIngredientDst = extractAiDisclosure(makeStore({
    ingredients: [{ title: 'composite.png', digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/compositeSynthetic' }],
}), data());
check('AI ingredient source type answers yes', aiIngredientDst.questions.ai_ingredients.answer === 'yes');

const unreferenced = extractAiDisclosure(makeStore({ assertions: [{ label: 'c2pa.ai-disclosure', data: disclosure }] }), data());
check('unreferenced disclosure has empty applies_to', unreferenced.disclosures[0].applies_to.length === 0);

for (const [code, answer] of [
    ['compositeWithTrainedAlgorithmicMedia', 'partial'],
    ['compositeSynthetic', 'partial'],
    ['algorithmicMedia', 'no'],
    ['digitalCapture', 'no'],
]) {
    const out = extractAiDisclosure(makeStore({}), data({
        digital_source_type: { code, label: code, basis: 'signed_action' },
    }));
    check(`${code} original answer is ${answer}`, out.questions.original_generated.answer === answer
        && out.questions.original_generated.code === code
        && out.questions.original_generated.basis === 'signed_action');
}

const instancedStore = makeStore({
    assertions: [{ label: 'c2pa.ai-disclosure', instance: 1, data: disclosure }],
});
const instancedRef = { url: 'self#jumbf=c2pa.assertions/c2pa.ai-disclosure__1', hash: [1] };
const instanced = extractAiDisclosure(instancedStore, data({
    actions: [{ action: 'c2pa.edited', parameters: { relatedAssertions: [instancedRef] } }],
}));
check('instance suffix is preserved and matched', instanced.disclosures[0].label === 'c2pa.ai-disclosure__1'
    && instanced.disclosures[0].applies_to.length === 1);

const linkedStore = makeStore({
    assertions: [{
        label: 'c2pa.linked-resource-integrity',
        data: {
            allURIsIncluded: false,
            resources: {
                externalResources: [{ url: 'https://example.com/a.bin', alg: 'sha256', hash: [1], 'dc:format': 'application/octet-stream' }],
                relativeResources: [{ uri: 'file:///part.tif', hash: [2], 'dc:format': 'image/tiff' }],
                alg: 'sha512',
            },
        },
    }],
});
const linked = extractLinkedResources(linkedStore);
check('linked resources rows and inherited alg', linked
    && linked.all_uris_included === false
    && linked.check === 'not_performed'
    && linked.resources.length === 2
    && linked.resources[0].kind === 'external'
    && linked.resources[0].url === 'https://example.com/a.bin'
    && linked.resources[0].alg === 'sha256'
    && linked.resources[0].format === 'application/octet-stream'
    && linked.resources[1].kind === 'relative'
    && linked.resources[1].url === 'file:///part.tif'
    && linked.resources[1].alg === 'sha512');
check('linked resources key order is stable', JSON.stringify(Object.keys(linked)) === JSON.stringify(['all_uris_included', 'check', 'resources'])
    && JSON.stringify(Object.keys(linked.resources[0])) === JSON.stringify(['kind', 'url', 'alg', 'format']));
check('linked resources absent is null', extractLinkedResources(makeStore({})) === null);

if (failed) {
    console.error(`${failed} failed`);
    process.exit(1);
}
console.log('ai disclosure regression passed');
