// Digital source type.
//
// Headline classification is signed evidence only, in this order:
//   1. digitalSourceType on c2pa.created / c2pa.opened  -> basis signed_action
//   2. digitalSourceType on IPTC / CreativeWork metadata -> basis signed_metadata
//   3. an ingredient that declares a source type, or a camera-native raw
//      PARENT ingredient (RAF/CR2/NEF/etc in a parentOf relationship — the
//      asset is then a derived rendition of camera-captured raw data)
//      -> basis ingredient. DNG is deliberately NOT sufficient by itself:
//      it can hold camera raw or a JPEG conversion. A DNG parent contributes
//      only when asset-bound XMP lineage says the DNG was converted from a
//      camera-native raw format. componentOf/inputTo ingredients never set
//      the headline: one input of several cannot vouch for the whole.
//   4. otherwise                                         -> "Not declared" / basis none
//
// Keyword scans never set the headline. They land in inferred_hints with
// basis "heuristic", and a whole-asset synthesis hint
// (trainedAlgorithmicMedia) is kept distinct from a partial generative edit
// (compositeWithTrainedAlgorithmicMedia). "ai" matches only as a token, so
// "repaired" and "details" are not generative evidence.
//
// Keep api/container-rs/src/dst.rs in lockstep with this file.

export const DIGITAL_SOURCE_TYPE_LABELS = {
    'digitalCapture': 'Digital Camera',
    'negativeFilm': 'Negative Film Scan',
    'positiveFilm': 'Slide Film Scan',
    'print': 'Print Scan',
    'screenCapture': 'Screen Capture',
    'trainedAlgorithmicMedia': 'Generative AI',
    'algorithmicMedia': 'Algorithmic Media',
    'algorithmicallyEnhanced': 'AI Enhanced',
    'minorHumanEdits': 'Lightly Edited',
    'compositeCapture': 'Composite (Camera)',
    'compositeDigital': 'Composite (Digital)',
    'compositeSynthetic': 'Composite (Synthetic)',
    'compositeWithTrainedAlgorithmicMedia': 'Composite (AI + Camera)',
    'multiFrameComputationalCapture': 'Computational Photography',
    'virtualRecording': 'Virtual Recording',
    'digitalArt': 'Digital Art',
    'dataDrivenMedia': 'Data-Driven Media',
};

const NOT_DECLARED = { code: null, label: 'Not declared', basis: 'none' };

const ORIGIN_ACTIONS = new Set(['c2pa.created', 'c2pa.opened']);

function normalizeSourceType(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    const segment = trimmed.split('/').pop().trim();
    return segment || null;
}

function sourceTypeResult(value) {
    const code = normalizeSourceType(value);
    if (!code) return null;
    return { code, label: DIGITAL_SOURCE_TYPE_LABELS[code] || code };
}

function declaredSourceType(data) {
    if (!data || typeof data !== 'object') return null;
    if (Object.prototype.hasOwnProperty.call(data, 'digitalSourceType')) {
        const flat = sourceTypeResult(data.digitalSourceType);
        if (flat) return flat;
    }
    for (const [key, value] of Object.entries(data)) {
        const local = key.toLowerCase().split(':').pop();
        if (local === 'digitalsourcetype') {
            const namespaced = sourceTypeResult(value);
            if (namespaced) return namespaced;
        }
    }
    return null;
}

function agentName(softwareAgent) {
    if (typeof softwareAgent === 'string') return softwareAgent;
    if (softwareAgent && typeof softwareAgent === 'object' && typeof softwareAgent.name === 'string') {
        return softwareAgent.name;
    }
    return '';
}

function baseAssertionLabel(label) {
    return String(label || '').replace(/__\d+$/, '');
}

function selectedActionsAssertions(assertions) {
    const list = (assertions || []).filter((a) => {
        const base = baseAssertionLabel(a && a.label);
        return base === 'c2pa.actions.v2' || base === 'c2pa.actions';
    });
    const v2 = list.filter((a) => baseAssertionLabel(a && a.label) === 'c2pa.actions.v2');
    return v2.length ? v2 : list;
}

