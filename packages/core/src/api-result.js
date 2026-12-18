// Public API result mapper — pure functions, no I/O.
//
// toApiResult(analysis, opts) reshapes the internal analyzeBytes() output
// into the public /v1 VerifyResult contract (see api/openapi.yaml).
//
// Field provenance (internal -> public):
//   id                     <- opts.id (caller-supplied, e.g. "ver_…")
//   engine.name/version    <- opts.engine.{name,version} (caller-supplied)
//   engine.trust_lists     <- analysis.c2pa.trust.lists
//                             ({c2pa:{commit,date}, itl:{fetched_at}}),
//                             nulls when trust was not evaluated
//   status                 <- analysis.c2pa.trust.state:
//                             Trusted->trusted, Valid->valid_untrusted,
//                             Invalid->invalid, none->no_manifest
//                             (falls back to analysis.validation.state when
//                             the trust block is absent)
//   trust.basis            <- analysis.c2pa.trust.basis
//                             ("c2pa_trust_list"|"interim_trust_list"|"none"|null)
//   validation.state       <- analysis.validation.state (manifest store
//                             validation_state: Valid|Invalid|Trusted|null)
//   validation.{success,informational,failure} <- analysis.validation.results
//                             buckets, Code = {code, explanation, url?}
//   active_manifest.label            <- analysis.manifest.label
//                             (store.active_manifest)
//   active_manifest.claim_generator  <- c2pa_data.basic_info.claim_generator
//   active_manifest.signer           <- c2pa_data.signature_info:
//                             issuer<-issuer, common_name<-common_name,
//                             serial_number<-cert_serial_number,
//                             signed_at<-time
//   active_manifest.digital_source_type <- c2pa_data.digital_source_type
//   active_manifest.author           <- c2pa_data.author_info (null when empty)
//   active_manifest.actions          <- c2pa_data.actions
//   active_manifest.ingredients      <- c2pa_data.ingredients
//   provenance             <- analysis.c2pa.provenance (passthrough, includes
//                             the "Signer Trust" row when trust ran)
//   metadata.exif          <- analysis.exif.exif        (include: "exif")
//   metadata.iptc          <- analysis.exif.iptc        (include: "iptc")
//   metadata.gps           <- analysis.exif.gps, null when strip_gps
//                             (include: "gps"); GPS keys never appear in
//                             exif/iptc by construction (verified: the EXIF
//                             tag allowlist and IPTC map contain no GPS fields)
//   metadata.dimensions    <- analysis.exif.{width,height} (always present)
//   asset.sha256           <- analysis.asset.sha256 (computed by analyzeBytes)
//   asset.mime/bytes       <- analysis.asset.{mime,bytes}
//   asset.width/height     <- analysis.exif.{width,height} (null if unknown)
//   thumbnails             <- analysis.c2pa.thumbnails (include: "thumbnails"):
//                             claim_thumbnail (b64) -> {mime,data_base64},
//                             ingredient_thumbnail (b64) ->
//                             ingredient_thumbnails:[{mime,data_base64}]
//   raw_manifest           <- analysis.c2pa.c2pa_data (include: "raw_manifest")
//
// include is a subset of ["exif","iptc","gps","thumbnails","raw_manifest","chain"];
// default ["exif","iptc","thumbnails"]. Sections not listed are omitted.

import { emptyC2paResult, claimGeneratorDisplay } from './c2pa.js';

export async function sha256Hex(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const digest = await crypto.subtle.digest('SHA-256', u8);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const API_INCLUDE = new Set(['exif', 'iptc', 'gps', 'thumbnails', 'raw_manifest', 'chain']);

function normalizeInclude(include) {
    const list = Array.isArray(include) && include.length ? include : ['exif', 'iptc', 'thumbnails'];
    return new Set(list.filter((s) => API_INCLUDE.has(s)));
}

export function statusFromTrust(c2pa, validation) {
    const state = c2pa.trust && c2pa.trust.state !== undefined ? c2pa.trust.state : null;
    if (state === 'Trusted') return 'trusted';
    if (state === 'Valid') return 'valid_untrusted';
    if (state === 'Invalid') return 'invalid';
    if (state === null && c2pa.c2pa_data) {
        // Trust block absent (anchors not supplied): fall back to the
        // manifest store's own validation_state.
        const vs = validation && validation.state;
        if (vs === 'Trusted') return 'trusted';
        if (vs === 'Valid') return 'valid_untrusted';
        if (vs === 'Invalid') return 'invalid';
    }
    return 'no_manifest';
}

// Sniff the image MIME of a base64 thumbnail payload from its magic bytes.
function thumbMime(dataBase64) {
    try {
        const bin = atob(dataBase64.slice(0, 64));
        const b = [...bin].map((c) => c.charCodeAt(0));
        if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
        if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
        if (b[0] === 0x47 && b[1] === 0x49) return 'image/gif';
        if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45) return 'image/webp';
    } catch { }
    return 'application/octet-stream';
}

function nonEmpty(obj) {
    return obj && typeof obj === 'object' && Object.keys(obj).length > 0;
}

