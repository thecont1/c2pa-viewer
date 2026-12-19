// Port of packages/core/src/dst.js — keep the two classifiers in lockstep.
// Headline classification is signed evidence only. Heuristics never override it.

use regex::Regex;
use serde_json::{json, Value};
use std::sync::OnceLock;

use crate::xmp_lineage::XmpLineage;

fn label_for(code: &str) -> &str {
    match code {
        "digitalCapture" => "Digital Camera",
        "negativeFilm" => "Negative Film Scan",
        "positiveFilm" => "Slide Film Scan",
        "print" => "Print Scan",
        "screenCapture" => "Screen Capture",
        "trainedAlgorithmicMedia" => "Generative AI",
        "algorithmicMedia" => "Algorithmic Media",
        "algorithmicallyEnhanced" => "AI Enhanced",
        "minorHumanEdits" => "Lightly Edited",
        "compositeCapture" => "Composite (Camera)",
        "compositeDigital" => "Composite (Digital)",
        "compositeSynthetic" => "Composite (Synthetic)",
        "compositeWithTrainedAlgorithmicMedia" => "Composite (AI + Camera)",
        "multiFrameComputationalCapture" => "Computational Photography",
        "virtualRecording" => "Virtual Recording",
        "digitalArt" => "Digital Art",
        "dataDrivenMedia" => "Data-Driven Media",
        _other => "",
    }
}

fn not_declared() -> Value {
    json!({"code": null, "label": "Not declared", "basis": "none"})
}

// The vocabulary is the recognition boundary for downstream answers: codes
// outside it are vendor extensions whose meaning is unknowable here.
pub fn source_type_is_recognized(code: &str) -> bool {
    !label_for(code).is_empty()
}

fn headline(code: &str, basis: &str) -> Value {
    let known = label_for(code);
    let label = if known.is_empty() { code } else { known };
    json!({"code": code, "label": label, "basis": basis})
}

fn normalize_source_type(value: &Value) -> Option<String> {
    let s = value.as_str()?;
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return None;
    }
    let segment = trimmed.split('/').last().unwrap_or("").trim();
    if segment.is_empty() {
        None
    } else {
        Some(segment.to_string())
    }
}

fn source_type_code(value: &Value) -> Option<String> {
    normalize_source_type(value)
}

fn declared_source_code(data: &Value) -> Option<String> {
    if let Some(dst) = data.get("digitalSourceType") {
        if let Some(code) = source_type_code(dst) {
            return Some(code);
        }
    }
    let obj = data.as_object()?;
    for (key, value) in obj {
        let lower = key.to_lowercase();
        let local = lower.rsplit(':').next().unwrap_or("");
        if local == "digitalsourcetype" {
            if let Some(code) = source_type_code(value) {
                return Some(code);
            }
        }
    }
    None
}

fn agent_name(software_agent: &Value) -> String {
    if let Some(s) = software_agent.as_str() {
        return s.to_string();
    }
    if let Some(name) = software_agent.get("name").and_then(|v| v.as_str()) {
        return name.to_string();
    }
    String::new()
}

fn base_assertion_label(label: &str) -> String {
    if let Some((base, suffix)) = label.rsplit_once("__") {
        if !suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit()) {
            return base.to_string();
        }
    }
    label.to_string()
}

