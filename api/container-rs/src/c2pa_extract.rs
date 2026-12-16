// Port of packages/core/src/c2pa.js — manifest extraction, validation,
// thumbnails, provenance formatting, and trust-profile reads.

use c2pa::{Context, Reader};
use serde_json::{json, Map, Value};
use std::io::Cursor;

use crate::dst::classify_digital_source;
use crate::format::{format_claim_generator, format_datetime_full};
use crate::social::extract_social_links;
use crate::trust::{build_settings_json, has_blocked_remote_url, signer_trust_label, trust_lists_meta, Anchors};

pub struct EngineRead {
    pub store: Value,
    pub reader: Reader,
}

pub enum ReadOutcome {
    NoManifest,
    Store(EngineRead),
}

/// engine.read equivalent: returns None for no-manifest, or the store + live
/// reader (kept for resource extraction).
pub async fn engine_read(bytes: &[u8], mime: &str, settings_json: &str) -> Result<Option<EngineRead>, String> {
    let context = Context::new()
        .with_settings(settings_json)
        .map_err(|e| format!("settings rejected: {e}"))?;
    let buf = bytes.to_vec();
    let cursor = Cursor::new(buf);
    let result = Reader::from_context(context)
        .with_stream_async(mime, cursor)
        .await;
    match result {
        Ok(reader) => {
            // json() silently degrades to "{}" when conversion fails, which is
            // indistinguishable from an unsigned asset — json_checked surfaces it.
            let store_json = reader.json_checked().map_err(|e| format!("store json conversion: {e}"))?;
            let store: Value = serde_json::from_str(&store_json).map_err(|e| format!("store json parse: {e}"))?;
            let count = store.get("manifests").and_then(|m| m.as_object()).map(|o| o.len()).unwrap_or(0);
            if count == 0 {
                return Ok(None);
            }
            Ok(Some(EngineRead { store, reader }))
        }
        Err(c2pa::Error::JumbfNotFound) => Ok(None),
        Err(e) => Err(format!("reader rejected asset: {e}")),
    }
}

fn validation_state_of(store: &Value) -> Option<String> {
    store.get("validation_state").and_then(|v| v.as_str()).map(|s| s.to_string())
}

pub struct TrustResult {
    pub handle: Option<EngineRead>,
    pub state: Option<String>,
    pub basis: Option<String>,
}

/// readWithTrustProfiles — first read on the C2PA list; conditional ITL
/// fallback for Valid-but-untrusted manifests.
pub async fn read_with_trust_profiles(
    bytes: &[u8],
    mime: &str,
    anchors: &Anchors,
    profile: &str,
) -> Result<TrustResult, String> {
    let remote_fetch = !has_blocked_remote_url(bytes);
    let first_settings = build_settings_json(anchors, "c2pa", remote_fetch);
    let first = engine_read(bytes, mime, &first_settings).await?;
    let first = match first {
        None => return Ok(TrustResult { handle: None, state: None, basis: None }),
        Some(f) => f,
    };
    let state1 = validation_state_of(&first.store);

    if state1.as_deref() == Some("Trusted") {
        return Ok(TrustResult {
            handle: Some(first),
            state: state1,
            basis: Some("c2pa_trust_list".into()),
        });
    }
    if state1.as_deref() == Some("Valid") && profile == "c2pa" {
        return Ok(TrustResult {
            handle: Some(first),
            state: state1,
            basis: Some("none".into()),
        });
    }
    if state1.as_deref() == Some("Valid") {
        let second_settings = build_settings_json(anchors, "c2pa_and_itl", remote_fetch);
        let second = engine_read(bytes, mime, &second_settings).await?;
        let state2 = second.as_ref().and_then(|s| validation_state_of(&s.store));
        if state2.as_deref() == Some("Trusted") {
            return Ok(TrustResult {
                handle: second,
                state: state2,
                basis: Some("interim_trust_list".into()),
            });
        }
        return Ok(TrustResult {
            handle: Some(first),
            state: state1,
            basis: Some("none".into()),
        });
    }
    Ok(TrustResult {
        handle: Some(first),
        state: state1,
        basis: None,
    })
}

// ------------------------------------------------------- manifest transform

fn active_manifest(store: &Value) -> Option<Value> {
    let label = store.get("active_manifest").and_then(|v| v.as_str())?;
    store.get("manifests")?.as_object()?.get(label).cloned()
}

