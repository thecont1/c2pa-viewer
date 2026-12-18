// Port of packages/core/src/soft-bindings.js — keep the two in lockstep.
//
// Two distinct signed declarations matter for durability: the
// c2pa.soft-binding ASSERTION (algorithm + binding value blocks) and the
// c2pa.watermarked[.bound|.unbound] ACTION (that watermarking happened, and
// whether for the purpose of creating a soft binding). Detection and
// recovery are NOT this layer — these entries are declarations in the
// signed record, nothing more.

use serde_json::{json, Value};

// c2pa.watermarked[.bound|.unbound] action kinds, in the spec's reading:
// bound means the watermark was inserted for the purpose of creating a soft
// binding, unbound means watermarking explicitly without one. Attribution to
// a specific soft-binding assertion exists ONLY through the action's
// parameters.relatedAssertions hashed URIs — the spec's validation rules
// resolve those references within the manifest, and nothing else in the
// signed record establishes the link.
fn watermarked_kind(action: &Value) -> Option<&'static str> {
    match action.get("action").and_then(|v| v.as_str()) {
        Some("c2pa.watermarked.bound") => Some("bound"),
        Some("c2pa.watermarked.unbound") => Some("unbound"),
        Some("c2pa.watermarked") => Some("legacy"),
        _ => None,
    }
}

// Assertion labels inside a relatedAssertions hashed URI — the same
// self#jumbf=...c2pa.assertions/<label> shape c2pa_extract resolves for
// AI-disclosure references. Kept as a small local copy so this module stays
// dependency-free; the parsing rule is identical in both lanes.
fn assertion_label_from_url(url: Option<&str>) -> Option<String> {
    let url = url?;
    let marker = "c2pa.assertions/";
    let label = url
        .rfind(marker)
        .map(|at| &url[at + marker.len()..])
        .unwrap_or(url)
        .trim_end_matches('/');
    if label.is_empty() { None } else { Some(label.to_string()) }
}

fn action_related_labels(action: &Value) -> Vec<String> {
    action
        .get("parameters")
        .and_then(|p| p.get("relatedAssertions"))
        .and_then(|v| v.as_array())
        .map(|refs| {
            refs.iter()
                .filter_map(|r| assertion_label_from_url(r.get("url").and_then(|v| v.as_str())))
                .collect()
        })
        .unwrap_or_default()
}

// Both lanes already flatten the actions assertions into c2pa_data.actions
// with the v2-supersedes-v1 selection applied — reading that array keeps
// this extraction inherently consistent across engines.
fn action_list<'a>(c2pa_data: &'a Value) -> Vec<&'a Value> {
    match c2pa_data.get("actions") {
        Some(Value::Array(actions)) => actions.iter().collect(),
        _ => Vec::new(),
    }
}

// Assertion labels carry an instance suffix (c2pa.soft-binding__1) when a
// manifest has more than one of the same kind.
fn base_label(label: &str) -> &str {
    match label.find("__") {
        Some(idx) if label[idx + 2..].chars().all(|c| c.is_ascii_digit()) && idx + 2 < label.len() => &label[..idx],
        _ => label,
    }
}

