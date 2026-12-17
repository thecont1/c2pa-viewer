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
            .flat_map(|b| (0..8).rev().map(move |i| if (b >> i) & 1 == 1 { '1' } else { '0' }))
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

/// One soft-binding assertion prepared for correlation: the algorithm and
/// its declared block payloads as raw bytes. Constructed in c2pa_extract
/// where the full parsed manifest is still available — the public
/// extraction output deliberately carries only block counts.
pub struct DeclaredBinding {
    pub alg: String,
    pub block_values: Vec<Vec<u8>>,
}

fn load_image(bytes: &[u8]) -> Option<image::DynamicImage> {
    let img = image::load_from_memory(bytes).ok()?;
    if img.width().max(img.height()) > DETECT_MAX_DIMENSION {
        // image::resize preserves aspect ratio within the bounds.
        Some(img.resize(
            DETECT_MAX_DIMENSION,
            DETECT_MAX_DIMENSION,
            image::imageops::FilterType::Triangle,
        ))
    } else {
        Some(img)
    }
}

/// Correlate every decodable declaration against the pixels. Returns None
/// when no declaration involves a trustmark-family algorithm — the common
/// case today — so detection costs nothing for ordinary assets.
pub fn detect_declared_bindings(declared: &[DeclaredBinding], bytes: &[u8]) -> Option<Value> {
    let mut relevant: Vec<&DeclaredBinding> = Vec::new();
    for d in declared {
        if variant_for_alg(&d.alg).is_some() {
            relevant.push(d);
        }
    }
    if relevant.is_empty() {
        return None;
    }

    let needs_pixels = relevant
        .iter()
        .any(|d| variant_for_alg(&d.alg) == Some(Some("Q"))
            || matches!(variant_for_alg(&d.alg), Some(Some(_))));
    let pixels = if needs_pixels { load_image(bytes) } else { None };

    let mut out = Vec::new();
    if let Ok(mut det) = detector().lock() {
        for d in &relevant {
            let entry = match variant_for_alg(&d.alg) {
                Some(None) => json!({
                    "alg": d.alg,
                    "detection": "unsupported_variant",
                    "detail": "com.adobe.trustmark.F is in the C2PA algorithm list but has no published models; it cannot be decoded today"
                }),
                Some(Some(v)) => detect_one(&mut det, v, d, pixels.as_ref()),
                None => unreachable!(),
            };
            out.push(entry);
        }
    } else {
        return Some(json!({"error": "detector lock poisoned"}));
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

fn detect_one(
    det: &mut Detector,
    variant: &'static str,
    declared: &DeclaredBinding,
    pixels: Option<&image::DynamicImage>,
) -> Value {
    let alg = declared.alg.clone();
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
        Some(Err(e)) => {
            return json!({
                "alg": alg,
                "detection": "decoder_unavailable",
                "detail": format!("model load failed: {e}")
            })
        }
        None => unreachable!(),
    };

    let Some(img) = pixels else {
        return json!({
            "alg": alg,
            "detection": "undecodable_asset",
            "detail": "the asset pixels could not be decoded for detection"
        });
    };

    match decoder.decode(img.clone()) {
        // CorruptWatermark is the decoder's completed negative: inference
        // ran and no recoverable payload exists in these pixels. Every
        // other error is a check that never completed — an inference or
        // preprocessing failure is not evidence of absence, and must not
        // be narrated downstream as a lost watermark.
        Err(TmError::CorruptWatermark) => json!({
            "alg": alg,
            "detection": "not_detected",
            "detail": "no watermark of this variant survives in the pixels"
        }),
        Err(e) => json!({
            "alg": alg,
            "detection": "decoder_unavailable",
            "detail": format!("decode did not complete — inference error, not evidence of absence: {e}")
        }),
        Ok(bits) => {
            let mut best: Option<usize> = None;
            for raw in &declared.block_values {
                for db in declared_bit_candidates(raw) {
                    let h = hamming(&bits, &db);
                    if best.map_or(true, |bh| h < bh) {
                        best = Some(h);
                    }
                }
            }
            let mut e = Map::new();
            e.insert("alg".into(), alg.into());
            match best {
                Some(0) => {
                    e.insert("detection".into(), "matched".into());
                    e.insert("payload_bits".into(), bits.len().into());
                    e.insert(
                        "detail".into(),
                        "decoded payload exactly matches a declared block in the signed record".into(),
                    );
                }
                Some(h) => {
                    e.insert("detection".into(), "mismatch".into());
                    e.insert("payload_bits".into(), bits.len().into());
                    e.insert("hamming_distance".into(), h.into());
                    e.insert(
                        "detail".into(),
                        "a watermark decodes but matches no declared block — re-watermarked, damaged, or a coincidental extraction".into(),
                    );
                }
                None => {
                    e.insert("detection".into(), "unverifiable_declaration".into());
                    e.insert("payload_bits".into(), bits.len().into());
                    e.insert(
                        "detail".into(),
                        "payload decoded but no declared block value could be parsed for comparison".into(),
                    );
                }
            }
            Value::Object(e)
        }
    }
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
/// real signers write. Adobe's reference encoding is ASCII
/// `<VERSION>*<bits>` in the bstr — base64-encoded here verbatim, matching
/// how the registry stores declared values. BCH_SUPER signpost payloads
/// carry no identity (they name a watermark TECHNOLOGY, not an asset) and
/// are reported as metadata, never as lookup keys.
pub fn recovery_decode(bytes: &[u8]) -> Option<Value> {
    use base64::Engine as _;
    let pixels = load_image(bytes)?;

    let mut candidates = Vec::new();
    if let Ok(mut det) = detector().lock() {
        for variant in RECOVERY_VARIANTS {
            if !det.decoders.contains_key(variant) {
                let loaded = Trustmark::new_decode_only(
                    det.models_dir.clone(),
                    variant_enum(variant),
                    Version::BchSuper,
                    DECODE_THREADS,
                )
                .map_err(|e| format!("{e}"));
                det.decoders.insert(variant, loaded);
            }
            let decoder = match det.decoders.get(variant) {
                Some(Ok(d)) => d,
                Some(Err(_)) => continue, // model unavailable — degraded, others still sweep
                None => unreachable!(),
            };
            if let Ok(bits) = decoder.decode(pixels.clone()) {
                let version = version_for_bit_length(bits.len());
                let mut entry = Map::new();
                entry.insert("variant".into(), variant.into());
                entry.insert("payload_bits".into(), (bits.len() as u64).into());
                entry.insert("version".into(), version.map(Value::from).unwrap_or(Value::Null));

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
                    // Adobe reference encoding: the declared block value is
                    // the ASCII string `<VERSION>*<bits>`, and the registry
                    // stores base64 of those exact bytes.
                    let reference = format!("{}*{}", v, bits);
                    let b64 = base64::engine::general_purpose::STANDARD.encode(reference.as_bytes());
                    entry.insert("lookup_values_b64".into(), json!([b64]));
                } else {
                    entry.insert("lookup_values_b64".into(), json!([]));
                }
                candidates.push(Value::Object(entry));
            }
        }
    } else {
        return Some(json!({"error": "detector lock poisoned"}));
    }

    let mut out = Map::new();
    out.insert("candidates".into(), candidates.into());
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
}