pub fn extract_validation(store: &Value) -> Value {
    let vr = store
        .get("validation_results")
        .and_then(|v| v.get("activeManifest"))
        .cloned()
        .unwrap_or(json!({}));
    let clean = |list: Option<&Value>| -> Vec<Value> {
        let mut out = Vec::new();
        if let Some(Value::Array(items)) = list {
            for entry in items {
                let mut o = Map::new();
                o.insert("code".into(), entry.get("code").cloned().unwrap_or(Value::Null));
                o.insert("explanation".into(), entry.get("explanation").cloned().unwrap_or(Value::Null));
                if let Some(url) = entry.get("url") {
                    if !url.is_null() {
                        o.insert("url".into(), url.clone());
                    }
                }
                out.push(Value::Object(o));
            }
        }
        out
    };
    let mut success = clean(vr.get("success"));
    let mut informational = clean(vr.get("informational"));
    let mut failure = clean(vr.get("failure"));

    let key_of = |e: &Value| -> String {
        format!(
            "{}{}",
            e.get("code").and_then(|c| c.as_str()).unwrap_or(""),
            e.get("url").and_then(|c| c.as_str()).unwrap_or("")
        )
    };
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for e in success.iter().chain(informational.iter()).chain(failure.iter()) {
        seen.insert(key_of(e));
    }
    if let Some(Value::Array(statuses)) = store.get("validation_status") {
        for st in statuses {
            if st.get("code").is_none() || st.get("code").map(|c| c.is_null()).unwrap_or(true) {
                continue;
            }
            let mut o = Map::new();
            o.insert("code".into(), st.get("code").cloned().unwrap_or(Value::Null));
            o.insert("explanation".into(), st.get("explanation").cloned().unwrap_or(Value::Null));
            if let Some(url) = st.get("url") {
                if !url.is_null() {
                    o.insert("url".into(), url.clone());
                }
            }
            let v = Value::Object(o);
            let key = key_of(&v);
            if seen.insert(key) {
                failure.push(v);
            }
        }
    }
    let mut results = Map::new();
    results.insert("success".into(), Value::Array(std::mem::take(&mut success)));
    results.insert("informational".into(), Value::Array(std::mem::take(&mut informational)));
    results.insert("failure".into(), Value::Array(failure));
    json!({
        "state": store.get("validation_state").cloned().unwrap_or(Value::Null),
        "results": Value::Object(results),
        "ingredient_deltas": ingredient_deltas(store),
    })
}

fn normalize_claim_generator_info(raw: Option<&Value>) -> Value {
    let Some(Value::Array(items)) = raw else {
        return json!([]);
    };
    let mut out = Vec::new();
    for item in items {
        let Some(name) = item.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let version = match item.get("version").and_then(|v| v.as_str()) {
            Some(v) => json!(v),
            None => Value::Null,
        };
        let operating_system = item
            .get("operating_system")
            .or_else(|| item.get("schema.org.SoftwareApplication.operatingSystem"))
            .and_then(|v| v.as_str())
            .map(|s| json!(s))
            .unwrap_or(Value::Null);
        let spec_version = item
            .get("specVersion")
            .or_else(|| item.get("spec_version"))
            .and_then(|v| v.as_str())
            .map(|s| json!(s))
            .unwrap_or(Value::Null);
        out.push(json!({
            "name": name,
            "version": version,
            "operating_system": operating_system,
            "spec_version": spec_version,
        }));
    }
    Value::Array(out)
}

fn claim_generator_display(info: &Value) -> Option<String> {
    let items = info.as_array()?;
    let parts: Vec<String> = items
        .iter()
        .filter_map(|entry| {
            let name = entry.get("name").and_then(|v| v.as_str())?;
            if name.is_empty() {
                return None;
            }
            match entry.get("version").and_then(|v| v.as_str()) {
                Some(version) if !version.is_empty() => Some(format!("{name} {version}")),
                _ => Some(name.to_string()),
            }
        })
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(", "))
    }
}

fn ingredient_row(ing: &Value) -> Value {
    json!({
        "title": ing.get("title").cloned().unwrap_or(Value::Null),
        "format": ing.get("format").cloned().unwrap_or(Value::Null),
        "relationship": ing.get("relationship").cloned().unwrap_or(Value::Null),
        "active_manifest": ing.get("active_manifest").cloned().filter(|v| !v.is_null()).unwrap_or(Value::Null),
    })
}

fn validation_code(value: &Value) -> Option<String> {
    if let Some(code) = value.as_str() {
        return Some(code.to_string());
    }
    value.get("code").and_then(|v| v.as_str()).map(|s| s.to_string())
}

fn validation_code_list(list: Option<&Value>) -> Vec<String> {
    let Some(Value::Array(items)) = list else {
        return Vec::new();
    };
    items.iter().filter_map(validation_code).collect()
}

