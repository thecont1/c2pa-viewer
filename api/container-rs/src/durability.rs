// TrustMark watermark detection correlated against signed soft-binding
// declarations — container-only capability (TM3).
//
// The evidence model is deliberate (TM2 finding): watermark extraction is
// error-correction-tolerant and false-positives on ~5% of arbitrary content,
// so a decoded bitstring is NEVER standalone evidence. Detection only runs
// when the signed record declares a soft binding, and the verdict is the
// CORRELATION between the declaration and the pixels:
//
//   declaration + matching payload   → the durable layer is intact
//   declaration + no matching decode → stripped, damaged, or never embedded
//
// Undeclared extractions are meaningless noise without registry resolution
// (a Phase 6 concern) and are not attempted.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Map, Value};
use trustmark::{Error as TmError, Trustmark, Variant, Version};

/// Longest-side cap before detection. The decoder inference itself is a
/// fixed 256×256 (224 for P) tensor regardless of input size, but the
/// preprocessing pipeline materializes full-resolution buffers — memory
/// scales with input megapixels (1 GB peak at 24 MP measured in TM1).
/// Downscaling first loses nothing: the watermark survives aggressive
/// resize by design (0 bit errors at 25% scale in the robustness sweep).
const DETECT_MAX_DIMENSION: u32 = 2048;

/// Input-side decode bounds. The 2048px detection cap only helps AFTER a
/// full-resolution decode unless the decoder itself is limited, so inputs
/// are admitted only up to a bounded size. 4096px covers the common 12 MP
/// phone-capture class while keeping even a hostile 4096×4096 RGBA16 decode
/// in the low hundreds of MB before the allocation limiter cuts it off.
const DECODE_MAX_INPUT_DIMENSION: u32 = 4096;
const DECODE_MAX_ALLOC_BYTES: u64 = 128 * 1024 * 1024;

/// Intra-op threads per decoder session. The crate default of 8 is tuned
/// for workstations; job containers are small and detection is serialized
/// behind the global lock anyway.
const DECODE_THREADS: usize = 2;

struct Detector {
    models_dir: PathBuf,
    /// Lazily loaded decode-only sessions. Missing model files are recorded
    /// as failures rather than panicking — detection degrades, verification
    /// of everything else must continue.
    decoders: HashMap<&'static str, Result<Trustmark, String>>,
}

static DETECTOR: OnceLock<Mutex<Detector>> = OnceLock::new();

fn detector() -> &'static Mutex<Detector> {
    DETECTOR.get_or_init(|| {
        let models_dir = std::env::var("TRUSTMARK_MODELS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("models"));
        Mutex::new(Detector {
            models_dir,
            decoders: HashMap::new(),
        })
    })
}

/// Map a C2PA soft-binding algorithm name to its TrustMark variant.
/// com.adobe.trustmark.F is in the algorithm list (id 55) but has no
/// published models and is absent from the crate — an honest coverage gap.
fn variant_for_alg(alg: &str) -> Option<Option<&'static str>> {
    match alg {
        "com.adobe.trustmark.Q" => Some(Some("Q")),
        "com.adobe.trustmark.P" => Some(Some("P")),
        "com.adobe.trustmark.C" => Some(Some("C")),
        "com.adobe.trustmark.B" => Some(Some("B")),
        "com.adobe.trustmark.F" => Some(None),
        _ => None,
    }
}

fn variant_enum(v: &str) -> Variant {
    match v {
        "Q" => Variant::Q,
        "P" => Variant::P,
        "C" => Variant::C,
        _ => Variant::B,
    }
}

/// Extract every valid payload-bitstring reading of a declared block value.
/// Adobe's reference encoding is ASCII `<encoding>*<bits>` inside the bstr —
/// the explicit separator makes that reading authoritative. Without it the
/// bytes are genuinely ambiguous: five 0x31 bytes are simultaneously the
/// ASCII string "11111" and a 40-bit packed payload, and only the producer
/// knows which. Both readings are returned and correlation takes the best
/// — an exact match under any valid reading is an honest correlation, and
/// the mismatch distance is the most charitable reading rather than a false
/// conviction.
fn declared_bit_candidates(raw: &[u8]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(text) = std::str::from_utf8(raw) {
        let explicit = text.contains('*');
        let tail = text.rsplit('*').next().unwrap_or(text).trim();
        if !tail.is_empty() && tail.len() <= 128 && tail.chars().all(|c| c == '0' || c == '1') {
            out.push(tail.to_string());
            if explicit {
                return out;
            }
        }
    }
    if !raw.is_empty() && raw.len() <= 16 {
        let bits: String = raw
            .iter()
            .flat_map(|b| {
                (0..8)
                    .rev()
                    .map(move |i| if (b >> i) & 1 == 1 { '1' } else { '0' })
            })
            .collect();
        if !out.contains(&bits) {
            out.push(bits);
        }
    }
    out
}

fn hamming(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).filter(|(x, y)| x != y).count() + a.len().abs_diff(b.len())
}

/// What region of the asset a declared block covers. The TrustMark decoder
/// checks whole-image payloads only — it has no regional or temporal
/// resolution — so scoped blocks are carried for coverage accounting but
/// can never be corroborated by a whole-image decode.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum BlockScope {
    Whole,
    Region,
    Timespan,
}

/// One declared soft-binding block: its payload bytes and its scope. The
/// value is None when the declared bytes could not be parsed out of the
/// manifest projection — the block still counts toward coverage, because a
/// match on a sibling block says nothing about it.
pub struct DeclaredBlock {
    pub value: Option<Vec<u8>>,
    pub scope: BlockScope,
}

/// One soft-binding assertion prepared for correlation: the algorithm and
/// its declared blocks. Constructed in analyze where the full parsed
/// manifest is still available — the public extraction output deliberately
/// carries only block counts.
pub struct DeclaredBinding {
    pub alg: String,
    pub blocks: Vec<DeclaredBlock>,
}

#[derive(Debug)]
enum PixelLoadError {
    /// Enforced safety limits rejected the input before a full-resolution
    /// pixel buffer could be produced. This is a deliberate not-checked.
    TooLarge(String),
    /// The bytes are not a decodable image in a supported format.
    Undecodable(String),
}

fn decode_limits() -> image::Limits {
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(DECODE_MAX_INPUT_DIMENSION);
    limits.max_image_height = Some(DECODE_MAX_INPUT_DIMENSION);
    limits.max_alloc = Some(DECODE_MAX_ALLOC_BYTES);
    limits
}

