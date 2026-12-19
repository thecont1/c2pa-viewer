// C2PA manifest extraction, thumbnails, provenance formatting.
// Ported from src/compute.js; the engine seam replaces the c2pa-web singleton.
//
// Engine contract (see analyze.js):
//   engine.init?.()                    -> Promise<void>  (rejects on init failure)
//   engine.read(bytes, mime, settings) -> Promise<null | {
//       store,                         // ManifestStore-shaped object
//       resourceToBytes(id) -> Promise<Uint8Array>,
//       dispose() -> void | Promise<void>,
//     }>
// `null` means "no manifest". Read-level problems may throw — analyzeBytes
// catches them and emits the empty result, matching the old behaviour where
// only SDK init failures propagated.

import { extractSocialLinks, authorSocialLinks } from './social.js';
import { classifyDigitalSource, DIGITAL_SOURCE_TYPE_LABELS } from './dst.js';
import { formatClaimGenerator, formatDatetimeFull } from './format.js';
import { readWithTrustProfiles, trustListsMeta, signerTrustLabel, trustPresentation, itlFreezeWarnings } from './trust.js';
import { conformingProduct, extractRevocation, extractBoundedTimes } from './conformance.js';
import { extractSoftBindings } from './soft-bindings.js';
import { baseAssertionLabel, displayAssertionLabel } from './assertion-labels.js';
import { extractXmpLineage } from './xmp-lineage.js';

export function bytesToBase64(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < u8.length; i += CHUNK) {
        binary += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
    }
    return btoa(binary);
}

export function activeManifest(store) {
    const label = store && store.active_manifest;
    const manifests = (store && store.manifests) || {};
    if (!label) return null;
    if (typeof manifests.get === 'function') {
        const m = manifests.get(label);
        return m === undefined ? null : m;
    }
    if (!(label in manifests)) return null;
    return manifests[label];
}

export function normalizeClaimGeneratorInfo(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name) continue;
        out.push({
            name: item.name,
            version: typeof item.version === 'string' ? item.version : null,
            operating_system: item.operating_system
                ?? item['schema.org.SoftwareApplication.operatingSystem']
                ?? null,
            spec_version: item.specVersion ?? item.spec_version ?? null,
        });
    }
    return out;
}

export function claimGeneratorDisplay(info) {
    const parts = [];
    for (const entry of info || []) {
        if (!entry || !entry.name) continue;
        parts.push(entry.version ? `${entry.name} ${entry.version}` : entry.name);
    }
    return parts.length ? parts.join(', ') : null;
}

function lookupManifest(manifests, label) {
    if (!label || !manifests) return null;
    if (typeof manifests.get === 'function') {
        const found = manifests.get(label);
        return found === undefined ? null : found;
    }
    if (!(label in manifests)) return null;
    return manifests[label];
}

function validationCode(value) {
    if (typeof value === 'string') return value;
    if (!value || typeof value.code !== 'string') return null;
    // c2pa-wasm 0.11.6 reports a CAWG identity credential failure as the
    // generic signer-trust code; c2pa-rs emits the CAWG-specific code. The
    // assertion URL is the only remaining discriminator in the legacy shape.
    if (
        value.code === 'signingCredential.untrusted'
        && typeof value.url === 'string'
        && /\/c2pa\.assertions\/cawg\.identity(?:__\d+)?$/.test(value.url)
    ) {
        return 'cawg.x509.credential.untrusted';
    }
    return value.code;
}

function validationCodeList(list) {
    return (Array.isArray(list) ? list : []).map(validationCode).filter(Boolean);
}

// The v2 ingredient record carries the same activeManifest buckets as the
// store. Legacy records carry a flat validation_status list; success-type
// suffixes are the only entries treated as successes there.
function chainCodeBuckets(source, legacyStatus) {
    const active = source && typeof source === 'object' ? source : null;
    let success = [];
    let failure = [];
    if (active) {
        success = validationCodeList(active.success);
        failure = validationCodeList(active.failure);
    } else if (Array.isArray(legacyStatus)) {
        for (const entry of legacyStatus) {
            const code = validationCode(entry);
            if (!code) continue;
            if (/\.(validated|trusted|match)$/.test(code)) success.push(code);
            else failure.push(code);
        }
    }
    return { success, failure };
}

function chainVerdict(buckets) {
    const success = buckets.success || [];
    const failure = buckets.failure || [];
    const failureCodes = [...failure];
    let signature = 'unknown';
    if (failure.some((code) => code !== 'signingCredential.untrusted' && !code.startsWith('cawg.'))) signature = 'invalid';
    else if (success.includes('claimSignature.validated')) signature = 'valid';
    // Failure dominates trust: recorded trusted plus current untrusted must
    // resolve to untrusted — the reverse ordering would launder a revoked or
    // re-keyed signer through the stale snapshot.
    let signerTrust = 'unknown';
    if (failure.includes('signingCredential.untrusted')) signerTrust = 'untrusted';
    else if (success.includes('signingCredential.trusted')) signerTrust = 'trusted';
    return { signature, signerTrust, failureCodes };
}


// ---------------------------------------------------------------------------
// Chain-hop reconciliation with current validation (ingredientDeltas)
// ---------------------------------------------------------------------------
// A hop's recorded validation_results are a snapshot embedded at sign time.
// The store-level validation_results.ingredientDeltas carry the CURRENT
// validation statuses attributed to each ingredient (the name is historical;
// they are current per-ingredient results, not diffs). A hop that read as
// valid at sign time can therefore be invalid now — recompression or
// tampering of the ingredient bytes before embedding surfaces here as a
// current failure. The chain must never present recorded success as current
// truth when a current failure exists for that hop.

// Parse self#jumbf=/c2pa/<manifest-label>/c2pa.assertions/<assertion-label>
// into its parts. Tolerates the slashless jumbf= prefix form as well.
function parseAssertionUri(uri) {
    if (typeof uri !== 'string') return null;
    const m = /\/c2pa\/([^/]+)\/c2pa\.assertions\/([^/\s?]+)\/?$/.exec(uri);
    if (!m) return null;
    return { manifestLabel: m[1], assertionLabel: m[2] };
}