fn chain_code_buckets(source: Option<&Value>, legacy_status: Option<&Value>) -> (Vec<String>, Vec<String>) {
    let mut success = Vec::new();
    let mut failure = Vec::new();
    if let Some(active) = source.filter(|v| v.is_object()) {
        success = validation_code_list(active.get("success"));
        failure = validation_code_list(active.get("failure"));
    } else if let Some(Value::Array(items)) = legacy_status {
        for entry in items {
            let Some(code) = validation_code(entry) else {
                continue;
            };
            if code.ends_with(".validated") || code.ends_with(".trusted") || code.ends_with(".match") {
                success.push(code);
            } else {
                failure.push(code);
            }
        }
    }
    (success, failure)
}

fn chain_verdict(success: &[String], failure: &[String]) -> (&'static str, &'static str, Vec<String>) {
    let signature = if failure.iter().any(|code| code != "signingCredential.untrusted" && !code.starts_with("cawg.")) {
        "invalid"
    } else if success.iter().any(|code| code == "claimSignature.validated") {
        "valid"
    } else {
        "unknown"
    };
    let signer_trust = if success.iter().any(|code| code == "signingCredential.trusted") {
        "trusted"
    } else if failure.iter().any(|code| code == "signingCredential.untrusted") {
        "untrusted"
    } else {
        "unknown"
    };
    (signature, signer_trust, failure.to_vec())
}

pub fn manifest_chain(store: &Value) -> Value {
    let Some(active) = store.get("active_manifest").and_then(|v| v.as_str()) else {
        return json!([]);
    };
    let empty = json!({});
    let manifests = store.get("manifests").unwrap_or(&empty);
    let mut nodes = Vec::new();
    let mut seen = std::collections::HashSet::new();
    fn walk<'a>(
        label: &str,
        depth: i64,
        via: Option<&str>,
        source_ingredient: Option<&'a Value>,
        store: &Value,
        manifests: &'a Value,
        nodes: &mut Vec<Value>,
        seen: &mut std::collections::HashSet<String>,
    ) {
        if label.is_empty() || depth > 16 || !seen.insert(label.to_string()) {
            return;
        }
        let manifest = manifests.get(label);
        let raw_ingredients: Vec<&'a Value> = manifest
            .and_then(|m| m.get("ingredients"))
            .and_then(|v| v.as_array())
            .map(|list| list.iter().collect())
            .unwrap_or_default();
        let ingredients: Vec<Value> = raw_ingredients.iter().map(|ing| ingredient_row(ing)).collect();
        let mut signer = Value::Null;
        let mut signature = "unknown";
        let mut signer_trust = "unknown";
        let mut failure_codes: Vec<String> = Vec::new();
        if let Some(manifest) = manifest {
            let sig = manifest.get("signature_info").cloned().unwrap_or(json!({}));
            signer = json!({
                "issuer": sig.get("issuer").cloned().unwrap_or(Value::Null),
                "common_name": sig.get("common_name").cloned().unwrap_or(Value::Null),
                "signed_at": sig.get("time").cloned().unwrap_or(Value::Null),
            });
            let source = if depth == 0 {
                store.get("validation_results").and_then(|v| v.get("activeManifest"))
            } else {
                source_ingredient
                    .and_then(|ing| ing.get("validation_results"))
                    .and_then(|v| v.get("activeManifest"))
            };
            let legacy = if depth == 0 {
                None
            } else {
                source_ingredient.and_then(|ing| ing.get("validation_status"))
            };
            let (success, failure) = chain_code_buckets(source, legacy);
            let verdict = chain_verdict(&success, &failure);
            signature = verdict.0;
            signer_trust = verdict.1;
            failure_codes = verdict.2;
        }
        nodes.push(json!({
            "label": label,
            "depth": depth,
            "via": via,
            "title": manifest.and_then(|m| m.get("title")).cloned().unwrap_or(Value::Null),
            "claim_generator": manifest.and_then(|m| m.get("claim_generator")).cloned().unwrap_or(Value::Null),
            "signer": signer,
            "signature": signature,
            "signer_trust": signer_trust,
            "failure_codes": failure_codes,
            "missing": manifest.is_none(),
            "ingredients": ingredients,
        }));
        let next: Vec<(String, Option<String>, &'a Value)> = raw_ingredients
            .iter()
            .filter_map(|ing| {
                let hop = ing.get("active_manifest").and_then(|v| v.as_str())?;
                if hop.is_empty() {
                    return None;
                }
                let rel = ing.get("relationship").and_then(|v| v.as_str()).map(|s| s.to_string());
                Some((hop.to_string(), rel, *ing))
            })
            .collect();
        for (hop, rel, ingredient) in next {
            walk(&hop, depth + 1, rel.as_deref(), Some(ingredient), store, manifests, nodes, seen);
        }
    }
    walk(active, 0, None, None, store, manifests, &mut nodes, &mut seen);
    Value::Array(nodes)
}

