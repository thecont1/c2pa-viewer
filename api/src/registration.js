// Manifest-only registration — the admission decision (docs/REGISTRATION-PLAN.md).
//
// POST /v1/manifests takes a bare C2PA Manifest Store (application/c2pa) with
// no asset. This module decides whether that store may enter the registry.
// It is pure: no Workers imports, no storage, the engine is injected — the
// same function runs under workerd and in the unit suite.
//
// Four settled decisions shape it (plan 002, D1–D4):
//
//   D1  Only stores signed by an ENROLLED signing certificate are accepted.
//       Enrolment is checked by the engine's own chain validation, run with
//       settings that contain nothing but one registrar's certificate — the
//       public C2PA and interim trust lists are deliberately absent, because
//       "trusted by the ecosystem" and "enrolled here" are different facts.
//   D2  Withdrawal is authorised by a secret the signing device generates.
//       Its SHA-256 commitment travels INSIDE the signed store (assertion
//       im.creds.withdrawal), so the authority to withdraw is bound to the
//       maker by the claim signature, not to whoever submitted the bytes.
//   D3  The registry refuses any store carrying thumbnails, location or
//       camera metadata, identity, or filename titles. The profile is an
//       allowlist over the raw JUMBF box tree plus the decoded content, so a
//       label the engine does not surface still cannot enter.
//   D4  Retention differs by origin; that is storage policy (resolution.js).
//
// Validation of a bare store: with no asset, the hard binding cannot be
// checked and the engine reports exactly that (assertion.dataHash.mismatch
// and siblings). Every other check — claim signature, certificate validity,
// assertion hashes against the claim — runs normally. Admission therefore
// requires claimSignature.validated + signingCredential.trusted and permits
// no failure code other than the absent-asset hard-binding mismatch.

export const PROFILE_SHARE_MINIMAL_V1 = 'share-minimal-v1';
export const WITHDRAWAL_ASSERTION_LABEL = 'im.creds.withdrawal';

// Signed content (assertion store + claim) is capped independently of the
// registrar's whole-store cap: certificate chains and timestamp tokens vary
// by an order of magnitude, the signed content of a minimal manifest does
// not. 4 KiB leaves 2x headroom over the reference shape and no room for a
// thumbnail under any label.
export const MAX_SIGNED_CONTENT_BYTES = 4096;
export const DEFAULT_MAX_STORE_BYTES = 32 * 1024;
export const ABSOLUTE_MAX_STORE_BYTES = 256 * 1024;
export const MAX_ACTIVE_REGISTRARS = 32;

// Failure codes that mean "the asset is not here", nothing more.
const ABSENT_ASSET_FAILURES = new Set([
    'assertion.dataHash.mismatch',
    'assertion.bmffHash.mismatch',
    'assertion.boxesHash.mismatch',
]);

const HARD_BINDING_LABELS = new Set(['c2pa.hash.data', 'c2pa.hash.boxes', 'c2pa.hash.bmff.v3']);
const ACTIONS_LABELS = new Set(['c2pa.actions.v2']);
const INGREDIENT_LABELS = new Set(['c2pa.ingredient.v3']);
const SOFT_BINDING_LABEL = 'c2pa.soft-binding';

// TrustMark payload schemas: the numeric code is Adobe's reference encoding
// (adobe/trustmark c2pa_watermark_example.py, str(Encoding)+"*"+bits); the
// name is the spelling this registry's own fixtures used before. Both are
// admitted. BCH_SUPER (code 0, 40 data bits) is refused: 2^40 identifiers
// collide by chance at registry scale, and a collision here is a wrong
// manifest shown for someone's photograph.
const TRUSTMARK_SCHEMAS = new Map([
    ['1', 61], ['BCH_5', 61],
    ['2', 68], ['BCH_4', 68],
    ['3', 75], ['BCH_3', 75],
]);

