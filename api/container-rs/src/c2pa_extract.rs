// Port of packages/core/src/c2pa.js — manifest extraction, validation,
// thumbnails, provenance formatting, and trust-profile reads.

use c2pa::{Context, Reader};
use serde_json::{json, Map, Value};
use std::io::Cursor;

use crate::conformance::{conforming_product, extract_bounded_times, extract_revocation};
use crate::soft_bindings::extract_soft_bindings;
use crate::dst::classify_digital_source_with_evidence;
use crate::xmp_lineage::{extract_xmp_lineage, XmpLineage};
use crate::format::{format_claim_generator, format_datetime_full};
use crate::social::extract_social_links;
use crate::trust::{build_settings_json, has_blocked_remote_url, itl_freeze_warnings, signer_trust_label, trust_lists_meta, trust_presentation, Anchors};

pub struct EngineRead {
    pub store: Value,
    pub reader: Reader,
}

pub enum ReadOutcome {
    NoManifest,
    Store(EngineRead),
}

/// Where the manifest store comes from: embedded in the asset bytes (the
/// normal read) or supplied externally as recovered sidecar bytes (Phase 6
/// stripped-manifest recovery — the asset in hand no longer embeds it).
#[derive(Clone, Copy)]
pub enum ManifestSource<'a> {
    Embedded,
    Sidecar(&'a [u8]),
}

/// engine.read equivalent: returns None for no-manifest, or the store + live
/// reader (kept for resource extraction).
pub async fn engine_read_from(
    bytes: &[u8],
    mime: &str,
    settings_json: &str,
    source: ManifestSource<'_>,
) -> Result<Option<EngineRead>, String> {
    let context = Context::new()
        .with_settings(settings_json)
        .map_err(|e| format!("settings rejected: {e}"))?;
    let buf = bytes.to_vec();
    let cursor = Cursor::new(buf);
    let result = match source {
        ManifestSource::Embedded => {
            Reader::from_context(context)
                .with_stream_async(mime, cursor)
                .await
        }
        ManifestSource::Sidecar(store_bytes) => {
            Reader::from_context(context)
                .with_manifest_data_and_stream_async(store_bytes, mime, cursor)
                .await
        }
    };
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
pub async fn read_with_trust_profiles_from(
    bytes: &[u8],
    mime: &str,
    anchors: &Anchors,
    profile: &str,
    source: ManifestSource<'_>,
) -> Result<TrustResult, String> {
    // The source is consumed by the FIRST read; the ITL fallback re-reads
    // from the same origin. Sidecar bytes are Copy references, so threading
    // them through both reads is free.
    let remote_fetch = !has_blocked_remote_url(bytes);
    let first_settings = build_settings_json(anchors, "c2pa", remote_fetch);
    let first = engine_read_from(bytes, mime, &first_settings, source).await?;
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
        let second = engine_read_from(bytes, mime, &second_settings, source).await?;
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
    // Failure dominates trust, mirroring packages/core/src/c2pa.js: recorded
    // trusted plus current untrusted must resolve to untrusted.
    let signer_trust = if failure.iter().any(|code| code == "signingCredential.untrusted") {
        "untrusted"
    } else if success.iter().any(|code| code == "signingCredential.trusted") {
        "trusted"
    } else {
        "unknown"
    };
    (signature, signer_trust, failure.to_vec())
}


// ---------------------------------------------------------------------------
// Chain-hop reconciliation with current validation (ingredientDeltas), in
// lockstep with packages/core/src/c2pa.js. The store-level ingredientDeltas
// carry the CURRENT validation statuses attributed to each ingredient; a
// hop's recorded validation_results are only the sign-time snapshot.
// ---------------------------------------------------------------------------

// Parse self#jumbf=/c2pa/<manifest-label>/c2pa.assertions/<assertion-label>.
fn parse_assertion_uri(uri: &str) -> Option<(String, String)> {
    let marker = "/c2pa.assertions/";
    let at = uri.rfind(marker)?;
    let assertion_label = uri[at + marker.len()..].trim_end_matches('/').to_string();
    if assertion_label.is_empty() || assertion_label.contains('/') {
        return None;
    }
    let before = &uri[..at];
    let seg_start = before.rfind("/c2pa/")?;
    let manifest_label = before[seg_start + 6..].to_string();
    if manifest_label.is_empty() || manifest_label.contains('/') {
        return None;
    }
    Some((manifest_label, assertion_label))
}

// Every reference to a manifest through any ingredient in the store:
// child label -> [(parent label, ingredient assertion label)]. The assertion
// labels come from the projected ingredients, which preserve the exact label
// of the ingredient assertion they were read from. Scanning the whole store
// once makes the chain rows independent of traversal order: a manifest
// reached through several references reports the current failures of every
// incoming reference, not just the one the walk happened to follow first.
fn incoming_references(store: &Value) -> std::collections::HashMap<String, Vec<(String, Option<String>)>> {
    let mut edges: std::collections::HashMap<String, Vec<(String, Option<String>)>> = std::collections::HashMap::new();
    let Some(manifests) = store.get("manifests").and_then(|m| m.as_object()) else { return edges };
    for (manifest_label, manifest) in manifests {
        let Some(ingredients) = manifest.get("ingredients").and_then(|i| i.as_array()) else { continue };
        for ingredient in ingredients {
            let Some(hop) = ingredient.get("active_manifest").and_then(|v| v.as_str()) else { continue };
            if hop.is_empty() {
                continue;
            }
            let assertion_label = ingredient.get("label").and_then(|v| v.as_str()).map(|s| s.to_string());
            edges.entry(hop.to_string()).or_default().push((manifest_label.clone(), assertion_label));
        }
    }
    edges
}

// Current validation failures concerning a hop. Two independent conservative
// correlations mirroring the JS: assertion-identity match on the parent
// manifest label plus the exact ingredient assertion label of any reference
// to the hop, and a url scan for failures targeting the hop's own manifest
// namespace. Matching by array position instead of identity would misassign
// failures whenever the projection skips an absent ingredient assertion and
// compresses the array.
fn current_hop_failures(
    store: &Value,
    hop_label: &str,
    references: &[(String, Option<String>)],
) -> Vec<String> {
    let Some(Value::Array(deltas)) = store
        .get("validation_results")
        .and_then(|v| v.get("ingredientDeltas"))
    else {
        return Vec::new();
    };
    let hop_segment = if hop_label.is_empty() {
        None
    } else {
        Some(format!("/c2pa/{hop_label}/"))
    };
    let mut codes: Vec<String> = Vec::new();
    for delta in deltas {
        let failure = delta
            .get("validationDeltas")
            .and_then(|v| v.get("failure"))
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut entry_matches = false;
        let mut ambiguous_match = false;
        if let Some((manifest_label, assertion_label)) = delta
            .get("ingredientAssertionURI")
            .and_then(|v| v.as_str())
            .and_then(parse_assertion_uri)
        {
            entry_matches = references.iter().any(|(parent_label, ingredient_label)| {
                manifest_label == *parent_label && ingredient_label.as_deref() == Some(assertion_label.as_str())
            });
            if !entry_matches {
                // Fail closed on attribution ambiguity, in lockstep with the
                // JS lane: when no reference in the parent carries the
                // entry's assertion label, the exact edge is invisible to
                // the projection, and a reference whose own label is omitted
                // can never be exonerated. The failures poison every hop
                // reached from that parent through an unlabeled reference —
                // ambiguity never resolves in favor of validity.
                let parent_claims_entry_label = store
                    .get("manifests")
                    .and_then(|m| m.get(&manifest_label))
                    .and_then(|m| m.get("ingredients"))
                    .and_then(|i| i.as_array())
                    .is_some_and(|ings| {
                        ings.iter().any(|ing| {
                            ing.get("label").and_then(|v| v.as_str()) == Some(assertion_label.as_str())
                        })
                    });
                if !parent_claims_entry_label {
                    ambiguous_match = references.iter().any(|(parent_label, ingredient_label)| {
                        manifest_label == *parent_label && ingredient_label.is_none()
                    });
                }
            }
        }
        for status in &failure {
            let Some(code) = validation_code(status) else {
                continue;
            };
            let matches = entry_matches
                || ambiguous_match
                || hop_segment.as_ref().is_some_and(|seg| {
                    status
                        .get("url")
                        .and_then(|v| v.as_str())
                        .is_some_and(|url| url.contains(seg.as_str()))
                });
            if matches && !codes.contains(&code) {
                codes.push(code);
            }
        }
    }
    codes
}

pub fn manifest_chain(store: &Value) -> Value {
    let Some(active) = store.get("active_manifest").and_then(|v| v.as_str()) else {
        return json!([]);
    };
    let empty = json!({});
    let manifests = store.get("manifests").unwrap_or(&empty);
    let mut nodes = Vec::new();
    let mut seen = std::collections::HashSet::new();
    // Row deduplication is separate from expansion depth, mirroring
    // packages/core/src/c2pa.js: a node first reached at the depth cap must
    // still expand when later reached more shallowly.
    let mut expanded_at: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    let references = incoming_references(store);
    fn walk<'a>(
        label: &str,
        depth: i64,
        via: Option<&str>,
        source_ingredient: Option<&'a Value>,
        store: &Value,
        manifests: &'a Value,
        nodes: &mut Vec<Value>,
        seen: &mut std::collections::HashSet<String>,
        expanded_at: &mut std::collections::HashMap<String, i64>,
        references: &std::collections::HashMap<String, Vec<(String, Option<String>)>>,
    ) {
        if label.is_empty() || depth > 16 {
            return;
        }
        let first_visit = seen.insert(label.to_string());
        if !first_visit {
            match expanded_at.get(label) {
                Some(&prev) if prev <= depth => return,
                _ => {}
            }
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
            let (success, mut failure) = chain_code_buckets(source, legacy);
            // Reconcile the recorded snapshot with current validation: any
            // current failure for this hop prevents a valid or trusted
            // outcome. Lockstep with packages/core/src/c2pa.js.
            if depth > 0 {
                let empty = Vec::new();
                let refs = references.get(label).unwrap_or(&empty);
                for code in current_hop_failures(store, label, refs) {
                    if !failure.contains(&code) {
                        failure.push(code);
                    }
                }
            }
            let verdict = chain_verdict(&success, &failure);
            signature = verdict.0;
            signer_trust = verdict.1;
            failure_codes = verdict.2;
        }
        if first_visit {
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
        }
        expanded_at.insert(label.to_string(), depth);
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
            walk(&hop, depth + 1, rel.as_deref(), Some(ingredient), store, manifests, nodes, seen, expanded_at, references);
        }
    }
    walk(active, 0, None, None, store, manifests, &mut nodes, &mut seen, &mut expanded_at, &references);
    Value::Array(nodes)
}

// ------------------------------------------------------- AI + resources ---