// Every reference to a manifest through any ingredient in the store:
// child label -> [{ parentLabel, assertionLabel }]. The assertion labels come
// from the projected ingredients, which preserve the exact label of the
// ingredient assertion they were read from. Scanning the whole store once
// makes the chain rows independent of traversal order: a manifest reached
// through several references reports the current failures of every incoming
// reference, not just the one the walk happened to follow first.
// Manifest-store iteration that matches lookupManifest's dual backing: a
// Map-backed store enumerates with .entries(), a plain object store with
// Object.entries. Object.entries on a Map yields NOTHING — iterating it
// anyway would index zero references and silently drop every current
// failure attribution, the fail-open direction.
function manifestEntries(manifests) {
    if (!manifests) return [];
    if (typeof manifests.entries === 'function') return [...manifests.entries()];
    return Object.entries(manifests);
}

function incomingReferences(store) {
    const edges = new Map();
    const manifests = (store && store.manifests) || {};
    for (const [manifestLabel, manifest] of manifestEntries(manifests)) {
        const ingredients = (manifest && manifest.ingredients) || [];
        for (const ingredient of ingredients) {
            const hop = ingredient && ingredient.active_manifest;
            if (!hop) continue;
            if (!edges.has(hop)) edges.set(hop, []);
            edges.get(hop).push({ parentLabel: manifestLabel, assertionLabel: ingredient.label ?? null });
        }
    }
    return edges;
}

// Current validation failures that concern a hop, from the store-level
// ingredientDeltas. Two independent correlations, both conservative (they
// only ever add failures, never remove them):
//   1. assertion-identity match — the entry keyed by the exact parent
//      manifest label + ingredient assertion label of any reference to the
//      hop (array position would misassign failures whenever the projection
//      skips an absent ingredient assertion and compresses the array);
//   2. url scan — any failure status whose url targets inside the hop's own
//      manifest namespace, at any depth, regardless of which entry holds it.
function currentHopFailures(store, hopLabel, references) {
    const raw = store && store.validation_results && store.validation_results.ingredientDeltas;
    if (!Array.isArray(raw) || !raw.length) return [];
    const codes = new Set();
    const hopSegment = typeof hopLabel === 'string' && hopLabel ? `/c2pa/${hopLabel}/` : null;
    for (const delta of raw) {
        if (!delta || typeof delta !== 'object') continue;
        const failure = delta.validationDeltas && Array.isArray(delta.validationDeltas.failure)
            ? delta.validationDeltas.failure : [];
        let entryMatches = false;
        let ambiguousMatch = false;
        const parsed = parseAssertionUri(delta.ingredientAssertionURI);
        if (parsed) {
            entryMatches = (references || []).some((ref) =>
                ref.parentLabel === parsed.manifestLabel && ref.assertionLabel != null && ref.assertionLabel === parsed.assertionLabel);
            if (!entryMatches) {
                // Fail closed on attribution ambiguity. The entry validates an
                // ingredient assertion of the parent manifest; when NO reference
                // in that parent carries the entry's assertion label, the exact
                // edge is invisible to the projection — and a reference whose own
                // label is omitted can never be exonerated. The failures therefore
                // poison every hop reached from that parent through an unlabeled
                // reference: ambiguity never resolves in favor of validity, and a
                // recorded valid signature is never presented as current truth
                // when current validation says otherwise about a suspect edge.
                const parent = lookupManifest(store.manifests, parsed.manifestLabel);
                const parentClaimsEntryLabel = ((parent && parent.ingredients) || [])
                    .some((ing) => ing && ing.label != null && ing.label === parsed.assertionLabel);
                if (!parentClaimsEntryLabel) {
                    ambiguousMatch = (references || []).some((ref) =>
                        ref.parentLabel === parsed.manifestLabel && ref.assertionLabel == null);
                }
            }
        }
        for (const status of failure) {
            const code = validationCode(status);
            if (!code) continue;
            if (entryMatches || ambiguousMatch) { codes.add(code); continue; }
            const url = status && typeof status.url === 'string' ? status.url : null;
            if (url && hopSegment && url.includes(hopSegment)) codes.add(code);
        }
    }
    return [...codes];
}

// Active manifest, then each ingredient active_manifest, depth-first.
// A missing target is recorded once so a broken hop is visible.
export function manifestChain(store) {
    if (!store || !store.active_manifest) return [];
    const nodes = [];
    const seen = new Set();
    // Row deduplication and expansion depth are separate concerns: a node
    // first reached at the depth cap is rowed but never expanded, and a
    // later shallower path must still expand it — otherwise reachability
    // depends on ingestion order. Re-expansion is bounded: each node expands
    // only at strictly shallower depths than before, so at most 16 times.
    const expandedAt = new Map();
    const references = incomingReferences(store);
    function walk(label, depth, via, sourceIngredient) {
        if (!label || depth > 16) return;
        const firstVisit = !seen.has(label);
        if (!firstVisit) {
            const prev = expandedAt.get(label);
            if (prev === undefined || prev <= depth) return;
        } else {
            seen.add(label);
        }
        const manifest = lookupManifest(store.manifests, label);
        const rawIngredients = (manifest && manifest.ingredients) || [];
        const ingredients = rawIngredients.map((ing) => ({
            title: ing.title ?? null,
            format: ing.format ?? null,
            relationship: ing.relationship ?? null,
            active_manifest: ing.active_manifest ?? null,
        }));
        const sig = manifest ? (manifest.signature_info || {}) : {};
        let signer = null;
        let signature = 'unknown';
        let signerTrust = 'unknown';
        let failureCodes = [];
        if (manifest) {
            signer = {
                issuer: sig.issuer ?? null,
                common_name: sig.common_name ?? null,
                signed_at: sig.time ?? null,
            };
            const source = depth === 0
                ? store.validation_results && store.validation_results.activeManifest
                : sourceIngredient && sourceIngredient.validation_results && sourceIngredient.validation_results.activeManifest;
            const legacy = depth === 0 ? null : sourceIngredient && sourceIngredient.validation_status;
            const buckets = chainCodeBuckets(source, legacy);
            // Reconcile the recorded snapshot with current validation: any
            // current failure for this hop must prevent a valid or trusted
            // outcome. The stored success stands only when no current
            // failure exists for the hop.
            if (depth > 0) {
                const current = currentHopFailures(store, label, references.get(label) || []);
                for (const code of current) {
                    if (!buckets.failure.includes(code)) buckets.failure.push(code);
                }
            }
            const verdict = chainVerdict(buckets);
            signature = verdict.signature;
            signerTrust = verdict.signerTrust;
            failureCodes = verdict.failureCodes;
        }
        if (firstVisit) {
            nodes.push({
                label,
                depth,
                via,
                title: manifest ? (manifest.title ?? null) : null,
                claim_generator: manifest ? (manifest.claim_generator ?? null) : null,
                signer,
                signature,
                signer_trust: signerTrust,
                failure_codes: failureCodes,
                missing: !manifest,
                ingredients,
            });
        }
        expandedAt.set(label, depth);
        rawIngredients.forEach((ing) => {
            if (ing && ing.active_manifest) walk(ing.active_manifest, depth + 1, ing.relationship ?? null, ing);
        });
    }

    walk(store.active_manifest, 0, null, null);
    return nodes;
}