fn load_image(bytes: &[u8]) -> Result<image::DynamicImage, PixelLoadError> {
    let mut reader = image::ImageReader::new(std::io::BufReader::new(std::io::Cursor::new(bytes)));
    reader.limits(decode_limits());
    let reader = reader
        .with_guessed_format()
        .map_err(|e| PixelLoadError::Undecodable(format!("format detection failed: {e}")))?;
    let img = reader.decode().map_err(|e| match e {
        image::ImageError::Limits(limit) => {
            let detail = match limit.kind() {
                image::error::LimitErrorKind::DimensionError => format!(
                    "image dimensions exceed the {}px input safety cap; durability detection was not attempted",
                    DECODE_MAX_INPUT_DIMENSION
                ),
                image::error::LimitErrorKind::InsufficientMemory => format!(
                    "image decode would exceed the {} MiB allocation safety cap; durability detection was not attempted",
                    DECODE_MAX_ALLOC_BYTES / (1024 * 1024)
                ),
                image::error::LimitErrorKind::Unsupported { .. } => {
                    "image decoder cannot enforce the required safety limits; durability detection was not attempted".to_string()
                }
                _ => "image decode exceeded a safety limit; durability detection was not attempted".to_string(),
            };
            PixelLoadError::TooLarge(detail)
        }
        other => PixelLoadError::Undecodable(format!("{other}")),
    })?;
    // No resize here: the crop decision must be made on the ORIGINAL
    // dimensions (see prepare_variant_image), so the full-resolution decode
    // is the input to per-variant preparation. The input cap above bounds
    // the buffer this returns.
    Ok(img)
}

/// Mirror of the trustmark crate's center_crop_size_and_offset decision:
/// variant P always crops to a center square; the other variants crop only
/// when one dimension exceeds twice the other. The decision is discontinu-
/// ous at exactly 2:1 — which is why resizing before deciding can flip it.
fn crop_decision(width: u32, height: u32, variant: &str) -> bool {
    variant == "P" || height > width * 2 || width > height * 2
}

/// Prepare the exact pixels the decoder should see for one variant, such
/// that the crate's internal crop selection matches what the ORIGINAL
/// image would select. Two cases:
///
///   crop:   pre-crop the original to the center square the crate would
///           select, then cap-resize. A square never re-crops inside the
///           crate, so the decode region is exactly the original's region.
///   no-crop: cap-resize the full frame, clamping the output dimensions so
///           integer rounding can never push the resized ratio across the
///           2:1 threshold — that would flip the crate into a crop the
///           original would not select.
///
/// The cap itself loses nothing watermark-relevant (0 bit errors at 25%
/// scale in the robustness sweep), but the crop DECISION must survive it:
/// a 2049×1024 original crops (ratio 2.0009) while its naive 2048×1024
/// resize would not — the exact regression this prevents.
fn prepare_variant_image(img: &image::DynamicImage, variant: &str) -> image::DynamicImage {
    let (w, h) = (img.width(), img.height());
    let crops = crop_decision(w, h, variant);
    let region = if crops {
        let m = w.min(h);
        let offset = (w.max(h) - m) / 2;
        if h > w {
            img.crop_imm(0, offset, m, m)
        } else {
            img.crop_imm(offset, 0, m, m)
        }
    } else {
        img.clone()
    };
    if region.width().max(region.height()) <= DETECT_MAX_DIMENSION {
        return region;
    }
    let scale = DETECT_MAX_DIMENSION as f64 / region.width().max(region.height()) as f64;
    let mut tw = ((region.width() as f64 * scale).round() as u32).max(1);
    let mut th = ((region.height() as f64 * scale).round() as u32).max(1);
    if !crops {
        // Rounding moves each dimension by at most half a pixel; at ratios
        // within that noise of 2:1 the unclamped resize could cross the
        // crate's crop threshold. The clamp costs at most a pixel or two of
        // stretch in exactly those razor cases and is a no-op elsewhere.
        while tw > th * 2 {
            tw -= 1;
        }
        while th > tw * 2 {
            th -= 1;
        }
    }
    region.resize_exact(tw, th, image::imageops::FilterType::Triangle)
}

/// The outcome of one variant's decode for this request. Decode runs at
/// most once per variant per asset no matter how many assertions declare
/// it — the bitstring is deterministic in the pixels, so per-assertion
/// re-decode would buy nothing but inference cost.
enum DecodeOutcome {
    Bits(String),
    /// CorruptWatermark: inference completed and no recoverable payload
    /// exists in these pixels — the decoder's only true negative.
    NotDetected,
    /// Model load or inference failure — a check that never completed, not
    /// evidence of absence.
    Unavailable(String),
}

/// Whether any block of this assertion can be corroborated by a whole-image
/// decode: whole-scope and parseable. Scoped blocks are never comparable —
/// the decoder has no regional or temporal resolution, so finding the
/// payload in the center crop says nothing about a block that names the
/// left edge.
fn has_comparable_block(declared: &DeclaredBinding) -> bool {
    declared.blocks.iter().any(|b| {
        b.scope == BlockScope::Whole
            && b.value
                .as_ref()
                .map_or(false, |raw| !declared_bit_candidates(raw).is_empty())
    })
}

/// Correlate every decodable declaration against the pixels. Returns None
/// when no declaration involves a trustmark-family algorithm — the common
/// case today — so detection costs nothing for ordinary assets.
pub fn detect_declared_bindings(declared: &[DeclaredBinding], bytes: &[u8]) -> Option<Value> {
    if let Ok(mut det) = detector().lock() {
        detect_with(&mut det, load_image, declared, bytes)
    } else {
        Some(json!({"error": "detector lock poisoned"}))
    }
}