fn ingredient_deltas(store: &Value) -> Value {
    let Some(Value::Array(raw)) = store
        .get("validation_results")
        .and_then(|v| v.get("ingredientDeltas"))
    else {
        return json!([]);
    };
    let clean = |list: Option<&Value>| -> Vec<Value> {
        let Some(Value::Array(items)) = list else {
            return Vec::new();
        };
        items
            .iter()
            .map(|entry| {
                let mut o = Map::new();
                o.insert("code".into(), entry.get("code").cloned().unwrap_or(Value::Null));
                o.insert("explanation".into(), entry.get("explanation").cloned().unwrap_or(Value::Null));
                if let Some(url) = entry.get("url") {
                    if !url.is_null() {
                        o.insert("url".into(), url.clone());
                    }
                }
                Value::Object(o)
            })
            .collect()
    };
    let out: Vec<Value> = raw
        .iter()
        .map(|delta| {
            let codes = delta.get("validationDeltas").unwrap_or(&Value::Null);
            json!({
                "ingredient_assertion_uri": delta.get("ingredientAssertionURI").cloned().unwrap_or(Value::Null),
                "success": clean(codes.get("success")),
                "informational": clean(codes.get("informational")),
                "failure": clean(codes.get("failure")),
            })
        })
        .collect();
    Value::Array(out)
}

fn extract_manifest_data(store: &Value) -> Option<Value> {
    let manifest = active_manifest(store)?;

    let mut basic = Map::new();
    basic.insert("title".into(), manifest.get("title").cloned().unwrap_or(Value::Null));
    basic.insert("format".into(), manifest.get("format").cloned().unwrap_or(Value::Null));
    basic.insert("instance_id".into(), manifest.get("instance_id").cloned().unwrap_or(Value::Null));
    basic.insert("claim_generator".into(), manifest.get("claim_generator").cloned().unwrap_or(Value::Null));
    basic.insert(
        "claim_generator_info".into(),
        normalize_claim_generator_info(manifest.get("claim_generator_info")),
    );

    let mut result = Map::new();
    result.insert("basic_info".into(), Value::Object(basic));
    result.insert(
        "signature_info".into(),
        manifest.get("signature_info").cloned().unwrap_or(json!({})),
    );
    result.insert(
        "validation_state".into(),
        store.get("validation_state").cloned().unwrap_or(Value::Null),
    );

    let mut assertions_out: Vec<Value> = Vec::new();
    let mut actions_out: Vec<Value> = Vec::new();
    let mut author_info = json!({});
    let mut actions_completeness: Option<Value> = None;

    let assertions = manifest.get("assertions").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    // v2 actions assertion supersedes v1 when both exist.
    let action_idxs: Vec<usize> = assertions
        .iter()
        .enumerate()
        .filter(|(_, a)| {
            let l = a.get("label").and_then(|v| v.as_str()).unwrap_or("");
            l == "c2pa.actions.v2" || l == "c2pa.actions"
        })
        .map(|(i, _)| i)
        .collect();
    let v2_idx = action_idxs.iter().copied().find(|&i| {
        assertions[i].get("label").and_then(|v| v.as_str()) == Some("c2pa.actions.v2")
    });
    let actions_source = v2_idx.or_else(|| action_idxs.first().copied());

    for (i, assertion) in assertions.iter().enumerate() {
        let label = assertion.get("label").and_then(|v| v.as_str()).unwrap_or("Unknown");
        let mut data = assertion.get("data").cloned().unwrap_or(json!({}));
        // The JS original mutates the CreativeWork assertion data in place
        // (adding social_links) and shares that reference between
        // result.assertions and result.author_info — replicate by mutating
        // BEFORE pushing to the assertions list.
        if label == "stds.schema-org.CreativeWork" && Some(i) != actions_source {
            let links = extract_social_links(&data);
            if let Value::Object(ref mut obj) = data {
                obj.insert("social_links".into(), Value::Object(links));
            }
            author_info = data.clone();
        }
        assertions_out.push(json!({"label": label, "data": data}));

        if Some(i) == actions_source {
            if let Some(Value::Array(actions)) = data.get("actions") {
                for action in actions {
                    let mut row = json!({
                        "action": action.get("action").cloned().unwrap_or(Value::Null),
                        "when": action.get("when").cloned().unwrap_or(Value::Null),
                        "softwareAgent": action.get("softwareAgent").cloned().unwrap_or(Value::Null),
                        "parameters": action.get("parameters").cloned().unwrap_or(json!({})),
                    });
                    if let Some(dst) = action.get("digitalSourceType") {
                        if !dst.is_null() {
                            if let Value::Object(map) = &mut row {
                                map.insert("digitalSourceType".into(), dst.clone());
                            }
                        }
                    }
                    actions_out.push(row);
                }
            }
            let included = data.get("allActionsIncluded").cloned();
            actions_completeness = Some(actions_completeness_value(included.as_ref()));
        }
    }

    let mut ingredients_out: Vec<Value> = Vec::new();
    if let Some(Value::Array(ingredients)) = manifest.get("ingredients") {
        for ingredient in ingredients {
            let mut row = json!({
                "title": ingredient.get("title").cloned().unwrap_or(Value::Null),
                "format": ingredient.get("format").cloned().unwrap_or(Value::Null),
                "relationship": ingredient.get("relationship").cloned().unwrap_or(Value::Null),
                "instance_id": ingredient.get("instance_id").cloned().unwrap_or(Value::Null),
            });
            if let Some(dst) = ingredient.get("digitalSourceType") {
                if !dst.is_null() {
                    if let Value::Object(map) = &mut row {
                        map.insert("digitalSourceType".into(), dst.clone());
                    }
                }
            }
            ingredients_out.push(row);
        }
    }

    result.insert("assertions".into(), Value::Array(assertions_out));
    result.insert("ingredients".into(), Value::Array(ingredients_out));
    result.insert("actions".into(), Value::Array(actions_out));
    result.insert("author_info".into(), author_info);
    result.insert(
        "actions_completeness".into(),
        actions_completeness.clone().unwrap_or(Value::Null),
    );
    result.insert("digital_source_type".into(), Value::Null);

    let result_value = Value::Object(result);
    let class = classify_digital_source(&result_value);
    if let Value::Object(mut obj) = result_value {
        obj.insert("digital_source_type".into(), class.digital_source_type);
        obj.insert("inferred_hints".into(), class.inferred_hints);
        return Some(Value::Object(obj));
    }
    None
}