// A title is "neutral" only when it comes from a closed vocabulary. Free
// text cannot be told apart from a filename, and a filename is the one
// piece of personal text people do not realise they are publishing.
const NEUTRAL_TITLE = /^(photograph|image|source)(\.(jpe?g|png|webp|heic|heif|avif|tiff?))?$/;
const INSTANCE_ID = /^xmp[:.]iid:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// C2PA 2.5 Technical Specification, Table 4 "List of pre-defined actions",
// complete (names it marks deprecated are still defined). A name outside it
// is free text under a c2pa. prefix.
const ACTION_NAMES = new Set([
    'c2pa.addedText', 'c2pa.adjustedColor', 'c2pa.changedSpeed', 'c2pa.color_adjustments',
    'c2pa.converted', 'c2pa.created', 'c2pa.cropped', 'c2pa.deleted',
    'c2pa.drawing', 'c2pa.dubbed', 'c2pa.edited', 'c2pa.edited.metadata',
    'c2pa.enhanced', 'c2pa.filtered', 'c2pa.mastered', 'c2pa.mixed',
    'c2pa.modified', 'c2pa.opened', 'c2pa.orientation', 'c2pa.placed',
    'c2pa.published', 'c2pa.redacted', 'c2pa.remixed', 'c2pa.removed',
    'c2pa.rendered', 'c2pa.repackaged', 'c2pa.resized', 'c2pa.resized.proportional',
    'c2pa.reviewed', 'c2pa.transcoded', 'c2pa.translated', 'c2pa.trimmed',
    'c2pa.unknown', 'c2pa.watermarked', 'c2pa.watermarked.bound', 'c2pa.watermarked.unbound',
]);
const SELF_URL = /^self#jumbf=[A-Za-z0-9._:/-]{1,200}$/;
const DIGITAL_SOURCE_TYPE = /^https?:\/\/(cv\.iptc\.org\/newscodes\/digitalsourcetype|c2pa\.org\/digitalsourcetype)\/[A-Za-z]{1,64}$/;
const MIME = /^image\/[a-z0-9.+-]{1,32}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const MANIFEST_KEYS = new Set(['claim_generator_info', 'title', 'instance_id', 'format', 'ingredients', 'assertions', 'signature_info', 'label', 'claim_version']);
const INGREDIENT_KEYS = new Set(['title', 'format', 'instance_id', 'relationship', 'label']);
const ACTION_KEYS = new Set(['action', 'when', 'softwareAgent', 'digitalSourceType', 'parameters']);
const ACTION_PARAMETER_KEYS = new Set(['ingredients', 'ingredientIds', 'relatedAssertions']);

// ------------------------------------------------------------ JUMBF walk --

// A box header at `off`: { type, start, bodyStart, end }, or null when the
// header is truncated or the declared length leaves the parent.
function boxAt(u8, view, off, limit) {
    if (off + 8 > limit) return null;
    let len = view.getUint32(off);
    const type = String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7]);
    let header = 8;
    if (len === 1) {
        if (off + 16 > limit) return null;
        const hi = view.getUint32(off + 8);
        if (hi !== 0) return null;
        len = view.getUint32(off + 12);
        header = 16;
    } else if (len === 0) {
        // "extends to end of file" has no place inside a store that must
        // account for every byte.
        return null;
    }
    if (len < header || off + len > limit) return null;
    return { type, start: off, bodyStart: off + header, end: off + len };
}

// The children of a superbox, exhaustively: any byte not covered by a
// well-formed child is a structural failure (null).
function children(u8, view, from, to) {
    const out = [];
    let off = from;
    while (off < to) {
        const box = boxAt(u8, view, off, to);
        if (!box) return null;
        out.push(box);
        off = box.end;
    }
    return off === to ? out : null;
}

