// Port of packages/core/src/analyze.js — the analyzeBytes orchestration.

use serde_json::{json, Map, Value};
use sha2::Digest;

use crate::c2pa_extract::{empty_c2pa_result, read_c2pa_asset_from};
use crate::durability::{detect_declared_bindings, DeclaredBinding, DeclaredBlock};
use crate::detect::detect_format;
use crate::dimensions::header_dimensions;
use crate::exif::parse_exif;
use crate::photo::format_photography_metadata;
use crate::trust::Anchors;

// The EXIF_TAGS allowlist order — insertion order is contractual.
const EXIF_TAGS: [&str; 24] = [
    "Make", "Model", "XResolution", "YResolution", "Software", "ModifyDate",
    "Artist", "Copyright", "DateTimeOriginal", "CreateDate",
    "ImageDescription", "UserComment", "ApertureValue", "MeteringMode",
    "Flash", "FocalLength", "ColorSpace", "SensingMethod", "ExposureMode",
    "WhiteBalance", "ISO", "FNumber", "ExposureTime", "LensModel",
];

fn alias(tag: &str) -> &str {
    match tag {
        "ISO" => "ISOSpeedRatings",
        "CreateDate" => "DateTimeDigitized",
        "ModifyDate" => "DateTime",
        other => other,
    }
}

fn orientation_number(v: Option<&Value>) -> Option<i64> {
    match v {
        Some(Value::Number(n)) => n.as_i64(),
        Some(Value::String(s)) => {
            let lower = s.to_lowercase();
            let mapped = match lower.as_str() {
                "horizontal (normal)" => Some(1),
                "mirror horizontal" => Some(2),
                "rotate 180" => Some(3),
                "mirror vertical" => Some(4),
                "mirror horizontal and rotate 270 cw" => Some(5),
                "rotate 90 cw" => Some(6),
                "mirror horizontal and rotate 90 cw" => Some(7),
                "rotate 270 cw" => Some(8),
                _ => None,
            };
            mapped.or_else(|| s.parse::<i64>().ok())
        }
        _ => None,
    }
}

pub struct AnalyzeArgs<'a> {
    pub bytes: &'a [u8],
    pub mime: &'a str,
    pub filename: &'a str,
    pub content_type: &'a str,
    pub anchors: &'a Anchors,
    pub trust_profile: &'a str,
    pub include_crjson: bool,
    /// Recovered manifest store bytes for sidecar validation (Phase 6.3).
    /// When present, the c2pa read binds the asset to this externally
    /// supplied store instead of anything embedded — the normal analysis
    /// then IS the validation report for the recovered provenance.
    pub sidecar_store: Option<&'a [u8]>,
}