/// The detection runner with its two environmental seams — the decoder
/// cache and the pixel loader — injected, so tests can observe model-load
/// attempts and pixel-load outcomes without the global singleton or real
/// image bytes. Pixel decode happens inside the detector lock in production
/// for a reason: otherwise concurrent jobs could each materialize a
/// bounded-but-large decode before serializing on the ONNX sessions,
/// multiplying peak RSS anyway.
fn detect_with(
    det: &mut Detector,
    load: impl Fn(&[u8]) -> Result<image::DynamicImage, PixelLoadError>,
    declared: &[DeclaredBinding],
    bytes: &[u8],
) -> Option<Value> {
    let mut relevant: Vec<&DeclaredBinding> = Vec::new();
    for d in declared {
        if variant_for_alg(&d.alg).is_some() {
            relevant.push(d);
        }
    }
    if relevant.is_empty() {
        return None;
    }

    let mut out = Vec::new();
    // Pixels load at most once per asset, and only when some assertion
    // actually has a comparable block for a decodable variant.
    let needs_pixels = relevant.iter().any(|d| {
        matches!(variant_for_alg(&d.alg), Some(Some(_))) && has_comparable_block(d)
    });
    let pixels = if needs_pixels {
        Some(load(bytes))
    } else {
        None
    };

    // Decode each needed variant at most once. The prepared image
    // differs per variant (P always center-crops), so preparation and
    // inference are paired per variant — but never repeated per
    // assertion.
    let mut decodes: HashMap<&'static str, DecodeOutcome> = HashMap::new();
    for d in &relevant {
        let Some(Some(variant)) = variant_for_alg(&d.alg) else { continue };
        if decodes.contains_key(variant) || !has_comparable_block(d) {
            continue;
        }
        let outcome = match &pixels {
            Some(Ok(img)) => {
                let prepared = prepare_variant_image(img, variant);
                decode_variant(det, variant, &prepared)
            }
            // Pixel-level failures are reported per assertion below;
            // they are not decode outcomes.
            _ => continue,
        };
        decodes.insert(variant, outcome);
    }

    let pixel_error = match &pixels {
        Some(Err(err)) => Some(err),
        _ => None,
    };
    for d in &relevant {
        out.push(assertion_entry(d, pixel_error, &decodes));
    }

    let mut report = Map::new();
    report.insert("bindings".into(), out.into());
    report.insert(
        "detector".into(),
        json!({
            "name": "trustmark",
            "version": "0.5.0",
            "mode": "decode-only",
        }),
    );
    Some(Value::Object(report))
}

fn decode_variant(det: &mut Detector, variant: &'static str, img: &image::DynamicImage) -> DecodeOutcome {
    if !det.decoders.contains_key(variant) {
        let loaded = Trustmark::new_decode_only(
            det.models_dir.clone(),
            variant_enum(variant),
            // decode is version-agnostic — the watermark frame self-describes
            // its BCH schema; the constructor argument only affects encoding.
            Version::BchSuper,
            DECODE_THREADS,
        )
        .map_err(|e| format!("{e}"));
        det.decoders.insert(variant, loaded);
    }
    let decoder = match det.decoders.get(variant) {
        Some(Ok(d)) => d,
        Some(Err(e)) => return DecodeOutcome::Unavailable(format!("model load failed: {e}")),
        None => unreachable!(),
    };
    match decoder.decode(img.clone()) {
        Err(TmError::CorruptWatermark) => DecodeOutcome::NotDetected,
        Err(e) => DecodeOutcome::Unavailable(format!(
            "decode did not complete — inference error, not evidence of absence: {e}"
        )),
        Ok(bits) => DecodeOutcome::Bits(bits),
    }
}

/// Per-block verdicts intrinsic to the declaration itself, independent of
/// any decode: scoped blocks are unchecked by construction (the decoder has
/// no regional or temporal resolution), values that yield no payload reading
/// are unverifiable, and comparable blocks are simply unchecked — the reason
/// they never compared belongs to the entry, not the row.
fn intrinsic_verdicts(
    block_meta: &[(&DeclaredBlock, &str)],
) -> Vec<(usize, String, Option<usize>)> {
    block_meta
        .iter()
        .enumerate()
        .map(|(index, (block, _))| {
            if block.scope != BlockScope::Whole {
                return (index, "unchecked_scope".to_string(), None);
            }
            let parseable = block
                .value
                .as_ref()
                .map_or(false, |raw| !declared_bit_candidates(raw).is_empty());
            if !parseable {
                (index, "unverifiable".to_string(), None)
            } else {
                (index, "unchecked".to_string(), None)
            }
        })
        .collect()
}

/// Build one report entry for a single soft-binding assertion from the
/// request-scoped decode outcomes. The entry always carries the assertion's
/// coverage accounting — which blocks matched, which are unchecked — so a
/// match on one block can never pass itself off as coverage of them all.
fn assertion_entry(
    declared: &DeclaredBinding,
    pixel_error: Option<&PixelLoadError>,
    decodes: &HashMap<&'static str, DecodeOutcome>,
) -> Value {
    let alg = declared.alg.clone();

    // Coverage accounting is per block: scoped blocks are unchecked by
    // construction, unparseable values unverifiable, and only whole-scope
    // parseable blocks ever compare.
    let block_meta: Vec<(&DeclaredBlock, &str)> = declared
        .blocks
        .iter()
        .map(|b| {
            let scope = match b.scope {
                BlockScope::Whole => "whole",
                BlockScope::Region => "region",
                BlockScope::Timespan => "timespan",
            };
            (b, scope)
        })
        .collect();

    // Every serialized entry carries the declaration's blocks — an assertion
    // whose check could not run is still evidence about what was declared,
    // and dropping the rows would make an unchecked block indistinguishable
    // from an undeclared one.
    let degraded_entry = |detection: &str, detail: String| {
        let mut e = Map::new();
        e.insert("alg".into(), alg.clone().into());
        e.insert("detection".into(), detection.into());
        e.insert("detail".into(), detail.into());
        insert_block_coverage(&mut e, declared, &block_meta, &intrinsic_verdicts(&block_meta));
        Value::Object(e)
    };

    match variant_for_alg(&alg) {
        Some(None) => {
            return degraded_entry(
                "unsupported_variant",
                "com.adobe.trustmark.F is in the C2PA algorithm list but has no published models; it cannot be decoded today".to_string(),
            )
        }
        None => unreachable!(),
        _ => {}
    }

    // Scope classification comes first: an assertion with no comparable
    // block never needed pixels or inference, so a pixel-load or decoder
    // failure elsewhere in the batch must not reach its verdict — its
    // blocks were uncheckable on their own terms.
    if !has_comparable_block(declared) {
        let scoped = block_meta.iter().filter(|(_, s)| *s != "whole").count();
        let detection = if scoped > 0 { "unchecked_scope" } else { "unverifiable_declaration" };
        let detail = if scoped > 0 {
            "every declared block is region- or timespan-scoped; the decoder checks whole-image payloads only, so the declared scope was never checked".to_string()
        } else {
            "no declared block value could be parsed for comparison".to_string()
        };
        return degraded_entry(detection, detail);
    }

    // Only comparable assertions reach here — the ones that actually needed
    // the pixel decode. Its failure is their check failure.
    if let Some(err) = pixel_error {
        return match err {
            PixelLoadError::TooLarge(detail) => degraded_entry("not_checked", detail.clone()),
            PixelLoadError::Undecodable(detail) => degraded_entry(
                "undecodable_asset",
                format!("the asset pixels could not be decoded for detection: {detail}"),
            ),
        };
    }

    let Some(Some(variant)) = variant_for_alg(&alg) else { unreachable!() };
    match decodes.get(variant) {
        Some(DecodeOutcome::NotDetected) => degraded_entry(
            "not_detected",
            "no watermark of this variant survives in the pixels".to_string(),
        ),
        Some(DecodeOutcome::Unavailable(detail)) => {
            degraded_entry("decoder_unavailable", detail.clone())
        }
        Some(DecodeOutcome::Bits(bits)) => correlate_bits(&alg, declared, &block_meta, bits),
        None => degraded_entry(
            "undecodable_asset",
            "the asset pixels could not be decoded for detection".to_string(),
        ),
    }
}