// Description box: 16-byte type UUID, toggles, optional label, optional id,
// optional signature, optional private box. Returns null on anything that
// does not parse exactly.
function describe(u8, view, box) {
    if (!box || box.type !== 'jumd') return null;
    let off = box.bodyStart;
    if (off + 17 > box.end) return null;
    const kind = String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
    const toggles = u8[off + 16];
    off += 17;
    let label = null;
    if (toggles & 0x02) {
        let end = off;
        while (end < box.end && u8[end] !== 0) end++;
        if (end >= box.end) return null;
        label = new TextDecoder('utf-8', { fatal: false }).decode(u8.subarray(off, end));
        off = end + 1;
    }
    if (toggles & 0x04) off += 4;
    if (toggles & 0x08) off += 32;
    let privateBox = null;
    if (toggles & 0x10) {
        privateBox = boxAt(u8, view, off, box.end);
        if (!privateBox) return null;
        off = privateBox.end;
    }
    if (off !== box.end) return null;
    return { kind, label, privateBox, toggles };
}

// inspectStore — the structural half of the profile, over raw bytes.
// Returns { ok, violations[], labels[], activeLabel, signedContentBytes }.
export function inspectStore(storeBytes) {
    const u8 = storeBytes instanceof Uint8Array ? storeBytes : new Uint8Array(storeBytes);
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const violations = [];
    const fail = (v) => ({ ok: false, violations: [v], labels: [], activeLabel: null, signedContentBytes: 0 });

    const top = boxAt(u8, view, 0, u8.length);
    if (!top || top.type !== 'jumb' || top.end !== u8.length) {
        return fail('store.framing: the body is not exactly one JUMBF superbox');
    }
    const topKids = children(u8, view, top.bodyStart, top.end);
    if (!topKids || !topKids.length) return fail('store.framing: malformed box tree');
    const topDesc = describe(u8, view, topKids[0]);
    if (!topDesc || topDesc.kind !== 'c2pa' || topDesc.label !== 'c2pa' || topDesc.privateBox) {
        return fail('store.framing: not a C2PA manifest store');
    }
    const manifests = topKids.slice(1);
    if (manifests.length !== 1 || manifests[0].type !== 'jumb') {
        return fail(`store.manifests: exactly one manifest is admitted, found ${manifests.length}`);
    }

    const mKids = children(u8, view, manifests[0].bodyStart, manifests[0].end);
    const mDesc = mKids && describe(u8, view, mKids[0]);
    if (!mDesc || mDesc.privateBox) return fail('store.framing: malformed manifest box');
    if (mDesc.kind !== 'c2ma') {
        return fail('store.manifests: only a standard manifest is admitted (no update manifests)');
    }

    const parts = new Map();
    for (const kid of mKids.slice(1)) {
        if (kid.type !== 'jumb') return fail('store.framing: unexpected box inside the manifest');
        const kk = children(u8, view, kid.bodyStart, kid.end);
        const kd = kk && describe(u8, view, kk[0]);
        if (!kd || kd.privateBox || !kd.label) return fail('store.framing: malformed manifest part');
        if (parts.has(kd.label)) return fail(`store.parts: duplicate ${kd.label}`);
        parts.set(kd.label, { box: kid, kids: kk.slice(1), kind: kd.kind });
    }
    for (const label of parts.keys()) {
        if (!['c2pa.assertions', 'c2pa.claim.v2', 'c2pa.signature'].includes(label)) {
            violations.push(`store.parts: ${label} is not admitted`);
        }
    }
    for (const required of ['c2pa.assertions', 'c2pa.claim.v2', 'c2pa.signature']) {
        if (!parts.has(required)) violations.push(`store.parts: ${required} is required`);
    }
    if (violations.length) return { ok: false, violations, labels: [], activeLabel: mDesc.label, signedContentBytes: 0 };

    for (const single of ['c2pa.claim.v2', 'c2pa.signature']) {
        const part = parts.get(single);
        if (part.kids.length !== 1 || part.kids[0].type !== 'cbor') {
            violations.push(`store.parts: ${single} must hold exactly one CBOR box`);
        }
    }

    const labels = [];
    for (const kid of parts.get('c2pa.assertions').kids) {
        if (kid.type !== 'jumb') { violations.push('assertions: unexpected box in the assertion store'); continue; }
        const kk = children(u8, view, kid.bodyStart, kid.end);
        const kd = kk && describe(u8, view, kk[0]);
        if (!kd || !kd.label) { violations.push('assertions: malformed assertion box'); continue; }
        labels.push(kd.label);
        // The only private box an assertion may carry is its hash salt.
        if (kd.privateBox) {
            const size = kd.privateBox.end - kd.privateBox.start;
            if (kd.privateBox.type !== 'c2sh' || size > 40) {
                violations.push(`assertions: ${kd.label} carries a private box other than a salt`);
            }
        }
        // One CBOR payload — embedded files (bfdb/bidb), JSON, UUID and
        // nested boxes are how thumbnails and sidecar data travel.
        const content = kk.slice(1);
        if (content.length !== 1 || content[0].type !== 'cbor') {
            violations.push(`assertions: ${kd.label} is not a single CBOR assertion`);
        }
    }

    const count = (set) => labels.filter((l) => set.has(l)).length;
    const allowed = (l) => HARD_BINDING_LABELS.has(l) || ACTIONS_LABELS.has(l) || INGREDIENT_LABELS.has(l)
        || l === SOFT_BINDING_LABEL || l === WITHDRAWAL_ASSERTION_LABEL;
    for (const l of labels) {
        if (!allowed(l)) violations.push(`assertions: ${l} is not admitted by ${PROFILE_SHARE_MINIMAL_V1}`);
    }
    if (count(HARD_BINDING_LABELS) !== 1) violations.push('assertions: exactly one hard binding is required');
    if (count(ACTIONS_LABELS) !== 1) violations.push('assertions: exactly one c2pa.actions.v2 is required');
    if (labels.filter((l) => l === SOFT_BINDING_LABEL).length !== 1) violations.push('assertions: exactly one c2pa.soft-binding is required');
    if (count(INGREDIENT_LABELS) > 1) violations.push('assertions: at most one ingredient is admitted');
    if (labels.filter((l) => l === WITHDRAWAL_ASSERTION_LABEL).length > 1) violations.push(`assertions: at most one ${WITHDRAWAL_ASSERTION_LABEL} is admitted`);

    const assertionsBox = parts.get('c2pa.assertions').box;
    const claimBox = parts.get('c2pa.claim.v2').box;
    const signedContentBytes = (assertionsBox.end - assertionsBox.start) + (claimBox.end - claimBox.start);
    if (signedContentBytes > MAX_SIGNED_CONTENT_BYTES) {
        violations.push(`store.size: signed content is ${signedContentBytes} bytes, the profile admits ${MAX_SIGNED_CONTENT_BYTES}`);
    }

    return { ok: violations.length === 0, violations, labels, activeLabel: mDesc.label, signedContentBytes };
}