// strip_gps contract: when true, no GPS data may appear anywhere in the
// response. raw_manifest carries the full assertion payloads, and a signed
// asset can embed coordinates inside assertions (an stds.exif assertion's
// GPS* fields, a schema.org GeoCoordinates, or a custom assertion), so the
// manifest copy is redacted here. The documented rule: drop every object key
// — at any depth — whose final namespace component starts with "gps" or is
// exactly latitude/longitude (case-insensitive). Keys are matched on the
// part after the last ':' so namespaced forms like exif:GPSLatitude go too.
function isGpsKey(key) {
    const final = String(key).split(':').pop().toLowerCase();
    return final.startsWith('gps') || final === 'latitude' || final === 'longitude';
}

export function redactGpsDeep(value) {
    if (Array.isArray(value)) return value.map(redactGpsDeep);
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (isGpsKey(k)) continue;
            out[k] = redactGpsDeep(v);
        }
        return out;
    }
    return value;
}

// Project the runner-assembled recovery verdict into the public shape.
// When a candidate validates, the recovered manifest's analysis is itself
// projected — recursively, through this same projection, so consumers read
// recovered provenance in exactly the shape they already parse. Recursion
// depth is structurally capped at one: a sidecar-driven analysis never
// emits recovery_decode (the manifest is present), so a recovered result
// can never itself carry recovery.
function projectRecovery(recovery, { engine, include, strip_gps } = {}) {
    if (!recovery || typeof recovery !== 'object' || typeof recovery.status !== 'string') return null;
    const out = {
        status: recovery.status,
        manifest_id: recovery.manifest_id ?? null,
        alg: recovery.alg ?? null,
        candidates_tested: recovery.candidates_tested ?? 0,
        // Every validated candidate, not just the attributed one: watermark
        // payload bits are copyable, so a colliding declaration can validate
        // exactly as well as the genuine record. Attribution is a ranked
        // preference; this array is the transparency that keeps it honest.
        candidates_validated: Array.isArray(recovery.candidates_validated)
            ? recovery.candidates_validated.map((cand) => ({
                manifest_id: cand && cand.manifest_id != null ? cand.manifest_id : null,
                hard_binding_validated: !!(cand && cand.hard_binding_validated),
                validation: cand && cand.validation != null ? cand.validation : null,
            }))
            : [],
        detail: recovery.detail ?? null,
        validation: recovery.validation ?? null,
        recovered_result: null,
    };
    if (recovery.status === 'recovered' && recovery.analysis) {
        // Nested results are not independent verifications: no id of their
        // own, and receipt/metering semantics belong to the outer result.
        out.recovered_result = toApiResult(recovery.analysis, {
            id: null,
            engine,
            include,
            strip_gps,
        });
    }
    return out;
}