fn base_assertion_label(label: &str) -> String {
    if let Some((base, suffix)) = label.rsplit_once("__") {
        if !suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit()) {
            return base.to_string();
        }
    }
    label.to_string()
}

pub(crate) fn display_assertion_label(assertion: &Value) -> String {
    let label = assertion.get("label").and_then(|v| v.as_str()).unwrap_or("");
    if base_assertion_label(label) != label {
        return label.to_string();
    }
    // Only a positive instance contributes a suffix: the first occurrence
    // of a label is the bare label itself, and a non-positive instance is
    // not a spec instance suffix.
    match assertion.get("instance").and_then(|v| v.as_i64()) {
        Some(instance) if instance > 0 => format!("{label}__{instance}"),
        _ => label.to_string(),
    }
}

fn assertion_label_from_url(url: Option<&str>) -> Option<String> {
    let url = url?;
    let clean = url;
    let marker = "c2pa.assertions/";
    let label = clean
        .rfind(marker)
        .map(|at| &clean[at + marker.len()..])
        .unwrap_or(clean)
        .trim_end_matches('/');
    if label.is_empty() { None } else { Some(label.to_string()) }
}

fn related_assertion_refs(owner: &Value, nested_parameters: bool) -> Vec<String> {
    let source = if nested_parameters {
        owner.get("parameters").unwrap_or(&Value::Null)
    } else {
        owner
    };
    source
        .get("relatedAssertions")
        .and_then(|v| v.as_array())
        .map(|refs| {
            refs.iter()
                .filter_map(|r| assertion_label_from_url(r.get("url").and_then(|v| v.as_str())))
                .collect()
        })
        .unwrap_or_default()
}

fn simple_source_type_code(value: Option<&Value>) -> Option<String> {
    let raw = value?.as_str()?.trim().to_string();
    if raw.is_empty() {
        return None;
    }
    raw.split('/')
        .last()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

fn ai_source_type(value: Option<&Value>) -> bool {
    matches!(
        simple_source_type_code(value).as_deref(),
        Some("trainedAlgorithmicMedia") | Some("compositeWithTrainedAlgorithmicMedia") | Some("compositeSynthetic")
    )
}

fn has_ai_related_assertion(owner: &Value, nested_parameters: bool) -> bool {
    // Lockstep with packages/core/src/c2pa.js: nested_parameters discriminates
    // the owner kind; ingredient owners also recognize the C2PA 2.5
    // ingredient-scoped label.
    related_assertion_refs(owner, nested_parameters)
        .iter()
        .any(|label| {
            let base = base_assertion_label(label);
            if base == "c2pa.ai-disclosure" {
                return true;
            }
            !nested_parameters && base == "c2pa.ai-disclosure.ingredient"
        })
}

fn established_from_chain(store: &Value) -> &'static str {
    // The engine's store verdict already accounts for the active manifest and
    // every current ingredient delta. Root-row signature/trust remain chain
    // details; they are not a substitute for the whole-asset verdict.
    match store.get("validation_state").and_then(|v| v.as_str()) {
        Some("Trusted") => "valid_trusted",
        Some("Valid") => "valid_untrusted",
        Some("Invalid") => "invalid",
        _ => "unknown",
    }
}

fn extract_ai_disclosure(store: &Value, c2pa_data: &Value) -> Value {
    let empty = json!({});
    let manifest = active_manifest(store).unwrap_or_else(|| empty.clone());
    let assertions = manifest.get("assertions").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let disclosure_assertions: Vec<&Value> = assertions
        .iter()
        .filter(|assertion| {
            matches!(base_assertion_label(assertion.get("label").and_then(|v| v.as_str()).unwrap_or("")).as_str(),
                "c2pa.ai-disclosure" | "c2pa.ai-disclosure.ingredient")
        })
        .collect();
    let actions = c2pa_data.get("actions").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let ingredients = manifest.get("ingredients").and_then(|v| v.as_array()).cloned().unwrap_or_default();

    let mut disclosures = Vec::new();
    for assertion in disclosure_assertions {
        let data = assertion.get("data").cloned().unwrap_or(json!({}));
        let label = display_assertion_label(assertion);
        let mut applies_to = Vec::new();
        for (index, action) in actions.iter().enumerate() {
            if related_assertion_refs(action, true).iter().any(|candidate| candidate == &label) {
                applies_to.push(json!({
                    "kind": "action",
                    "action": action.get("action").cloned().unwrap_or(Value::Null),
                    "index": index,
                }));
            }
        }
        for (index, ingredient) in ingredients.iter().enumerate() {
            if related_assertion_refs(ingredient, false).iter().any(|candidate| candidate == &label) {
                applies_to.push(json!({
                    "kind": "ingredient",
                    "title": ingredient.get("title").cloned().unwrap_or(Value::Null),
                    "index": index,
                }));
            }
        }
        let scientific_domain = data.get("scientificDomain").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        disclosures.push(json!({
            "label": label,
            "scope": if base_assertion_label(assertion.get("label").and_then(|v| v.as_str()).unwrap_or("")) == "c2pa.ai-disclosure.ingredient" { "ingredient" } else { "asset" },
            "model_type": data.get("modelType").cloned().unwrap_or(Value::Null),
            "model_name": data.get("modelName").cloned().unwrap_or(Value::Null),
            "model_identifier": data.get("modelIdentifier").cloned().unwrap_or(Value::Null),
            "human_oversight_level": data.get("contentProfile").and_then(|v| v.get("humanOversightLevel")).cloned().unwrap_or(Value::Null),
            "scientific_domain": scientific_domain,
            "applies_to": applies_to,
        }));
    }

    let dst = c2pa_data.get("digital_source_type").cloned().unwrap_or(json!({}));
    let dst_code = dst.get("code").and_then(|v| v.as_str());
    let original_answer = match dst_code {
        Some("trainedAlgorithmicMedia") => "yes",
        Some("compositeWithTrainedAlgorithmicMedia") | Some("compositeSynthetic") => "partial",
        // 'no' only for recognized vocabulary — a vendor extension type may
        // mean anything, including an AI origin this build does not know.
        Some(code) if crate::dst::source_type_is_recognized(code) => "no",
        Some(_) => "not_declared",
        None => "not_declared",
    };

    let mut ai_edit_actions: Vec<Value> = Vec::new();
    let mut ai_edit_agents: Vec<Value> = Vec::new();
    for action in &actions {
        let name = action.get("action").and_then(|v| v.as_str()).unwrap_or("");
        if name == "c2pa.created" || name == "c2pa.opened" {
            continue;
        }
        if ai_source_type(action.get("digitalSourceType")) || has_ai_related_assertion(action, true) {
            if !name.is_empty() {
                ai_edit_actions.push(json!(name));
            }
            // Agents come from the qualifying action itself — a consumer
            // name-join cannot separate same-named generative and ordinary
            // edits. Lockstep with packages/core/src/c2pa.js.
            let agent_name = match action.get("softwareAgent") {
                Some(Value::String(st)) => Some(st.trim().to_string()),
                Some(Value::Object(o)) => o.get("name").and_then(|v| v.as_str()).map(|n| n.trim().to_string()),
                _ => None,
            };
            if let Some(agent) = agent_name {
                if !agent.is_empty() && !ai_edit_agents.iter().any(|a| a.as_str() == Some(agent.as_str())) {
                    ai_edit_agents.push(json!(agent));
                }
            }
        }
    }
    let all_actions_included = c2pa_data
        .get("actions_completeness")
        .and_then(|v| v.get("all_actions_included"))
        .and_then(|v| v.as_bool())
        == Some(true);
    let edits_answer = if !ai_edit_actions.is_empty() {
        "yes"
    } else if all_actions_included {
        "no"
    } else {
        "not_declared"
    };

    let mut ai_ingredients: Vec<Value> = Vec::new();
    for ingredient in &ingredients {
        let dst_value = ingredient
            .get("digitalSourceType")
            .or_else(|| ingredient.get("digital_source_type"));
        if ai_source_type(dst_value) || has_ai_related_assertion(ingredient, false) {
            ai_ingredients.push(ingredient.get("title").cloned().unwrap_or(Value::Null));
        }
    }
    // Publisher disclosure is asset-level: ingredient-scoped rows inform the
    // ingredient answer but say nothing about the asset as a whole.
    let disclosure_count = disclosures.iter().filter(|d| d.get("scope").and_then(|v| v.as_str()) != Some("ingredient")).count();

    json!({
        "disclosures": disclosures,
        "questions": {
            "original_generated": {
                "answer": original_answer,
                "basis": dst.get("basis").cloned().unwrap_or(Value::Null),
                "code": dst.get("code").cloned().unwrap_or(Value::Null),
            },
            "subsequent_ai_edits": {
                "answer": edits_answer,
                "actions": ai_edit_actions,
                "agents": ai_edit_agents,
            },
            "ai_ingredients": {
                "answer": if ai_ingredients.is_empty() { "not_declared" } else { "yes" },
                "ingredients": ai_ingredients,
            },
            "publisher_disclosure": {
                "answer": if disclosure_count > 0 { "yes" } else { "not_declared" },
                "count": disclosure_count,
            },
            "established": {
                "answer": established_from_chain(store),
            },
        },
    })
}

fn linked_resource_row(kind: &str, resource: &Value, inherited_alg: Option<&Value>) -> Value {
    json!({
        "kind": kind,
        "url": resource.get("url").or_else(|| resource.get("uri")).cloned().unwrap_or(Value::Null),
        "alg": resource.get("alg").cloned().or_else(|| inherited_alg.cloned()).unwrap_or(Value::Null),
        "format": resource.get("dc:format").cloned().unwrap_or(Value::Null),
    })
}

fn extract_linked_resources(store: &Value) -> Value {
    let Some(manifest) = active_manifest(store) else {
        return Value::Null;
    };
    let assertions = manifest.get("assertions").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let Some(assertion) = assertions.iter().find(|assertion| {
        base_assertion_label(assertion.get("label").and_then(|v| v.as_str()).unwrap_or("")) == "c2pa.linked-resource-integrity"
    }) else {
        return Value::Null;
    };
    let data = assertion.get("data").cloned().unwrap_or(json!({}));
    let resources = data.get("resources").cloned().unwrap_or(json!({}));
    let mut rows = Vec::new();
    if let Some(external) = resources.get("externalResources").and_then(|v| v.as_array()) {
        for resource in external {
            rows.push(linked_resource_row("external", resource, None));
        }
    }
    if let Some(relative) = resources.get("relativeResources").and_then(|v| v.as_array()) {
        for resource in relative {
            rows.push(linked_resource_row("relative", resource, resources.get("alg")));
        }
    }
    json!({
        "all_uris_included": data.get("allURIsIncluded").filter(|v| v.is_boolean()).cloned().unwrap_or(Value::Null),
        "check": "not_performed",
        "resources": rows,
    })
}