// --------------------------------------------------------- content checks --

function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

function bytesOf(v) {
    if (v instanceof Uint8Array) return v;
    if (Array.isArray(v) && v.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return Uint8Array.from(v);
    return null;
}

function unknownKeys(obj, allowed) {
    return Object.keys(obj).filter((k) => !allowed.has(k));
}

function shortStrings(obj, what, out) {
    const entries = Object.entries(obj);
    if (entries.length > 8) out.push(`${what}: too many fields`);
    for (const [k, v] of entries) {
        if (k.length > 64 || typeof v !== 'string' || v.length > 96) {
            out.push(`${what}: ${k.slice(0, 64)} must be a short string`);
        }
    }
}

function hashedUris(list, what, out) {
    if (!Array.isArray(list) || list.length > 4) { out.push(`${what}: must be a short list`); return []; }
    const urls = [];
    for (const ref of list) {
        if (typeof ref === 'string') {
            if (ref.length > 128) out.push(`${what}: identifier too long`);
            continue;
        }
        if (!isPlainObject(ref) || unknownKeys(ref, new Set(['url', 'hash', 'alg'])).length
            || typeof ref.url !== 'string' || !SELF_URL.test(ref.url)) {
            out.push(`${what}: not a reference into this manifest`);
            continue;
        }
        urls.push(ref.url);
    }
    return urls;
}

// Does a hashed-URI url name the active manifest's c2pa.soft-binding?
function referencesSoftBinding(url, activeLabel) {
    const path = url.slice(url.indexOf('jumbf=') + 6).replace(/\/+$/, '');
    if (path === `c2pa.assertions/${SOFT_BINDING_LABEL}`) return true;
    return !!activeLabel && path === `/c2pa/${activeLabel}/c2pa.assertions/${SOFT_BINDING_LABEL}`;
}

// checkProfile — the content half, over the engine's decoded manifest.
// Returns { violations[], declarations[], withdrawalCommitment }.
export function checkProfile(manifest, { activeLabel, algorithms }) {
    const out = [];
    const result = { violations: out, declarations: [], withdrawalCommitment: null };
    if (!isPlainObject(manifest)) { out.push('manifest: unreadable'); return result; }

    for (const k of unknownKeys(manifest, MANIFEST_KEYS)) out.push(`manifest: ${k} is not admitted`);
    if (manifest.claim_version !== 2) out.push('manifest: a version 2 claim is required');
    if (manifest.title != null && !(typeof manifest.title === 'string' && NEUTRAL_TITLE.test(manifest.title))) {
        out.push('manifest.title: only a neutral title is admitted (photograph, image or source, with an image extension)');
    }
    if (manifest.instance_id != null && !(typeof manifest.instance_id === 'string' && INSTANCE_ID.test(manifest.instance_id))) {
        out.push('manifest.instance_id: must be an xmp:iid UUID');
    }
    if (manifest.format != null && !(typeof manifest.format === 'string' && MIME.test(manifest.format))) {
        out.push('manifest.format: must be an image media type');
    }
    const generators = Array.isArray(manifest.claim_generator_info) ? manifest.claim_generator_info : [];
    if (generators.length < 1 || generators.length > 2) out.push('manifest.claim_generator_info: one or two entries are required');
    for (const g of generators) {
        if (!isPlainObject(g)) { out.push('manifest.claim_generator_info: malformed'); continue; }
        shortStrings(g, 'manifest.claim_generator_info', out);
    }

    // --- ingredient: at most one manifest-less parent ---
    const ingredients = Array.isArray(manifest.ingredients) ? manifest.ingredients : [];
    if (ingredients.length > 1) out.push('ingredients: at most one is admitted');
    for (const ing of ingredients) {
        if (!isPlainObject(ing)) { out.push('ingredients: malformed'); continue; }
        for (const k of unknownKeys(ing, INGREDIENT_KEYS)) out.push(`ingredients: ${k} is not admitted`);
        if (ing.relationship !== 'parentOf') out.push('ingredients: only a parentOf ingredient is admitted');
        if (ing.title != null && !(typeof ing.title === 'string' && NEUTRAL_TITLE.test(ing.title))) {
            out.push('ingredients.title: only a neutral title is admitted');
        }
        if (ing.format != null && !(typeof ing.format === 'string' && MIME.test(ing.format))) out.push('ingredients.format: must be an image media type');
        if (ing.instance_id != null && !(typeof ing.instance_id === 'string' && INSTANCE_ID.test(ing.instance_id))) {
            out.push('ingredients.instance_id: must be an xmp:iid UUID');
        }
    }

    // --- assertions the engine surfaces ---
    let softBinding = null;
    let actions = null;
    let withdrawal = null;
    for (const a of Array.isArray(manifest.assertions) ? manifest.assertions : []) {
        if (!isPlainObject(a) || typeof a.label !== 'string') { out.push('assertions: malformed'); continue; }
        if (a.label === SOFT_BINDING_LABEL) softBinding = a.data;
        else if (ACTIONS_LABELS.has(a.label)) actions = a.data;
        else if (a.label === WITHDRAWAL_ASSERTION_LABEL) withdrawal = a.data;
        // Anything else was already refused by label in inspectStore.
    }

    // --- soft binding: one whole-image TrustMark value ---
    if (!isPlainObject(softBinding)) {
        out.push('soft-binding: unreadable');
    } else {
        for (const k of unknownKeys(softBinding, new Set(['alg', 'blocks']))) out.push(`soft-binding: ${k} is not admitted`);
        const alg = softBinding.alg;
        const listed = typeof alg === 'string' && isPlainObject(algorithms)
            && Object.prototype.hasOwnProperty.call(algorithms, alg) && algorithms[alg].type === 'watermark';
        if (!listed || !alg.startsWith('com.adobe.trustmark.')) {
            out.push('soft-binding.alg: must be a TrustMark watermark on the C2PA soft binding algorithm list');
        }
        const blocks = Array.isArray(softBinding.blocks) ? softBinding.blocks : [];
        if (blocks.length !== 1) {
            out.push('soft-binding.blocks: exactly one block is admitted');
        } else {
            const block = blocks[0];
            if (!isPlainObject(block)) {
                out.push('soft-binding.blocks: malformed');
            } else {
                for (const k of unknownKeys(block, new Set(['scope', 'value']))) out.push(`soft-binding.blocks: ${k} is not admitted`);
                if (!isPlainObject(block.scope) || Object.keys(block.scope).length !== 0) {
                    out.push('soft-binding.scope: only a whole-image binding is admitted');
                }
                const value = bytesOf(block.value);
                let text = null;
                if (value && value.length <= 128 && value.every((b) => b >= 0x20 && b < 0x7f)) {
                    text = String.fromCharCode(...value);
                }
                const m = text && /^([A-Z0-9_]{1,10})\*([01]+)$/.exec(text);
                const bits = m && TRUSTMARK_SCHEMAS.get(m[1]);
                if (!m) {
                    out.push('soft-binding.value: must be "<schema>*<bits>" (TrustMark reference encoding)');
                } else if (!bits) {
                    out.push('soft-binding.value: schema must be BCH_5, BCH_4 or BCH_3 (codes 1, 2, 3); 40-bit BCH_SUPER identifiers are refused');
                } else if (m[2].length !== bits) {
                    out.push(`soft-binding.value: schema ${m[1]} carries ${bits} bits, found ${m[2].length}`);
                } else if (listed) {
                    result.declarations.push({ alg, block_values: [value] });
                }
            }
        }
    }

    // --- actions: C2PA actions only, and the bound-watermark declaration ---
    let bound = false;
    if (!isPlainObject(actions) || !Array.isArray(actions.actions)) {
        out.push('actions: unreadable');
    } else {
        for (const k of unknownKeys(actions, new Set(['actions', 'allActionsIncluded']))) out.push(`actions: ${k} is not admitted`);
        if (actions.actions.length < 1 || actions.actions.length > 16) out.push('actions: between 1 and 16 actions are admitted');
        for (const act of actions.actions) {
            if (!isPlainObject(act) || typeof act.action !== 'string' || !ACTION_NAMES.has(act.action)) {
                out.push('actions: only C2PA-defined actions are admitted');
                continue;
            }
            for (const k of unknownKeys(act, ACTION_KEYS)) out.push(`actions.${act.action}: ${k} is not admitted`);
            if (act.when != null && !(typeof act.when === 'string' && act.when.length <= 40)) out.push(`actions.${act.action}: when must be a timestamp`);
            if (act.digitalSourceType != null && !(typeof act.digitalSourceType === 'string' && DIGITAL_SOURCE_TYPE.test(act.digitalSourceType))) {
                out.push(`actions.${act.action}: digitalSourceType must be an IPTC or C2PA source type`);
            }
            if (act.softwareAgent != null) {
                if (isPlainObject(act.softwareAgent)) shortStrings(act.softwareAgent, `actions.${act.action}.softwareAgent`, out);
                else if (!(typeof act.softwareAgent === 'string' && act.softwareAgent.length <= 96)) out.push(`actions.${act.action}: softwareAgent must be a short string`);
            }
            let related = [];
            if (act.parameters != null) {
                if (!isPlainObject(act.parameters)) {
                    out.push(`actions.${act.action}: malformed parameters`);
                } else {
                    for (const k of unknownKeys(act.parameters, ACTION_PARAMETER_KEYS)) out.push(`actions.${act.action}.parameters: ${k} is not admitted`);
                    for (const k of ['ingredients', 'ingredientIds']) {
                        if (act.parameters[k] != null) hashedUris(act.parameters[k], `actions.${act.action}.${k}`, out);
                    }
                    if (act.parameters.relatedAssertions != null) {
                        related = hashedUris(act.parameters.relatedAssertions, `actions.${act.action}.relatedAssertions`, out);
                    }
                }
            }
            if (act.action === 'c2pa.watermarked.bound' && related.some((url) => referencesSoftBinding(url, activeLabel))) bound = true;
        }
    }
    if (!bound) out.push('actions: a c2pa.watermarked.bound action referencing the soft binding is required');

    // --- withdrawal commitment (optional; without it the store is not
    // withdrawable through the API) ---
    if (withdrawal != null) {
        if (!isPlainObject(withdrawal) || unknownKeys(withdrawal, new Set(['alg', 'hash'])).length
            || withdrawal.alg !== 'sha256' || typeof withdrawal.hash !== 'string' || !SHA256_HEX.test(withdrawal.hash)) {
            out.push(`${WITHDRAWAL_ASSERTION_LABEL}: must be { alg: "sha256", hash: <64 lowercase hex> }`);
        } else {
            result.withdrawalCommitment = withdrawal.hash;
        }
    }

    return result;
}

// ------------------------------------------------------------- admission --

// Engine settings holding ONE registrar's certificate and nothing else.
//   issuer scope: the certificate is a trust anchor — any leaf it issued chains
//   leaf scope:   the certificate is on the allowed list — only that leaf
export function registrarSettings(registrar, trustConfig) {
    const trust = registrar.scope === 'leaf'
        ? { allowed_list: registrar.cert_pem }
        : { trust_anchors: registrar.cert_pem };
    if (trustConfig) trust.trust_config = trustConfig;
    return { trust, verify: { verify_trust: true, remote_manifest_fetch: false } };
}

function codes(list) {
    return (Array.isArray(list) ? list : []).map((s) => (typeof s === 'string' ? s : s && s.code)).filter(Boolean);
}

function refusal(status, code, detail, extra = {}) {
    return { ok: false, status, code, detail, ...extra };
}

// admitStore — the whole decision.
//
//   engine      { read(bytes, mime, settings) -> null | { store, dispose() } }
//   registrars  active sb_registrars rows: { id, scope, cert_pem, profile,
//               max_store_bytes }
//   algorithms  the vendored soft binding algorithm index (alg -> entry)
//
// Resolves to { ok: true, registrar, declarations, withdrawalCommitment,
// meta } or { ok: false, status, code, detail, violations? }.
export async function admitStore({ engine, storeBytes, registrars, algorithms, trustConfig }) {
    const u8 = storeBytes instanceof Uint8Array ? storeBytes : new Uint8Array(storeBytes || []);
    if (!u8.length) return refusal(400, 'invalid_request', 'The request body must be a C2PA Manifest Store.');
    if (u8.length > ABSOLUTE_MAX_STORE_BYTES) {
        return refusal(413, 'payload_too_large', `A registered manifest store may not exceed ${ABSOLUTE_MAX_STORE_BYTES} bytes.`);
    }
    const active = (registrars || []).slice(0, MAX_ACTIVE_REGISTRARS);
    if (!active.length) return refusal(403, 'registrar_not_enrolled', 'No signing certificate is enrolled on this deployment.');

    // Structure first: it is the cheapest check and gives the most useful
    // refusal — a thumbnail is a profile violation whoever signed it.
    const shape = inspectStore(u8);
    if (!shape.ok && shape.violations.some((v) => v.startsWith('store.framing'))) {
        return refusal(400, 'invalid_request', 'The request body is not a single C2PA Manifest Store.', { violations: shape.violations });
    }

    // Enrolment: one read per registrar, each under settings that hold only
    // that registrar's certificate. The first registrar whose settings make
    // the signing credential trusted is the store's registrar.
    let matched = null;
    let lastStore = null;
    for (const registrar of active) {
        let handle;
        try {
            handle = await engine.read(u8, 'application/c2pa', registrarSettings(registrar, trustConfig));
        } catch (e) {
            return refusal(400, 'invalid_request', 'The manifest store could not be read.', {
                violations: [`store.read: ${String(e && e.message ? e.message : e).slice(0, 200)}`],
            });
        }
        if (!handle) return refusal(400, 'invalid_request', 'The request body holds no manifest.');
        const store = handle.store;
        // The decoded store is plain data; nothing below needs the reader.
        try { handle.dispose(); } catch { }
        lastStore = store;
        const results = (store.validation_results && store.validation_results.activeManifest) || {};
        const success = codes(results.success);
        if (!success.includes('claimSignature.validated')) break; // no registrar can fix that
        if (success.includes('signingCredential.trusted')) { matched = { registrar, store, results }; break; }
    }

    const lastResults = (lastStore && lastStore.validation_results && lastStore.validation_results.activeManifest) || {};
    if (!codes(lastResults.success).includes('claimSignature.validated')) {
        return refusal(422, 'manifest_invalid', 'The claim signature did not validate.', {
            validation_codes: codes(lastResults.failure),
        });
    }
    if (!matched) {
        return refusal(403, 'registrar_not_enrolled', 'The store is validly signed, but its signing certificate is not enrolled with this registry.');
    }

    const { registrar, store, results } = matched;
    const failures = codes(results.failure);
    const disqualifying = failures.filter((c) => !ABSENT_ASSET_FAILURES.has(c));
    if (disqualifying.length || !codes(results.success).includes('claimSignature.insideValidity')) {
        return refusal(422, 'manifest_invalid', 'The manifest store failed validation.', {
            validation_codes: disqualifying.length ? disqualifying : ['claimSignature.outsideValidity'],
        });
    }

    const manifests = store.manifests || {};
    const manifest = manifests[store.active_manifest];
    const content = checkProfile(manifest, { activeLabel: store.active_manifest, algorithms });
    const violations = [...shape.violations, ...content.violations];
    if (Object.keys(manifests).length !== 1) violations.unshift('store.manifests: exactly one manifest is admitted');
    if ((registrar.profile || PROFILE_SHARE_MINIMAL_V1) !== PROFILE_SHARE_MINIMAL_V1) {
        violations.unshift(`registrar: unknown profile ${registrar.profile}`);
    }
    if (violations.length || !content.declarations.length) {
        return refusal(422, 'profile_violation', `The store does not meet the ${PROFILE_SHARE_MINIMAL_V1} registration profile.`, {
            profile: PROFILE_SHARE_MINIMAL_V1,
            violations: [...new Set(violations)].slice(0, 20),
        });
    }

    // The size cap comes after the profile on purpose: an oversized store is
    // almost always oversized BECAUSE of something the profile names (a
    // thumbnail, an embedded ingredient manifest), and that is the answer a
    // generator can act on.
    const cap = Math.min(Number(registrar.max_store_bytes) || DEFAULT_MAX_STORE_BYTES, ABSOLUTE_MAX_STORE_BYTES);
    if (u8.length > cap) {
        return refusal(413, 'payload_too_large', `This registrar may register manifest stores of up to ${cap} bytes.`, {
            max_store_bytes: cap,
        });
    }

    const generator = (manifest.claim_generator_info || [])[0] || {};
    const signature = manifest.signature_info || {};
    return {
        ok: true,
        registrar,
        profile: PROFILE_SHARE_MINIMAL_V1,
        declarations: content.declarations,
        withdrawalCommitment: content.withdrawalCommitment,
        meta: {
            active_label: store.active_manifest || null,
            instance_id: manifest.instance_id || null,
            claim_generator: [generator.name, generator.version].filter(Boolean).join(' ') || null,
            signer_cn: signature.common_name || null,
            signed_at: signature.time || null,
            // What registration established: the signature and the enrolled
            // credential. The hard binding is unverifiable without the asset
            // and is recorded as such, never as Valid.
            validation_state: 'SignatureOnly',
            trust_basis: 'registrar',
        },
    };
}