function actionListFrom(c2paData) {
    // A projected input carries the RESOLVED action list — templates already
    // merged in by extraction — and classification must read it: a template
    // that supplies the source type is part of the signed declaration, and
    // the raw per-assertion actions simply do not carry it. Key presence is
    // the projection signal: even an empty resolved list is authoritative
    // over raw assertions, or extraction would disagree with itself.
    if (Array.isArray(c2paData && c2paData.actions)) return c2paData.actions;
    // Inputs without a projection (synthetic harness inputs) carry only raw
    // assertions — select them with the v2-supersedes-v1 precedence.
    const selected = selectedActionsAssertions(c2paData && c2paData.assertions);
    if (selected.length) {
        return selected.flatMap((assertion) => (
            assertion && assertion.data && Array.isArray(assertion.data.actions) ? assertion.data.actions : []
        ));
    }
    return [];
}

// Camera-native proprietary raw formats. `.raw` is deliberately absent: it
// is a generic container extension, not a camera format. `.dng` is absent for
// the same reason at the container layer — Adobe DNG may hold camera raw,
// converted raw, or linear/rendered data.
const CAMERA_NATIVE_RAW_EXTENSIONS = new Set([
    '3fr', 'arw', 'cr2', 'cr3', 'crw', 'dcr', 'erf', 'fff', 'iiq',
    'k25', 'kdc', 'mef', 'mos', 'mrw', 'nef', 'nrw', 'orf', 'pef',
    'raf', 'rw2', 'rwl', 'sr2', 'srf', 'srw', 'x3f',
]);
const CAMERA_RAW_BRANDS = new Set([
    'canon', 'epson', 'fuji', 'fujifilm', 'hasselblad', 'kodak', 'leica',
    'mamiya', 'minolta', 'nikon', 'olympus', 'panasonic', 'pentax',
    'phaseone', 'samsung', 'sigma', 'sony',
]);

