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

import { extractSocialLinks } from './social.js';
import { classifyDigitalSource } from './dst.js';
import { formatClaimGenerator, formatDatetimeFull } from './format.js';
import { readWithTrustProfiles, trustListsMeta, signerTrustLabel } from './trust.js';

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
    let signerTrust = 'unknown';
    if (success.includes('signingCredential.trusted')) signerTrust = 'trusted';
    else if (failure.includes('signingCredential.untrusted')) signerTrust = 'untrusted';
    return { signature, signerTrust, failureCodes };
}

// Active manifest, then each ingredient active_manifest, depth-first.
// A missing target is recorded once so a broken hop is visible.
export function manifestChain(store) {
    if (!store || !store.active_manifest) return [];
    const nodes = [];
    const seen = new Set();
    function walk(label, depth, via, sourceIngredient) {
        if (!label || seen.has(label) || depth > 16) return;
        seen.add(label);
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
            const verdict = chainVerdict(chainCodeBuckets(source, legacy));
            signature = verdict.signature;
            signerTrust = verdict.signerTrust;
            failureCodes = verdict.failureCodes;
        }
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
        for (const ing of rawIngredients) {
            if (ing && ing.active_manifest) walk(ing.active_manifest, depth + 1, ing.relationship ?? null, ing);
        }
    }
    walk(store.active_manifest, 0, null, null);
    return nodes;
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
// ManifestStore -> c2paData (was extractC2paData)
// ---------------------------------------------------------------------------

function extractManifestData(store) {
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
        digital_source_type: null,
    };

    // C2PA actions live in either the c2pa.actions.v2 assertion or the
    // original unversioned c2pa.actions one. v2 supersedes v1, so when both
    // are present the v2 assertion wins; otherwise accept whichever exists.
    const actionAssertions = (manifest.assertions || []).filter(
        (a) => a && (a.label === 'c2pa.actions.v2' || a.label === 'c2pa.actions')
    );
    const v2 = actionAssertions.find((a) => a.label === 'c2pa.actions.v2');
    const actionsSource = v2 || actionAssertions[0] || null;

    for (const assertion of manifest.assertions || []) {
        const label = assertion.label || 'Unknown';
        const assertionData = assertion.data || {};
        result.assertions.push({ label, data: assertionData });

        if (actionsSource && assertion === actionsSource) {
            for (const action of assertionData.actions || []) {
                result.actions.push({
                    action: action.action ?? null,
                    when: action.when ?? null,
                    softwareAgent: action.softwareAgent ?? null,
                    parameters: action.parameters || {},
                    ...(action.digitalSourceType != null ? { digitalSourceType: action.digitalSourceType } : {}),
                });
            }
            const included = assertionData.allActionsIncluded;
            result.actions_completeness = actionsCompleteness(included);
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
        if (ingredient.digitalSourceType != null) row.digitalSourceType = ingredient.digitalSourceType;
        result.ingredients.push(row);
    }

    if (!result.actions_completeness) result.actions_completeness = null;

    const classified = classifyDigitalSource(result);
    result.digital_source_type = classified.digital_source_type;
    result.inferred_hints = classified.inferred_hints;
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
        const key = `${st.code}${st.url || ''}`;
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
// pass. Returns { result, validation, manifestLabel }:
//   result        — the c2paMetadata-shaped object (may be the empty shape)
//   validation    — extractValidation(store), null when no manifest
//   manifestLabel — store.active_manifest, null when no manifest
// `settings` is passed through to engine.read when no trust anchors are
// given; `trust.anchors` switches to the trust-profile reads.
// `trustProfile` ('c2pa'|'c2pa_and_itl', default 'c2pa_and_itl') selects
// which lists may produce a Trusted verdict — 'c2pa' skips the ITL read.
export async function readC2paAsset({ bytes, mime, engine, settings = null, trust = null, trustProfile = 'c2pa_and_itl' }) {
    const anchors = trust && trust.anchors ? trust.anchors : null;

    let handle;
    let trustInfo = null;
    if (anchors) {
        const res = await readWithTrustProfiles(engine, bytes, mime, anchors, trustProfile);
        handle = res.handle;
        trustInfo = { ...res.trust, lists: trustListsMeta(anchors) };
    } else {
        handle = await engine.read(bytes, mime, settings);
    }

    if (!handle) {
        const empty = emptyC2paResult();
        if (anchors) empty.trust = trustInfo;
        return { result: empty, validation: null, manifestLabel: null };
    }

    const { store, resourceToBytes, dispose } = handle;
    try {
        const manifestLabel = store && store.active_manifest ? store.active_manifest : null;
        const validation = extractValidation(store);

        const manifest = activeManifest(store);
        if (!manifest) {
            const empty = emptyC2paResult();
            if (anchors) empty.trust = trustInfo;
            return { result: empty, validation, manifestLabel };
        }

        const c2paData = extractManifestData(store);
        if (!c2paData) {
            const empty = emptyC2paResult();
            if (anchors) empty.trust = trustInfo;
            return { result: empty, validation, manifestLabel };
        }

        const thumbnails = await extractThumbnails(manifest, resourceToBytes);

        const result = {
            provenance: formatProvenanceForWeb(c2paData),
            c2pa_data: c2paData,
            author_info: c2paData.author_info,
            thumbnails,
            digital_source_type: c2paData.digital_source_type,
            inferred_hints: c2paData.inferred_hints || [],
            actions_completeness: c2paData.actions_completeness ?? null,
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
        return { result, validation, manifestLabel };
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

export function verificationLabel(validationState) {
    if (validationState === 'Valid' || validationState === 'Trusted') return 'Signature Valid';
    if (validationState === 'Invalid') return 'Signature Invalid';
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

export function formatProvenanceForWeb(c2paData) {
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
            const social = authorInfo.social_links || {};
            for (const author of asPeople(authorInfo.author)) {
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
        verification: verificationLabel(c2paData.validation_state)
    });

    return provenance;
}
