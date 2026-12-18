#!/usr/bin/env bun
// Regression cases for c2pa.ai-disclosure answers and linked-resource-integrity
// extraction. Synthetic stores exercise branches the signed fixtures cannot.

import { extractAiDisclosure, extractLinkedResources, extractManifestData } from '../packages/core/src/c2pa.js';

let failed = 0;
function check(name, cond) {
    if (cond) console.log(`ok  ${name}`);
    else { failed += 1; console.error(`FAIL ${name}`); }
}

function makeStore(manifest) {
    return {
        active_manifest: 'm',
        validation_state: 'Valid',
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
    && JSON.stringify(Object.keys(modern.disclosures[0])) === JSON.stringify(['label', 'scope', 'model_type', 'model_name', 'model_identifier', 'human_oversight_level', 'scientific_domain', 'applies_to'])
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


// — review rows: unrecognized vendor source types cannot ground a negative —
{
    const store = makeStore({});
    const vendor = extractAiDisclosure(store, data({
        digital_source_type: { code: 'vendorOrigin', label: 'vendorOrigin', basis: 'signed_action' },
    }));
    check('unrecognized vendor type → not_declared', vendor.questions.original_generated.answer === 'not_declared');
    check('vendor type preserved for inspection', vendor.questions.original_generated.code === 'vendorOrigin');
    const recognized = extractAiDisclosure(store, data({
        digital_source_type: { code: 'digitalCapture', label: 'Digital Camera', basis: 'signed_action' },
    }));
    check('recognized digitalCapture → no', recognized.questions.original_generated.answer === 'no');
}

// — review rows: conflicting completeness merges order-independently —
{
    const mk = (first, second) => ({
        active_manifest: 'm',
        manifests: {
            m: {
                title: 'm.jpg',
                ingredients: [],
                assertions: [
                    { label: 'c2pa.actions.v2', data: { allActionsIncluded: first, actions: [] } },
                    { label: 'c2pa.actions.v2__1', data: { allActionsIncluded: second, actions: [] } },
                ],
            },
        },
    });
    const tf = extractManifestData(mk(true, false));
    const ft = extractManifestData(mk(false, true));
    check('false dominates regardless of order', tf.actions_completeness.all_actions_included === false && ft.actions_completeness.all_actions_included === false);
    const tt = extractManifestData(mk(true, true));
    check('all-true stays complete', tt.actions_completeness.all_actions_included === true);
    const undeclaredThenTrue = extractManifestData(mk(undefined, true));
    check('explicit true beats an undeclared instance', undeclaredThenTrue.actions_completeness.all_actions_included === true);
}
// Producer-emitted agents: the qualifying action's own softwareAgent is the
// only honest source — a name-join against provenance rows cannot separate
// a generative c2pa.edited from an ordinary same-named edit.
const agentedEdit = extractAiDisclosure(makeStore({}), data({
    actions: [
        { action: 'c2pa.edited', softwareAgent: 'Generative Fill', digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia' },
        { action: 'c2pa.edited', softwareAgent: 'Ordinary Editor', parameters: {} },
    ],
}));
check('agents come only from qualifying actions',
    JSON.stringify(agentedEdit.questions.subsequent_ai_edits.agents) === JSON.stringify(['Generative Fill']));
const objectAgent = extractAiDisclosure(makeStore({}), data({
    actions: [
        { action: 'c2pa.edited', softwareAgent: { name: 'Firefly' }, digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia' },
    ],
}));
check('object-shaped softwareAgent yields its name',
    JSON.stringify(objectAgent.questions.subsequent_ai_edits.agents) === JSON.stringify(['Firefly']));
const noAgent = extractAiDisclosure(makeStore({}), data({
    actions: [
        { action: 'c2pa.edited', digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia' },
    ],
}));
check('missing softwareAgent yields an empty agent list, not a fabrication',
    JSON.stringify(noAgent.questions.subsequent_ai_edits.agents) === JSON.stringify([]));

// v2 templates are part of the signed action declaration. They must be
// resolved before classification and before the agent answer: the template
// can carry both the generative source type and the agent index.
const templated = extractManifestData(makeStore({
    assertions: [{
        label: 'c2pa.actions.v2',
        data: {
            allActionsIncluded: true,
            softwareAgents: [{ name: 'Firefly', version: '1.0' }],
            templates: [{
                action: 'c2pa.edited',
                digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia',
                softwareAgentIndex: 0,
                parameters: { templateOnly: 'kept', shared: 'template' },
            }],
            actions: [{ action: 'c2pa.edited', when: '2025-01-01T00:00:00Z', parameters: { shared: 'action' } }],
        },
    }],
}));
check('action template digitalSourceType answers yes despite complete history',
    templated.ai_disclosure.questions.subsequent_ai_edits.answer === 'yes');
check('softwareAgentIndex resolves against the enclosing assertion agents',
    JSON.stringify(templated.ai_disclosure.questions.subsequent_ai_edits.agents) === JSON.stringify(['Firefly']));
check('template parameters merge with action parameters taking precedence',
    templated.actions[0].parameters.templateOnly === 'kept' && templated.actions[0].parameters.shared === 'action');

const directIndex = extractManifestData(makeStore({
    assertions: [{
        label: 'c2pa.actions.v2',
        data: {
            softwareAgents: [{ name: 'Direct Editor' }],
            actions: [{
                action: 'c2pa.edited',
                softwareAgentIndex: 0,
                digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
            }],
        },
    }],
}));
check('direct action softwareAgentIndex resolves to an inline agent',
    directIndex.actions[0].softwareAgent && directIndex.actions[0].softwareAgent.name === 'Direct Editor');

// — softwareAgent precedence ladder: own-inline > own-index > inherited-inline > inherited-index —
{
    // the review case: the template carries an inline agent, the action its
    // own index — the action is the more specific declaration and must win
    const out = extractManifestData(makeStore({
        assertions: [{
            label: 'c2pa.actions.v2',
            data: {
                softwareAgents: [{ name: 'Indexed Agent' }],
                templates: [{ action: 'c2pa.edited', softwareAgent: { name: 'Template Inline' } }],
                actions: [{ action: 'c2pa.edited', softwareAgentIndex: 0 }],
            },
        }],
    }));
    check('action own index outranks inherited inline agent',
        out.actions[0].softwareAgent && out.actions[0].softwareAgent.name === 'Indexed Agent',
        JSON.stringify(out.actions[0].softwareAgent));
}
{
    // action providing both its own inline agent and an index: inline wins
    const out = extractManifestData(makeStore({
        assertions: [{
            label: 'c2pa.actions.v2',
            data: {
                softwareAgents: [{ name: 'Indexed Agent' }],
                actions: [{ action: 'c2pa.edited', softwareAgent: { name: 'Own Inline' }, softwareAgentIndex: 0 }],
            },
        }],
    }));
    check('action own inline agent outranks its own index',
        out.actions[0].softwareAgent && out.actions[0].softwareAgent.name === 'Own Inline');
}
{
    // inherited index still resolves when the action declares nothing
    const out = extractManifestData(makeStore({
        assertions: [{
            label: 'c2pa.actions.v2',
            data: {
                softwareAgents: [{ name: 'Inherited Indexed' }],
                templates: [{ action: 'c2pa.edited', softwareAgentIndex: 0 }],
                actions: [{ action: 'c2pa.edited' }],
            },
        }],
    }));
    check('inherited index resolves when the action declares no agent',
        out.actions[0].softwareAgent && out.actions[0].softwareAgent.name === 'Inherited Indexed');
}
{
    // inherited inline is the fallback when the action has neither form
    const out = extractManifestData(makeStore({
        assertions: [{
            label: 'c2pa.actions.v2',
            data: {
                softwareAgents: [{ name: 'Indexed Agent' }],
                templates: [{ action: 'c2pa.edited', softwareAgent: { name: 'Inherited Inline' }, softwareAgentIndex: 0 }],
                actions: [{ action: 'c2pa.edited' }],
            },
        }],
    }));
    check('inherited inline outranks inherited index',
        out.actions[0].softwareAgent && out.actions[0].softwareAgent.name === 'Inherited Inline');
}

const snakeIngredient = extractManifestData(makeStore({
    ingredients: [{ title: 'ai-layer.png', digital_source_type: 'trainedAlgorithmicMedia' }],
}));
check('reader-shaped snake_case ingredient source type reaches the classifier',
    snakeIngredient.ingredients[0].digitalSourceType === 'trainedAlgorithmicMedia'
        && snakeIngredient.ai_disclosure.questions.ai_ingredients.answer === 'yes');

// Ingredient-scoped disclosure (c2pa.ai-disclosure.ingredient, C2PA 2.5):
// recognized for ingredient owners, produces a scoped row, and does not
// count as asset-level publisher disclosure.
const ingredientScoped = extractAiDisclosure(makeStore({
    assertions: [{ label: 'c2pa.ai-disclosure.ingredient__1', data: disclosure }],
    ingredients: [{ title: 'ai-layer.png', format: 'image/png', relationship: 'inputTo', relatedAssertions: [{ url: 'self#jumbf=c2pa.assertions/c2pa.ai-disclosure.ingredient__1' }] }],
}), data());
check('ingredient-scoped disclosure yields an ingredient AI answer', ingredientScoped.questions.ai_ingredients.answer === 'yes');
check('ingredient-scoped row carries its scope', ingredientScoped.disclosures.length === 1 && ingredientScoped.disclosures[0].scope === 'ingredient');
check('ingredient-scoped disclosure is not publisher disclosure', ingredientScoped.questions.publisher_disclosure.answer === 'not_declared'
    && ingredientScoped.questions.publisher_disclosure.count === 0);
check('ingredient-scoped applies_to resolves the referencing ingredient', ingredientScoped.disclosures[0].applies_to.length === 1
    && ingredientScoped.disclosures[0].applies_to[0].kind === 'ingredient');

// asset-level rows keep the asset scope marker; mixed scopes count correctly.
const mixed = extractAiDisclosure(makeStore({
    assertions: [
        { label: 'c2pa.ai-disclosure', data: disclosure },
        { label: 'c2pa.ai-disclosure.ingredient', data: disclosure },
    ],
    ingredients: [],
}), data());
check('asset-level row carries asset scope', mixed.disclosures[0].scope === 'asset');
check('publisher count ignores ingredient-scoped rows', mixed.questions.publisher_disclosure.count === 1);

// The established answer is the engine's whole-store verdict, not a root-row
// reconstruction: a valid root signature cannot launder an ingredient failure.
const invalidStore = makeStore({});
invalidStore.validation_state = 'Invalid';
const invalidEstablished = extractAiDisclosure(invalidStore, data());
check('engine-invalid store answers invalid even when the root signature validates',
    invalidEstablished.questions.established.answer === 'invalid');
const trustedStore = makeStore({});
trustedStore.validation_state = 'Trusted';
const trustedEstablished = extractAiDisclosure(trustedStore, data());
check('engine-trusted store answers valid_trusted',
    trustedEstablished.questions.established.answer === 'valid_trusted');

if (failed) {
    console.error(`${failed} failed`);
    process.exit(1);
}
console.log('ai disclosure regression passed');