// --------------------------------------------------------- CAWG identity ---

fn identity_kind(sig_type: Option<&str>) -> &'static str {
    match sig_type {
        Some("cawg.x509.cose") => "x509",
        Some("cawg.identity_claims_aggregation") => "identity_claims_aggregation",
        _ => "unknown",
    }
}

fn verified_identity_row(identity: &Value) -> Value {
    json!({
        "type": identity.get("type").cloned().unwrap_or(Value::Null),
        "name": identity.get("name").cloned().unwrap_or(Value::Null),
        "username": identity.get("username").cloned().unwrap_or(Value::Null),
        "uri": identity.get("uri").cloned().unwrap_or(Value::Null),
        "provider": identity.get("provider").cloned().unwrap_or(Value::Null),
    })
}

fn extract_named_actor(data: &Value, kind: &str) -> Value {
    if kind != "identity_claims_aggregation" {
        return Value::Null;
    }
    let credential = data
        .get("named_actor")
        .filter(|v| v.is_object())
        .unwrap_or(data);
    let Some(raw_identities) = credential.get("verifiedIdentities").and_then(|v| v.as_array()) else {
        return Value::Null;
    };
    let verified_identities: Vec<Value> = raw_identities.iter().map(verified_identity_row).collect();
    let name = verified_identities
        .iter()
        .filter_map(|identity| identity.get("name").and_then(|v| v.as_str()))
        .find(|name| !name.is_empty())
        .map(|name| json!(name))
        .unwrap_or(Value::Null);
    json!({
        "name": name,
        "issuer": credential.get("issuer").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null),
        "verified_identities": verified_identities,
    })
}

fn canonical_identity_validation_code(entry: &Value) -> Option<String> {
    let mut code = validation_code(entry)?;
    if code == "signingCredential.untrusted" {
        let label = entry
            .get("url")
            .and_then(|v| v.as_str())
            .and_then(|url| assertion_label_from_url(Some(url)));
        if label.as_deref().map(base_assertion_label).as_deref() == Some("cawg.identity") {
            code = "cawg.x509.credential.untrusted".to_string();
        }
    }
    if !code.starts_with("cawg.") {
        return None;
    }
    // c2pa-rs emits this redundant success for X.509 identities; c2pa-wasm
    // validates the same signature but does not surface the code. Keeping it
    // would make otherwise identical engine outputs differ, so the portable
    // public identity code set omits it.
    if code == "cawg.x509.signature.validated" {
        return None;
    }
    Some(code)
}

fn identity_validation_rows(store: &Value, label: &str) -> Vec<(&'static str, String)> {
    let mut rows = Vec::new();
    let Some(active) = store.get("validation_results").and_then(|v| v.get("activeManifest")).filter(|v| v.is_object()) else {
        return rows;
    };
    for bucket in ["success", "informational", "failure"] {
        let Some(Value::Array(entries)) = active.get(bucket) else {
            continue;
        };
        for entry in entries {
            let entry_label = entry
                .get("url")
                .and_then(|v| v.as_str())
                .and_then(|url| assertion_label_from_url(Some(url)));
            if entry_label.as_deref() != Some(label) {
                continue;
            }
            if let Some(code) = canonical_identity_validation_code(entry) {
                rows.push((bucket, code));
            }
        }
    }
    rows
}

fn identity_outcome(rows: &[(&str, String)]) -> &'static str {
    let trust_failure = |code: &str| code.ends_with(".untrusted") || code == "cawg.ica.untrusted_issuer";
    let failure: Vec<&str> = rows.iter().filter(|(bucket, _)| *bucket == "failure").map(|(_, code)| code.as_str()).collect();
    if failure.iter().any(|code| !trust_failure(code)) {
        return "invalid";
    }
    let success: Vec<&str> = rows.iter().filter(|(bucket, _)| *bucket == "success").map(|(_, code)| code.as_str()).collect();
    if success.iter().any(|code| {
        *code == "cawg.identity.trusted" || *code == "cawg.x509.credential.trusted" || *code == "cawg.ica.credential_valid"
    }) {
        return "trusted";
    }
    let informational: Vec<&str> = rows.iter().filter(|(bucket, _)| *bucket == "informational").map(|(_, code)| code.as_str()).collect();
    if failure.iter().any(|code| trust_failure(code)) || informational.iter().any(|code| *code == "cawg.ica.untrusted_issuer") {
        return "untrusted";
    }
    if success.iter().any(|code| *code == "cawg.identity.well-formed") {
        return "well_formed";
    }
    "unknown"
}

fn extract_identity(store: &Value) -> Value {
    let Some(manifest) = active_manifest(store) else {
        return Value::Null;
    };
    let mut rows = Vec::new();
    if let Some(Value::Array(assertions)) = manifest.get("assertions") {
        for assertion in assertions {
            let raw_label = assertion.get("label").and_then(|v| v.as_str()).unwrap_or("");
            if base_assertion_label(raw_label) != "cawg.identity" {
                continue;
            }
            let empty = json!({});
            let data = assertion.get("data").unwrap_or(&empty);
            let label = display_assertion_label(assertion);
            let signer_payload = data
                .get("signer_payload")
                .filter(|v| v.is_object())
                .or_else(|| data.get("c2paAsset").filter(|v| v.is_object()))
                .unwrap_or(&empty);
            let sig_type = signer_payload.get("sig_type").cloned().unwrap_or(Value::Null);
            let kind = identity_kind(sig_type.as_str());
            let validation_rows = identity_validation_rows(store, &label);
            let mut codes: Vec<String> = Vec::new();
            for (_, code) in &validation_rows {
                if !codes.contains(code) {
                    codes.push(code.clone());
                }
            }
            let referenced_assertions: Vec<Value> = signer_payload
                .get("referenced_assertions")
                .and_then(|v| v.as_array())
                .map(|refs| {
                    refs.iter()
                        .filter_map(|r| assertion_label_from_url(r.get("url").and_then(|v| v.as_str())))
                        .map(|label| json!(label))
                        .collect()
                })
                .unwrap_or_default();
            rows.push(json!({
                "label": label,
                "sig_type": sig_type,
                "kind": kind,
                "referenced_assertions": referenced_assertions,
                "named_actor": extract_named_actor(data, kind),
                "outcome": identity_outcome(&validation_rows),
                "codes": codes,
            }));
        }
    }
    Value::Array(rows)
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

// Resolve one v2 action against the templates in its own actions assertion.
// Lockstep with packages/core/src/c2pa.js: wildcard template first, matching
// templates in array order, then the action itself. Parameters merge
// key-by-key under the same precedence; softwareAgentIndex resolves only
// when no inline softwareAgent survives the merge.
fn resolve_action_template(assertion_data: &Value, action: &Value) -> Value {
    let empty = Vec::new();
    let templates = assertion_data
        .get("templates")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty);
    let action_name = action.get("action").and_then(|v| v.as_str());
    let mut ordered: Vec<&Value> = templates.iter().filter(|template| {
        template.get("action").and_then(|v| v.as_str()) == Some("*")
    }).collect();
    ordered.extend(templates.iter().filter(|template| {
        action_name.is_some() && template.get("action").and_then(|v| v.as_str()) == action_name
    }));

    let mut merged = Map::new();
    let mut merged_parameters = Map::new();
    for template in ordered {
        for key in ["softwareAgent", "softwareAgentIndex", "digitalSourceType", "description"] {
            if let Some(value) = template.get(key) {
                merged.insert(key.to_string(), value.clone());
            }
        }
        for key in ["templateParameters", "parameters"] {
            if let Some(Value::Object(parameters)) = template.get(key) {
                for (name, value) in parameters {
                    merged_parameters.insert(name.clone(), value.clone());
                }
            }
        }
    }
    if let Some(Value::Object(own)) = action.get("parameters") {
        for (name, value) in own {
            merged_parameters.insert(name.clone(), value.clone());
        }
    }

    // The agent resolution is source-aware: the action's own declaration
    // outranks template inheritance at every step, and only within the same
    // source does the inline form outrank the index. A template's inline
    // agent must not silence the action's own softwareAgentIndex — the
    // action is the more specific declaration.
    let inherited_agent = merged.get("softwareAgent").cloned();
    let inherited_index = merged.get("softwareAgentIndex").cloned();
    merged.remove("softwareAgent");
    merged.remove("softwareAgentIndex");

    if let Value::Object(own) = action {
        for (key, value) in own {
            if key != "parameters" {
                merged.insert(key.clone(), value.clone());
            }
        }
    }

    let resolve_index = |index: &Value| -> Option<Value> {
        index
            .as_u64()
            .and_then(|i| {
                assertion_data
                    .get("softwareAgents")
                    .and_then(|v| v.as_array())
                    .and_then(|agents| agents.get(i as usize))
                    .cloned()
            })
    };
    let own_agent = merged.get("softwareAgent").filter(|v| !v.is_null()).cloned();
    let own_index = merged.get("softwareAgentIndex").cloned();
    let agent = if let Some(inline) = own_agent {
        Some(inline)
    } else if let Some(index) = own_index.as_ref() {
        resolve_index(index).or(Some(Value::Null))
    } else if inherited_agent.as_ref().is_some_and(|v| !v.is_null()) {
        inherited_agent
    } else if let Some(index) = inherited_index.as_ref() {
        resolve_index(index).or(Some(Value::Null))
    } else {
        Some(Value::Null)
    };
    merged.insert("softwareAgent".into(), agent.unwrap_or(Value::Null));
    merged.remove("softwareAgentIndex");
    merged.insert("parameters".into(), Value::Object(merged_parameters));
    Value::Object(merged)
}

fn extract_manifest_data(store: &Value) -> Option<Value> {
    extract_manifest_data_with_evidence(store, None, false)
}