async fn extract_thumbnails(manifest: &Value, reader: &Reader) -> Map<String, Value> {
    let mut out = Map::new();
    let read_resource = |identifier: &str| -> Option<Vec<u8>> {
        let mut cursor = std::io::Cursor::new(Vec::new());
        reader
            .resource_to_stream(identifier, &mut cursor)
            .ok()
            .map(|_| cursor.into_inner())
    };
    if let Some(id) = manifest.get("thumbnail").and_then(|t| t.get("identifier")).and_then(|v| v.as_str()) {
        if let Some(bytes) = read_resource(id) {
            out.insert("claim_thumbnail".into(), json!(base64_encode(&bytes)));
        }
    }
    if let Some(Value::Array(ingredients)) = manifest.get("ingredients") {
        if let Some(first) = ingredients.first() {
            if let Some(id) = first.get("thumbnail").and_then(|t| t.get("identifier")).and_then(|v| v.as_str()) {
                if let Some(bytes) = read_resource(id) {
                    out.insert("ingredient_thumbnail".into(), json!(base64_encode(&bytes)));
                }
            }
        }
    }
    out
}

pub fn base64_encode(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

// ------------------------------------------------------------- provenance --

fn verification_label(state: Option<&str>) -> &'static str {
    match state {
        Some("Valid") | Some("Trusted") => "Signature Valid",
        Some("Invalid") => "Signature Invalid",
        _ => "Not Verified",
    }
}

fn actions_completeness_value(included: Option<&Value>) -> Value {
    match included.and_then(|v| v.as_bool()) {
        Some(true) => json!({
            "all_actions_included": true,
            "statement": "The signing software declares that all actions were recorded.",
        }),
        Some(false) => json!({
            "all_actions_included": false,
            "statement": "The signing software declares that some actions were omitted.",
        }),
        None => json!({
            "all_actions_included": null,
            "statement": "The completeness of this history is unknown.",
        }),
    }
}

fn as_people(value: &Value) -> Vec<Value> {
    match value {
        Value::Array(list) => list.clone(),
        Value::Object(_) => vec![value.clone()],
        Value::String(s) if !s.is_empty() => vec![json!({"name": s})],
        _ => Vec::new(),
    }
}