/// Per-block verdicts for one assertion against a decoded bitstring. The
/// block verdict list is the coverage evidence: matched blocks corroborate,
/// not-matched blocks simply are not the payload this decode recovered
/// (a multi-payload declaration can never fully match a single decode),
/// and scoped or unparseable blocks were never checkable at all.
fn correlate_bits(
    alg: &str,
    declared: &DeclaredBinding,
    block_meta: &[(&DeclaredBlock, &str)],
    bits: &str,
) -> Value {
    let mut verdicts: Vec<(usize, String, Option<usize>)> = Vec::new();
    let mut matched = 0usize;
    let mut compared = 0usize;
    let mut best_hamming: Option<usize> = None;
    for (index, (block, _scope)) in block_meta.iter().enumerate() {
        if block.scope != BlockScope::Whole {
            verdicts.push((index, "unchecked_scope".to_string(), None));
            continue;
        }
        let candidates = match &block.value {
            Some(raw) => declared_bit_candidates(raw),
            None => Vec::new(),
        };
        if candidates.is_empty() {
            // No payload reading exists for this block — nothing was ever
            // compared, so the block is unverifiable rather than mismatched
            // and the comparison count does not move.
            verdicts.push((index, "unverifiable".to_string(), None));
            continue;
        }
        compared += 1;
        let mut best: Option<usize> = None;
        for db in candidates {
            let h = hamming(bits, &db);
            if best.map_or(true, |bh| h < bh) {
                best = Some(h);
            }
        }
        match best {
            Some(0) => {
                matched += 1;
                verdicts.push((index, "matched".to_string(), Some(0)));
            }
            other => {
                if let Some(h) = other {
                    if best_hamming.map_or(true, |bh| h < bh) {
                        best_hamming = Some(h);
                    }
                    verdicts.push((index, "not_matched".to_string(), Some(h)));
                } else {
                    verdicts.push((index, "unverifiable".to_string(), None));
                }
            }
        }
    }

    let total = declared.blocks.len();
    // Reserve the unqualified "matched" for complete coverage: every declared
    // block exactly matched. Anything less is partial — the evidence never
    // covers unchecked or unmatched blocks, and the report must not let one
    // exact match speak for the whole durable layer.
    let (detection, detail) = if matched == total && total > 0 {
        (
            "matched",
            "decoded payload exactly matches every declared block in the signed record".to_string(),
        )
    } else if matched > 0 {
        (
            "partial_match",
            format!(
                "decoded payload exactly matches {matched} of {total} declared blocks — the remaining blocks are unchecked or declare a different payload, so coverage is incomplete"
            ),
        )
    } else if compared > 0 {
        (
            "mismatch",
            "a watermark decodes but matches no declared block — re-watermarked, damaged, or a coincidental extraction".to_string(),
        )
    } else {
        (
            "unverifiable_declaration",
            "payload decoded but no declared block value could be parsed for comparison".to_string(),
        )
    };

    let mut e = Map::new();
    e.insert("alg".into(), (*alg).into());
    e.insert("detection".into(), detection.into());
    e.insert("payload_bits".into(), bits.len().into());
    if detection == "mismatch" {
        if let Some(h) = best_hamming {
            e.insert("hamming_distance".into(), h.into());
        }
    }
    e.insert("detail".into(), detail.into());
    insert_block_coverage(&mut e, declared, block_meta, &verdicts);
    Value::Object(e)
}

/// Serialize the per-block coverage evidence: one row per declared block
/// with its scope and verdict, plus the aggregate counts consumers use to
/// reserve "intact" for complete coverage.
fn insert_block_coverage(
    e: &mut Map<String, Value>,
    declared: &DeclaredBinding,
    block_meta: &[(&DeclaredBlock, &str)],
    verdicts: &[(usize, String, Option<usize>)],
) {
    // Verdicts are built in block order with at most one entry per block,
    // so consumption is positional: row i reads verdict i. An empty verdict
    // list is the unchecked fallback — no comparison ever ran.
    let rows: Vec<Value> = block_meta
        .iter()
        .enumerate()
        .map(|(index, (_, scope))| {
            let verdict = verdicts
                .get(index)
                .filter(|(i, _, _)| *i == index)
                .map(|(_, v, h)| (v.clone(), *h));
            let mut row = Map::new();
            row.insert("index".into(), index.into());
            row.insert("scope".into(), (*scope).into());
            match verdict {
                Some((v, h)) => {
                    row.insert("verdict".into(), v.into());
                    if let Some(h) = h {
                        row.insert("hamming_distance".into(), h.into());
                    }
                }
                None => {
                    row.insert("verdict".into(), "unchecked".into());
                }
            }
            Value::Object(row)
        })
        .collect();
    let matched = verdicts.iter().filter(|(_, v, _)| v == "matched").count();
    e.insert("blocks".into(), rows.into());
    e.insert(
        "coverage".into(),
        json!({
            "total": declared.blocks.len(),
            "matched": matched,
        }),
    );
}

/// Infer the BCH schema from a decoded payload length. The capacities are
/// all distinct (40/61/68/75 bits), so length determines version — the
/// decode API returns only the payload, but recovery needs the version to
/// reconstruct the declared-value encoding `<VERSION>*<bits>`.
fn version_for_bit_length(len: usize) -> Option<&'static str> {
    match len {
        40 => Some("BCH_SUPER"),
        61 => Some("BCH_5"),
        68 => Some("BCH_4"),
        75 => Some("BCH_3"),
        _ => None,
    }
}