fn selected_actions(c2pa_data: &Value) -> Vec<Value> {
    // A projected input carries the RESOLVED action list — templates already
    // merged in by extraction — and classification must read it: a template
    // that supplies the source type is part of the signed declaration, and
    // the raw per-assertion actions simply do not carry it. Key presence is
    // the projection signal: even an empty resolved list is authoritative
    // over raw assertions, or extraction would disagree with itself.
    if let Some(Value::Array(actions)) = c2pa_data.get("actions") {
        return actions.clone();
    }
    // Inputs without a projection (synthetic harness inputs) carry only raw
    // assertions — select them with the v2-supersedes-v1 precedence.
    if let Some(Value::Array(assertions)) = c2pa_data.get("assertions") {
        let matching: Vec<&Value> = assertions
            .iter()
            .filter(|a| {
                let base = base_assertion_label(a.get("label").and_then(|v| v.as_str()).unwrap_or(""));
                base == "c2pa.actions.v2" || base == "c2pa.actions"
            })
            .collect();
        let v2: Vec<&Value> = matching
            .iter()
            .copied()
            .filter(|a| base_assertion_label(a.get("label").and_then(|v| v.as_str()).unwrap_or("")) == "c2pa.actions.v2")
            .collect();
        let selected = if !v2.is_empty() { v2 } else { matching };
        if !selected.is_empty() {
            return selected
                .into_iter()
                .flat_map(|assertion| {
                    assertion
                        .get("data")
                        .and_then(|d| d.get("actions"))
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default()
                })
                .collect();
        }
    }
    Vec::new()
}

// Camera-native proprietary raw formats. `.raw` is deliberately absent: it
// is a generic container extension, not a camera format. `.dng` is absent for
// the same reason at the container layer — Adobe DNG may hold camera raw,
// converted raw, or linear/rendered data.
const CAMERA_NATIVE_RAW_EXTENSIONS: &[&str] = &[
    "3fr", "arw", "cr2", "cr3", "crw", "dcr", "erf", "fff", "iiq",
    "k25", "kdc", "mef", "mos", "mrw", "nef", "nrw", "orf", "pef",
    "raf", "rw2", "rwl", "sr2", "srf", "srw", "x3f",
];
const CAMERA_RAW_BRANDS: &[&str] = &[
    "canon", "epson", "fuji", "fujifilm", "hasselblad", "kodak", "leica",
    "mamiya", "minolta", "nikon", "olympus", "panasonic", "pentax",
    "phaseone", "samsung", "sigma", "sony",
];

fn metadata_tokens(value: &str) -> Vec<&str> {
    value.split(|c: char| !c.is_ascii_alphanumeric()).filter(|token| !token.is_empty()).collect()
}

fn is_camera_native_raw_value(value: &str) -> bool {
    let lower = value.trim().to_lowercase();
    let lower = lower.split(';').next().unwrap_or("").trim();
    if lower.is_empty() {
        return false;
    }
    let subject = if lower.contains('/') {
        if !lower.starts_with("image/") {
            return false;
        }
        &lower["image/".len()..]
    } else {
        lower
    };
    if subject.contains("dng") {
        return false;
    }
    let tokens = metadata_tokens(subject);
    if tokens.iter().any(|token| CAMERA_NATIVE_RAW_EXTENSIONS.contains(token)) {
        return true;
    }
    tokens.iter().any(|token| *token == "raw")
        && tokens.iter().any(|token| CAMERA_RAW_BRANDS.contains(token))
}

fn has_camera_native_raw_extension(filename: &str) -> bool {
    let lower = filename.trim().to_lowercase();
    let end = lower.find(['?', '#']).unwrap_or(lower.len());
    let clean = &lower[..end];
    let Some(dot) = clean.rfind('.') else {
        return false;
    };
    let ext = &clean[dot + 1..];
    (2..=4).contains(&ext.len())
        && ext.chars().all(|c| c.is_ascii_alphanumeric())
        && CAMERA_NATIVE_RAW_EXTENSIONS.contains(&ext)
}

fn is_camera_native_raw_reference(format: Option<&str>, title: Option<&str>) -> bool {
    format.map(is_camera_native_raw_value).unwrap_or(false)
        || title.map(has_camera_native_raw_extension).unwrap_or(false)
}

fn is_dng_reference(format: Option<&str>, title: Option<&str>) -> bool {
    if let Some(format) = format {
        let lower = format.trim().to_lowercase();
        let lower = lower.split(';').next().unwrap_or("").trim();
        let subject = if lower.starts_with("image/") { &lower["image/".len()..] } else { lower };
        if metadata_tokens(subject).iter().any(|token| *token == "dng") {
            return true;
        }
    }
    if let Some(title) = title {
        let lower = title.trim().to_lowercase();
        let end = lower.find(['?', '#']).unwrap_or(lower.len());
        if lower[..end].ends_with(".dng") {
            return true;
        }
    }
    false
}