fn extract_manifest_data_with_evidence(
    store: &Value,
    xmp_lineage: Option<&XmpLineage>,
    asset_binding_validated: bool,
) -> Option<Value> {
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
            let l = base_assertion_label(a.get("label").and_then(|v| v.as_str()).unwrap_or(""));
            l == "c2pa.actions.v2" || l == "c2pa.actions"
        })
        .map(|(i, _)| i)
        .collect();
    let v2_idxs: Vec<usize> = action_idxs
        .iter()
        .copied()
        .filter(|&i| {
            base_assertion_label(assertions[i].get("label").and_then(|v| v.as_str()).unwrap_or("")) == "c2pa.actions.v2"
        })
        .collect();
    let selected_idxs = if !v2_idxs.is_empty() { v2_idxs } else { action_idxs };
    let actions_sources: std::collections::HashSet<usize> = selected_idxs.into_iter().collect();

    for (i, assertion) in assertions.iter().enumerate() {
        let raw_label = assertion.get("label").and_then(|v| v.as_str()).unwrap_or("Unknown");
        // The projection's label is the assertion's true instance-aware
        // label: the SDK can split a repeated assertion into a base label
        // and a separate positive instance, and emitting the base alone
        // would collapse distinct assertions onto one indistinguishable
        // string. The instance is folded in here, before it is discarded.
        let label = if raw_label == "Unknown" {
            raw_label.to_string()
        } else {
            display_assertion_label(assertion)
        };
        let mut data = assertion.get("data").cloned().unwrap_or(json!({}));
        // The JS original mutates the CreativeWork assertion data in place
        // (adding social_links) and shares that reference between
        // result.assertions and result.author_info — replicate by mutating
        // BEFORE pushing to the assertions list.
        if raw_label == "stds.schema-org.CreativeWork" && !actions_sources.contains(&i) {
            let links = extract_social_links(&data);
            if let Value::Object(ref mut obj) = data {
                obj.insert("social_links".into(), Value::Object(links));
            }
            author_info = data.clone();
        }
        assertions_out.push(json!({"label": label.clone(), "data": data}));

        if actions_sources.contains(&i) {
            if let Some(Value::Array(actions)) = data.get("actions") {
                for action in actions {
                    let resolved = resolve_action_template(&data, action);
                    let mut row = json!({
                        "action": resolved.get("action").cloned().unwrap_or(Value::Null),
                        "when": resolved.get("when").cloned().unwrap_or(Value::Null),
                        "softwareAgent": resolved.get("softwareAgent").cloned().unwrap_or(Value::Null),
                        "parameters": resolved.get("parameters").cloned().unwrap_or(json!({})),
                    });
                    if let Some(dst) = resolved.get("digitalSourceType") {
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
            let included_bool = included.as_ref().and_then(|v| v.as_bool());
            match included_bool {
                Some(false) => {
                    actions_completeness = Some(actions_completeness_value(included.as_ref()));
                }
                Some(true) => {
                    let unset_or_null = actions_completeness
                        .as_ref()
                        .map(|v| v.get("all_actions_included").map(|x| x.is_null()).unwrap_or(true))
                        .unwrap_or(true);
                    if unset_or_null {
                        actions_completeness = Some(actions_completeness_value(included.as_ref()));
                    }
                }
                None => {
                    if actions_completeness.is_none() {
                        actions_completeness = Some(actions_completeness_value(included.as_ref()));
                    }
                }
            }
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
            if let Some(dst) = ingredient.get("digitalSourceType").or_else(|| ingredient.get("digital_source_type")) {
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
    result.insert("ai_disclosure".into(), Value::Null);
    result.insert("linked_resources".into(), Value::Null);
    result.insert("identity".into(), Value::Null);
    result.insert("revocation".into(), Value::Null);
    result.insert("conforming_product".into(), Value::Null);
    result.insert("bounded_times".into(), Value::Null);
    result.insert("soft_bindings".into(), json!([]));
    result.insert("digital_source_type".into(), Value::Null);

    let result_value = Value::Object(result);
    let class = classify_digital_source_with_evidence(&result_value, xmp_lineage, asset_binding_validated);
    if let Value::Object(mut obj) = result_value {
        obj.insert("digital_source_type".into(), class.digital_source_type);
        obj.insert("inferred_hints".into(), class.inferred_hints);
        let partial = Value::Object(obj);
        let ai_disclosure = extract_ai_disclosure(store, &partial);
        let linked_resources = extract_linked_resources(store);
        let identity = extract_identity(store);
        let revocation = extract_revocation(store);
        let bounded_times = extract_bounded_times(store);
        if let Value::Object(mut final_obj) = partial {
            final_obj.insert("ai_disclosure".into(), ai_disclosure);
            final_obj.insert("linked_resources".into(), linked_resources);
            final_obj.insert("identity".into(), identity);
            final_obj.insert("revocation".into(), revocation);
            final_obj.insert("bounded_times".into(), bounded_times);
            return Some(Value::Object(final_obj));
        }
        return None;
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

fn validation_code_str(entry: &Value) -> Option<&str> {
    if let Some(code) = entry.as_str() {
        return Some(code);
    }
    entry.get("code").and_then(|v| v.as_str())
}

fn is_asset_binding_failure_code(code: &str) -> bool {
    let Some(rest) = code.strip_prefix("assertion.") else {
        return false;
    };
    let mut parts = rest.split('.');
    let family = parts.next().unwrap_or("");
    family.ends_with("Hash") && parts.next().is_some()
}

fn is_asset_binding_success_code(code: &str) -> bool {
    let Some(rest) = code.strip_prefix("assertion.") else {
        return false;
    };
    let mut parts = rest.split('.');
    let family = parts.next().unwrap_or("");
    family.ends_with("Hash") && parts.next() == Some("match")
}

// A hard binding is evidence only when the engine explicitly matched it and
// no assertion.*Hash failure contradicts that match. An absent binding check
// is not a pass.
fn has_valid_asset_binding(validation: &Value) -> bool {
    let codes = |key: &str| -> Vec<&str> {
        validation
            .get("results")
            .and_then(|v| v.get(key))
            .and_then(|v| v.as_array())
            .map(|rows| rows.iter().filter_map(validation_code_str).collect())
            .unwrap_or_default()
    };
    let success = codes("success");
    let informational = codes("informational");
    let failure = codes("failure");
    success.iter().any(|code| is_asset_binding_success_code(code))
        && !informational
            .iter()
            .any(|code| *code == "assertion.dataHash.additionalExclusionsPresent")
        && !failure.iter().any(|code| is_asset_binding_failure_code(code))
}

fn verification_label(state: Option<&str>, validation: Option<&Value>) -> &'static str {
    match state {
        Some("Valid") | Some("Trusted") => "Signature Valid",
        Some("Invalid") => {
            let failures: Vec<&str> = validation
                .and_then(|v| v.get("results"))
                .and_then(|v| v.get("failure"))
                .and_then(|v| v.as_array())
                .map(|rows| rows.iter().filter_map(validation_code_str).collect())
                .unwrap_or_default();
            if failures.iter().any(|code| code.starts_with("claimSignature.")) {
                "Signature Invalid"
            } else if failures.iter().any(|code| is_asset_binding_failure_code(code)) {
                "Asset Binding Failed"
            } else if failures.iter().any(|code| *code == "signingCredential.untrusted")
                && failures.iter().all(|code| *code == "signingCredential.untrusted")
            {
                "Signer Not Trusted"
            } else if failures.is_empty() {
                "Signature Invalid"
            } else {
                "Validation Failed"
            }
        }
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
    format_provenance_with_validation(c2pa_data, None)
}

fn format_provenance_with_validation(c2pa_data: &Value, validation: Option<&Value>) -> Vec<Value> {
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
            // Attribution discipline, mirroring packages/core/src/c2pa.js:
            // a row carries the author's own links; assertion-wide links
            // merge only when exactly one author is named — the owner is
            // then identified by cardinality.
            let assertion_wide = author_info.get("social_links").cloned().unwrap_or(json!({}));
            let people = as_people(authors);
            let single = people.len() == 1;
            for author in people {
                let own = crate::social::author_social_links(&author);
                let social = if single && !assertion_wide.is_null() {
                    let mut merged = assertion_wide.as_object().cloned().unwrap_or_default();
                    for (k, v) in own { merged.insert(k, v); }
                    Value::Object(merged)
                } else {
                    Value::Object(own)
                };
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
        "verification": verification_label(state, validation),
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
        "ai_disclosure": null,
        "linked_resources": null,
        "identity": null,
        "revocation": null,
        "conforming_product": null,
        "bounded_times": null,
    })
}

pub struct C2paOutcome {
    pub result: Value,
    pub validation: Option<Value>,
    pub manifest_label: Option<String>,
    /// Engine-native crJSON export, parsed. Reflects the same read whose
    /// trust verdict won. None when there is no manifest or export failed.
    pub crjson: Option<Value>,
}

/// readC2paAsset — the full c2pa extraction for one asset.
/// readC2paAsset with an explicit manifest source. The sidecar variant is
/// the recovery path: the manifest store bytes arrive externally (fetched
/// from the resolution registry) and the asset stream validates against
/// them — the hard-binding state then reflects however the asset was
/// transformed downstream, which is evidence detail, not fatal.
pub async fn read_c2pa_asset_from(
    bytes: &[u8],
    mime: &str,
    anchors: &Anchors,
    trust_profile: &str,
    source: ManifestSource<'_>,
    include_crjson: bool,
) -> Result<C2paOutcome, String> {
    let res = read_with_trust_profiles_from(bytes, mime, anchors, trust_profile, source).await?;
    let state = res.state.clone();
    let basis = res.basis.clone();
    let mut trust_info = json!({
        "state": state,
        "basis": basis,
        "lists": trust_lists_meta(anchors),
    });
    if let (Some(obj), Value::Object(presentation)) = (trust_info.as_object_mut(), trust_presentation(anchors, trust_profile)) {
        for (k, v) in presentation {
            obj.insert(k, v);
        }
    }

    let handle = match res.handle {
        None => {
            let mut empty = empty_c2pa_result();
            empty["trust"] = trust_info;
            return Ok(C2paOutcome { result: empty, validation: None, manifest_label: None, crjson: None });
        }
        Some(h) => h,
    };

    // crJSON embeds the validation results of the read it was taken from, so
    // it must come from the winning reader — not a fresh one. The export is
    // opt-in: a whole-store serialization+parse the default verification
    // path never consumes.
    let crjson = if include_crjson {
        handle
            .reader
            .crjson_checked()
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
    } else {
        None
    };

    let mut store = handle.store.clone();
    // The high-level Ingredient projection drops the spec-permitted
    // relatedAssertions field, and no public reader representation preserves
    // it. Recover those references from the raw assertion boxes — the same
    // signed bytes the engine just validated — so ingredient-scoped
    // disclosures can find their applies_to target. Recovery is best-effort:
    // a parse failure leaves the store exactly as the engine projected it.
    let jumbf_bytes = match &source {
        ManifestSource::Embedded => c2pa::jumbf_io::load_jumbf_from_memory(mime, bytes).ok(),
        ManifestSource::Sidecar(store_bytes) => Some(store_bytes.to_vec()),
    };
    if let Some(jumbf) = jumbf_bytes {
        crate::jumbf::inject_ingredient_related_assertions(&mut store, &jumbf);
        // Same recovery for the actions assertions: the typed projection
        // drops canonical template parameters, and the raw signed bytes are
        // the only faithful source for the template resolver.
        crate::jumbf::inject_action_template_data(&mut store, &jumbf);
    }
    let manifest_label = store.get("active_manifest").and_then(|v| v.as_str()).map(|s| s.to_string());
    let validation = extract_validation(&store);

    let manifest = active_manifest(&store);
    if manifest.is_none() {
        let mut empty = empty_c2pa_result();
        empty["trust"] = trust_info;
        return Ok(C2paOutcome { result: empty, validation: Some(validation), manifest_label, crjson });
    }
    let manifest = manifest.unwrap();

    let asset_binding_validated = has_valid_asset_binding(&validation);
    let xmp_lineage = if asset_binding_validated { extract_xmp_lineage(bytes) } else { None };
    let mut c2pa_data = match extract_manifest_data_with_evidence(&store, xmp_lineage.as_ref(), asset_binding_validated) {
        None => {
            let mut empty = empty_c2pa_result();
            empty["trust"] = trust_info;
            return Ok(C2paOutcome { result: empty, validation: Some(validation), manifest_label, crjson });
        }
        Some(d) => d,
    };

    // The CPL join needs the trust verdict, which only exists on the
    // trust-profile read; without anchors there is nothing to join against
    // and the field stays null. The key already exists in c2pa_data, so
    // replacing it in place preserves the key order.
    let cpl = conforming_product(
        &anchors.cpl,
        c2pa_data.get("signature_info").unwrap_or(&Value::Null),
        res.state.as_deref(),
    );
    if let Value::Object(obj) = &mut c2pa_data {
        obj.insert("conforming_product".into(), cpl);
    }

    // Soft-binding declarations are pure signed-record extraction — computed
    // unconditionally; only the algorithm lookup degrades when the vendored
    // list is absent.
    let active_label = store
        .get("active_manifest")
        .and_then(|v| v.as_str());
    let soft_bindings = extract_soft_bindings(&c2pa_data, &anchors.softbinding, active_label);
    if let Value::Object(obj) = &mut c2pa_data {
        obj.insert("soft_bindings".into(), json!(soft_bindings));
    }

    let warnings = itl_freeze_warnings(
        res.basis.as_deref(),
        c2pa_data.get("signature_info").and_then(|v| v.get("time")).and_then(|v| v.as_str()),
    );
    if let Some(obj) = trust_info.as_object_mut() {
        obj.insert("warnings".into(), warnings);
    }

    let thumbnails = extract_thumbnails(&manifest, &handle.reader).await;

    let mut provenance = format_provenance_with_validation(&c2pa_data, Some(&validation));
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
    let ai_disclosure = c2pa_data.get("ai_disclosure").cloned().unwrap_or(Value::Null);
    let linked_resources = c2pa_data.get("linked_resources").cloned().unwrap_or(Value::Null);
    let identity = c2pa_data.get("identity").cloned().unwrap_or(json!([]));
    let revocation = c2pa_data.get("revocation").cloned().unwrap_or(Value::Null);
    let conforming = c2pa_data.get("conforming_product").cloned().unwrap_or(Value::Null);
    let bounded_times = c2pa_data.get("bounded_times").cloned().unwrap_or(Value::Null);

    let result = json!({
        "provenance": provenance,
        "c2pa_data": c2pa_data,
        "author_info": author_info,
        "thumbnails": Value::Object(thumbnails),
        "digital_source_type": dst,
        "inferred_hints": hints,
        "actions_completeness": completeness,
        "ai_disclosure": ai_disclosure,
        "linked_resources": linked_resources,
        "identity": identity,
        "revocation": revocation,
        "conforming_product": conforming,
        "bounded_times": bounded_times,
        "chain": manifest_chain(&store),
        "trust": trust_info,
    });
    Ok(C2paOutcome { result, validation: Some(validation), manifest_label, crjson })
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
                        "label": "c2pa.ingredient",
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
    fn chain_reconciles_recorded_success_with_current_deltas() {
        // Lockstep with the chain-regression.mjs pins: a current failure in
        // the store-level ingredientDeltas must dominate the hop's recorded
        // sign-time snapshot, by instance match or by failure-url scan.
        let store = json!({
            "active_manifest": "outer",
            "validation_results": {
                "activeManifest": {
                    "success": [{"code": "claimSignature.validated"}, {"code": "signingCredential.trusted"}],
                    "informational": [],
                    "failure": []
                },
                "ingredientDeltas": [{
                    "ingredientAssertionURI": "self#jumbf=/c2pa/outer/c2pa.assertions/c2pa.ingredient",
                    "validationDeltas": {
                        "success": [],
                        "informational": [],
                        "failure": [{"code": "claimSignature.mismatch", "url": "self#jumbf=/c2pa/parent/c2pa.signature"}]
                    }
                }]
            },
            "manifests": {
                "outer": {
                    "title": "outer.jpg",
                    "ingredients": [{
                        "title": "parent.jpg",
                        "relationship": "parentOf",
                        "active_manifest": "parent",
                        "validation_results": {
                            "activeManifest": {
                                "success": [{"code": "claimSignature.validated"}, {"code": "signingCredential.trusted"}],
                                "informational": [],
                                "failure": []
                            }
                        }
                    }]
                },
                "parent": {"title": "parent.jpg", "ingredients": []}
            }
        });
        let chain = manifest_chain(&store);
        assert_eq!(chain[1]["signature"], "invalid");
        assert!(chain[1]["failure_codes"].as_array().unwrap().contains(&json!("claimSignature.mismatch")));
        assert_eq!(chain[0]["signature"], "valid");
        assert_eq!(chain[0]["signer_trust"], "trusted");

        // assertion identity: the failure keyed to c2pa.ingredient.v3__1 hits
        // only the second ingredient's hop, not the first's.
        let two = json!({
            "active_manifest": "outer",
            "validation_results": {
                "activeManifest": {"success": [{"code": "claimSignature.validated"}], "failure": []},
                "ingredientDeltas": [{
                    "ingredientAssertionURI": "self#jumbf=/c2pa/outer/c2pa.assertions/c2pa.ingredient.v3__1",
                    "validationDeltas": {
                        "success": [], "informational": [],
                        "failure": [{"code": "assertion.dataHash.mismatch", "url": "self#jumbf=/c2pa/second/c2pa.assertions/c2pa.dataHash"}]
                    }
                }]
            },
            "manifests": {
                "outer": {
                    "title": "outer.jpg",
                    "ingredients": [
                        {"title": "first.jpg", "label": "c2pa.ingredient.v3", "relationship": "componentOf", "active_manifest": "first",
                         "validation_results": {"activeManifest": {"success": [{"code": "claimSignature.validated"}], "failure": []}}},
                        {"title": "second.jpg", "label": "c2pa.ingredient.v3__1", "relationship": "componentOf", "active_manifest": "second",
                         "validation_results": {"activeManifest": {"success": [{"code": "claimSignature.validated"}], "failure": []}}}
                    ]
                },
                "first": {"title": "first.jpg", "ingredients": []},
                "second": {"title": "second.jpg", "ingredients": []}
            }
        });
        let chain = manifest_chain(&two);
        let first = chain.as_array().unwrap().iter().find(|n| n["label"] == "first").unwrap();
        let second = chain.as_array().unwrap().iter().find(|n| n["label"] == "second").unwrap();
        assert_eq!(first["signature"], "valid");
        assert_eq!(second["signature"], "invalid");

        // url scan: an unparseable assertion URI still invalidates via the
        // failure url; and it must not bleed into the sibling.
        let mut scan = two.clone();
        scan["validation_results"]["ingredientDeltas"][0]["ingredientAssertionURI"] = json!("self#jumbf=unexpected-format");
        let chain = manifest_chain(&scan);
        let first = chain.as_array().unwrap().iter().find(|n| n["label"] == "first").unwrap();
        let second = chain.as_array().unwrap().iter().find(|n| n["label"] == "second").unwrap();
        assert_eq!(second["signature"], "invalid");
        assert_eq!(first["signature"], "valid");

        // URI-only identification under position compression: the failure
        // status url points at the parent's ingredient assertion, never at
        // either child, and the survivors of an absent unsuffixed assertion
        // compress into array positions 0/1. Only assertion identity can
        // assign the failure to the right hop.
        let compressed = json!({
            "active_manifest": "outer",
            "validation_results": {
                "activeManifest": {"success": [{"code": "claimSignature.validated"}], "failure": []},
                "ingredientDeltas": [{
                    "ingredientAssertionURI": "self#jumbf=/c2pa/outer/c2pa.assertions/c2pa.ingredient.v3__1",
                    "validationDeltas": {
                        "success": [], "informational": [],
                        "failure": [{"code": "claimSignature.mismatch", "url": "self#jumbf=/c2pa/outer/c2pa.assertions/c2pa.ingredient.v3__1"}]
                    }
                }]
            },
            "manifests": {
                "outer": {
                    "title": "outer.jpg",
                    "ingredients": [
                        {"title": "a.jpg", "label": "c2pa.ingredient.v3__1", "relationship": "componentOf", "active_manifest": "survivorA",
                         "validation_results": {"activeManifest": {"success": [{"code": "claimSignature.validated"}], "failure": []}}},
                        {"title": "b.jpg", "label": "c2pa.ingredient.v3__2", "relationship": "componentOf", "active_manifest": "survivorB",
                         "validation_results": {"activeManifest": {"success": [{"code": "claimSignature.validated"}], "failure": []}}}
                    ]
                },
                "survivorA": {"title": "a.jpg", "ingredients": []},
                "survivorB": {"title": "b.jpg", "ingredients": []}
            }
        });
        let chain = manifest_chain(&compressed);
        let surv_a = chain.as_array().unwrap().iter().find(|n| n["label"] == "survivorA").unwrap();
        let surv_b = chain.as_array().unwrap().iter().find(|n| n["label"] == "survivorB").unwrap();
        assert_eq!(surv_a["signature"], "invalid", "the assertion-identified hop takes the failure");
        assert_eq!(surv_b["signature"], "valid", "the failure must not move to the compressed-position sibling");

        // Multi-reference merging: X is an ingredient of two parents; the
        // current failure is keyed to the reference inside parentB only.
        // Whichever reference the walk follows first, the row merges every
        // incoming reference's current failures.
        let multi = json!({
            "active_manifest": "root",
            "validation_results": {
                "activeManifest": {"success": [{"code": "claimSignature.validated"}], "failure": []},
                "ingredientDeltas": [{
                    "ingredientAssertionURI": "self#jumbf=/c2pa/parentB/c2pa.assertions/c2pa.ingredient.v3",
                    "validationDeltas": {
                        "success": [], "informational": [],
                        "failure": [{"code": "claimSignature.mismatch", "url": "self#jumbf=/c2pa/parentB/c2pa.assertions/c2pa.ingredient.v3"}]
                    }
                }]
            },
            "manifests": {
                "root": {
                    "title": "root.jpg",
                    "ingredients": [
                        {"title": "pa", "label": "c2pa.ingredient.v3", "relationship": "componentOf", "active_manifest": "parentA"},
                        {"title": "pb", "label": "c2pa.ingredient.v3__1", "relationship": "componentOf", "active_manifest": "parentB"}
                    ]
                },
                "parentA": {
                    "title": "pa.jpg",
                    "ingredients": [{"title": "x-via-a", "label": "c2pa.ingredient.v3", "relationship": "componentOf", "active_manifest": "X",
                        "validation_results": {"activeManifest": {"success": [{"code": "claimSignature.validated"}], "failure": []}}}]
                },
                "parentB": {
                    "title": "pb.jpg",
                    "ingredients": [{"title": "x-via-b", "label": "c2pa.ingredient.v3", "relationship": "componentOf", "active_manifest": "X",
                        "validation_results": {"activeManifest": {"success": [{"code": "claimSignature.validated"}], "failure": []}}}]
                },
                "X": {"title": "x.jpg", "ingredients": []}
            }
        });
        let chain = manifest_chain(&multi);
        let x_rows: Vec<&Value> = chain.as_array().unwrap().iter().filter(|n| n["label"] == "X").collect();
        assert_eq!(x_rows.len(), 1, "multi-referenced manifest rows exactly once");
        assert_eq!(x_rows[0]["signature"], "invalid", "row merges the unfollowed reference's failure");
        assert!(x_rows[0]["failure_codes"].as_array().unwrap().contains(&json!("claimSignature.mismatch")));

        let mut flipped = multi.clone();
        flipped["validation_results"]["ingredientDeltas"][0]["ingredientAssertionURI"] = json!("self#jumbf=/c2pa/parentA/c2pa.assertions/c2pa.ingredient.v3");
        flipped["validation_results"]["ingredientDeltas"][0]["validationDeltas"]["failure"][0]["url"] = json!("self#jumbf=/c2pa/parentA/c2pa.assertions/c2pa.ingredient.v3");
        let chain = manifest_chain(&flipped);
        let x_rows: Vec<&Value> = chain.as_array().unwrap().iter().filter(|n| n["label"] == "X").collect();
        assert_eq!(x_rows[0]["signature"], "invalid", "merging is symmetric in either direction");

        let mut unrelated = multi.clone();
        unrelated["validation_results"]["ingredientDeltas"][0]["ingredientAssertionURI"] = json!("self#jumbf=/c2pa/root/c2pa.assertions/c2pa.ingredient.v3");
        unrelated["validation_results"]["ingredientDeltas"][0]["validationDeltas"]["failure"][0]["url"] = json!("self#jumbf=/c2pa/root/c2pa.assertions/c2pa.ingredient.v3");
        let chain = manifest_chain(&unrelated);
        let x_rows: Vec<&Value> = chain.as_array().unwrap().iter().filter(|n| n["label"] == "X").collect();
        assert_eq!(x_rows[0]["signature"], "valid", "a failure on an unrelated reference never reaches the row");

        // trust dominance: recorded trusted plus current untrusted resolves
        // untrusted, and the tolerated failure does not invalidate the sig.
        let mut trust = store.clone();
        trust["validation_results"]["ingredientDeltas"][0]["validationDeltas"]["failure"] = json!([
            {"code": "signingCredential.untrusted", "url": "self#jumbf=/c2pa/parent/c2pa.signature"}
        ]);
        let chain = manifest_chain(&trust);
        assert_eq!(chain[1]["signer_trust"], "untrusted");
        assert_eq!(chain[1]["signature"], "valid");

        // no current failure: the stored success stands.
        let mut clean = store.clone();
        clean["validation_results"]["ingredientDeltas"][0]["validationDeltas"]["failure"] = json!([]);
        let chain = manifest_chain(&clean);
        assert_eq!(chain[1]["signature"], "valid");
        assert_eq!(chain[1]["signer_trust"], "trusted");
    }

    #[test]
    fn chain_unattributed_current_failure_fails_closed() {
        // Lockstep with chain-regression.mjs: an unlabeled ingredient
        // reference can never match an entry by assertion identity — yet the
        // entry validates SOME child of the parent. The failure poisons the
        // unlabeled suspect: ambiguity never resolves in favor of validity.
        let store = json!({
            "active_manifest": "outer",
            "validation_results": {
                "activeManifest": {"success": [{"code": "claimSignature.validated"}], "failure": []},
                "ingredientDeltas": [{
                    "ingredientAssertionURI": "self#jumbf=/c2pa/outer/c2pa.assertions/c2pa.ingredient",
                    "validationDeltas": {
                        "success": [], "informational": [],
                        "failure": [{"code": "assertion.dataHash.mismatch", "url": "self#jumbf=/c2pa/outer/c2pa.assertions/c2pa.ingredient"}]
                    }
                }]
            },
            "manifests": {
                "outer": {
                    "title": "outer.jpg",
                    "ingredients": [{
                        "title": "child.jpg",
                        // label deliberately omitted — the projection shape under test
                        "relationship": "parentOf",
                        "active_manifest": "child",
                        "validation_results": {
                            "activeManifest": {
                                "success": [{"code": "claimSignature.validated"}],
                                "informational": [],
                                "failure": []
                            }
                        }
                    }]
                },
                "child": {"title": "child.jpg", "ingredients": []}
            }
        });
        let chain = manifest_chain(&store);
        assert_eq!(
            chain[1]["signature"], "invalid",
            "the child's recorded valid signature must not be presented as current truth: {chain}"
        );
        assert!(chain[1]["failure_codes"].as_array().unwrap().contains(&json!("assertion.dataHash.mismatch")));

        // control: when the parent carries a reference claiming the entry's
        // exact assertion label, attribution is exact — the unlabeled hop is
        // exonerated and the failure lands only on the labeled edge's hop.
        let control = json!({
            "active_manifest": "outer",
            "validation_results": store["validation_results"].clone(),
            "manifests": {
                "outer": {
                    "title": "outer.jpg",
                    "ingredients": [
                        store["manifests"]["outer"]["ingredients"][0].clone(),
                        {
                            "title": "sibling.jpg",
                            "label": "c2pa.ingredient",
                            "relationship": "parentOf",
                            "active_manifest": "sibling",
                            "validation_results": {
                                "activeManifest": {
                                    "success": [{"code": "claimSignature.validated"}],
                                    "informational": [],
                                    "failure": []
                                }
                            }
                        }
                    ]
                },
                "child": {"title": "child.jpg", "ingredients": []},
                "sibling": {"title": "sibling.jpg", "ingredients": []}
            }
        });
        let chain = manifest_chain(&control);
        let child = chain.as_array().unwrap().iter().find(|n| n["label"] == "child").unwrap();
        let sibling = chain.as_array().unwrap().iter().find(|n| n["label"] == "sibling").unwrap();
        assert_ne!(child["signature"], "invalid", "the unlabeled hop is exonerated by exact attribution elsewhere: {chain}");
        assert_eq!(sibling["signature"], "invalid", "the exactly-attributed hop carries the failure: {chain}");
    }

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

    fn ai_test_store(manifest: Value) -> Value {
        let mut m = manifest.as_object().cloned().unwrap_or_default();
        m.insert("title".into(), json!("m.jpg"));
        json!({
            "active_manifest": "m",
            "validation_state": "Valid",
            "validation_results": {
                "activeManifest": {
                    "success": [{"code": "claimSignature.validated"}],
                    "failure": [{"code": "signingCredential.untrusted"}]
                }
            },
            "manifests": {"m": Value::Object(m)}
        })
    }

    fn ai_test_data(overrides: Value) -> Value {
        let mut base = json!({
            "digital_source_type": {"code": null, "label": "Not declared", "basis": "none"},
            "actions_completeness": {"all_actions_included": null, "statement": "unknown"},
            "actions": []
        });
        if let (Value::Object(dst), Value::Object(src)) = (&mut base, overrides) {
            for (k, v) in src {
                dst.insert(k, v);
            }
        }
        base
    }

    fn disclosure_json() -> Value {
        json!({
            "modelType": "c2pa.types.model",
            "modelName": "Test Diffusion 1",
            "modelIdentifier": "pkg:generic/test-diffusion@1",
            "contentProfile": {"humanOversightLevel": "human_validated"},
            "scientificDomain": ["cs.CV"]
        })
    }

    #[test]
    fn ai_disclosure_answers_links_and_key_order() {
        let reference = json!({"url": "self#jumbf=c2pa.assertions/c2pa.ai-disclosure", "hash": [1], "alg": "sha256"});
        let store = ai_test_store(json!({
            "assertions": [{"label": "c2pa.ai-disclosure", "data": disclosure_json()}],
            "ingredients": []
        }));
        let out = extract_ai_disclosure(&store, &ai_test_data(json!({
            "digital_source_type": {"code": "trainedAlgorithmicMedia", "label": "Generative AI", "basis": "signed_action"},
            "actions_completeness": {"all_actions_included": false, "statement": "omitted"},
            "actions": [
                {"action": "c2pa.created", "parameters": {"relatedAssertions": [reference]}, "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"},
                {"action": "c2pa.reviewed", "parameters": {}}
            ]
        })));
        assert_eq!(out["disclosures"][0]["model_name"], "Test Diffusion 1");
        assert_eq!(out["disclosures"][0]["applies_to"], json!([{"kind": "action", "action": "c2pa.created", "index": 0}]));
        assert_eq!(out["questions"]["original_generated"]["answer"], "yes");
        assert_eq!(out["questions"]["subsequent_ai_edits"]["answer"], "not_declared");
        assert_eq!(out["questions"]["publisher_disclosure"], json!({"answer": "yes", "count": 1}));
        assert_eq!(out["questions"]["established"]["answer"], "valid_untrusted");
        let keys: Vec<&str> = out.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        assert_eq!(keys, vec!["disclosures", "questions"]);
        let disclosure_keys: Vec<&str> = out["disclosures"][0].as_object().unwrap().keys().map(|k| k.as_str()).collect();
        assert_eq!(disclosure_keys, vec!["label", "scope", "model_type", "model_name", "model_identifier", "human_oversight_level", "scientific_domain", "applies_to"]);
        let question_keys: Vec<&str> = out["questions"].as_object().unwrap().keys().map(|k| k.as_str()).collect();
        assert_eq!(question_keys, vec!["original_generated", "subsequent_ai_edits", "ai_ingredients", "publisher_disclosure", "established"]);
    }

    #[test]
    fn ai_disclosure_answer_branches() {
        let store = ai_test_store(json!({"assertions": [], "ingredients": []}));
        let complete = extract_ai_disclosure(&store, &ai_test_data(json!({
            "actions_completeness": {"all_actions_included": true},
            "actions": [{"action": "c2pa.color_adjustments", "parameters": {}}]
        })));
        assert_eq!(complete["questions"]["subsequent_ai_edits"]["answer"], "no");
        let incomplete = extract_ai_disclosure(&store, &ai_test_data(json!({
            "actions_completeness": {"all_actions_included": false},
            "actions": [{"action": "c2pa.color_adjustments", "parameters": {}}]
        })));
        assert_eq!(incomplete["questions"]["subsequent_ai_edits"]["answer"], "not_declared");
        let edit = extract_ai_disclosure(&store, &ai_test_data(json!({
            "actions": [
                {"action": "c2pa.opened", "parameters": {}},
                {"action": "c2pa.edited", "parameters": {}, "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/compositeSynthetic"}
            ]
        })));
        assert_eq!(edit["questions"]["subsequent_ai_edits"]["answer"], "yes");
        assert_eq!(edit["questions"]["subsequent_ai_edits"]["actions"], json!(["c2pa.edited"]));
        for (code, answer) in [
            ("compositeWithTrainedAlgorithmicMedia", "partial"),
            ("compositeSynthetic", "partial"),
            ("algorithmicMedia", "no"),
            ("digitalCapture", "no"),
        ] {
            let out = extract_ai_disclosure(&store, &ai_test_data(json!({
                "digital_source_type": {"code": code, "label": code, "basis": "signed_action"}
            })));
            assert_eq!(out["questions"]["original_generated"]["answer"], answer);
        }
    }

    #[test]
    fn action_templates_and_agent_indexes_resolve_before_ai_answers() {
        let store = ai_test_store(json!({
            "assertions": [{
                "label": "c2pa.actions.v2",
                "data": {
                    "allActionsIncluded": true,
                    "softwareAgents": [{"name": "Firefly", "version": "1.0"}],
                    "templates": [{
                        "action": "c2pa.edited",
                        "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia",
                        "softwareAgentIndex": 0,
                        "parameters": {"templateOnly": "kept", "shared": "template"}
                    }],
                    "actions": [{"action": "c2pa.edited", "when": "2025-01-01T00:00:00Z", "parameters": {"shared": "action"}}]
                }
            }],
            "ingredients": []
        }));
        let out = extract_manifest_data(&store).expect("manifest data");
        assert_eq!(out["ai_disclosure"]["questions"]["subsequent_ai_edits"]["answer"], "yes");
        assert_eq!(out["ai_disclosure"]["questions"]["subsequent_ai_edits"]["agents"], json!(["Firefly"]));
        assert_eq!(out["actions"][0]["parameters"]["templateOnly"], "kept");
        assert_eq!(out["actions"][0]["parameters"]["shared"], "action");

        let direct_store = ai_test_store(json!({
            "assertions": [{
                "label": "c2pa.actions.v2",
                "data": {
                    "softwareAgents": [{"name": "Direct Editor"}],
                    "actions": [{
                        "action": "c2pa.edited",
                        "softwareAgentIndex": 0,
                        "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"
                    }]
                }
            }],
            "ingredients": []
        }));
        let direct = extract_manifest_data(&direct_store).expect("direct manifest data");
        assert_eq!(direct["actions"][0]["softwareAgent"]["name"], "Direct Editor");

        let snake_store = ai_test_store(json!({
            "assertions": [],
            "ingredients": [{"title": "ai-layer.png", "digital_source_type": "trainedAlgorithmicMedia"}]
        }));
        let snake = extract_manifest_data(&snake_store).expect("snake-case ingredient data");
        assert_eq!(snake["ingredients"][0]["digitalSourceType"], "trainedAlgorithmicMedia");
        assert_eq!(snake["ai_disclosure"]["questions"]["ai_ingredients"]["answer"], "yes");
    }

    #[test]
    fn ai_disclosure_established_uses_engine_store_verdict() {
        let mut invalid_store = ai_test_store(json!({"assertions": [], "ingredients": []}));
        invalid_store["validation_state"] = json!("Invalid");
        let invalid = extract_ai_disclosure(&invalid_store, &ai_test_data(json!({})));
        assert_eq!(invalid["questions"]["established"]["answer"], "invalid");

        let mut trusted_store = ai_test_store(json!({"assertions": [], "ingredients": []}));
        trusted_store["validation_state"] = json!("Trusted");
        let trusted = extract_ai_disclosure(&trusted_store, &ai_test_data(json!({})));
        assert_eq!(trusted["questions"]["established"]["answer"], "valid_trusted");
    }

    #[test]
    fn ai_disclosure_ingredient_instance_and_unreferenced_cases() {
        let reference = json!({"url": "self#jumbf=c2pa.assertions/c2pa.ai-disclosure__1", "hash": [1]});
        let store = ai_test_store(json!({
            "assertions": [{"label": "c2pa.ai-disclosure", "instance": 1, "data": disclosure_json()}],
            "ingredients": [{"title": "ai-layer.png", "relatedAssertions": [reference]}]
        }));
        let out = extract_ai_disclosure(&store, &ai_test_data(json!({})));
        assert_eq!(out["disclosures"][0]["label"], "c2pa.ai-disclosure__1");
        assert_eq!(out["disclosures"][0]["applies_to"], json!([{"kind": "ingredient", "title": "ai-layer.png", "index": 0}]));
        assert_eq!(out["questions"]["ai_ingredients"], json!({"answer": "yes", "ingredients": ["ai-layer.png"]}));

        let unreferenced_store = ai_test_store(json!({
            "assertions": [{"label": "c2pa.ai-disclosure", "data": disclosure_json()}],
            "ingredients": []
        }));
        let unreferenced = extract_ai_disclosure(&unreferenced_store, &ai_test_data(json!({})));
        assert_eq!(unreferenced["disclosures"][0]["applies_to"], json!([]));
    }

    #[test]
    fn linked_resources_rows_inherited_alg_and_key_order() {
        let store = ai_test_store(json!({
            "assertions": [{
                "label": "c2pa.linked-resource-integrity",
                "data": {
                    "allURIsIncluded": false,
                    "resources": {
                        "externalResources": [{"url": "https://example.com/a.bin", "alg": "sha256", "hash": [1], "dc:format": "application/octet-stream"}],
                        "relativeResources": [{"uri": "file:///part.tif", "hash": [2], "dc:format": "image/tiff"}],
                        "alg": "sha512"
                    }
                }
            }],
            "ingredients": []
        }));
        let out = extract_linked_resources(&store);
        assert_eq!(out["all_uris_included"], false);
        assert_eq!(out["check"], "not_performed");
        assert_eq!(out["resources"][0], json!({"kind": "external", "url": "https://example.com/a.bin", "alg": "sha256", "format": "application/octet-stream"}));
        assert_eq!(out["resources"][1], json!({"kind": "relative", "url": "file:///part.tif", "alg": "sha512", "format": "image/tiff"}));
        let keys: Vec<&str> = out.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        assert_eq!(keys, vec!["all_uris_included", "check", "resources"]);
        assert!(extract_linked_resources(&ai_test_store(json!({"assertions": [], "ingredients": []}))).is_null());
    }

    fn identity_store(assertions: Value, success: Value, informational: Value, failure: Value) -> Value {
        json!({
            "active_manifest": "m",
            "validation_results": {
                "activeManifest": {
                    "success": success,
                    "informational": informational,
                    "failure": failure
                }
            },
            "manifests": {
                "m": {
                    "title": "m.jpg",
                    "ingredients": [],
                    "assertions": assertions
                }
            }
        })
    }

    fn x509_identity_assertion() -> Value {
        json!({
            "label": "cawg.identity",
            "data": {
                "signer_payload": {
                    "sig_type": "cawg.x509.cose",
                    "referenced_assertions": [
                        {"url": "self#jumbf=c2pa.assertions/c2pa.actions.v2", "hash": [1], "alg": "sha256"},
                        {"url": "self#jumbf=c2pa.assertions/c2pa.hash.data", "hash": [2], "alg": "sha256"}
                    ]
                },
                "signature": [1, 2, 3]
            }
        })
    }

    #[test]
    fn identity_x509_fields_outcome_codes_and_key_order() {
        let url = "self#jumbf=/c2pa/urn:uuid:test/c2pa.assertions/cawg.identity";
        let store = identity_store(
            json!([x509_identity_assertion()]),
            json!([
                {"code": "cawg.x509.signature.validated", "url": url},
                {"code": "cawg.identity.well-formed", "url": url}
            ]),
            json!([]),
            json!([{"code": "cawg.x509.credential.untrusted", "url": url}]),
        );
        let out = extract_identity(&store);
        assert_eq!(out[0]["sig_type"], "cawg.x509.cose");
        assert_eq!(out[0]["kind"], "x509");
        assert_eq!(out[0]["outcome"], "untrusted");
        assert_eq!(out[0]["named_actor"], Value::Null);
        assert_eq!(out[0]["referenced_assertions"], json!(["c2pa.actions.v2", "c2pa.hash.data"]));
        assert_eq!(out[0]["codes"], json!(["cawg.identity.well-formed", "cawg.x509.credential.untrusted"]));
        let keys: Vec<&str> = out[0].as_object().unwrap().keys().map(|k| k.as_str()).collect();
        assert_eq!(keys, vec!["label", "sig_type", "kind", "referenced_assertions", "named_actor", "outcome", "codes"]);
    }

    #[test]
    fn identity_outcome_branches_and_generic_normalization() {
        let url = "self#jumbf=/c2pa/urn:uuid:test/c2pa.assertions/cawg.identity";
        let legacy = extract_identity(&identity_store(
            json!([x509_identity_assertion()]),
            json!([{"code": "cawg.identity.well-formed", "url": url}]),
            json!([]),
            json!([{"code": "signingCredential.untrusted", "url": url}]),
        ));
        assert_eq!(legacy[0]["outcome"], "untrusted");
        assert_eq!(legacy[0]["codes"], json!(["cawg.identity.well-formed", "cawg.x509.credential.untrusted"]));

        let trusted = extract_identity(&identity_store(
            json!([x509_identity_assertion()]),
            json!([{"code": "cawg.x509.credential.trusted", "url": url}, {"code": "cawg.identity.well-formed", "url": url}]),
            json!([]),
            json!([]),
        ));
        assert_eq!(trusted[0]["outcome"], "trusted");

        let invalid = extract_identity(&identity_store(
            json!([x509_identity_assertion()]),
            json!([]),
            json!([]),
            json!([{"code": "cawg.x509.signature.mismatch", "url": url}, {"code": "cawg.x509.credential.untrusted", "url": url}]),
        ));
        assert_eq!(invalid[0]["outcome"], "invalid");

        let well_formed = extract_identity(&identity_store(
            json!([x509_identity_assertion()]),
            json!([{"code": "cawg.identity.well-formed", "url": url}]),
            json!([]),
            json!([]),
        ));
        assert_eq!(well_formed[0]["outcome"], "well_formed");

        let unknown = extract_identity(&identity_store(json!([x509_identity_assertion()]), json!([]), json!([]), json!([])));
        assert_eq!(unknown[0]["outcome"], "unknown");
        assert_eq!(unknown[0]["codes"], json!([]));
    }

    #[test]
    fn identity_instances_scope_codes_and_do_not_leak() {
        let url = "self#jumbf=/c2pa/urn:uuid:test/c2pa.assertions/cawg.identity__1";
        let mut assertion = x509_identity_assertion();
        assertion["instance"] = json!(1);
        let store = identity_store(
            json!([assertion]),
            json!([{"code": "cawg.identity.well-formed", "url": url}]),
            json!([]),
            json!([{"code": "cawg.x509.signature.mismatch", "url": "self#jumbf=/c2pa/urn:uuid:test/c2pa.assertions/cawg.identity"}]),
        );
        let out = extract_identity(&store);
        assert_eq!(out[0]["label"], "cawg.identity__1");
        assert_eq!(out[0]["outcome"], "well_formed");
        assert_eq!(out[0]["codes"], json!(["cawg.identity.well-formed"]));

        let other = extract_identity(&identity_store(
            json!([x509_identity_assertion()]),
            json!([]),
            json!([]),
            json!([{"code": "cawg.x509.signature.mismatch", "url": url}]),
        ));
        assert_eq!(other[0]["outcome"], "unknown");
        assert_eq!(other[0]["codes"], json!([]));
    }

    #[test]
    fn identity_ica_named_actor_and_kind() {
        let url = "self#jumbf=/c2pa/urn:uuid:test/c2pa.assertions/cawg.identity";
        let ica = json!({
            "label": "cawg.identity",
            "data": {
                "issuer": "did:web:identity.example",
                "verifiedIdentities": [{
                    "type": "cawg.social_media",
                    "name": "Example Person",
                    "username": "example",
                    "uri": "https://social.example/example",
                    "provider": {"id": "https://social.example", "name": "Social Example"}
                }],
                "c2paAsset": {
                    "sig_type": "cawg.identity_claims_aggregation",
                    "referenced_assertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.hash.data"}]
                }
            }
        });
        let out = extract_identity(&identity_store(
            json!([ica]),
            json!([{"code": "cawg.ica.credential_valid", "url": url}]),
            json!([]),
            json!([]),
        ));
        assert_eq!(out[0]["kind"], "identity_claims_aggregation");
        assert_eq!(out[0]["outcome"], "trusted");
        assert_eq!(out[0]["named_actor"]["name"], "Example Person");
        assert_eq!(out[0]["named_actor"]["issuer"], "did:web:identity.example");
        assert_eq!(out[0]["named_actor"]["verified_identities"][0]["username"], "example");
        assert_eq!(out[0]["named_actor"]["verified_identities"][0]["provider"]["name"], "Social Example");

        let no_identity = extract_identity(&identity_store(json!([]), json!([]), json!([]), json!([])));
        assert_eq!(no_identity, json!([]));
    }

    /// The signed ingredient-related.jpg fixture carries a c2pa.ingredient
    /// assertion whose only AI evidence is a relatedAssertions reference to a
    /// c2pa.ai-disclosure.ingredient assertion. The engine's high-level
    /// projection drops that field; the end-to-end answer is possible only if
    /// the raw-box recovery in crate::jumbf reinjects it.
    #[tokio::test]
    async fn signed_fixture_recovers_ingredient_related_assertions() {
        let bytes = std::fs::read("../../fixtures/ingredient-related.jpg").expect("fixture");
        let anchors = crate::trust::Anchors {
            c2pa: String::new(),
            tsa: String::new(),
            itl: String::new(),
            config: String::new(),
            meta: json!({}),
            cpl: json!({}),
            softbinding: json!({}),
        };
        let outcome = read_c2pa_asset_from(&bytes, "image/jpeg", &anchors, "c2pa", ManifestSource::Embedded, false)
            .await
            .expect("read");
        let ai = outcome.result.get("c2pa_data").and_then(|d| d.get("ai_disclosure")).cloned().unwrap_or(json!({}));
        assert_eq!(
            ai.pointer("/questions/ai_ingredients/answer").and_then(|v| v.as_str()),
            Some("yes"),
            "recovered references must feed the ingredient answer: {ai}"
        );
        let applies = ai.pointer("/disclosures/0/applies_to").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        assert!(
            applies.iter().any(|t| t.get("kind").and_then(|v| v.as_str()) == Some("ingredient")
                && t.get("title").and_then(|v| v.as_str()) == Some("ai-layer.png")),
            "the disclosure must resolve its referencing ingredient: {applies:?}"
        );
        assert_eq!(
            ai.pointer("/questions/publisher_disclosure/answer").and_then(|v| v.as_str()),
            Some("not_declared"),
            "ingredient-scoped disclosure is not asset-level publisher disclosure: {ai}"
        );
    }

    /// The signed canonical-template.jpg fixture carries an actions.v2
    /// assertion whose template uses the CANONICAL `parameters` spelling.
    /// The engine's typed projection drops that key structurally (proven:
    /// an unknown same-length key patched into the bytes never appears in
    /// the projection), so the only path to the resolver is the raw-bytes
    /// recovery in crate::jumbf. This test is the proof the review asked
    /// for: parameters.relatedAssertions survives conversion and remains
    /// available to the resolver — end to end through read_c2pa_asset_from.
    #[tokio::test]
    async fn signed_fixture_canonical_template_parameters_reach_the_resolver() {
        let bytes = std::fs::read("tests/fixtures/canonical-template.jpg").expect("fixture");
        let anchors = crate::trust::Anchors {
            c2pa: String::new(),
            tsa: String::new(),
            itl: String::new(),
            config: String::new(),
            meta: json!({}),
            cpl: json!({}),
            softbinding: json!({"algorithms": {"com.adobe.trustmark.Q": {"id": 4, "type": "watermark"}}}),
        };
        let outcome = read_c2pa_asset_from(&bytes, "image/jpeg", &anchors, "c2pa", ManifestSource::Embedded, false)
            .await
            .expect("read");
        let data = outcome.result.get("c2pa_data").cloned().unwrap_or(json!({}));
        let actions = data.get("actions").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let bound = actions
            .iter()
            .find(|a| a.get("action").and_then(|v| v.as_str()) == Some("c2pa.watermarked.bound"))
            .expect("the watermarked.bound action is projected");
        let refs = bound
            .pointer("/parameters/relatedAssertions")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        assert!(
            refs.iter().any(|r| r
                .get("url")
                .and_then(|v| v.as_str())
                .map(|u| u.contains("c2pa.soft-binding"))
                .unwrap_or(false)),
            "canonical template parameters.relatedAssertions must survive conversion: {}",
            serde_json::to_string_pretty(&bound).unwrap()
        );
        // The template-declared agent index resolves through the ladder too.
        assert_eq!(
            bound.get("softwareAgent").and_then(|a| a.get("name")).and_then(|v| v.as_str()),
            Some("TemplateSigner"),
            "the template's softwareAgentIndex resolves on the resolved action"
        );
        // End to end: the recovered reference is exactly what soft-binding
        // attribution consumes, so the binding row carries the action.
        let bindings = data.get("soft_bindings").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let binding = bindings
            .iter()
            .find(|b| b.get("alg").and_then(|v| v.as_str()) == Some("com.adobe.trustmark.Q"))
            .expect("the soft-binding row is projected");
        assert_eq!(
            binding.get("watermarked_action").and_then(|v| v.as_str()),
            Some("bound"),
            "the attribution chain closes end to end: {bindings:?}"
        );
    }

    fn verification_row_label(state: &str, failure_codes: &[&str]) -> String {
        let validation = json!({
            "results": {
                "failure": failure_codes.iter().map(|code| json!({"code": code})).collect::<Vec<_>>(),
            }
        });
        let rows = format_provenance_with_validation(&json!({
            "basic_info": {},
            "signature_info": {},
            "validation_state": state,
            "actions": []
        }), Some(&validation));
        rows.iter()
            .find(|row| row.get("name").and_then(|v| v.as_str()) == Some("Verification"))
            .and_then(|row| row.get("verification"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    }

    #[test]
    fn verification_row_distinguishes_signature_asset_binding_and_trust_failures() {
        assert_eq!(verification_row_label("Invalid", &["claimSignature.mismatch"]), "Signature Invalid");
        assert_eq!(verification_row_label("Invalid", &["assertion.dataHash.mismatch"]), "Asset Binding Failed");
        assert_eq!(verification_row_label("Invalid", &["assertion.bmffHash.mismatch"]), "Asset Binding Failed");
        assert_eq!(verification_row_label("Invalid", &["signingCredential.untrusted"]), "Signer Not Trusted");
        assert_eq!(
            verification_row_label("Invalid", &["assertion.hashedURI.mismatch", "signingCredential.untrusted"]),
            "Validation Failed"
        );
        assert_eq!(
            verification_row_label("Invalid", &["signingCredential.untrusted", "assertion.hashedURI.mismatch"]),
            "Validation Failed"
        );
        assert_eq!(verification_row_label("Invalid", &["assertion.hashedURI.mismatch"]), "Validation Failed");
    }

    #[test]
    fn hard_asset_binding_requires_match_without_family_failure() {
        let validation_with = |success: &[&str], failure: &[&str], informational: &[&str]| json!({
            "results": {
                "success": success.iter().map(|code| json!({"code": code})).collect::<Vec<_>>(),
                "informational": informational.iter().map(|code| json!({"code": code})).collect::<Vec<_>>(),
                "failure": failure.iter().map(|code| json!({"code": code})).collect::<Vec<_>>(),
            }
        });
        assert!(has_valid_asset_binding(&validation_with(&["assertion.dataHash.match"], &[], &[])));
        assert!(has_valid_asset_binding(&validation_with(&["assertion.bmffHash.match"], &[], &[])));
        assert!(!has_valid_asset_binding(&validation_with(&[], &[], &[])));
        assert!(!has_valid_asset_binding(&validation_with(
            &["assertion.dataHash.match"],
            &["assertion.dataHash.mismatch"],
            &[],
        )));
        assert!(!has_valid_asset_binding(&validation_with(
            &["assertion.dataHash.match"],
            &[],
            &["assertion.dataHash.additionalExclusionsPresent"],
        )));
    }

    #[test]
    fn verification_row_without_detail_keeps_legacy_invalid_label() {
        let rows = format_provenance(&json!({
            "basic_info": {},
            "signature_info": {},
            "validation_state": "Invalid",
            "actions": []
        }));
        assert_eq!(
            rows.iter()
                .find(|row| row.get("name").and_then(|v| v.as_str()) == Some("Verification"))
                .and_then(|row| row.get("verification"))
                .and_then(|v| v.as_str()),
            Some("Signature Invalid")
        );
    }

}