fn person_details(person: &Value, social: &Value) -> Value {
    let works_for = person.get("worksFor");
    let works_for_value = match works_for {
        Some(Value::Object(wf)) => wf.get("name").cloned().unwrap_or(Value::Null),
        Some(other) => other.clone(),
        None => Value::Null,
    };
    json!({
        "name": person.get("name").cloned().unwrap_or(json!("Unknown")),
        "identifier": person.get("identifier").cloned().unwrap_or(Value::Null),
        "url": person.get("url").cloned().unwrap_or(Value::Null),
        "sameAs": person.get("sameAs").cloned().unwrap_or(json!([])),
        "email": person.get("email").cloned().unwrap_or(Value::Null),
        "telephone": person.get("telephone").cloned().unwrap_or(Value::Null),
        "address": person.get("address").cloned().unwrap_or(Value::Null),
        "jobTitle": person.get("jobTitle").cloned().unwrap_or(Value::Null),
        "worksFor": works_for_value,
        "social_links": social.clone(),
    })
}

pub fn format_provenance(c2pa_data: &Value) -> Vec<Value> {
    let mut provenance: Vec<Value> = Vec::new();
    let basic = c2pa_data.get("basic_info").cloned().unwrap_or(json!({}));
    let generator = basic
        .get("claim_generator")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|gen| format_claim_generator(gen).to_string())
        .or_else(|| claim_generator_display(basic.get("claim_generator_info").unwrap_or(&Value::Null)));
    if let Some(generator) = generator {
        if !generator.is_empty() {
            provenance.push(json!({
                "name": "Claim Generator",
                "generator": generator,
            }));
        }
    }
    let sig = c2pa_data.get("signature_info").cloned().unwrap_or(json!({}));
    if let Some(issuer) = sig.get("issuer").and_then(|v| v.as_str()) {
        provenance.push(json!({"name": "Issued By", "issuer": issuer}));
    }
    if let Some(time) = sig.get("time").and_then(|v| v.as_str()) {
        let mut issued = Map::new();
        issued.insert("name".into(), json!("Issued On"));
        issued.insert("date".into(), json!(format_datetime_full(time, true)));
        if time.contains('T') {
            issued.insert("date_iso".into(), json!(time));
        }
        provenance.push(Value::Object(issued));

        let author_info = c2pa_data.get("author_info").cloned().unwrap_or(json!({}));
        if let Some(name) = author_info.get("name") {
            if !name.is_null() {
                provenance.push(json!({"name": "Title", "title": name}));
            }
        }
        if let Some(desc) = author_info.get("description") {
            if !desc.is_null() {
                provenance.push(json!({"name": "Description", "data": desc}));
            }
        }
        if let Some(keywords) = author_info.get("keywords") {
            let data = match keywords {
                Value::Array(list) => {
                    let parts: Vec<String> = list
                        .iter()
                        .map(|v| v.as_str().map(|s| s.to_string()).unwrap_or_else(|| v.to_string()))
                        .collect();
                    json!(parts.join(", "))
                }
                other => other.clone(),
            };
            provenance.push(json!({"name": "Keywords", "data": data}));
        }
        if let Some(authors) = author_info.get("author") {
            let social = author_info.get("social_links").cloned().unwrap_or(json!({}));
            for author in as_people(authors) {
                let details = person_details(&author, &social);
                provenance.push(json!({
                    "name": "Author",
                    "author": details.get("name").cloned().unwrap_or(json!("Unknown")),
                    "author_details": details,
                }));
            }
        }
        if let Some(holders) = author_info.get("copyrightHolder") {
            for holder in as_people(holders) {
                let name = holder.get("name").and_then(|v| v.as_str()).unwrap_or("Unknown");
                provenance.push(json!({"name": "Copyright", "copyright": name}));
            }
        }
        if let Some(Value::Object(publisher)) = author_info.get("publisher") {
            let name = publisher.get("name").and_then(|v| v.as_str()).unwrap_or("Unknown");
            provenance.push(json!({"name": "Publisher", "publisher": name}));
        }
    }

    if let Some(Value::Array(actions)) = c2pa_data.get("actions") {
        for action in actions {
            let mut item = Map::new();
            item.insert("name".into(), json!("Action"));
            item.insert("action".into(), action.get("action").cloned().unwrap_or(Value::Null));
            item.insert("software".into(), action.get("softwareAgent").cloned().unwrap_or(Value::Null));
            item.insert("parameters".into(), action.get("parameters").cloned().unwrap_or(json!({})));
            if let Some(when) = action.get("when").and_then(|v| v.as_str()) {
                item.insert("when".into(), json!(format_datetime_full(when, true)));
                if when.contains('T') {
                    item.insert("when_iso".into(), json!(when));
                }
            }
            provenance.push(Value::Object(item));
        }
    }

    if let Some(statement) = c2pa_data
        .get("actions_completeness")
        .and_then(|v| v.get("statement"))
        .and_then(|v| v.as_str())
    {
        provenance.push(json!({
            "name": "History completeness",
            "statement": statement,
            "all_actions_included": c2pa_data.get("actions_completeness").and_then(|v| v.get("all_actions_included")).cloned().unwrap_or(Value::Null),
        }));
    }

    let state = c2pa_data.get("validation_state").and_then(|v| v.as_str());
    provenance.push(json!({
        "name": "Verification",
        "verification": verification_label(state),
    }));
    provenance
}