fn conversion_endpoints(parameters: &str) -> Option<(String, String)> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)(?:converted\s+)?from\s+([^\s,;]+)\s+to\s+([^\s,;]+)").unwrap());
    let caps = re.captures(parameters)?;
    Some((caps.get(1)?.as_str().to_string(), caps.get(2)?.as_str().to_string()))
}

fn is_jpeg_reference(value: &str) -> bool {
    let lower = value.trim().to_lowercase();
    let lower = lower.split(';').next().unwrap_or("").trim();
    if lower == "image/jpeg" || lower == "image/jpg" || lower == "jpeg" || lower == "jpg" {
        return true;
    }
    let end = lower.find(['?', '#']).unwrap_or(lower.len());
    lower[..end].ends_with(".jpg") || lower[..end].ends_with(".jpeg")
}

fn xmp_supports_camera_raw_lineage(lineage: Option<&XmpLineage>) -> bool {
    let Some(lineage) = lineage else {
        return false;
    };
    let mut raw_conversion = false;
    let mut jpeg_conversion = false;
    for event in &lineage.history {
        let is_conversion = event
            .action
            .as_deref()
            .map(|action| action.eq_ignore_ascii_case("converted"))
            .unwrap_or(true);
        if !is_conversion {
            continue;
        }
        let Some(parameters) = event.parameters.as_deref() else {
            continue;
        };
        let Some((from, to)) = conversion_endpoints(parameters) else {
            continue;
        };
        if !is_dng_reference(Some(&to), None) {
            continue;
        }
        if is_jpeg_reference(&from) {
            jpeg_conversion = true;
        }
        if is_camera_native_raw_value(&from) {
            raw_conversion = true;
        }
    }
    if jpeg_conversion {
        return false;
    }
    if raw_conversion {
        return true;
    }
    lineage
        .preserved_file_name
        .as_deref()
        .map(has_camera_native_raw_extension)
        .unwrap_or(false)
}

// A raw ingredient asserts camera lineage only in a parentOf relationship —
// the asset is then a rendition of that parent. componentOf/inputTo
// ingredients are one input among several and can never vouch for the whole
// asset. Pre-v2 ingredients carry no relationship field; absent reads as
// parentOf, the legacy default. Camera-native proprietary raw is sufficient
// ingredient evidence. DNG is ambiguous and needs corroborating asset-bound
// XMP lineage; generic `.raw` is never sufficient by itself.
fn is_camera_raw_container(ingredient: &Value, lineage: Option<&XmpLineage>, asset_binding_validated: bool) -> bool {
    let format = ingredient.get("format").and_then(|v| v.as_str());
    let title = ingredient.get("title").and_then(|v| v.as_str());
    if is_dng_reference(format, title) {
        return asset_binding_validated && xmp_supports_camera_raw_lineage(lineage);
    }
    is_camera_native_raw_reference(format, title)
}

fn is_parent_relationship(ingredient: &Value) -> bool {
    match ingredient.get("relationship") {
        None | Some(Value::Null) => true,
        Some(v) => v.as_str() == Some("parentOf"),
    }
}

fn is_metadata_assertion(label: &str) -> bool {
    let lower = label.to_lowercase();
    lower.contains("iptc") || lower.contains("photo-metadata") || label.contains("CreativeWork")
}

fn has_ai_token(value: &str) -> bool {
    let bytes = value.as_bytes();
    let lower: Vec<u8> = bytes.iter().map(|b| b.to_ascii_lowercase()).collect();
    for i in 0..lower.len().saturating_sub(1) {
        if lower[i] == b'a' && lower[i + 1] == b'i' {
            let before_ok = i == 0 || !lower[i - 1].is_ascii_alphanumeric();
            let after_ok = i + 2 >= lower.len() || !lower[i + 2].is_ascii_alphanumeric();
            if before_ok && after_ok {
                return true;
            }
        }
    }
    false
}