/// The integer Adobe's reference implementation writes for a BCH schema:
/// `TrustMark.Encoding` in adobe/trustmark (BCH_SUPER=0, BCH_5=1, BCH_4=2,
/// BCH_3=3).
fn encoding_code(version: &str) -> Option<u8> {
    match version {
        "BCH_SUPER" => Some(0),
        "BCH_5" => Some(1),
        "BCH_4" => Some(2),
        "BCH_3" => Some(3),
        _ => None,
    }
}

/// Every spelling of a declared TrustMark value that exists in signed
/// manifests, canonical first:
///
///   `<code>*<bits>`  Adobe's reference encoding — c2pa_watermark_example.py
///                    builds it as `str(encoding) + "*" + bits`, and the
///                    encoding is the integer above, so real signers that
///                    follow the reference write `1*…` for BCH_5
///   `<NAME>*<bits>`  the schema name in place of its code — what this
///                    project's own fixtures declared, kept so stores
///                    indexed before the numeric form was emitted still
///                    resolve
///
/// Recovery is an exact-match lookup, so emitting only one spelling makes
/// every store declared in the other unrecoverable.
fn lookup_value_encodings(version: &str, bits: &str) -> Vec<String> {
    let mut out = Vec::with_capacity(2);
    if let Some(code) = encoding_code(version) {
        out.push(format!("{code}*{bits}"));
    }
    out.push(format!("{version}*{bits}"));
    out
}

const RECOVERY_VARIANTS: [&str; 4] = ["Q", "P", "C", "B"];