/// buildExifEntry — EXIF/dimensions/IPTC/GPS extraction entry object.
pub fn build_exif_entry(bytes: &[u8], mime: &str, filename: &str, content_type: &str) -> Result<Map<String, Value>, &'static str> {
    let format = detect_format(bytes, content_type, filename)?;
    let parsed = parse_exif(bytes, format);

    // Dimensions: header parse first, EXIF fallback second.
    let header_dims = header_dimensions(bytes);
    let pick = |keys: &[&str]| -> Option<f64> {
        for k in keys {
            if let Some(v) = parsed.tags.get(*k) {
                match v {
                    Value::Number(n) => {
                        if let Some(f) = n.as_f64() {
                            if f > 0.0 {
                                return Some(f);
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        None
    };
    let (mut width, mut height) = match header_dims {
        Some((w, h)) => (Some(w as f64), Some(h as f64)),
        None => (
            pick(&["width", "imageWidth", "ImageWidth", "PixelXDimension", "ExifImageWidth"]),
            pick(&["height", "imageHeight", "ImageHeight", "PixelYDimension", "ExifImageHeight"]),
        ),
    };

    // Orientation transpose.
    let orientation = orientation_number(parsed.tags.get("Orientation"));
    if let Some(o) = orientation {
        if (5..=8).contains(&o) {
            std::mem::swap(&mut width, &mut height);
        }
    }

    // The exif allowlist in order, with output-key aliasing.
    let mut exif_map = Map::new();
    for tag in EXIF_TAGS {
        if let Some(v) = parsed.tags.get(tag) {
            exif_map.insert(alias(tag).to_string(), v.clone());
        }
    }

    // IPTC — first value for scalars, joined for keywords.
    let iptc_map_def: [(&str, &str); 7] = [
        ("title", "ObjectName"),
        ("description", "Caption"),
        ("keywords", "Keywords"),
        ("author", "Byline"),
        ("city", "City"),
        ("location", "Sublocation"),
        ("copyright", "CopyrightNotice"),
    ];
    let mut iptc_out = Map::new();
    for (key, raw_name) in iptc_map_def {
        if let Some(values) = parsed.iptc.get(raw_name) {
            if values.is_empty() {
                continue;
            }
            let v = if key == "keywords" {
                values.join(", ")
            } else {
                values[0].clone()
            };
            if !v.is_empty() {
                iptc_out.insert(key.to_string(), json!(v));
            }
        }
    }

    // GPS — decimal degrees as JS number strings.
    let mut gps = Map::new();
    if let (Some(lat), Some(lon)) = (parsed.gps_latitude, parsed.gps_longitude) {
        gps.insert("latitude".into(), json!(js_number_string(lat)));
        gps.insert("longitude".into(), json!(js_number_string(lon)));
    }

    let file_size_mb = ((bytes.len() as f64 / (1024.0 * 1024.0)) * 100.0).round() / 100.0;

    // photography formatting borrows the exif map + color profile — the
    // entry-shaped probe map used to clone the entire exif map for nothing.
    let color_profile_value = parsed.icc_description.clone().map(|s| json!(s)).unwrap_or(Value::Null);
    let photography = format_photography_metadata(&exif_map, &color_profile_value, &iptc_out);

    let _ = mime;
    let mut entry = Map::new();
    entry.insert("filename".into(), json!(filename));
    entry.insert("format".into(), json!(format));
    entry.insert("width".into(), width.map(jsnum).unwrap_or(Value::Null));
    entry.insert("height".into(), height.map(jsnum).unwrap_or(Value::Null));
    entry.insert("file_size_bytes".into(), json!(bytes.len() as u64));
    entry.insert("file_size_mb".into(), jsnum(file_size_mb));
    entry.insert("photography".into(), Value::Object(photography));
    entry.insert("exif".into(), Value::Object(exif_map));
    entry.insert("gps".into(), Value::Object(gps));
    entry.insert("iptc".into(), Value::Object(iptc_out));
    Ok(entry)
}


// JSON value for a JS number: integral f64s serialize as integers, matching
// JSON.stringify semantics (JS has no int/float distinction).
pub fn jsnum(f: f64) -> Value {
    if f == f.trunc() && f.abs() < 9.0e15 {
        return json!(f as i64);
    }
    json!(f)
}

// JS String(number) — shortest round-trip decimal; integers drop the dot.
// ECMAScript switches to exponent notation below 1e-6 and at 1e21; Rust's
// Display never does, so very small coordinates (a metre-scale GPS rounding
// near the equator) would diverge from the reference output without this.
pub fn js_number_string(f: f64) -> String {
    if f == f.trunc() && f.abs() < 1e15 {
        return format!("{}", f as i64);
    }
    let a = f.abs();
    if a != 0.0 && (a < 1e-6 || a >= 1e21) {
        // Rust {:e} already produces JS-shaped exponents: no plus sign, no
        // zero padding — "1e-7", "-2.5e-8".
        return format!("{:e}", f);
    }
    format!("{}", f)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = sha2::Sha256::new();
    h.update(bytes);
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

/// analyzeBytes — strict=true (container semantics: failures propagate).
pub async fn analyze(args: &AnalyzeArgs<'_>) -> Result<Value, String> {
    let bytes = args.bytes;

    let asset = json!({
        "sha256": sha256_hex(bytes),
        "mime": if args.mime.is_empty() { Value::Null } else { json!(args.mime) },
        "bytes": bytes.len() as u64,
    });

    let exif_entry = build_exif_entry(bytes, args.mime, args.filename, args.content_type)?;

    let source = match args.sidecar_store {
        Some(store) => crate::c2pa_extract::ManifestSource::Sidecar(store),
        None => crate::c2pa_extract::ManifestSource::Embedded,
    };
    let outcome = read_c2pa_asset_from(bytes, args.mime, args.anchors, args.trust_profile, source, args.include_crjson).await?;

    let manifest = match outcome.manifest_label {
        Some(label) => json!({"label": label}),
        None => Value::Null,
    };

    let mut out = json!({
        "exif": Value::Object(exif_entry),
        "c2pa": outcome.result,
        "validation": outcome.validation.unwrap_or(Value::Null),
        "asset": asset,
        "manifest": manifest,
    });
    // TrustMark detection (TM3) — container-only capability. Runs only when
    // the signed record declares a trustmark-family soft binding; the verdict
    // is the correlation between declaration and pixels, never extraction
    // alone (TM2: unconstrained extraction false-positives on ~5% of inputs).
    if let Some(declared) = declared_bindings(&out) {
        if let Some(durability) = detect_declared_bindings(&declared, bytes) {
            if let Value::Object(obj) = &mut out {
                obj.insert("durability".into(), durability);
            }
        }
    }

    // Registry emission (Phase 6.2) — internal consumer input, never part
    // of the user-facing result projection. When the signed record declares
    // soft bindings, the container extracts the embedded manifest store
    // bytes verbatim and normalizes the declared block values so the
    // worker can ingest them into the resolution registry without parsing
    // c2pa-rs's tagged JSON forms. Extraction is symmetric with recovery:
    // the exact bytes a resolution client will validate later.
    //
    // Embedded mode only: a sidecar-driven analysis validates an externally
    // supplied store, and the declarations extracted belong to THAT store —
    // pairing them with bytes loaded from the asset's embedded container
    // would index one manifest's declarations under another's bytes. The
    // sidecar store itself needs no indexing either: it came from the
    // registry in the first place.
    if args.sidecar_store.is_none() {
        if let Some(registry) = registry_section(&out, bytes, args.mime) {
            if let Value::Object(obj) = &mut out {
                obj.insert("registry".into(), registry);
            }
        }
    }

    // Recovery decode (Phase 6.3) — internal consumer input, never evidence.
    // Only when the asset carries no embedded manifest: unsigned assets are
    // exactly the population where stripping may have destroyed provenance,
    // and a signed asset takes the correlation path instead. The decoded
    // payloads are lookup-key material for the resolution registry; the
    // worker decides what they resolve to.
    {
        let has_manifest = out
            .get("c2pa")
            .and_then(|c| c.get("c2pa_data"))
            .map(|d| !d.is_null())
            .unwrap_or(false);
        if !has_manifest {
            if let Some(recovery) = crate::durability::recovery_decode(bytes) {
                if let Value::Object(obj) = &mut out {
                    obj.insert("recovery_decode".into(), recovery);
                }
            }
        }
    }

    // crJSON is opt-in: a whole-store export for agent interoperability,
    // absent from the default response shape entirely.
    if args.include_crjson {
        if let Value::Object(obj) = &mut out {
            obj.insert("crjson".into(), outcome.crjson.unwrap_or(Value::Null));
        }
    }
    Ok(out)
}

pub fn empty_c2pa() -> Value {
    empty_c2pa_result()
}

/// Pull trustmark-relevant soft-binding declarations out of the analysis
/// result for detection correlation. Block values arrive as c2pa-rs's
/// tagged-base64 JSON form (`b64'…'`); anything unparseable is dropped here
/// and reported by the detector as an unverifiable declaration.
fn declared_bindings(out: &Value) -> Option<Vec<DeclaredBinding>> {
    use base64::Engine as _;
    let assertions = out
        .get("c2pa")?
        .get("c2pa_data")?
        .get("assertions")?
        .as_array()?;
    let mut declared = Vec::new();
    for assertion in assertions {
        let label = assertion.get("label").and_then(|v| v.as_str()).unwrap_or("");
        // instance suffixes (c2pa.soft-binding__1) share the base label
        if label != "c2pa.soft-binding" && !label.starts_with("c2pa.soft-binding__") {
            continue;
        }
        let data = assertion.get("data")?;
        let Some(alg) = data.get("alg").and_then(|v| v.as_str()) else {
            continue;
        };
        let mut blocks_out = Vec::new();
        if let Some(blocks) = data.get("blocks").and_then(|v| v.as_array()) {
            for block in blocks {
                // The scope decides what the decoder can even attempt: a
                // region or timespan means the payload covers part of the
                // asset, and a whole-image decode cannot corroborate it.
                // Unparseable values stay in the list as None — dropping
                // them here would undercount the declaration's coverage.
                let scope = match block.get("scope") {
                    Some(Value::Object(map)) => {
                        if map.get("region").is_some_and(|r| !r.is_null()) {
                            crate::durability::BlockScope::Region
                        } else if map.get("timespan").is_some_and(|t| !t.is_null()) {
                            crate::durability::BlockScope::Timespan
                        } else {
                            crate::durability::BlockScope::Whole
                        }
                    }
                    _ => crate::durability::BlockScope::Whole,
                };
                let mut value = None;
                if let Some(text) = block.get("value").and_then(|v| v.as_str()) {
                    if let Some(b64) = text.strip_prefix("b64'") {
                        // c2pa-rs renders CBOR bstr as b64'<base64>' — quoted
                        // on both sides, so strip the closing quote too.
                        let b64 = b64.trim_end_matches('\'');
                        if let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(b64) {
                            value = Some(raw);
                        }
                    }
                }
                blocks_out.push(DeclaredBlock { value, scope });
            }
        }
        declared.push(DeclaredBinding {
            alg: alg.to_string(),
            blocks: blocks_out,
        });
    }
    if declared.is_empty() {
        None
    } else {
        Some(declared)
    }
}

/// Cap on embedded store extraction. Manifest stores are typically tens of
/// kilobytes; beyond this the base64 payload would dominate the
/// container→consumer response for no realistic indexing gain.
const REGISTRY_MAX_STORE_BYTES: usize = 8 * 1024 * 1024;

/// Build the internal registry ingestion section: raw embedded manifest
/// store bytes plus the declared soft-binding block values in normalized
/// base64, or None when the asset has no indexable declaration. The worker
/// layer owns the indexing policy decision (signature validation grading);
/// this section is pure extraction.
fn registry_section(out: &Value, bytes: &[u8], mime: &str) -> Option<Value> {
    use base64::Engine as _;
    let declared = declared_bindings(out)?;
    // Any algorithm is indexable — even ones this deployment cannot decode.
    // The registry is algorithm-agnostic storage; resolution clients decide
    // what they can use.
    let declarations: Vec<Value> = declared
        .iter()
        .map(|d| {
            let values: Vec<String> = d
                .blocks
                .iter()
                .filter_map(|b| b.value.as_ref())
                .map(|v| base64::engine::general_purpose::STANDARD.encode(v))
                .collect();
            json!({
                "alg": d.alg,
                "values_b64": values,
            })
        })
        .filter(|d| !d["values_b64"].as_array().map(|v| v.is_empty()).unwrap_or(true))
        .collect();
    if declarations.is_empty() {
        return None;
    }

    // The embedded store bytes exactly as they sit in the asset — verbatim
    // bytes are what a recovery consumer validates later, and what the
    // content-addressed manifest_id is computed over. A remote-manifest
    // asset or an unparseable container yields nothing: degraded, not fatal.
    let store = c2pa::jumbf_io::load_jumbf_from_memory(mime, bytes).ok()?;
    if store.is_empty() || store.len() > REGISTRY_MAX_STORE_BYTES {
        return None;
    }

    let c2pa_data = out.get("c2pa").and_then(|c| c.get("c2pa_data"));
    let basic = c2pa_data.and_then(|d| d.get("basic_info"));
    let sig = c2pa_data.and_then(|d| d.get("signature_info"));
    // c2pa 2.x moved the generator identity into the claim_generator_info
    // list; the flat claim_generator field is null on modern claims.
    let generator = basic
        .and_then(|b| b.get("claim_generator"))
        .cloned()
        .filter(|v| !v.is_null())
        .or_else(|| {
            basic
                .and_then(|b| b.get("claim_generator_info"))
                .and_then(|info| info.get(0))
                .map(|g| {
                    let name = g.get("name").and_then(|n| n.as_str()).unwrap_or("");
                    let version = g.get("version").and_then(|v| v.as_str());
                    match version {
                        Some(v) => json!(format!("{}/{}", name, v)),
                        None => json!(name),
                    }
                })
        })
        .unwrap_or(Value::Null);
    let meta = json!({
        "active_label": out.get("manifest").and_then(|m| m.get("label")).cloned().unwrap_or(Value::Null),
        "instance_id": basic.and_then(|b| b.get("instance_id")).cloned().unwrap_or(Value::Null),
        "claim_generator": generator,
        "signer_cn": sig.and_then(|g| g.get("common_name")).cloned().unwrap_or(Value::Null),
        "signed_at": sig.and_then(|g| g.get("time")).cloned().unwrap_or(Value::Null),
        "validation_state": c2pa_data.and_then(|d| d.get("validation_state")).cloned().unwrap_or(Value::Null),
        "trust_basis": out.get("c2pa").and_then(|c| c.get("trust")).and_then(|t| t.get("basis")).cloned().unwrap_or(Value::Null),
    });

    Some(json!({
        "store_b64": base64::engine::general_purpose::STANDARD.encode(store),
        "declarations": declarations,
        "meta": meta,
    }))
}

#[cfg(test)]
mod tests {
    use super::{analyze, AnalyzeArgs};
    use crate::trust::Anchors;
    use base64::Engine as _;
    use serde_json::json;

    // 16×16 unsigned AVIF generated with ffmpeg/libsvtav1 for the format-gate
    // regression. It is intentionally unsigned: the test proves the container
    // reaches the C2PA reader and receives its ordinary no-manifest answer,
    // rather than failing before verification with unsupported_format.
    const MINIMAL_AVIF_B64: &str = "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAkAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAAAQAAAAEAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAAsbWRhdAoKAgAABUz/xq+QBDIWEACXgBBAggAAEABcEytNbG+TY8nR6A==";

    fn empty_anchors() -> Anchors {
        Anchors {
            c2pa: String::new(),
            tsa: String::new(),
            itl: String::new(),
            config: String::new(),
            meta: json!({}),
            cpl: json!({}),
            softbinding: json!({}),
        }
    }

    #[tokio::test]
    async fn avif_reaches_c2pa_reader_instead_of_failing_format_detection() {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(MINIMAL_AVIF_B64)
            .expect("avif fixture decodes");
        let anchors = empty_anchors();
        let args = AnalyzeArgs {
            bytes: &bytes,
            mime: "image/avif",
            filename: "photo.avif",
            content_type: "image/avif",
            anchors: &anchors,
            trust_profile: "c2pa",
            include_crjson: false,
            sidecar_store: None,
        };
        let out = analyze(&args).await.expect("avif analysis reaches the c2pa reader");
        assert_eq!(out.get("exif").and_then(|e| e.get("format")).and_then(|v| v.as_str()), Some("AVIF"));
        assert!(out.get("c2pa").and_then(|c| c.get("c2pa_data")).is_some_and(|v| v.is_null()));
    }
}