fn action_blob(action: &Value) -> String {
    let name = action.get("action").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
    let agent = agent_name(action.get("softwareAgent").unwrap_or(&Value::Null)).to_lowercase();
    let params = action.get("parameters").map(|v| v.to_string()).unwrap_or_default().to_lowercase();
    format!("{name} {agent} {params}")
}

fn is_origin(name: &str) -> bool {
    name == "c2pa.created" || name == "c2pa.opened"
}

fn is_partial_generative(action: &Value) -> bool {
    let name = action.get("action").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
    let text = action_blob(action);
    if text.contains("generative fill") || text.contains("generative remove") || text.contains("generative expand") {
        return true;
    }
    // Unnamed actions carry no evidence of being an EDIT — mirror of the
    // JS classifier: generic keywords cannot call them partial, they fall
    // through to the whole-asset check where their explicit case lives.
    if is_origin(&name) || name.is_empty() {
        return false;
    }
    text.contains("generative") || text.contains("firefly") || text.contains("text_to_image")
}

fn is_whole_asset_generative(action: &Value) -> bool {
    let name = action.get("action").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
    if !name.is_empty() && !is_origin(&name) {
        return false;
    }
    let text = action_blob(action);
    if text.contains("text_to_image") || text.contains("firefly") || text.contains("generative") {
        return true;
    }
    ["dall-e", "dalle", "midjourney", "stable diffusion"].iter().any(|t| text.contains(t)) || has_ai_token(&text)
}

fn hint(code: &str, reason: &str) -> Value {
    let known = label_for(code);
    let label = if known.is_empty() { code } else { known };
    json!({"code": code, "label": label, "basis": "heuristic", "reason": reason})
}

fn signed_hint(code: &str, reason: &str) -> Value {
    let known = label_for(code);
    let label = if known.is_empty() { code } else { known };
    json!({"code": code, "label": label, "basis": "signed_action", "reason": reason})
}

fn signed_edit_hint(actions: &[Value]) -> Option<Value> {
    let mut enhanced: Option<Value> = None;
    for action in actions {
        let name = action.get("action").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
        if is_origin(&name) || name.is_empty() {
            continue;
        }
        let Some(dst) = action.get("digitalSourceType") else {
            continue;
        };
        let Some(code) = source_type_code(dst) else {
            continue;
        };
        if code == "compositeWithTrainedAlgorithmicMedia" || code == "trainedAlgorithmicMedia" {
            return Some(signed_hint("compositeWithTrainedAlgorithmicMedia", "edit_action"));
        }
        if enhanced.is_none() && code == "algorithmicallyEnhanced" {
            enhanced = Some(signed_hint(&code, "edit_action"));
        }
    }
    enhanced
}