// ---------------------------------------------------------------------------
// AI disclosure + linked resource integrity
// ---------------------------------------------------------------------------

const AI_SOURCE_TYPE_CODES = new Set([
    'trainedAlgorithmicMedia',
    'compositeWithTrainedAlgorithmicMedia',
    'compositeSynthetic',
]);



function assertionLabelFromUrl(url) {
    if (typeof url !== 'string') return null;
    const clean = url;
    const marker = 'c2pa.assertions/';
    const at = clean.lastIndexOf(marker);
    const label = at >= 0 ? clean.slice(at + marker.length) : clean;
    return label ? label.replace(/\/+$/, '') : null;
}

function relatedAssertionRefs(owner, nestedParameters) {
    const source = nestedParameters ? owner && owner.parameters : owner;
    const refs = source && Array.isArray(source.relatedAssertions) ? source.relatedAssertions : [];
    return refs.map((ref) => assertionLabelFromUrl(ref && ref.url)).filter(Boolean);
}

function sourceTypeCode(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    return trimmed.split('/').pop().trim() || null;
}

function hasAiSourceType(value) {
    const code = sourceTypeCode(value);
    return code !== null && AI_SOURCE_TYPE_CODES.has(code);
}

function hasAiRelatedAssertion(owner, nestedParameters) {
    // nestedParameters discriminates the owner kind: true for actions, false
    // for ingredients. C2PA 2.5 scopes an ingredient's AI disclosure under
    // the dedicated c2pa.ai-disclosure.ingredient label (with __N instances);
    // the asset-level label stays valid for every owner. Action-reference
    // policy is deliberately unchanged — whether an action may cite an
    // ingredient-scoped disclosure is a separate question.
    return relatedAssertionRefs(owner, nestedParameters)
        .some((label) => {
            const base = baseAssertionLabel(label);
            if (base === 'c2pa.ai-disclosure') return true;
            return !nestedParameters && base === 'c2pa.ai-disclosure.ingredient';
        });
}

function establishedFromChain(store) {
    // The engine's store verdict already accounts for the active manifest and
    // every current ingredient delta. Deriving the answer from only the root
    // chain row can hide an ingredient failure behind a valid root signature.
    switch (store && store.validation_state) {
        case 'Trusted': return 'valid_trusted';
        case 'Valid': return 'valid_untrusted';
        case 'Invalid': return 'invalid';
        default: return 'unknown';
    }
}

// Extract every c2pa.ai-disclosure assertion and answer the viewer's AI
// provenance questions from signed declarations only. `c2paData` is the
// already-extracted active-manifest view, so action indexes in applies_to
// match the order of c2paData.actions.
export function extractAiDisclosure(store, c2paData) {
    const manifest = activeManifest(store);
    const assertions = (manifest && manifest.assertions) || [];
    // Two scopes, per C2PA 2.5: asset-level c2pa.ai-disclosure and
    // ingredient-scoped c2pa.ai-disclosure.ingredient. Both produce rows;
    // only the asset-level ones count as publisher disclosure of the asset.
    const disclosureAssertions = assertions.filter(
        (assertion) => {
            const base = baseAssertionLabel(assertion && assertion.label);
            return base === 'c2pa.ai-disclosure' || base === 'c2pa.ai-disclosure.ingredient';
        }
    );
    const actions = (c2paData && c2paData.actions) || [];
    const ingredients = (manifest && manifest.ingredients) || [];

    const disclosures = disclosureAssertions.map((assertion) => {
        const data = (assertion && assertion.data) || {};
        const label = displayAssertionLabel(assertion);
        const appliesTo = [];
        for (const [index, action] of actions.entries()) {
            if (relatedAssertionRefs(action, true).includes(label)) {
                appliesTo.push({ kind: 'action', action: action.action ?? null, index });
            }
        }
        for (const [index, ingredient] of ingredients.entries()) {
            if (relatedAssertionRefs(ingredient, false).includes(label)) {
                appliesTo.push({ kind: 'ingredient', title: ingredient.title ?? null, index });
            }
        }
        return {
            label,
            scope: baseAssertionLabel(assertion && assertion.label) === 'c2pa.ai-disclosure.ingredient' ? 'ingredient' : 'asset',
            model_type: data.modelType ?? null,
            model_name: data.modelName ?? null,
            model_identifier: data.modelIdentifier ?? null,
            human_oversight_level: (data.contentProfile && data.contentProfile.humanOversightLevel) ?? null,
            scientific_domain: Array.isArray(data.scientificDomain) ? data.scientificDomain : [],
            applies_to: appliesTo,
        };
    });

    const dst = (c2paData && c2paData.digital_source_type) || {};
    let originalAnswer = 'not_declared';
    if (dst.code === 'trainedAlgorithmicMedia') originalAnswer = 'yes';
    else if (dst.code === 'compositeWithTrainedAlgorithmicMedia' || dst.code === 'compositeSynthetic') originalAnswer = 'partial';
    else if (dst.code && Object.prototype.hasOwnProperty.call(DIGITAL_SOURCE_TYPE_LABELS, dst.code)) originalAnswer = 'no';

    const aiEditActions = [];
    const aiEditAgents = [];
    for (const action of actions) {
        const name = action && action.action;
        if (name === 'c2pa.created' || name === 'c2pa.opened') continue;
        if (hasAiSourceType(action && action.digitalSourceType) || hasAiRelatedAssertion(action, true)) {
            if (name) aiEditActions.push(name);
            // The agent list comes from the qualifying action itself: a
            // consumer matching provenance rows by action NAME cannot tell a
            // generative c2pa.edited from an ordinary same-named edit and
            // would credit the ordinary editor with the AI edit.
            const agent = action && action.softwareAgent;
            const agentName = typeof agent === 'string' ? agent
                : (agent && typeof agent === 'object' && typeof agent.name === 'string' ? agent.name : null);
            if (agentName && !aiEditAgents.includes(agentName)) aiEditAgents.push(agentName);
        }
    }
    const allActionsIncluded = !!(c2paData && c2paData.actions_completeness && c2paData.actions_completeness.all_actions_included === true);
    const editsAnswer = aiEditActions.length ? 'yes' : (allActionsIncluded ? 'no' : 'not_declared');

    const aiIngredients = [];
    for (const ingredient of ingredients) {
        const dstValue = ingredient && (ingredient.digitalSourceType ?? ingredient.digital_source_type);
        if (hasAiSourceType(dstValue) || hasAiRelatedAssertion(ingredient, false)) {
            aiIngredients.push(ingredient.title ?? null);
        }
    }

    return {
        disclosures,
        questions: {
            original_generated: { answer: originalAnswer, basis: dst.basis ?? null, code: dst.code ?? null },
            subsequent_ai_edits: { answer: editsAnswer, actions: aiEditActions, agents: aiEditAgents },
            ai_ingredients: { answer: aiIngredients.length ? 'yes' : 'not_declared', ingredients: aiIngredients },
            publisher_disclosure: {
                answer: disclosures.some((d) => d.scope !== 'ingredient') ? 'yes' : 'not_declared',
                count: disclosures.filter((d) => d.scope !== 'ingredient').length,
            },
            established: { answer: establishedFromChain(store) },
        },
    };
}