// ------------------------------------------------------------- top level ---

pub fn empty_c2pa_result() -> Value {
    json!({
        "provenance": [],
        "c2pa_data": null,
        "author_info": null,
        "thumbnails": {},
        "digital_source_type": null,
    })
}

pub struct C2paOutcome {
    pub result: Value,
    pub validation: Option<Value>,
    pub manifest_label: Option<String>,
}

/// readC2paAsset — the full c2pa extraction for one asset.
pub async fn read_c2pa_asset(bytes: &[u8], mime: &str, anchors: &Anchors, trust_profile: &str) -> Result<C2paOutcome, String> {
    let res = read_with_trust_profiles(bytes, mime, anchors, trust_profile).await?;
    let trust_info = json!({
        "state": res.state,
        "basis": res.basis,
        "lists": trust_lists_meta(anchors),
    });

    let handle = match res.handle {
        None => {
            let mut empty = empty_c2pa_result();
            empty["trust"] = trust_info;
            return Ok(C2paOutcome { result: empty, validation: None, manifest_label: None });
        }
        Some(h) => h,
    };

    let store = handle.store.clone();
    let manifest_label = store.get("active_manifest").and_then(|v| v.as_str()).map(|s| s.to_string());
    let validation = extract_validation(&store);

    let manifest = active_manifest(&store);
    if manifest.is_none() {
        let mut empty = empty_c2pa_result();
        empty["trust"] = trust_info;
        return Ok(C2paOutcome { result: empty, validation: Some(validation), manifest_label });
    }
    let manifest = manifest.unwrap();

    let c2pa_data = match extract_manifest_data(&store) {
        None => {
            let mut empty = empty_c2pa_result();
            empty["trust"] = trust_info;
            return Ok(C2paOutcome { result: empty, validation: Some(validation), manifest_label });
        }
        Some(d) => d,
    };

    let thumbnails = extract_thumbnails(&manifest, &handle.reader).await;

    let mut provenance = format_provenance(&c2pa_data);
    // Signer Trust row just ahead of the trailing Verification entry.
    let label = signer_trust_label(res.state.as_deref(), res.basis.as_deref());
    if let Some(label) = label {
        let pos = provenance.len().saturating_sub(1);
        provenance.insert(pos, json!({"name": "Signer Trust", "trust": label}));
    }

    let author_info = c2pa_data.get("author_info").cloned().unwrap_or(json!({}));
    let dst = c2pa_data.get("digital_source_type").cloned().unwrap_or(Value::Null);
    let hints = c2pa_data.get("inferred_hints").cloned().unwrap_or(json!([]));
    let completeness = c2pa_data.get("actions_completeness").cloned().unwrap_or(Value::Null);

    let result = json!({
        "provenance": provenance,
        "c2pa_data": c2pa_data,
        "author_info": author_info,
        "thumbnails": Value::Object(thumbnails),
        "digital_source_type": dst,
        "inferred_hints": hints,
        "actions_completeness": completeness,
        "chain": manifest_chain(&store),
        "trust": trust_info,
    });
    Ok(C2paOutcome { result, validation: Some(validation), manifest_label })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn v2_claim_generator_info_fills_the_row() {
        let rows = format_provenance(&json!({
            "basic_info": {
                "claim_generator": null,
                "claim_generator_info": [{"name": "c2pa cawg test", "version": "0.58.0", "operating_system": null, "spec_version": null}]
            },
            "signature_info": {},
            "validation_state": "Valid",
            "actions": []
        }));
        let gen = rows.iter().find(|r| r.get("name").and_then(|v| v.as_str()) == Some("Claim Generator"));
        assert_eq!(gen.and_then(|r| r.get("generator")).and_then(|v| v.as_str()), Some("c2pa cawg test 0.58.0"));
    }

    #[test]
    fn chain_walks_parent_and_records_a_missing_hop() {
        let chain = manifest_chain(&json!({
            "active_manifest": "outer",
            "manifests": {
                "outer": {
                    "title": "outer.jpg",
                    "claim_generator": "outer/1",
                    "ingredients": [{"title": "gone.jpg", "relationship": "parentOf", "active_manifest": "gone"}]
                }
            }
        }));
        assert_eq!(chain[0]["label"], "outer");
        assert_eq!(chain[1]["label"], "gone");
        assert_eq!(chain[1]["missing"], true);
        assert_eq!(chain[1]["via"], "parentOf");
        assert_eq!(chain[1]["signer"], Value::Null);
        assert_eq!(chain[1]["signature"], "unknown");
        assert_eq!(chain[1]["signer_trust"], "unknown");
        assert_eq!(chain[1]["failure_codes"], json!([]));
    }

    #[test]
    fn chain_node_verdicts_cover_v2_legacy_and_key_order() {
        let chain = manifest_chain(&json!({
            "active_manifest": "outer",
            "validation_results": {
                "activeManifest": {
                    "success": [{"code": "claimSignature.validated"}, {"code": "signingCredential.trusted"}],
                    "informational": [],
                    "failure": []
                }
            },
            "manifests": {
                "outer": {
                    "title": "outer.jpg",
                    "claim_generator": "outer/1",
                    "signature_info": {"issuer": "Root CA", "common_name": "Root Signer", "time": "2024-01-02T03:04:05Z"},
                    "ingredients": [{
                        "title": "parent.jpg",
                        "relationship": "parentOf",
                        "active_manifest": "parent",
                        "validation_results": {
                            "activeManifest": {
                                "success": [{"code": "claimSignature.validated"}],
                                "informational": [],
                                "failure": [{"code": "assertion.dataHash.mismatch"}]
                            }
                        }
                    }]
                },
                "parent": {
                    "title": "parent.jpg",
                    "claim_generator": "parent/1",
                    "signature_info": {"issuer": "Parent CA", "common_name": "Parent Signer", "time": "2024-01-01T03:04:05Z"},
                    "ingredients": []
                }
            }
        }));
        let keys: Vec<&str> = chain[0].as_object().unwrap().keys().map(|k| k.as_str()).collect();
        assert_eq!(keys, vec!["label", "depth", "via", "title", "claim_generator", "signer", "signature", "signer_trust", "failure_codes", "missing", "ingredients"]);
        assert_eq!(chain[0]["signature"], "valid");
        assert_eq!(chain[0]["signer_trust"], "trusted");
        assert_eq!(chain[0]["failure_codes"], json!([]));
        assert_eq!(chain[0]["signer"]["issuer"], "Root CA");
        assert_eq!(chain[0]["signer"]["common_name"], "Root Signer");
        assert_eq!(chain[0]["signer"]["signed_at"], "2024-01-02T03:04:05Z");
        assert_eq!(chain[1]["signature"], "invalid");
        assert_eq!(chain[1]["signer_trust"], "unknown");
        assert_eq!(chain[1]["failure_codes"], json!(["assertion.dataHash.mismatch"]));
        assert_eq!(chain[1]["signer"]["common_name"], "Parent Signer");

        let legacy = manifest_chain(&json!({
            "active_manifest": "outer",
            "validation_results": {"activeManifest": {"success": [{"code": "claimSignature.validated"}], "failure": []}},
            "manifests": {
                "outer": {
                    "title": "outer.jpg",
                    "ingredients": [{
                        "title": "legacy.jpg",
                        "relationship": "parentOf",
                        "active_manifest": "legacy",
                        "validation_status": [{"code": "claimSignature.validated"}, {"code": "signingCredential.untrusted"}]
                    }]
                },
                "legacy": {"title": "legacy.jpg", "ingredients": []}
            }
        }));
        assert_eq!(legacy[1]["signature"], "valid");
        assert_eq!(legacy[1]["signer_trust"], "untrusted");
        assert_eq!(legacy[1]["failure_codes"], json!(["signingCredential.untrusted"]));
    }

    #[test]
    fn cawg_failures_do_not_invalidate_claim_signature() {
        let chain = manifest_chain(&json!({
            "active_manifest": "cawg",
            "validation_results": {
                "activeManifest": {
                    "success": [{"code": "claimSignature.validated"}],
                    "failure": [{"code": "signingCredential.untrusted"}, {"code": "cawg.x509.credential.untrusted"}]
                }
            },
            "manifests": {
                "cawg": {"title": "cawg.jpg", "ingredients": []}
            }
        }));
        assert_eq!(chain[0]["signature"], "valid");
        assert_eq!(chain[0]["signer_trust"], "untrusted");
        assert_eq!(chain[0]["failure_codes"], json!(["signingCredential.untrusted", "cawg.x509.credential.untrusted"]));
    }
}
