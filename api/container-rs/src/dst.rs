// Port of packages/core/src/dst.js — keep the two classifiers in lockstep.
// Headline classification is signed evidence only. Heuristics never override it.

use serde_json::{json, Value};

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

// Camera-raw detection is deliberately narrow: the format or filename marks
// a raw container (DNG/RAW), nothing else. JPEG/PNG/TIFF say nothing about
// capture and stay banned from the headline. A raw ingredient asserts camera
// lineage only in a parentOf relationship — the asset is then a rendition of
// that parent. componentOf/inputTo ingredients are one input among several
// and can never vouch for the whole asset. Pre-v2 ingredients carry no
// relationship field; absent reads as parentOf, the legacy default.
fn is_camera_raw_container(ingredient: &Value) -> bool {
    let fmt = ingredient.get("format").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
    let title = ingredient.get("title").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
    let raw_mime = fmt.starts_with("image/") && (fmt.contains("dng") || fmt.contains("raw"));
    raw_mime || title.ends_with(".dng") || title.ends_with(".raw")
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
                if !is_parent_relationship(ingredient) || !is_camera_raw_container(ingredient) {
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
    fn dng_parent_ingredient_is_camera_raw() {
        let c = classify(json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "a.dng"}]
        }));
        assert_eq!(c.digital_source_type["basis"], "ingredient");
        assert_eq!(c.digital_source_type["code"], "digitalCapture");
        assert_eq!(c.digital_source_type["label"], "Digital Camera (RAW)");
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
    fn dng_explicit_parent_of_is_camera_raw() {
        let c = classify(json!({
            "assertions": [],
            "ingredients": [{"format": "image/x-adobe-dng", "title": "a.dng", "relationship": "parentOf"}]
        }));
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