export function toApiResult(analysis, { id, engine, include, strip_gps = true } = {}) {
    const c2pa = analysis.c2pa || emptyC2paResult();
    const exifEntry = analysis.exif || null;
    const validation = analysis.validation || null;
    const inc = normalizeInclude(include);
    const hasManifest = !!c2pa.c2pa_data;

    const trustBlock = c2pa.trust || null;
    const trustLists = (trustBlock && trustBlock.lists) || {
        c2pa: { commit: null, date: null, sequence_number: null, issued_at: null },
        itl: { fetched_at: null },
        tsa: { commit: null, date: null, sequence_number: null, issued_at: null },
    };

    const out = {
        id: id ?? null,
        engine: {
            name: engine && engine.name !== undefined ? engine.name : null,
            version: engine && engine.version !== undefined ? engine.version : null,
            trust_lists: trustLists,
        },
        status: statusFromTrust(c2pa, validation),
        trust: {
            basis: trustBlock ? (trustBlock.basis ?? null) : null,
            trust_list_snapshot: trustBlock ? (trustBlock.trust_list_snapshot ?? null) : null,
            tsa_list_snapshot: trustBlock ? (trustBlock.tsa_list_snapshot ?? null) : null,
            tsa_applied: trustBlock ? (trustBlock.tsa_applied ?? false) : false,
            trust_list_uris: trustBlock ? (trustBlock.trust_list_uris ?? []) : [],
            warnings: trustBlock ? (trustBlock.warnings ?? []) : [],
        },
        validation: {
            state: validation ? validation.state : null,
            success: (validation && validation.results && validation.results.success) || [],
            informational: (validation && validation.results && validation.results.informational) || [],
            failure: (validation && validation.results && validation.results.failure) || [],
        },
        // TrustMark detection correlation — present only when the async
        // container ran detection (a trustmark-family soft binding was
        // declared). The sync wasm lane never detects: 165 MB of ONNX
        // models are not a browser/workerd workload. null means "no
        // detection performed", for whatever reason — the engine block
        // identifies which lane produced the result.
        durability: analysis.durability ?? null,
        // Stripped-manifest recovery (Phase 6) — present only when the async
        // container lane decoded watermark lookup keys from an unsigned
        // asset AND the runner resolved them against the registry. The
        // verdict taxonomy keys on cryptographic soundness alone:
        //   recovered            — a registry candidate validates; the
        //                          watermark in the pixels is the binding
        //   resolved_unvalidated — candidates exist but none validates
        //                          (noise, collision, or poisoning)
        //   unresolved           — a payload decoded but no indexed manifest
        //                          declares it (never seen here, or noise)
        //   no_lookup_keys       — decodes yielded nothing registry-shaped
        // null means no recovery was attempted — including every sync-lane
        // result, since the wasm engine never decodes.
        recovery: projectRecovery(analysis.recovery, { engine, include, strip_gps }),
        active_manifest: null,
        ...(inc.has('chain') ? {
            manifests: c2pa.chain || [],
            ingredient_validation: (validation && validation.ingredient_deltas) || [],
        } : {}),
        provenance: c2pa.provenance || [],
        metadata: {},
        asset: {
            sha256: analysis.asset ? analysis.asset.sha256 : null,
            mime: analysis.asset ? analysis.asset.mime : null,
            bytes: analysis.asset ? analysis.asset.bytes : null,
            width: exifEntry ? exifEntry.width : null,
            height: exifEntry ? exifEntry.height : null,
        },
    };

    const failureCodes = out.validation.failure.map((entry) => entry && entry.code);
    if (failureCodes.includes('algorithm.unsupported') || failureCodes.includes('cawg.x509.algorithm.unsupported')) {
        // ML-DSA and other algorithms c2pa-rs cannot verify. This is not a
        // tamper finding. The rolled-up status stays `invalid` because the
        // public vocabulary is the four statuses; clients distinguish this
        // case with unsupported_algorithm.
        out.validation.unsupported_algorithm = true;
    }

    if (hasManifest) {
        const data = c2pa.c2pa_data;
        const basic = data.basic_info || {};
        const sig = data.signature_info || {};
        const author = nonEmpty(data.author_info) ? data.author_info : null;
        out.active_manifest = {
            label: analysis.manifest ? analysis.manifest.label : null,
            claim_generator: basic.claim_generator || claimGeneratorDisplay(basic.claim_generator_info),
            claim_generator_info: basic.claim_generator_info || [],
            signer: {
                issuer: sig.issuer ?? null,
                common_name: sig.common_name ?? null,
                serial_number: sig.cert_serial_number ?? null,
                signed_at: sig.time ?? null,
            },
            digital_source_type: data.digital_source_type || null,
            inferred_hints: data.inferred_hints || [],
            actions_completeness: data.actions_completeness ?? null,
            ai_disclosure: data.ai_disclosure ?? null,
            linked_resources: data.linked_resources ?? null,
            identity: data.identity ?? [],
            revocation: data.revocation ?? null,
            conforming_product: data.conforming_product ?? null,
            bounded_times: data.bounded_times ?? null,
            soft_bindings: data.soft_bindings ?? [],
            author,
            actions: data.actions || [],
            ingredients: data.ingredients || [],
        };
    }

    if (exifEntry) {
        if (inc.has('exif')) {
            out.metadata.exif = exifEntry.exif || {};
            out.metadata.photography = exifEntry.photography || {};
        }
        if (inc.has('iptc')) out.metadata.iptc = exifEntry.iptc || {};
        if (inc.has('gps')) {
            const gps = exifEntry.gps;
            out.metadata.gps = !strip_gps && nonEmpty(gps) ? gps : null;
        }
    }
    out.metadata.dimensions = {
        width: exifEntry ? exifEntry.width : null,
        height: exifEntry ? exifEntry.height : null,
    };

    if (inc.has('thumbnails')) {
        const thumbs = c2pa.thumbnails || {};
        const t = {};
        if (thumbs.claim_thumbnail) {
            t.claim_thumbnail = { mime: thumbMime(thumbs.claim_thumbnail), data_base64: thumbs.claim_thumbnail };
        }
        const rawIngredients = Array.isArray(thumbs.ingredient_thumbnails)
            ? thumbs.ingredient_thumbnails
            : (thumbs.ingredient_thumbnail ? [{ data_base64: thumbs.ingredient_thumbnail, ingredient_index: 0 }] : []);
        const ingredientThumbnails = [];
        for (const [order, item] of rawIngredients.entries()) {
            const data = typeof item === 'string' ? item : item && item.data_base64;
            if (typeof data !== 'string' || !data) continue;
            const normalized = { mime: thumbMime(data), data_base64: data };
            if (item && typeof item === 'object') {
                if (Number.isInteger(item.ingredient_index)) normalized.ingredient_index = item.ingredient_index;
                else normalized.ingredient_index = order;
                if (item.title !== undefined && item.title !== null) normalized.title = item.title;
                if (item.relationship !== undefined && item.relationship !== null) normalized.relationship = item.relationship;
            }
            ingredientThumbnails.push(normalized);
        }
        if (ingredientThumbnails.length) t.ingredient_thumbnails = ingredientThumbnails;
        out.thumbnails = t;
    }

    if (inc.has('raw_manifest')) {
        out.raw_manifest = hasManifest
            ? (strip_gps ? redactGpsDeep(c2pa.c2pa_data) : c2pa.c2pa_data)
            : null;
    }

    return out;
}