function linkedResourceRow(kind, resource, inheritedAlg) {
    return {
        kind,
        url: resource && (resource.url ?? resource.uri) != null ? (resource.url ?? resource.uri) : null,
        alg: resource && resource.alg != null ? resource.alg : (inheritedAlg ?? null),
        format: resource && resource['dc:format'] != null ? resource['dc:format'] : null,
    };
}

export function extractLinkedResources(store) {
    const manifest = activeManifest(store);
    const assertion = ((manifest && manifest.assertions) || []).find(
        (item) => baseAssertionLabel(item && item.label) === 'c2pa.linked-resource-integrity'
    );
    if (!assertion) return null;
    const data = assertion.data || {};
    const resources = data.resources || {};
    const rows = [];
    for (const resource of resources.externalResources || []) rows.push(linkedResourceRow('external', resource, null));
    for (const resource of resources.relativeResources || []) rows.push(linkedResourceRow('relative', resource, resources.alg ?? null));
    return {
        all_uris_included: typeof data.allURIsIncluded === 'boolean' ? data.allURIsIncluded : null,
        check: 'not_performed',
        resources: rows,
    };
}

// ---------------------------------------------------------------------------
// CAWG identity assertions
// ---------------------------------------------------------------------------

function identityKind(sigType) {
    if (sigType === 'cawg.x509.cose') return 'x509';
    if (sigType === 'cawg.identity_claims_aggregation') return 'identity_claims_aggregation';
    return 'unknown';
}

function verifiedIdentityRow(identity) {
    return {
        type: identity && identity.type != null ? identity.type : null,
        name: identity && identity.name != null ? identity.name : null,
        username: identity && identity.username != null ? identity.username : null,
        uri: identity && identity.uri != null ? identity.uri : null,
        provider: identity && identity.provider != null ? identity.provider : null,
    };
}

function extractNamedActor(data, kind) {
    if (kind !== 'identity_claims_aggregation') return null;
    const credential = data && typeof data.named_actor === 'object' && data.named_actor ? data.named_actor : data;
    const rawIdentities = credential && Array.isArray(credential.verifiedIdentities) ? credential.verifiedIdentities : null;
    if (!rawIdentities) return null;
    const verifiedIdentities = rawIdentities.map(verifiedIdentityRow);
    return {
        name: verifiedIdentities.map((identity) => identity.name).find((name) => typeof name === 'string' && name) ?? null,
        issuer: credential && typeof credential.issuer === 'string' ? credential.issuer : null,
        verified_identities: verifiedIdentities,
    };
}

function canonicalIdentityValidationCode(entry) {
    const code = validationCode(entry);
    if (!code || !code.startsWith('cawg.')) return null;
    // c2pa-rs emits this redundant success for X.509 identities; c2pa-wasm
    // validates the same signature but does not surface the code. Keeping it
    // would make otherwise identical engine outputs differ, so the portable
    // public identity code set omits it. The well-formed and credential trust
    // outcomes remain visible in both engines.
    if (code === 'cawg.x509.signature.validated') return null;
    return code;
}

function identityValidationRows(store, label) {
    const active = store && store.validation_results && store.validation_results.activeManifest;
    if (!active || typeof active !== 'object') return [];
    const rows = [];
    for (const bucket of ['success', 'informational', 'failure']) {
        for (const entry of active[bucket] || []) {
            if (assertionLabelFromUrl(entry && entry.url) !== label) continue;
            const code = canonicalIdentityValidationCode(entry);
            if (code) rows.push({ bucket, code });
        }
    }
    return rows;
}

function identityOutcome(rows) {
    const success = rows.filter((row) => row.bucket === 'success').map((row) => row.code);
    const informational = rows.filter((row) => row.bucket === 'informational').map((row) => row.code);
    const failure = rows.filter((row) => row.bucket === 'failure').map((row) => row.code);
    const trustFailure = (code) => code.endsWith('.untrusted') || code === 'cawg.ica.untrusted_issuer';
    if (failure.some((code) => !trustFailure(code))) return 'invalid';
    if (success.some((code) => code === 'cawg.identity.trusted' || code === 'cawg.x509.credential.trusted' || code === 'cawg.ica.credential_valid')) return 'trusted';
    if (failure.some(trustFailure) || informational.includes('cawg.ica.untrusted_issuer')) return 'untrusted';
    if (success.includes('cawg.identity.well-formed')) return 'well_formed';
    return 'unknown';
}