/// Undeclared watermark extraction for manifest recovery (Phase 6) — the
/// one legitimate use of declaration-free decode. The output is NEVER
/// evidence of anything: it is lookup-key material for the resolution
/// registry, exactly as the spec's recovery model frames it (TM2 measured
/// a ~5% coincidental-extraction noise floor; a noise payload simply
/// resolves to nothing, and anything it could collide with is validated
/// cryptographically before use).
///
/// Runs only when the asset carries no embedded manifest — signed assets
/// take the correlation path instead. Sweeps every variant with published
/// models because undeclared decode cannot know which one embedded the
/// watermark (decoders are variant-specific; the BCH schema is
/// self-describing once the right variant answers).
///
/// Each positive decode yields the registry lookup values in the encodings
/// real signers write (see `lookup_value_encodings`) — base64-encoded here
/// verbatim, matching how the registry stores declared values. BCH_SUPER
/// signpost payloads
/// carry no identity (they name a watermark TECHNOLOGY, not an asset) and
/// are reported as metadata, never as lookup keys.
pub fn recovery_decode(bytes: &[u8]) -> Option<Value> {
    use base64::Engine as _;

    let mut candidates = Vec::new();
    let mut failed_variants: Vec<Value> = Vec::new();
    if let Ok(mut det) = detector().lock() {
        let pixels = match load_image(bytes) {
            Ok(pixels) => pixels,
            Err(err) => {
                let detail = match err {
                    PixelLoadError::TooLarge(detail) | PixelLoadError::Undecodable(detail) => {
                        detail
                    }
                };
                return Some(json!({
                    "candidates": [],
                    "sweep": "incomplete",
                    "failed_variants": [],
                    "decode_error": detail,
                    "detector": {"name": "trustmark", "version": "0.5.0", "mode": "decode-only", "purpose": "recovery-lookup-only"}
                }));
            }
        };
        for variant in RECOVERY_VARIANTS {
            // Preparation is per variant and never full-resolution: the crop
            // decision is made on the ORIGINAL dimensions inside
            // prepare_variant_image, the documented cap is enforced there,
            // and inference sees exactly the pixels the detection path would
            // decode for this variant.
            let prepared = prepare_variant_image(&pixels, variant);
            match decode_variant(&mut det, variant, &prepared) {
                DecodeOutcome::Unavailable(detail) => {
                    // A check that never completed: the negative sweep is
                    // only as strong as its weakest variant, so the failure
                    // is preserved rather than flattened into "not found".
                    failed_variants.push(json!({"variant": variant, "detail": detail}));
                }
                DecodeOutcome::NotDetected => {
                    // CorruptWatermark — inference completed, nothing
                    // recoverable in these pixels. The only true negative.
                }
                DecodeOutcome::Bits(bits) => {
                    let version = version_for_bit_length(bits.len());
                    let mut entry = Map::new();
                    entry.insert("variant".into(), variant.into());
                    entry.insert("payload_bits".into(), (bits.len() as u64).into());
                    entry.insert(
                        "version".into(),
                        version.map(Value::from).unwrap_or(Value::Null),
                    );

                    if version == Some("BCH_SUPER") {
                        // Signpost: the payload is the algorithm list id of a
                        // co-present watermark, zero-padded to capacity. Type
                        // discovery metadata — useful corroboration that SOME
                        // watermark was embedded, useless as a lookup key.
                        let id = u64::from_str_radix(&bits, 2).ok();
                        entry.insert(
                            "signpost_list_id".into(),
                            id.map(|v| json!(v)).unwrap_or(Value::Null),
                        );
                        entry.insert("lookup_values_b64".into(), json!([]));
                    } else if let Some(v) = version {
                        // The registry stores base64 of the declared value's
                        // exact bytes and matches exactly, so every spelling
                        // a signer may have used is a separate lookup key.
                        let values: Vec<String> = lookup_value_encodings(v, &bits)
                            .iter()
                            .map(|text| {
                                base64::engine::general_purpose::STANDARD.encode(text.as_bytes())
                            })
                            .collect();
                        entry.insert("lookup_values_b64".into(), json!(values));
                    } else {
                        entry.insert("lookup_values_b64".into(), json!([]));
                    }
                    candidates.push(Value::Object(entry));
                }
            }
        }
    } else {
        return Some(json!({"error": "detector lock poisoned"}));
    }

    // The sweep is complete only when every variant's inference ran to a
    // verdict — positive or CorruptWatermark. Anything less is an incomplete
    // CHECK, never a negative result: a watermark may be present in exactly
    // the pixels the failed variant would have read.
    let sweep = if failed_variants.is_empty() { "completed" } else { "incomplete" };
    let mut out = Map::new();
    out.insert("candidates".into(), candidates.into());
    out.insert("sweep".into(), sweep.into());
    out.insert("failed_variants".into(), failed_variants.into());
    out.insert(
        "detector".into(),
        json!({"name": "trustmark", "version": "0.5.0", "mode": "decode-only", "purpose": "recovery-lookup-only"}),
    );
    Some(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_adobe_reference_encoding() {
        // "<encoding>*<bits>" as ASCII bytes — c2pa_watermark_example.py form
        let raw = b"BCH_5*1001100000011010100100000110011101010011011101000010010001000";
        let candidates = declared_bit_candidates(raw);
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].len(), 61);
        assert!(candidates[0].starts_with("100110"));
    }

    #[test]
    fn parses_bare_bitstring() {
        // bare ASCII binary reads BOTH ways — the ambiguity is the point
        let candidates = declared_bit_candidates(b"0101");
        assert!(candidates.contains(&"0101".to_string()));
    }

    #[test]
    fn parses_packed_binary_msb_first() {
        // non-UTF8 bytes fall through to packed interpretation
        let candidates = declared_bit_candidates(&[0b10100000]);
        assert_eq!(candidates, vec!["10100000".to_string()]);
    }

    #[test]
    fn rejects_empty_and_oversized() {
        assert!(declared_bit_candidates(&[]).is_empty());
        assert!(declared_bit_candidates(&[0u8; 32]).is_empty());
    }

    #[test]
    fn packed_ones_bytes_keep_their_packed_reading() {
        // five 0x31 bytes: valid UTF-8 ("11111") AND a 40-bit packed payload.
        // The ASCII reading alone would report a false mismatch downstream.
        let candidates = declared_bit_candidates(&[0x31, 0x31, 0x31, 0x31, 0x31]);
        assert!(candidates.contains(&"11111".to_string()));
        assert!(candidates.contains(&"00110001".repeat(5)));
    }

    #[test]
    fn explicit_encoding_prefix_is_authoritative() {
        // the '*' form never falls through to a packed reading
        let candidates = declared_bit_candidates(b"BCH_SUPER*11111");
        assert_eq!(candidates, vec!["11111".to_string()]);
    }

    #[test]
    fn hamming_counts_substitutions_and_length() {
        assert_eq!(hamming("101", "101"), 0);
        assert_eq!(hamming("101", "100"), 1);
        assert_eq!(hamming("101", "1010"), 1);
        assert_eq!(hamming("10", "0101"), 4);
    }

    #[test]
    fn variant_mapping_covers_crate_and_f_gap() {
        assert_eq!(variant_for_alg("com.adobe.trustmark.Q"), Some(Some("Q")));
        assert_eq!(variant_for_alg("com.adobe.trustmark.P"), Some(Some("P")));
        assert_eq!(variant_for_alg("com.adobe.trustmark.C"), Some(Some("C")));
        assert_eq!(variant_for_alg("com.adobe.trustmark.B"), Some(Some("B")));
        assert_eq!(variant_for_alg("com.adobe.trustmark.F"), Some(None));
        assert_eq!(variant_for_alg("com.example.other"), None);
    }

    #[test]
    fn version_inference_from_payload_length() {
        assert_eq!(version_for_bit_length(40), Some("BCH_SUPER"));
        assert_eq!(version_for_bit_length(61), Some("BCH_5"));
        assert_eq!(version_for_bit_length(68), Some("BCH_4"));
        assert_eq!(version_for_bit_length(75), Some("BCH_3"));
        // Anything else is not a trustmark frame — no version, no lookup key.
        assert_eq!(version_for_bit_length(100), None);
        assert_eq!(version_for_bit_length(0), None);
    }

    #[test]
    fn lookup_values_cover_both_declared_spellings() {
        let bits = "1001100000011010100100000110011101010011011101000010010001000";
        // Canonical first: the numeric code Adobe's reference writes.
        assert_eq!(
            lookup_value_encodings("BCH_5", bits),
            vec![format!("1*{bits}"), format!("BCH_5*{bits}")]
        );
        assert_eq!(lookup_value_encodings("BCH_4", "01")[0], "2*01");
        assert_eq!(lookup_value_encodings("BCH_3", "01")[0], "3*01");
        // Two spellings per candidate, four variants per sweep: the worker's
        // bound of eight lookup pairs covers a full sweep exactly.
        assert_eq!(lookup_value_encodings("BCH_5", bits).len(), 2);
        // Both spellings parse back to the same payload on the correlation
        // side, so a signed asset declared either way corroborates.
        for text in lookup_value_encodings("BCH_5", bits) {
            assert_eq!(declared_bit_candidates(text.as_bytes()), vec![bits.to_string()]);
        }
    }

    fn decoder_models_present() -> bool {
        let dir = std::env::var("TRUSTMARK_MODELS_DIR").unwrap_or_else(|_| "models".to_string());
        std::path::Path::new(&dir).join("decoder_Q.onnx").exists()
    }

    // The seed-42 BCH_5 payload shared with fixtures/watermarked.jpg —
    // embedded into the crop-boundary fixtures by spikes/trustmark encode.
    const CROP_FIXTURE_PAYLOAD: &str =
        "1001100000011010100100000110011101010011011101000010010001000";

    // Review-mandated regression: a watermarked 2049×1024 image must decode
    // its expected payload through the capped detection path AND through a
    // direct uncapped decode, and the 2050×1024 control must keep the crop
    // path after resizing. Before the fix the cap resize flipped the crop
    // decision, the decoder read the full frame, and the center-square
    // watermark was unrecoverable. Skips cleanly without the ONNX models —
    // they are fetched artifacts, not committed.
    #[test]
    fn watermarked_crop_boundary_decodes_with_and_without_the_cap() {
        if !decoder_models_present() {
            eprintln!("skipping crop-boundary decode regression: trustmark models not fetched");
            return;
        }
        for (fixture, width, height) in [
            ("../tests/fixtures/wm-crop-2049.jpg", 2049u32, 1024u32),
            ("../tests/fixtures/wm-crop-2050.jpg", 2050u32, 1024u32),
        ] {
            let bytes: &[u8] = include_bytes!("../tests/fixtures/wm-crop-2049.jpg");
            let _ = bytes;
            let bytes = match width {
                2049 => &include_bytes!("../tests/fixtures/wm-crop-2049.jpg")[..],
                _ => &include_bytes!("../tests/fixtures/wm-crop-2050.jpg")[..],
            };
            let _ = fixture;
            let img = load_image(bytes).expect("fixture decodes inside the input cap");
            assert_eq!((img.width(), img.height()), (width, height), "no pre-crop resize");

            // through the capped detection path
            let prepared = prepare_variant_image(&img, "Q");
            assert_eq!(
                prepared.width(),
                prepared.height(),
                "{width}×{height} must select the center-square crop"
            );
            let tm = Trustmark::new_decode_only(
                std::path::PathBuf::from(
                    std::env::var("TRUSTMARK_MODELS_DIR").unwrap_or_else(|_| "models".to_string()),
                ),
                Variant::Q,
                Version::BchSuper,
                DECODE_THREADS,
            )
            .expect("decoder loads");
            let capped = tm.decode(prepared).expect("payload decodes through the capped path");
            assert_eq!(capped, CROP_FIXTURE_PAYLOAD, "capped path recovers the payload");

            // direct uncapped decode — the crate's own crop logic on the
            // original dimensions
            let direct = tm.decode(img).expect("payload decodes without the cap");
            assert_eq!(direct, CROP_FIXTURE_PAYLOAD, "uncapped decode recovers the payload");
        }
    }

    fn png_bytes(width: u32, height: u32) -> Vec<u8> {
        let img = image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
            width,
            height,
            image::Rgb([17, 34, 51]),
        ));
        let mut out = std::io::Cursor::new(Vec::new());
        img.write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    }

    #[test]
    fn decode_rejects_oversized_dimensions_before_pixel_allocation() {
        let bytes = png_bytes(DECODE_MAX_INPUT_DIMENSION + 1, 1);
        let err = load_image(&bytes).unwrap_err();
        match err {
            PixelLoadError::TooLarge(detail) => {
                assert!(detail.contains("input safety cap"));
            }
            other => panic!("expected a deliberate too-large rejection, got {other:?}"),
        }
    }

    #[test]
    fn load_image_returns_full_resolution_within_the_input_cap() {
        let bytes = png_bytes(3000, 1500);
        let img = load_image(&bytes).expect("3000x1500 is inside the input cap");
        assert_eq!(img.width(), 3000, "no resize before the crop decision");
        assert_eq!(img.height(), 1500);
    }

    #[test]
    fn prepare_downscales_for_detection() {
        let bytes = png_bytes(3000, 1500);
        let img = load_image(&bytes).expect("3000x1500 is inside the input cap");
        let prepared = prepare_variant_image(&img, "Q");
        assert_eq!(prepared.width(), DETECT_MAX_DIMENSION);
        assert!(
            prepared.height() >= DETECT_MAX_DIMENSION / 2 - 1
                && prepared.height() <= DETECT_MAX_DIMENSION / 2 + 1,
            "aspect preserved within rounding, got {}",
            prepared.height()
        );
    }

    #[test]
    fn crop_decision_mirrors_the_crate_threshold() {
        // variant P always crops; others crop only strictly beyond 2:1
        assert!(crop_decision(2049, 1024, "Q"));
        assert!(!crop_decision(2048, 1024, "Q"), "exactly 2:1 does not crop");
        assert!(crop_decision(1024, 1024, "P"));
        assert!(!crop_decision(1024, 1024, "Q"));
        assert!(crop_decision(1024, 2049, "Q"), "tall images crop too");
    }

    #[test]
    fn prepare_preserves_the_original_crop_decision_across_the_cap() {
        // the regression: 2049×1024 crops on the original (ratio 2.0009)
        // but its naive 2048×1024 cap resize would not — the prepared image
        // must be the center-square crop regardless
        let bytes = png_bytes(2049, 1024);
        let img = load_image(&bytes).expect("inside the input cap");
        let prepared = prepare_variant_image(&img, "Q");
        assert_eq!(
            prepared.width(),
            prepared.height(),
            "2049×1024 must select the center-square crop: got {}×{}",
            prepared.width(),
            prepared.height()
        );
        assert_eq!(prepared.width(), 1024, "the square is uncapped at this size");

        // the control: 2050×1024 also crops on the original, and even its
        // naive resize would keep the crop — the outcome must agree
        let bytes = png_bytes(2050, 1024);
        let img = load_image(&bytes).expect("inside the input cap");
        let prepared = prepare_variant_image(&img, "Q");
        assert_eq!(
            prepared.width(),
            prepared.height(),
            "2050×1024 control keeps the crop path: got {}×{}",
            prepared.width(),
            prepared.height()
        );

        // a no-crop original stays full-frame even when the cap resize
        // rounding could push it across the threshold
        let bytes = png_bytes(2048, 1024);
        let img = load_image(&bytes).expect("inside the input cap");
        let prepared = prepare_variant_image(&img, "Q");
        assert!(
            prepared.width() <= prepared.height() * 2,
            "no-crop decision survives preparation: got {}×{}",
            prepared.width(),
            prepared.height()
        );
        // exactly-2:1 inputs are not square-cropped
        assert!(!(prepared.width() == prepared.height() && img.width() != img.height()));
    }

    #[test]
    fn crop_region_matches_the_crates_center_square() {
        // wide image: the crop is the centered height-side square
        let bytes = png_bytes(4000, 1000);
        let img = load_image(&bytes).expect("inside the input cap");
        let prepared = prepare_variant_image(&img, "Q");
        // original decision crops a 1000×1000 square; capped at 2048 the
        // square is already under the cap, so dimensions stay 1000×1000
        assert_eq!((prepared.width(), prepared.height()), (1000, 1000));
    }

    #[test]
    fn coverage_requires_every_block_to_match() {
        // two whole-scope blocks, one matching the decode — the report must
        // not read as intact
        let declared = DeclaredBinding {
            alg: "com.adobe.trustmark.Q".to_string(),
            blocks: vec![
                DeclaredBlock { value: Some(b"BCH_5*101".to_vec()), scope: BlockScope::Whole },
                DeclaredBlock { value: Some(b"BCH_5*111111".to_vec()), scope: BlockScope::Whole },
            ],
        };
        let bits = "101".to_string();
        let meta: Vec<(&DeclaredBlock, &str)> = declared.blocks.iter().map(|b| {
            (b, match b.scope {
                BlockScope::Whole => "whole",
                BlockScope::Region => "region",
                BlockScope::Timespan => "timespan",
            })
        }).collect();
        let entry = correlate_bits("com.adobe.trustmark.Q", &declared, &meta, &bits);
        assert_eq!(entry["detection"], "partial_match");
        assert_eq!(entry["coverage"]["matched"], 1);
        assert_eq!(entry["coverage"]["total"], 2);
        let rows = entry["blocks"].as_array().unwrap();
        assert_eq!(rows[0]["verdict"], "matched");
        assert_eq!(rows[1]["verdict"], "not_matched");

        // a single whole-image block that matches still passes fully
        let single = DeclaredBinding {
            alg: "com.adobe.trustmark.Q".to_string(),
            blocks: vec![DeclaredBlock { value: Some(b"BCH_5*101".to_vec()), scope: BlockScope::Whole }],
        };
        let meta: Vec<(&DeclaredBlock, &str)> = single.blocks.iter().map(|b| (b, "whole")).collect();
        let entry = correlate_bits("com.adobe.trustmark.Q", &single, &meta, &bits);
        assert_eq!(entry["detection"], "matched", "complete coverage of one block is intact");
    }

    #[test]
    fn scoped_blocks_are_never_compared() {
        // a region-scoped block whose payload happens to match the decode
        // must NOT corroborate: the decoder never checked the region
        let declared = DeclaredBinding {
            alg: "com.adobe.trustmark.Q".to_string(),
            blocks: vec![
                DeclaredBlock { value: Some(b"BCH_5*101".to_vec()), scope: BlockScope::Region },
            ],
        };
        assert!(!has_comparable_block(&declared));
        let meta: Vec<(&DeclaredBlock, &str)> = declared.blocks.iter().map(|b| (b, "region")).collect();
        let entry = correlate_bits("com.adobe.trustmark.Q", &declared, &meta, "101");
        let rows = entry["blocks"].as_array().unwrap();
        assert_eq!(rows[0]["verdict"], "unchecked_scope");
        assert_ne!(entry["detection"], "matched");
    }

    #[test]
    fn oversized_input_makes_zero_model_load_attempts() {
        // Injected seams: the runner is exercised end to end, the loader
        // fails as an oversized input would, and the bogus models directory
        // makes any load attempt observable as a decoder-cache entry.
        let mut det = Detector {
            models_dir: PathBuf::from("definitely-not-a-models-dir"),
            decoders: HashMap::new(),
        };
        let declared = DeclaredBinding {
            alg: "com.adobe.trustmark.Q".to_string(),
            blocks: vec![DeclaredBlock {
                value: Some(b"BCH_5*1".to_vec()),
                scope: BlockScope::Whole,
            }],
        };
        let load = |_bytes: &[u8]| {
            Err(PixelLoadError::TooLarge(
                "image dimensions exceed the test cap".to_string(),
            ))
        };
        let report = detect_with(&mut det, load, &[declared], &[]).expect("trustmark declaration");
        assert_eq!(report["bindings"][0]["detection"], "not_checked");
        assert!(report["bindings"][0]["detail"]
            .as_str()
            .unwrap()
            .contains("test cap"));
        assert!(
            det.decoders.is_empty(),
            "oversized input must not attempt any model load"
        );
        // the declaration's blocks are still reported, unchecked
        let rows = report["bindings"][0]["blocks"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["verdict"], "unchecked");
    }

    #[test]
    fn admitted_input_attempts_the_model_load() {
        // Control for the oversized test: identical harness, but the loader
        // admits the pixels — the runner MUST attempt the variant load. The
        // attempt is observable as a decoder-cache entry even though the
        // bogus models directory makes the load itself fail, and the failure
        // surfaces as decoder_unavailable rather than a negative result.
        let mut det = Detector {
            models_dir: PathBuf::from("definitely-not-a-models-dir"),
            decoders: HashMap::new(),
        };
        let declared = DeclaredBinding {
            alg: "com.adobe.trustmark.Q".to_string(),
            blocks: vec![DeclaredBlock {
                value: Some(b"BCH_5*1".to_vec()),
                scope: BlockScope::Whole,
            }],
        };
        let load = |_bytes: &[u8]| Ok(image::DynamicImage::new_rgba8(8, 8));
        let report = detect_with(&mut det, load, &[declared], &[]).expect("trustmark declaration");
        assert!(
            det.decoders.contains_key("Q"),
            "admitted input must attempt the model load"
        );
        assert_eq!(report["bindings"][0]["detection"], "decoder_unavailable");
    }

    #[test]
    fn pixel_failure_does_not_bypass_another_assertions_scope_check() {
        // Two assertions share the batch: one comparable (needs pixels), one
        // entirely region-scoped (never does). The pixel load fails — the
        // comparable assertion reports not_checked, but the scoped one's
        // verdict is its own scope classification, not the batch's failure.
        let mut det = Detector {
            models_dir: PathBuf::from("definitely-not-a-models-dir"),
            decoders: HashMap::new(),
        };
        let comparable = DeclaredBinding {
            alg: "com.adobe.trustmark.Q".to_string(),
            blocks: vec![DeclaredBlock {
                value: Some(b"BCH_5*1".to_vec()),
                scope: BlockScope::Whole,
            }],
        };
        let scoped = DeclaredBinding {
            alg: "com.adobe.trustmark.P".to_string(),
            blocks: vec![DeclaredBlock {
                value: Some(b"BCH_5*1".to_vec()),
                scope: BlockScope::Region,
            }],
        };
        let load = |_bytes: &[u8]| {
            Err(PixelLoadError::TooLarge("test cap".to_string()))
        };
        let report =
            detect_with(&mut det, load, &[comparable, scoped], &[]).expect("trustmark declaration");
        let bindings = report["bindings"].as_array().unwrap();
        assert_eq!(bindings[0]["detection"], "not_checked");
        assert_eq!(bindings[1]["detection"], "unchecked_scope");
        let rows = bindings[1]["blocks"].as_array().unwrap();
        assert_eq!(rows[0]["verdict"], "unchecked_scope");
    }

    #[test]
    fn declared_binding_is_not_dropped_when_input_exceeds_decode_limits() {
        let bytes = png_bytes(DECODE_MAX_INPUT_DIMENSION + 1, 1);
        let declared = DeclaredBinding {
            alg: "com.adobe.trustmark.Q".to_string(),
            blocks: vec![DeclaredBlock {
                value: Some(b"BCH_5*1".to_vec()),
                scope: BlockScope::Whole,
            }],
        };
        let report = detect_declared_bindings(&[declared], &bytes).expect("trustmark declaration");
        assert_eq!(report["bindings"][0]["detection"], "not_checked");
        assert!(report["bindings"][0]["detail"]
            .as_str()
            .unwrap()
            .contains("input safety cap"));
    }
}