pub fn extract_soft_bindings(c2pa_data: &Value, algorithm_index: &Value) -> Vec<Value> {
    let empty = json!({});
    let algorithms = algorithm_index.get("algorithms").unwrap_or(&empty);
    let actions = action_list(c2pa_data);

    // Collect the soft-binding assertions with their full instance-aware
    // labels first — row identity IS the assertion label, and attribution
    // matches on it exactly (c2pa.soft-binding__1 is a different assertion
    // than c2pa.soft-binding).
    let mut rows: Vec<(String, Value)> = Vec::new();
    if let Some(Value::Array(assertions)) = c2pa_data.get("assertions") {
        for assertion in assertions {
            let label = assertion.get("label").and_then(|v| v.as_str()).unwrap_or("");
            if base_label(label) != "c2pa.soft-binding" {
                continue;
            }
            let data = assertion.get("data").cloned().unwrap_or(Value::Null);
            let alg = data.get("alg").and_then(|v| v.as_str());
            let listing = alg.and_then(|a| algorithms.get(a));
            let block_count = data.get("blocks").and_then(|v| v.as_array()).map(|b| b.len()).unwrap_or(0);
            rows.push((label.to_string(), json!({
                "alg": if data.is_object() { alg.map(Value::from).unwrap_or(Value::Null) } else { Value::Null },
                "list_id": listing.and_then(|l| l.get("id")).cloned().unwrap_or(Value::Null),
                "type": listing.and_then(|l| l.get("type")).cloned().unwrap_or(Value::Null),
                "listed": listing.is_some(),
                "name": data.get("name").and_then(|v| v.as_str()),
                "block_count": block_count,
                "watermarked_action": Value::Null,
            })));
        }
    }

    // Attribute actions to binding rows ONLY through explicit
    // parameters.relatedAssertions references — ordering or co-presence in
    // the same manifest establishes nothing. Unbound actions are never
    // attributed: the kind means watermarking without a soft binding, so
    // attaching one to a binding row would contradict the declaration. An
    // action referencing an absent assertion never attributes either (the
    // spec rejects such claims as malformed, but extraction still reports
    // what the record says).
    let mut unattributed: Vec<&'static str> = Vec::new();
    for action in &actions {
        let Some(kind) = watermarked_kind(action) else { continue };
        let mut attributed = false;
        if kind != "unbound" {
            let refs = action_related_labels(action);
            for (label, row) in rows.iter_mut() {
                if refs.iter().any(|r| r == label) {
                    // A bound reference outranks a legacy one; otherwise the
                    // first attribution stands.
                    let current = row.get("watermarked_action").cloned().unwrap_or(Value::Null);
                    let replace = current.is_null() || (kind == "bound" && current == "legacy");
                    if replace {
                        if let Value::Object(map) = row {
                            map.insert("watermarked_action".into(), kind.into());
                        }
                    }
                    attributed = true;
                }
            }
        }
        if !attributed {
            unattributed.push(kind);
        }
    }

    let mut bindings: Vec<Value> = rows.into_iter().map(|(_, row)| row).collect();

    // Actions the record does not link to any binding still appear — as
    // their own rows, never smeared across binding rows. An unbound-only
    // action with no assertion is a VALID declaration (unbound means
    // watermarking without a soft binding); a bound or legacy action with
    // no assertion is the spec's assertion.action.softBindingMissing case —
    // either way the declaration happened and extraction reports it.
    for kind in unattributed {
        bindings.push(json!({
            "alg": null, "list_id": null, "type": null, "listed": false,
            "name": null, "block_count": 0, "watermarked_action": kind,
        }));
    }

    bindings
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index() -> Value {
        json!({"algorithms": {"com.adobe.trustmark.Q": {"id": 4, "type": "watermark", "media": ["image"]}}})
    }

    #[test]
    fn no_declarations_yields_empty() {
        let c = extract_soft_bindings(&json!({"assertions": []}), &index());
        assert!(c.is_empty());
    }

    #[test]
    fn listed_watermark_binding_extracts() {
        // the canonical spec form: the bound action carries an explicit
        // parameters.relatedAssertions reference to the binding assertion
        let c = extract_soft_bindings(&json!({
            "assertions": [
                {"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": [{"scope": {}, "value": [1,2,3]}]}},
            ],
            "actions": [{"action": "c2pa.watermarked.bound", "parameters": {"relatedAssertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.soft-binding"}]}}],
        }), &index());
        assert_eq!(c.len(), 1, "an attributed action joins the binding row — no standalone row");
        assert_eq!(c[0]["alg"], "com.adobe.trustmark.Q");
        assert_eq!(c[0]["list_id"], 4);
        assert_eq!(c[0]["type"], "watermark");
        assert_eq!(c[0]["listed"], true);
        assert_eq!(c[0]["block_count"], 1);
        assert_eq!(c[0]["watermarked_action"], "bound");
    }

    #[test]
    fn unreferenced_action_stays_separate_from_the_binding() {
        // the terse-producer form: no relatedAssertions, so the record
        // establishes no link — the binding row carries no action and the
        // action surfaces as its own row
        let c = extract_soft_bindings(&json!({
            "assertions": [
                {"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": [{"scope": {}, "value": [1,2,3]}]}},
            ],
            "actions": [{"action": "c2pa.watermarked.bound"}],
        }), &index());
        assert_eq!(c.len(), 2);
        assert_eq!(c[0]["alg"], "com.adobe.trustmark.Q");
        assert_eq!(c[0]["watermarked_action"], Value::Null);
        assert_eq!(c[1]["alg"], Value::Null);
        assert_eq!(c[1]["watermarked_action"], "bound");
    }

    #[test]
    fn unbound_action_never_attributes_even_when_it_comes_first() {
        // the review scenario: an unbound action preceding a bound action
        // that references the assertion must not paint the binding unbound
        let c = extract_soft_bindings(&json!({
            "assertions": [
                {"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": [{"scope": {}, "value": [1,2,3]}]}},
            ],
            "actions": [
                {"action": "c2pa.watermarked.unbound"},
                {"action": "c2pa.watermarked.bound", "parameters": {"relatedAssertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.soft-binding"}]}},
            ],
        }), &index());
        assert_eq!(c.len(), 2);
        assert_eq!(c[0]["watermarked_action"], "bound", "the explicit reference attributes");
        assert_eq!(c[1]["watermarked_action"], "unbound");
        assert_eq!(c[1]["alg"], Value::Null, "the unbound action is its own row");
    }

    #[test]
    fn instance_suffixed_references_hit_only_the_named_assertion() {
        let c = extract_soft_bindings(&json!({
            "assertions": [
                {"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": []}},
                {"label": "c2pa.soft-binding__1", "data": {"alg": "com.adobe.trustmark.P", "blocks": []}},
            ],
            "actions": [{"action": "c2pa.watermarked.bound", "parameters": {"relatedAssertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.soft-binding__1"}]}}],
        }), &index());
        assert_eq!(c.len(), 2, "the attributed action joins its row — no standalone");
        assert_eq!(c[0]["watermarked_action"], Value::Null, "the first binding is not referenced");
        assert_eq!(c[1]["watermarked_action"], "bound", "the second binding carries the action");
    }

    #[test]
    fn legacy_reference_attributes_and_bound_outranks_it() {
        let legacy_only = extract_soft_bindings(&json!({
            "assertions": [{"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": []}}],
            "actions": [{"action": "c2pa.watermarked", "parameters": {"relatedAssertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.soft-binding"}]}}],
        }), &index());
        assert_eq!(legacy_only[0]["watermarked_action"], "legacy");

        let both = extract_soft_bindings(&json!({
            "assertions": [{"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": []}}],
            "actions": [
                {"action": "c2pa.watermarked", "parameters": {"relatedAssertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.soft-binding"}]}},
                {"action": "c2pa.watermarked.bound", "parameters": {"relatedAssertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.soft-binding"}]}},
            ],
        }), &index());
        assert_eq!(both.len(), 1, "both actions attribute to the same row");
        assert_eq!(both[0]["watermarked_action"], "bound", "bound outranks legacy on the same row");
    }

    #[test]
    fn unlisted_alg_is_reported_not_dropped() {
        let c = extract_soft_bindings(&json!({
            "assertions": [{"label": "c2pa.soft-binding", "data": {"alg": "com.example.unknown", "blocks": []}}]
        }), &index());
        assert_eq!(c.len(), 1);
        assert_eq!(c[0]["listed"], false);
        assert_eq!(c[0]["list_id"], Value::Null);
    }

    #[test]
    fn unbound_action_without_assertion_is_a_valid_standalone_declaration() {
        // unbound MEANS watermarking without a soft binding — no assertion
        // is required, and the row is not a broken declaration
        let c = extract_soft_bindings(&json!({
            "assertions": [],
            "actions": [{"action": "c2pa.watermarked.unbound"}],
        }), &index());
        assert_eq!(c.len(), 1);
        assert_eq!(c[0]["alg"], Value::Null);
        assert_eq!(c[0]["watermarked_action"], "unbound");
    }

    #[test]
    fn bound_action_without_assertion_still_surfaces() {
        // the spec's assertion.action.softBindingMissing case — invalid
        // claim, but the declaration happened and extraction reports it
        let c = extract_soft_bindings(&json!({
            "assertions": [],
            "actions": [{"action": "c2pa.watermarked.bound"}],
        }), &index());
        assert_eq!(c.len(), 1);
        assert_eq!(c[0]["alg"], Value::Null);
        assert_eq!(c[0]["watermarked_action"], "bound");
    }

    #[test]
    fn legacy_watermarked_action_maps_legacy() {
        let c = extract_soft_bindings(&json!({
            "assertions": [],
            "actions": [{"action": "c2pa.watermarked"}],
        }), &index());
        assert_eq!(c.len(), 1);
        assert_eq!(c[0]["watermarked_action"], "legacy");
    }
}