export function extractIdentity(store) {
    const manifest = activeManifest(store);
    if (!manifest) return null;
    const rows = [];
    for (const assertion of manifest.assertions || []) {
        if (baseAssertionLabel(assertion && assertion.label) !== 'cawg.identity') continue;
        const data = (assertion && assertion.data) || {};
        const label = displayAssertionLabel(assertion);
        const signerPayload = data.signer_payload || data.c2paAsset || {};
        const sigType = signerPayload.sig_type ?? null;
        const kind = identityKind(sigType);
        const validationRows = identityValidationRows(store, label);
        const codes = [];
        for (const row of validationRows) {
            if (!codes.includes(row.code)) codes.push(row.code);
        }
        rows.push({
            label,
            sig_type: sigType,
            kind,
            referenced_assertions: (Array.isArray(signerPayload.referenced_assertions) ? signerPayload.referenced_assertions : [])
                .map((ref) => assertionLabelFromUrl(ref && ref.url))
                .filter(Boolean),
            named_actor: extractNamedActor(data, kind),
            outcome: identityOutcome(validationRows),
            codes,
        });
    }
    return rows;
}

function ingredientDeltas(store) {
    const raw = store && store.validation_results && store.validation_results.ingredientDeltas;
    if (!Array.isArray(raw)) return [];
    return raw.map((delta) => {
        const codes = (delta && delta.validationDeltas) || {};
        return {
            ingredient_assertion_uri: delta && delta.ingredientAssertionURI != null ? delta.ingredientAssertionURI : null,
            success: (codes.success || []).map(cleanCode),
            informational: (codes.informational || []).map(cleanCode),
            failure: (codes.failure || []).map(cleanCode),
        };
    });
}

// ---------------------------------------------------------------------------
// Resolve one v2 action against the templates in its own actions assertion.
// C2PA 2.5 merging is ordered: the wildcard template first, then matching
// templates in array order, then the action itself as the final override.
// `parameters` merge key-by-key under the same precedence. softwareAgentIndex
// is resolved only when no inline softwareAgent survives the merge.
function resolveActionTemplate(assertionData, action) {
    const templates = Array.isArray(assertionData && assertionData.templates) ? assertionData.templates : [];
    const actionName = action && action.action;
    const wildcard = templates.filter((template) => template && template.action === '*');
    const matching = templates.filter((template) => template && template.action === actionName);
    const ordered = [...wildcard, ...matching];

    const mergedParameters = {};
    const merged = {};
    for (const template of ordered) {
        for (const key of ['softwareAgent', 'softwareAgentIndex', 'digitalSourceType', 'description']) {
            if (template[key] !== undefined) merged[key] = template[key];
        }
        const templateParameters = template.templateParameters && typeof template.templateParameters === 'object'
            ? template.templateParameters : null;
        const parameters = template.parameters && typeof template.parameters === 'object'
            ? template.parameters : null;
        // Deprecated templateParameters are treated as parameters. Canonical
        // parameters win when both spellings carry the same key.
        //
        // Lane note: the wasm engine's typed projection drops canonical-
        // spelling template keys before this resolver ever sees them, exactly
        // as c2pa-rs did before the container lane added its raw-bytes
        // recovery (api/container-rs/src/jumbf.rs inject_action_template_data).
        // The browser lane has no such recovery — raw JUMBF/CBOR walking does
        // not exist in this package — so canonical template parameters resolve
        // in the container lane only. This is the one documented divergence.
        if (templateParameters) Object.assign(mergedParameters, templateParameters);
        if (parameters) Object.assign(mergedParameters, parameters);
    }

    const ownParameters = action && action.parameters && typeof action.parameters === 'object'
        ? action.parameters : {};

    // The agent resolution is source-aware: the action's own declaration
    // outranks template inheritance at every step, and only within the same
    // source does the inline form outrank the index. A template's inline
    // agent must not silence the action's own softwareAgentIndex — the
    // action is the more specific declaration.
    const inheritedAgent = merged.softwareAgent;
    const inheritedIndex = merged.softwareAgentIndex;
    delete merged.softwareAgent;
    delete merged.softwareAgentIndex;

    const out = {
        ...merged,
        ...action,
        parameters: { ...mergedParameters, ...ownParameters },
    };

    const agents = Array.isArray(assertionData && assertionData.softwareAgents) ? assertionData.softwareAgents : [];
    const resolveIndex = (index) => (Number.isInteger(index) && index >= 0 && agents[index] !== undefined ? agents[index] : null);
    const ownAgent = out.softwareAgent !== undefined && out.softwareAgent !== null ? out.softwareAgent : null;
    const ownIndex = out.softwareAgentIndex;
    if (ownAgent) {
        out.softwareAgent = ownAgent;
    } else if (ownIndex !== undefined && ownIndex !== null) {
        out.softwareAgent = resolveIndex(ownIndex);
    } else if (inheritedAgent !== undefined && inheritedAgent !== null) {
        out.softwareAgent = inheritedAgent;
    } else if (inheritedIndex !== undefined && inheritedIndex !== null) {
        out.softwareAgent = resolveIndex(inheritedIndex);
    } else {
        out.softwareAgent = null;
    }
    delete out.softwareAgentIndex;
    return out;
}

// ManifestStore -> c2paData (was extractC2paData)
// ---------------------------------------------------------------------------