fn heuristic_hint(c2pa_data: &Value, actions: &[Value]) -> Option<Value> {
    for action in actions {
        if is_partial_generative(action) {
            return Some(hint("compositeWithTrainedAlgorithmicMedia", "action"));
        }
    }
    for action in actions {
        if is_whole_asset_generative(action) {
            return Some(hint("trainedAlgorithmicMedia", "action"));
        }
    }
    let claim = c2pa_data
        .get("basic_info")
        .and_then(|b| b.get("claim_generator"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();
    let tools = ["firefly", "dall-e", "dalle", "midjourney", "stable diffusion", "generative fill", "generative remove", "generative"];
    if tools.iter().any(|t| claim.contains(t)) || has_ai_token(&claim) {
        let partial = actions.iter().any(|action| {
            let name = action.get("action").and_then(|v| v.as_str()).unwrap_or("");
            !name.is_empty() && !is_origin(name)
        });
        let code = if partial { "compositeWithTrainedAlgorithmicMedia" } else { "trainedAlgorithmicMedia" };
        return Some(hint(code, "claim_generator"));
    }
    None
}

pub struct SourceClassification {
    pub digital_source_type: Value,
    pub inferred_hints: Value,
}

pub fn classify_digital_source(c2pa_data: &Value) -> SourceClassification {
    classify_digital_source_with_evidence(c2pa_data, None, false)
}

pub fn classify_digital_source_with_evidence(
    c2pa_data: &Value,
    xmp_lineage: Option<&XmpLineage>,
    asset_binding_validated: bool,
) -> SourceClassification {
    if !c2pa_data.is_object() {
        return SourceClassification { digital_source_type: not_declared(), inferred_hints: json!([]) };
    }
    let actions = selected_actions(c2pa_data);
    let mut found: Option<Value> = None;

    for action in &actions {
        let name = action.get("action").and_then(|v| v.as_str()).unwrap_or("");
        if !is_origin(name) {
            continue;
        }
        if let Some(dst) = action.get("digitalSourceType") {
            if let Some(code) = source_type_code(dst) {
                found = Some(headline(&code, "signed_action"));
                break;
            }
        }
    }

    if found.is_none() {
        if let Some(Value::Array(assertions)) = c2pa_data.get("assertions") {
            for assertion in assertions {
                let label = assertion.get("label").and_then(|v| v.as_str()).unwrap_or("");
                if !is_metadata_assertion(label) {
                    continue;
                }
                let data = assertion.get("data").unwrap_or(&Value::Null);
                if let Some(code) = declared_source_code(data) {
                    found = Some(headline(&code, "signed_metadata"));
                    break;
                }
            }
        }
    }

    if found.is_none() {
        if let Some(Value::Array(ingredients)) = c2pa_data.get("ingredients") {
            for ingredient in ingredients {
                if !is_parent_relationship(ingredient) {
                    continue;
                }
                if let Some(dst) = ingredient.get("digitalSourceType") {
                    if let Some(code) = source_type_code(dst) {
                        found = Some(headline(&code, "ingredient"));
                        break;
                    }
                }
            }
        }
    }

    if found.is_none() {
        if let Some(Value::Array(ingredients)) = c2pa_data.get("ingredients") {
            for ingredient in ingredients {
                if !is_parent_relationship(ingredient) || !is_camera_raw_container(ingredient, xmp_lineage, asset_binding_validated) {
                    continue;
                }
                // digitalCapture is the IPTC capture type for camera-origin
                // content; the (RAW) suffix on the label keeps the evidence
                // grade visible. basis "ingredient" discloses that this is
                // signed ingredient-chain evidence, not a declared source type.
                found = Some(json!({"code": "digitalCapture", "label": "Digital Camera (RAW)", "basis": "ingredient"}));
                break;
            }
        }
    }

    let digital_source_type = found.unwrap_or_else(not_declared);
    let code = digital_source_type.get("code").and_then(|v| v.as_str()).unwrap_or("");
    let found = signed_edit_hint(&actions).or_else(|| heuristic_hint(c2pa_data, &actions));
    let inferred_hints = match found {
        Some(h) if h.get("code").and_then(|v| v.as_str()) != Some(code) => json!([h]),
        _ => json!([]),
    };
    SourceClassification { digital_source_type, inferred_hints }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn classify(v: Value) -> SourceClassification {
        classify_digital_source(&v)
    }

    #[test]
    fn repaired_action_is_not_generative() {
        let c = classify(json!({
            "assertions": [{"label": "c2pa.actions.v2", "data": {"actions": [
                {"action": "c2pa.repaired", "parameters": {"name": "heal"}}
            ]}}],
            "actions": [{"action": "c2pa.repaired"}],
            "ingredients": [],
            "basic_info": {"claim_generator": "camera"}
        }));
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.digital_source_type["label"], "Not declared");
        assert_eq!(c.inferred_hints, json!([]));
    }

    #[test]
    fn details_parameter_is_not_generative() {
        let c = classify(json!({
            "assertions": [{"label": "c2pa.actions.v2", "data": {"actions": [
                {"action": "c2pa.color_adjustments", "parameters": {"details": "shadows"}}
            ]}}],
            "ingredients": []
        }));
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.inferred_hints, json!([]));
    }

    #[test]
    fn claim_generator_does_not_override_signed_capture() {
        let c = classify(json!({
            "basic_info": {"claim_generator": "Adobe Firefly 2.0"},
            "assertions": [{"label": "c2pa.actions.v2", "data": {"actions": [
                {"action": "c2pa.created", "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture"}
            ]}}],
            "ingredients": []
        }));
        assert_eq!(c.digital_source_type["code"], "digitalCapture");
        assert_eq!(c.digital_source_type["basis"], "signed_action");
    }

    #[test]
    fn png_ingredient_is_not_a_camera() {
        let c = classify(json!({
            "assertions": [],
            "ingredients": [{"format": "image/png", "title": "layer.png"}],
            "actions": [{"action": "c2pa.opened"}]
        }));
        assert_eq!(c.digital_source_type["code"], Value::Null);
        assert_eq!(c.digital_source_type["label"], "Not declared");
    }

    #[test]
    fn dng_parent_ingredient_alone_is_not_camera_raw() {
        let c = classify(json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "a.dng"}]
        }));
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.digital_source_type["code"], Value::Null);
        assert_eq!(c.digital_source_type["label"], "Not declared");
    }

    #[test]
    fn dng_component_ingredient_is_not_a_camera_verdict() {
        let c = classify(json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "a.dng", "relationship": "componentOf"}]
        }));
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.digital_source_type["label"], "Not declared");
    }

    #[test]
    fn dng_explicit_parent_of_alone_is_not_camera_raw() {
        let c = classify(json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "a.dng", "relationship": "parentOf"}]
        }));
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.digital_source_type["label"], "Not declared");
    }

    #[test]
    fn bare_raf_parent_ingredient_is_camera_raw() {
        let c = classify(json!({
            "assertions": [],
            "ingredients": [{"format": "raf", "relationship": "parentOf"}]
        }));
        assert_eq!(c.digital_source_type["basis"], "ingredient");
        assert_eq!(c.digital_source_type["label"], "Digital Camera (RAW)");
    }

    #[test]
    fn raf_filename_parent_ingredient_is_camera_raw() {
        let c = classify(json!({
            "assertions": [],
            "ingredients": [{"format": "application/octet-stream", "title": "DSCF0001.RAF", "relationship": "parentOf"}]
        }));
        assert_eq!(c.digital_source_type["basis"], "ingredient");
        assert_eq!(c.digital_source_type["label"], "Digital Camera (RAW)");
    }

    #[test]
    fn generic_raw_extension_alone_is_not_camera_raw() {
        let c = classify(json!({
            "assertions": [],
            "ingredients": [{"format": "application/octet-stream", "title": "frame.raw", "relationship": "parentOf"}]
        }));
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.digital_source_type["label"], "Not declared");
    }

    #[test]
    fn dng_parent_with_camera_native_raw_conversion_lineage_is_camera_raw() {
        let input = json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "a.dng", "relationship": "parentOf"}]
        });
        let lineage = XmpLineage {
            preserved_file_name: Some("DSCF0001.RAF".into()),
            raw_file_name: None,
            history: vec![crate::xmp_lineage::XmpHistoryEvent {
                action: Some("converted".into()),
                parameters: Some("from image/x-fuji-raw to image/dng".into()),
            }],
        };
        let c = classify_digital_source_with_evidence(&input, Some(&lineage), true);
        assert_eq!(c.digital_source_type["basis"], "ingredient");
        assert_eq!(c.digital_source_type["label"], "Digital Camera (RAW)");
    }

    #[test]
    fn dng_parent_lineage_is_ignored_when_asset_binding_is_not_validated() {
        let input = json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "a.dng", "relationship": "parentOf"}]
        });
        let lineage = XmpLineage {
            preserved_file_name: Some("DSCF0001.RAF".into()),
            raw_file_name: None,
            history: vec![crate::xmp_lineage::XmpHistoryEvent {
                action: Some("converted".into()),
                parameters: Some("from image/x-fuji-raw to image/dng".into()),
            }],
        };
        let c = classify_digital_source_with_evidence(&input, Some(&lineage), false);
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.digital_source_type["label"], "Not declared");
    }

    #[test]
    fn dng_parent_with_jpeg_conversion_lineage_is_not_camera_raw() {
        let input = json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "a.dng", "relationship": "parentOf"}]
        });
        let lineage = XmpLineage {
            preserved_file_name: None,
            raw_file_name: None,
            history: vec![crate::xmp_lineage::XmpHistoryEvent {
                action: Some("converted".into()),
                parameters: Some("from image/jpeg to image/dng".into()),
            }],
        };
        let c = classify_digital_source_with_evidence(&input, Some(&lineage), true);
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.digital_source_type["label"], "Not declared");
    }

    #[test]
    fn dng_preserved_raw_filename_without_conversion_history_is_camera_raw() {
        let input = json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "a.dng", "relationship": "parentOf"}]
        });
        let lineage = XmpLineage {
            preserved_file_name: Some("DSCF0001.RAF".into()),
            raw_file_name: None,
            history: vec![],
        };
        let c = classify_digital_source_with_evidence(&input, Some(&lineage), true);
        assert_eq!(c.digital_source_type["basis"], "ingredient");
        assert_eq!(c.digital_source_type["label"], "Digital Camera (RAW)");
    }

    #[test]
    fn jpeg_to_dng_history_vetoes_preserved_raw_filename() {
        let input = json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "a.dng", "relationship": "parentOf"}]
        });
        let lineage = XmpLineage {
            preserved_file_name: Some("DSCF0001.RAF".into()),
            raw_file_name: None,
            history: vec![crate::xmp_lineage::XmpHistoryEvent {
                action: Some("converted".into()),
                parameters: Some("from image/jpeg to image/dng".into()),
            }],
        };
        let c = classify_digital_source_with_evidence(&input, Some(&lineage), true);
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.digital_source_type["label"], "Not declared");
    }

    #[test]
    fn jpeg_to_dng_history_dominates_conflicting_raw_lineage() {
        let input = json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "a.dng", "relationship": "parentOf"}]
        });
        let lineage = XmpLineage {
            preserved_file_name: Some("DSCF0001.RAF".into()),
            raw_file_name: None,
            history: vec![
                crate::xmp_lineage::XmpHistoryEvent {
                    action: Some("converted".into()),
                    parameters: Some("from image/x-fuji-raw to image/dng".into()),
                },
                crate::xmp_lineage::XmpHistoryEvent {
                    action: Some("converted".into()),
                    parameters: Some("from image/jpeg to image/dng".into()),
                },
            ],
        };
        let c = classify_digital_source_with_evidence(&input, Some(&lineage), true);
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.digital_source_type["label"], "Not declared");
    }

    #[test]
    fn bare_jpeg_to_dng_history_vetoes_preserved_raw_filename() {
        let input = json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "a.dng", "relationship": "parentOf"}]
        });
        let lineage = XmpLineage {
            preserved_file_name: Some("DSCF0001.RAF".into()),
            raw_file_name: None,
            history: vec![crate::xmp_lineage::XmpHistoryEvent {
                action: Some("converted".into()),
                parameters: Some("from JPEG to DNG".into()),
            }],
        };
        let c = classify_digital_source_with_evidence(&input, Some(&lineage), true);
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.digital_source_type["label"], "Not declared");
    }

    #[test]
    fn dng_format_dominates_raw_filename_without_validated_lineage() {
        let input = json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "original.RAF", "relationship": "parentOf"}]
        });
        let c = classify_digital_source_with_evidence(&input, None, false);
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.digital_source_type["label"], "Not declared");
    }

    #[test]
    fn raw_titled_dng_still_qualifies_through_validated_raw_lineage() {
        let input = json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "original.RAF", "relationship": "parentOf"}]
        });
        let lineage = XmpLineage {
            preserved_file_name: None,
            raw_file_name: None,
            history: vec![crate::xmp_lineage::XmpHistoryEvent {
                action: Some("converted".into()),
                parameters: Some("from image/x-fuji-raw to image/dng".into()),
            }],
        };
        let c = classify_digital_source_with_evidence(&input, Some(&lineage), true);
        assert_eq!(c.digital_source_type["basis"], "ingredient");
        assert_eq!(c.digital_source_type["label"], "Digital Camera (RAW)");
    }

    #[test]
    fn jpeg_parent_ingredient_stays_undeclared() {
        let c = classify(json!({
            "assertions": [],
            "ingredients": [{"format": "image/jpeg", "title": "scan.jpg", "relationship": "parentOf"}]
        }));
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.digital_source_type["label"], "Not declared");
    }

    #[test]
    fn declared_ingredient_source_type() {
        let c = classify(json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture"}]
        }));
        assert_eq!(c.digital_source_type["basis"], "ingredient");
        assert_eq!(c.digital_source_type["code"], "digitalCapture");
        assert_eq!(c.digital_source_type["label"], "Digital Camera");
    }

    #[test]
    fn generative_fill_is_a_partial_hint() {
        let c = classify(json!({
            "basic_info": {"claim_generator": "Adobe Firefly"},
            "assertions": [{"label": "c2pa.actions.v2", "data": {"actions": [
                {"action": "c2pa.edited", "parameters": {"description": "generative fill"}, "softwareAgent": "Firefly"}
            ]}}]
        }));
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.inferred_hints[0]["code"], "compositeWithTrainedAlgorithmicMedia");
    }

    #[test]
    fn signed_ai_edit_action_is_a_signed_partial_hint() {
        let c = classify(json!({
            "assertions": [{"label": "c2pa.actions.v2", "data": {"actions": [
                {
                    "action": "c2pa.drawing",
                    "softwareAgent": {"name": "Adobe Remove Object", "version": "1"},
                    "parameters": {"com.adobe.acr": "Healing", "com.adobe.acr.value": "Healing changed, Uses GenAI"},
                    "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia"
                }
            ]}}]
        }));
        assert_eq!(c.digital_source_type["basis"], "none");
        assert_eq!(c.inferred_hints[0]["code"], "compositeWithTrainedAlgorithmicMedia");
        assert_eq!(c.inferred_hints[0]["basis"], "signed_action");
        assert_eq!(c.inferred_hints[0]["reason"], "edit_action");
    }

    #[test]
    fn trained_generation_on_an_edit_normalizes_to_a_partial_hint() {
        let c = classify(json!({
            "assertions": [{"label": "c2pa.actions.v2", "data": {"actions": [
                {
                    "action": "c2pa.edited",
                    "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"
                }
            ]}}]
        }));
        assert_eq!(c.inferred_hints[0]["code"], "compositeWithTrainedAlgorithmicMedia");
        assert_eq!(c.inferred_hints[0]["basis"], "signed_action");
    }

    #[test]
    fn signed_ai_enhancement_stays_an_enhancement_hint() {
        let c = classify(json!({
            "assertions": [{"label": "c2pa.actions.v2", "data": {"actions": [
                {
                    "action": "c2pa.edited",
                    "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/algorithmicallyEnhanced"
                }
            ]}}]
        }));
        assert_eq!(c.inferred_hints[0]["code"], "algorithmicallyEnhanced");
        assert_eq!(c.inferred_hints[0]["basis"], "signed_action");
    }

    #[test]
    fn non_ai_edit_source_types_produce_no_inferred_hint() {
        let c = classify(json!({
            "assertions": [{"label": "c2pa.actions.v2", "data": {"actions": [
                {
                    "action": "c2pa.edited",
                    "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture"
                }
            ]}}]
        }));
        assert_eq!(c.inferred_hints, json!([]));
    }
}