function metadataTokens(value) {
    return String(value || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function isCameraNativeRawValue(value) {
    const lower = String(value || '').trim().toLowerCase().split(';', 1)[0];
    if (!lower) return false;
    let subject = lower;
    if (lower.includes('/')) {
        if (!lower.startsWith('image/')) return false;
        subject = lower.slice('image/'.length);
    }
    if (subject.includes('dng')) return false;
    const tokens = metadataTokens(subject);
    if (tokens.some((token) => CAMERA_NATIVE_RAW_EXTENSIONS.has(token))) return true;
    return tokens.includes('raw') && tokens.some((token) => CAMERA_RAW_BRANDS.has(token));
}

function hasCameraNativeRawExtension(filename) {
    const clean = String(filename || '').toLowerCase().split(/[?#]/, 1)[0];
    const match = clean.match(/\.([a-z0-9]{2,4})$/);
    return !!match && CAMERA_NATIVE_RAW_EXTENSIONS.has(match[1]);
}

function isCameraNativeRawReference({ format = null, title = null } = {}) {
    return isCameraNativeRawValue(format) || hasCameraNativeRawExtension(title);
}

function isDngReference({ format = null, title = null } = {}) {
    const fmt = String(format || '').trim().toLowerCase().split(';', 1)[0];
    if (fmt) {
        const subject = fmt.includes('/') && fmt.startsWith('image/') ? fmt.slice('image/'.length) : fmt;
        if (metadataTokens(subject).includes('dng')) return true;
    }
    return String(title || '').toLowerCase().split(/[?#]/, 1)[0].endsWith('.dng');
}

function conversionEndpoints(parameters) {
    const match = String(parameters || '').match(/(?:converted\s+)?from\s+([^\s,;]+)\s+to\s+([^\s,;]+)/i);
    return match ? { from: match[1], to: match[2] } : null;
}

function isJpegReference(value) {
    const lower = String(value || '').trim().toLowerCase().split(';', 1)[0];
    if (lower === 'image/jpeg' || lower === 'image/jpg' || lower === 'jpeg' || lower === 'jpg') return true;
    const clean = lower.split(/[?#]/, 1)[0];
    return clean.endsWith('.jpg') || clean.endsWith('.jpeg');
}

function xmpSupportsCameraRawLineage(xmpLineage) {
    if (!xmpLineage || typeof xmpLineage !== 'object') return false;
    let rawConversion = false;
    let jpegConversion = false;
    for (const event of xmpLineage.history || []) {
        const action = String((event && event.action) || '').toLowerCase();
        if (action && action !== 'converted') continue;
        const endpoints = conversionEndpoints(event && event.parameters);
        if (!endpoints || !isDngReference({ format: endpoints.to })) continue;
        if (isJpegReference(endpoints.from)) jpegConversion = true;
        if (isCameraNativeRawValue(endpoints.from)) rawConversion = true;
    }
    if (jpegConversion) return false;
    if (rawConversion) return true;
    return hasCameraNativeRawExtension(xmpLineage.preserved_file_name);
}

// A raw ingredient asserts camera lineage only in a parentOf relationship —
// the asset is then a rendition of that parent. componentOf/inputTo
// ingredients are one input among several and can never vouch for the whole
// asset. Pre-v2 ingredients carry no relationship field; absent reads as
// parentOf, the legacy default. Camera-native proprietary raw is sufficient
// ingredient evidence. DNG is ambiguous and needs corroborating asset-bound
// XMP lineage; generic `.raw` is never sufficient by itself.
function isCameraRawContainer(ingredient, evidence = {}) {
    if (isDngReference(ingredient || {})) {
        if (evidence.asset_binding_validated !== true) return false;
        return xmpSupportsCameraRawLineage(evidence.xmp_lineage || evidence.xmpLineage);
    }
    return isCameraNativeRawReference(ingredient || {});
}

function isParentRelationship(ingredient) {
    const rel = ingredient && ingredient.relationship;
    return rel === undefined || rel === null || rel === 'parentOf';
}

function isMetadataAssertion(label) {
    const lower = (label || '').toLowerCase();
    return lower.includes('iptc') || lower.includes('photo-metadata') || (label || '').includes('CreativeWork');
}

// "ai" only as a whole token. Substring matching convicts "repaired" and "details".
function hasAiToken(value) {
    return /(?:^|[^a-z0-9])ai(?:[^a-z0-9]|$)/i.test(value || '');
}

function blobOf(action) {
    const name = ((action && action.action) || '').toLowerCase();
    const agent = agentName(action && action.softwareAgent).toLowerCase();
    let params = '';
    try { params = JSON.stringify(action && action.parameters || {}).toLowerCase(); } catch { params = ''; }
    return `${name} ${agent} ${params}`;
}

function isPartialGenerative(action) {
    const name = ((action && action.action) || '').toLowerCase();
    const text = blobOf(action);
    if (text.includes('generative fill') || text.includes('generative remove') || text.includes('generative expand')) {
        return true;
    }
    // Unnamed actions carry no evidence of being an EDIT — the generic
    // keyword scan cannot call them partial, so they fall through to the
    // whole-asset check, which is exactly where their explicit case lives.
    if (ORIGIN_ACTIONS.has(name) || name === '') return false;
    return text.includes('generative') || text.includes('firefly') || text.includes('text_to_image');
}

function isWholeAssetGenerative(action) {
    const name = ((action && action.action) || '').toLowerCase();
    if (!ORIGIN_ACTIONS.has(name) && name !== '') return false;
    const text = blobOf(action);
    if (text.includes('text_to_image') || text.includes('firefly') || text.includes('generative')) return true;
    const tools = ['dall-e', 'dalle', 'midjourney', 'stable diffusion'];
    return tools.some((t) => text.includes(t)) || hasAiToken(text);
}

function hint(code, reason) {
    return {
        code,
        label: DIGITAL_SOURCE_TYPE_LABELS[code] || code,
        basis: 'heuristic',
        reason,
    };
}

function signedEditHint(actions) {
    let enhanced = null;
    for (const action of actions) {
        const name = ((action && action.action) || '').toLowerCase();
        if (ORIGIN_ACTIONS.has(name) || name === '') continue;
        const hit = sourceTypeResult(action && action.digitalSourceType);
        if (!hit) continue;
        if (hit.code === 'compositeWithTrainedAlgorithmicMedia' || hit.code === 'trainedAlgorithmicMedia') {
            return {
                code: 'compositeWithTrainedAlgorithmicMedia',
                label: DIGITAL_SOURCE_TYPE_LABELS.compositeWithTrainedAlgorithmicMedia,
                basis: 'signed_action',
                reason: 'edit_action',
            };
        }
        if (!enhanced && hit.code === 'algorithmicallyEnhanced') {
            enhanced = { ...hit, basis: 'signed_action', reason: 'edit_action' };
        }
    }
    return enhanced;
}

function heuristicHint(c2paData, actions) {
    for (const action of actions) {
        if (isPartialGenerative(action)) return hint('compositeWithTrainedAlgorithmicMedia', 'action');
    }
    for (const action of actions) {
        if (isWholeAssetGenerative(action)) return hint('trainedAlgorithmicMedia', 'action');
    }
    const claim = (((c2paData.basic_info && c2paData.basic_info.claim_generator) || '') + '').toLowerCase();
    const tools = ['firefly', 'dall-e', 'dalle', 'midjourney', 'stable diffusion', 'generative fill', 'generative remove', 'generative'];
    if (tools.some((t) => claim.includes(t)) || hasAiToken(claim)) {
        const partial = actions.some((action) => !ORIGIN_ACTIONS.has((action.action || '').toLowerCase()) && action.action);
        return hint(partial ? 'compositeWithTrainedAlgorithmicMedia' : 'trainedAlgorithmicMedia', 'claim_generator');
    }
    return null;
}

export function classifyDigitalSource(c2paData, evidence = {}) {
    if (!c2paData || typeof c2paData !== 'object') {
        return { digital_source_type: { ...NOT_DECLARED }, inferred_hints: [] };
    }

    const actions = actionListFrom(c2paData);
    let headline = null;

    for (const action of actions) {
        const name = (action && action.action) || '';
        if (!ORIGIN_ACTIONS.has(name)) continue;
        const hit = sourceTypeResult(action && action.digitalSourceType);
        if (hit) {
            headline = { ...hit, basis: 'signed_action' };
            break;
        }
    }

    if (!headline) {
        for (const assertion of c2paData.assertions || []) {
            if (!isMetadataAssertion(assertion && assertion.label)) continue;
            const hit = declaredSourceType(assertion && assertion.data);
            if (hit) {
                headline = { ...hit, basis: 'signed_metadata' };
                break;
            }
        }
    }

    if (!headline) {
        for (const ingredient of c2paData.ingredients || []) {
            if (!isParentRelationship(ingredient)) continue;
            const declared = sourceTypeResult(ingredient && ingredient.digitalSourceType);
            if (declared) {
                headline = { ...declared, basis: 'ingredient' };
                break;
            }
        }
    }

    if (!headline) {
        for (const ingredient of c2paData.ingredients || []) {
            if (!isParentRelationship(ingredient) || !isCameraRawContainer(ingredient, evidence)) continue;
            // digitalCapture is the IPTC capture type for camera-origin
            // content; the (RAW) suffix on the label keeps the evidence grade
            // visible. basis "ingredient" discloses that this is signed
            // ingredient-chain evidence, not a declared source type.
            headline = { code: 'digitalCapture', label: 'Digital Camera (RAW)', basis: 'ingredient' };
            break;
        }
    }

    if (!headline) headline = { ...NOT_DECLARED };

    const found = signedEditHint(actions) || heuristicHint(c2paData, actions);
    const inferred_hints = found && found.code !== headline.code ? [found] : [];
    return { digital_source_type: headline, inferred_hints };
}

// Back-compat tuple. Prefer classifyDigitalSource.
export function getDigitalSourceType(c2paData) {
    const { digital_source_type: dst } = classifyDigitalSource(c2paData);
    return [dst.code, dst.label];
}