// Exported for regression harnesses: the completeness merge and the AI
// answer logic are behavioral contracts, and pure projection functions are
// the only honest seam to test them without a wasm engine.
export function extractManifestData(store, evidence = {}) {
    const manifest = activeManifest(store);
    if (!manifest) return null;

    const result = {
        basic_info: {
            title: manifest.title ?? null,
            format: manifest.format ?? null,
            instance_id: manifest.instance_id ?? null,
            claim_generator: manifest.claim_generator ?? null,
            claim_generator_info: normalizeClaimGeneratorInfo(manifest.claim_generator_info),
        },
        signature_info: manifest.signature_info || {},
        validation_state: store.validation_state ?? null,
        assertions: [],
        ingredients: [],
        actions: [],
        author_info: {},
        actions_completeness: null,
        ai_disclosure: null,
        linked_resources: null,
        identity: null,
        revocation: null,
        conforming_product: null,
        bounded_times: null,
        digital_source_type: null,
    };

    // C2PA actions live in either c2pa.actions.v2 assertions or the original
    // unversioned c2pa.actions ones. Multiple instances of the selected version
    // all contribute actions; v2 supersedes v1 when both exist.
    const actionAssertionsAll = (manifest.assertions || []).filter((a) => {
        const base = baseAssertionLabel(a && a.label);
        return base === 'c2pa.actions.v2' || base === 'c2pa.actions';
    });
    const v2Assertions = actionAssertionsAll.filter((a) => baseAssertionLabel(a && a.label) === 'c2pa.actions.v2');
    const actionsSources = v2Assertions.length ? v2Assertions : actionAssertionsAll;
    const actionsSourceSet = new Set(actionsSources);

    for (const assertion of manifest.assertions || []) {
        // The projection's label is the assertion's true instance-aware
        // label: the SDK can split a repeated assertion into a base label
        // and a separate positive instance, and emitting the base alone
        // would collapse distinct assertions onto one indistinguishable
        // string. The instance is folded in here, before it is discarded.
        const label = assertion.label ? displayAssertionLabel(assertion) : 'Unknown';
        const assertionData = assertion.data || {};
        result.assertions.push({ label, data: assertionData });

        if (actionsSourceSet.has(assertion)) {
            for (const action of assertionData.actions || []) {
                const resolved = resolveActionTemplate(assertionData, action);
                result.actions.push({
                    action: resolved.action ?? null,
                    when: resolved.when ?? null,
                    softwareAgent: resolved.softwareAgent ?? null,
                    parameters: resolved.parameters || {},
                    ...(resolved.digitalSourceType != null ? { digitalSourceType: resolved.digitalSourceType } : {}),
                });
            }
            // Completeness merges order-independently: a signed false
            // dominates any true, an explicit true beats no declaration, and
            // an assertion without the field still records the null-state so
            // consumers can say the completeness is unknown rather than
            // absent. No ordering of the same declarations may change the
            // merged value.
            const included = assertionData.allActionsIncluded;
            if (included === false) {
                result.actions_completeness = actionsCompleteness(false);
            } else if (included === true) {
                if (!result.actions_completeness || result.actions_completeness.all_actions_included === null) {
                    result.actions_completeness = actionsCompleteness(true);
                }
            } else if (result.actions_completeness === null) {
                result.actions_completeness = actionsCompleteness(undefined);
            }
        } else if (label === 'stds.schema-org.CreativeWork') {
            result.author_info = assertionData;
            result.author_info.social_links = extractSocialLinks(assertionData);
        }
    }

    for (const ingredient of manifest.ingredients || []) {
        const row = {
            title: ingredient.title ?? null,
            format: ingredient.format ?? null,
            relationship: ingredient.relationship ?? null,
            instance_id: ingredient.instance_id ?? null,
        };
        const ingredientDst = ingredient.digitalSourceType ?? ingredient.digital_source_type;
        if (ingredientDst != null) row.digitalSourceType = ingredientDst;
        result.ingredients.push(row);
    }

    if (!result.actions_completeness) result.actions_completeness = null;

    const classified = classifyDigitalSource(result, evidence);
    result.digital_source_type = classified.digital_source_type;
    result.inferred_hints = classified.inferred_hints;
    result.ai_disclosure = extractAiDisclosure(store, result);
    result.linked_resources = extractLinkedResources(store);
    result.identity = extractIdentity(store) ?? [];
    result.revocation = extractRevocation(store);
    result.bounded_times = extractBoundedTimes(store);
    return result;
}

async function extractThumbnails(manifest, resourceToBytes) {
    const thumbnails = {};
    if (!manifest || !resourceToBytes) return thumbnails;

    const claimThumb = manifest.thumbnail;
    if (claimThumb && typeof claimThumb === 'object' && claimThumb.identifier) {
        try {
            const bytes = await resourceToBytes(claimThumb.identifier);
            thumbnails.claim_thumbnail = bytesToBase64(bytes);
        } catch (e) {
            console.warn('claim thumbnail failed:', e);
        }
    }

    const ingredients = manifest.ingredients || [];
    const ingredientThumbnails = [];
    for (const [index, ingredient] of ingredients.entries()) {
        const thumb = ingredient && ingredient.thumbnail;
        if (!thumb || typeof thumb !== 'object' || !thumb.identifier) continue;
        try {
            const bytes = await resourceToBytes(thumb.identifier);
            const dataBase64 = bytesToBase64(bytes);
            ingredientThumbnails.push({
                data_base64: dataBase64,
                ingredient_index: index,
                title: ingredient.title ?? null,
                relationship: ingredient.relationship ?? null,
            });
            if (thumbnails.ingredient_thumbnail === undefined) {
                thumbnails.ingredient_thumbnail = dataBase64;
            }
        } catch (e) {
            console.warn(`ingredient thumbnail ${index} failed:`, e);
        }
    }
    if (ingredientThumbnails.length) thumbnails.ingredient_thumbnails = ingredientThumbnails;
    return thumbnails;
}

// The shape c2paMetadata returns when there is no manifest (or extraction
// failed): callers rely on these exact null/empty fields.
export function emptyC2paResult() {
    return {
        provenance: [],
        c2pa_data: null,
        author_info: null,
        thumbnails: {},
        digital_source_type: null,
        ai_disclosure: null,
        linked_resources: null,
        identity: null,
        revocation: null,
        conforming_product: null,
        bounded_times: null,
    };
}

// Normalize one validation_results entry to the public Code shape
// {code, explanation, url?} — url is omitted when absent.
function cleanCode(entry) {
    const out = {
        code: entry ? validationCode(entry) : null,
        explanation: entry && entry.explanation !== undefined ? entry.explanation : null,
    };
    if (entry && entry.url) out.url = entry.url;
    return out;
}

// Manifest-store validation detail -> { state, results }.
// results buckets come from store.validation_results.activeManifest verbatim;
// any code present in the flat store.validation_status list but missing from
// all buckets is appended to `failure` (validation_status only carries
// problem-level codes — verified against the fixture corpus).
export function extractValidation(store) {
    if (!store) return null;
    const vr = (store.validation_results && store.validation_results.activeManifest) || {};
    const results = {
        success: (vr.success || []).map(cleanCode),
        informational: (vr.informational || []).map(cleanCode),
        failure: (vr.failure || []).map(cleanCode),
    };
    const seen = new Set(
        [...results.success, ...results.informational, ...results.failure]
            .map((e) => `${e.code}${e.url || ''}`)
    );
    for (const st of store.validation_status || []) {
        if (!st || st.code === undefined || st.code === null) continue;
        // The dedup key must use the NORMALIZED code: validationCode rewrites
        // legacy codes (e.g. signingCredential.untrusted aimed at a CAWG
        // assertion becomes cawg.x509.credential.untrusted), and the bucket
        // entries in `seen` were keyed after that normalization. Keying the
        // legacy entry by its raw code misses the duplicate and appends the
        // same normalized failure twice. Entries at different urls stay
        // distinct — the url is part of the key either way.
        const key = `${validationCode(st)}${st.url || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.failure.push(cleanCode(st));
    }
    return {
        state: store.validation_state ?? null,
        results,
        ingredient_deltas: ingredientDeltas(store),
    };
}

// Read + extract everything analyzeBytes needs for one asset in a single
// pass. Returns { result, validation, manifestLabel, crjson }:
//   result        — the c2paMetadata-shaped object (may be the empty shape)
//   validation    — extractValidation(store), null when no manifest
//   manifestLabel — store.active_manifest, null when no manifest
//   crjson        — the engine-native crJSON export as a parsed object, or
//                   null. Kept OUTSIDE result so inclusion is opt-in and the
//                   golden shapes never depend on it. The export reflects the
//                   SAME read (and trust settings) whose verdict won.
// `settings` is passed through to engine.read when no trust anchors are
// given; `trust.anchors` switches to the trust-profile reads.
// `trustProfile` ('c2pa'|'c2pa_and_itl', default 'c2pa_and_itl') selects
// which lists may produce a Trusted verdict — 'c2pa' skips the ITL read.
export async function readC2paAsset({ bytes, mime, engine, settings = null, trust = null, trustProfile = 'c2pa_and_itl', includeCrjson = false }) {
    const anchors = trust && trust.anchors ? trust.anchors : null;

    let handle;
    let trustInfo = null;
    if (anchors) {
        const res = await readWithTrustProfiles(engine, bytes, mime, anchors, trustProfile, { crjson: includeCrjson });
        handle = res.handle;
        trustInfo = { ...res.trust, lists: trustListsMeta(anchors), ...trustPresentation(anchors, trustProfile) };
    } else {
        handle = await engine.read(bytes, mime, settings, { crjson: includeCrjson });
    }

    if (!handle) {
        const empty = emptyC2paResult();
        if (anchors) empty.trust = trustInfo;
        return { result: empty, validation: null, manifestLabel: null, crjson: null };
    }

    const { store, resourceToBytes, dispose } = handle;
    let crjson = null;
    if (typeof handle.crJson === 'string') {
        try { crjson = JSON.parse(handle.crJson); } catch { crjson = null; }
    }
    try {
        const manifestLabel = store && store.active_manifest ? store.active_manifest : null;
        const validation = extractValidation(store);

        const manifest = activeManifest(store);
        if (!manifest) {
            const empty = emptyC2paResult();
            if (anchors) empty.trust = trustInfo;
            return { result: empty, validation, manifestLabel, crjson };
        }

        const assetBindingValidated = hasValidAssetBinding(validation);
        const xmpLineage = assetBindingValidated ? await extractXmpLineage(bytes) : null;
        const c2paData = extractManifestData(store, {
            xmp_lineage: xmpLineage,
            asset_binding_validated: assetBindingValidated,
        });
        if (!c2paData) {
            const empty = emptyC2paResult();
            if (anchors) empty.trust = trustInfo;
            return { result: empty, validation, manifestLabel, crjson };
        }

        if (trustInfo) {
            trustInfo.warnings = itlFreezeWarnings(
                trustInfo.basis,
                c2paData.signature_info && c2paData.signature_info.time
            );
        }

        const thumbnails = await extractThumbnails(manifest, resourceToBytes);

        // The CPL join needs the trust verdict, which only exists on the
        // trust-profile read; without anchors there is nothing to join
        // against and the field stays null.
        c2paData.conforming_product = conformingProduct(
            anchors && anchors.cpl,
            c2paData.signature_info,
            trustInfo && trustInfo.state
        );

        // Soft-binding declarations are pure signed-record extraction — they
        // exist with or without trust anchors, so unlike the CPL join they
        // are computed unconditionally and only the algorithm lookup degrades
        // when the vendored list is absent.
        c2paData.soft_bindings = extractSoftBindings(c2paData, anchors && anchors.softbinding, manifestLabel);

        const result = {
            provenance: formatProvenanceForWeb(c2paData, validation),
            c2pa_data: c2paData,
            author_info: c2paData.author_info,
            thumbnails,
            digital_source_type: c2paData.digital_source_type,
            inferred_hints: c2paData.inferred_hints || [],
            actions_completeness: c2paData.actions_completeness ?? null,
            ai_disclosure: c2paData.ai_disclosure ?? null,
            linked_resources: c2paData.linked_resources ?? null,
            identity: c2paData.identity ?? [],
            revocation: c2paData.revocation ?? null,
            conforming_product: c2paData.conforming_product ?? null,
            soft_bindings: c2paData.soft_bindings ?? [],
            bounded_times: c2paData.bounded_times ?? null,
            chain: manifestChain(store),
        };
        // The trust key exists only when trust anchors were supplied —
        // without them the result shape is identical to the pre-trust one.
        if (anchors) {
            result.trust = trustInfo;
            // Surface the verdict as a provenance row just ahead of the
            // trailing Verification entry (which renderers pin last).
            const label = signerTrustLabel(trustInfo);
            if (label) {
                result.provenance.splice(
                    Math.max(0, result.provenance.length - 1), 0,
                    { name: 'Signer Trust', trust: label }
                );
            }
        }
        return { result, validation, manifestLabel, crjson };
    } finally {
        if (dispose) {
            try { await dispose(); } catch { }
        }
    }
}

// Read + extract the full c2pa result for one asset. `settings` is passed
// through to engine.read when no trust anchors are given; `trust.anchors`
// switches to the trust-profile reads and adds a `trust` key to the result.
export async function buildC2paResult(args) {
    const { result } = await readC2paAsset(args);
    return result;
}

// ---------------------------------------------------------------------------
// Verification labels + provenance (verbatim ports)
// ---------------------------------------------------------------------------

// C2PA validation states that permit a "verified" label. Anything else —
// including Invalid and absent states — must not claim verification.
export function isVerifiedState(validationState) {
    return validationState === 'Valid' || validationState === 'Trusted';
}

function isAssetBindingFailureCode(code) {
    if (!code || !code.startsWith('assertion.')) return false;
    const parts = code.slice('assertion.'.length).split('.');
    return parts.length > 1 && parts[0].endsWith('Hash');
}

function isAssetBindingSuccessCode(code) {
    if (!code || !code.startsWith('assertion.')) return false;
    const parts = code.slice('assertion.'.length).split('.');
    return parts.length > 1 && parts[0].endsWith('Hash') && parts[1] === 'match';
}

// A hard binding is evidence only when the engine explicitly matched it and
// no assertion.*Hash failure contradicts that match. An absent binding check
// is not a pass.
export function hasValidAssetBinding(validation) {
    const results = validation && validation.results;
    const successCodes = validationCodeList(results && results.success);
    const informationalCodes = validationCodeList(results && results.informational);
    const failureCodes = validationCodeList(results && results.failure);
    return successCodes.some(isAssetBindingSuccessCode)
        && !informationalCodes.includes('assertion.dataHash.additionalExclusionsPresent')
        && !failureCodes.some(isAssetBindingFailureCode);
}

export function verificationLabel(validationState, validation = null) {
    if (validationState === 'Valid' || validationState === 'Trusted') return 'Signature Valid';
    if (validationState === 'Invalid') {
        const failureCodes = validationCodeList(validation && validation.results && validation.results.failure);
        if (failureCodes.some((code) => code.startsWith('claimSignature.'))) return 'Signature Invalid';
        if (failureCodes.some(isAssetBindingFailureCode)) return 'Asset Binding Failed';
        if (failureCodes.includes('signingCredential.untrusted')
            && failureCodes.every((code) => code === 'signingCredential.untrusted')) return 'Signer Not Trusted';
        return failureCodes.length ? 'Validation Failed' : 'Signature Invalid';
    }
    return 'Not Verified';
}

function actionsCompleteness(included) {
    if (included === true) {
        return {
            all_actions_included: true,
            statement: 'The signing software declares that all actions were recorded.',
        };
    }
    if (included === false) {
        return {
            all_actions_included: false,
            statement: 'The signing software declares that some actions were omitted.',
        };
    }
    return {
        all_actions_included: null,
        statement: 'The completeness of this history is unknown.',
    };
}

function isoStamp(value) {
    return typeof value === 'string' && value.includes('T') ? value : null;
}

function personDetails(person, social) {
    const worksFor = person && person.worksFor;
    return {
        name: person && person.name !== undefined ? person.name : 'Unknown',
        identifier: person ? (person.identifier ?? null) : null,
        url: person ? (person.url ?? null) : null,
        sameAs: person ? (person.sameAs ?? []) : [],
        email: person ? (person.email ?? null) : null,
        telephone: person ? (person.telephone ?? null) : null,
        address: person ? (person.address ?? null) : null,
        jobTitle: person ? (person.jobTitle ?? null) : null,
        worksFor: worksFor && typeof worksFor === 'object' ? (worksFor.name ?? null) : (worksFor ?? null),
        social_links: social || {},
    };
}

function asPeople(value) {
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') return [value];
    if (typeof value === 'string' && value) return [{ name: value }];
    return [];
}

export function formatProvenanceForWeb(c2paData, validation = null) {
    const provenance = [];
    if (!c2paData) return provenance;

    const basic = c2paData.basic_info || {};
    const generator = basic.claim_generator
        ? formatClaimGenerator(basic.claim_generator)
        : claimGeneratorDisplay(basic.claim_generator_info);
    if (generator) {
        provenance.push({ name: 'Claim Generator', generator });
    }

    const sigInfo = c2paData.signature_info || {};
    if (sigInfo.issuer) {
        provenance.push({ name: 'Issued By', issuer: sigInfo.issuer });
    }

    if (sigInfo.time) {
        const issued = { name: 'Issued On', date: formatDatetimeFull(sigInfo.time, true) };
        const iso = isoStamp(sigInfo.time);
        if (iso) issued.date_iso = iso;
        provenance.push(issued);

        const authorInfo = c2paData.author_info || {};
        if ('name' in authorInfo) provenance.push({ name: 'Title', title: authorInfo.name });
        if ('description' in authorInfo) provenance.push({ name: 'Description', data: authorInfo.description });
        if ('keywords' in authorInfo) {
            let keywords = authorInfo.keywords;
            if (Array.isArray(keywords)) keywords = keywords.join(', ');
            provenance.push({ name: 'Keywords', data: keywords });
        }

        if ('author' in authorInfo) {
            // Attribution discipline: an author's row carries links derived
            // from that author's own metadata. Assertion-wide links merge in
            // only when the assertion names exactly one author — then the
            // owner is identified by cardinality. With several authors the
            // assertion-wide map is unattributable and stays off every row.
            const people = asPeople(authorInfo.author);
            const assertionWide = authorInfo.social_links || {};
            for (const author of people) {
                const own = authorSocialLinks(author);
                const social = people.length === 1 ? { ...assertionWide, ...own } : own;
                const authorData = personDetails(author, social);
                provenance.push({ name: 'Author', author: authorData.name, author_details: authorData });
            }
        }

        if ('copyrightHolder' in authorInfo) {
            for (const holder of asPeople(authorInfo.copyrightHolder)) {
                const name = holder && typeof holder === 'object' ? (holder.name || 'Unknown') : (holder || 'Unknown');
                provenance.push({ name: 'Copyright', copyright: name });
            }
        }

        if ('publisher' in authorInfo) {
            const publisher = authorInfo.publisher;
            if (publisher && typeof publisher === 'object') {
                provenance.push({ name: 'Publisher', publisher: publisher.name || 'Unknown' });
            }
        }
    }

    for (const action of c2paData.actions || []) {
        const actionItem = {
            name: 'Action',
            action: action.action,
            software: action.softwareAgent ?? null,
            parameters: action.parameters || {},
        };
        if (action.when) {
            actionItem.when = formatDatetimeFull(action.when, true);
            const iso = isoStamp(action.when);
            if (iso) actionItem.when_iso = iso;
        }
        provenance.push(actionItem);
    }

    if (c2paData.actions_completeness && c2paData.actions_completeness.statement) {
        provenance.push({
            name: 'History completeness',
            statement: c2paData.actions_completeness.statement,
            all_actions_included: c2paData.actions_completeness.all_actions_included,
        });
    }

    provenance.push({
        name: 'Verification',
        verification: verificationLabel(c2paData.validation_state, validation)
    });

    return provenance;
}
