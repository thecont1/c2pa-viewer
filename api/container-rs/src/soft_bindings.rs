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

// Assertion labels inside a relatedAssertions hashed URI, with the
// manifest identity validated BEFORE attribution. Two reference shapes are
// local to the manifest under extraction:
//
//   self#jumbf=c2pa.assertions/<label>                      — relative
//   self#jumbf=/c2pa/<manifest>/c2pa.assertions/<label>     — absolute
//
// The absolute form names its manifest, and the trailing label is evidence
// only when that manifest IS the active one: a reference into a foreign
// manifest whose trailing label happens to match a local binding asserts
// nothing about the local assertion. Unparseable references never attribute
// either — the action still surfaces as its own row, so nothing is hidden.
fn local_assertion_label(url: Option<&str>, active_manifest: Option<&str>) -> Option<String> {
    let url = url?;
    // The reference path is everything after jumbf= when the hashed-uri
    // fragment shape is present, otherwise the whole string.
    let path = match url.find("jumbf=") {
        Some(at) => &url[at + 6..],
        None => url,
    };
    let path = path.trim_end_matches('/');
    // Relative: c2pa.assertions/<label> with no further structure.
    if let Some(rest) = path.strip_prefix("c2pa.assertions/") {
        if !rest.is_empty() && !rest.contains('/') {
            return Some(rest.to_string());
        }
        return None;
    }
    // Absolute: /c2pa/<manifest>/c2pa.assertions/<label> — exactly those
    // four segments, and the manifest must be the active one.
    let segments: Vec<&str> = path.split('/').collect();
    if segments.len() == 5
        && segments[0].is_empty()
        && segments[1] == "c2pa"
        && segments[3] == "c2pa.assertions"
        && !segments[2].is_empty()
        && !segments[4].is_empty()
    {
        match active_manifest {
            Some(active) if active == segments[2] => return Some(segments[4].to_string()),
            _ => return None,
        }
    }
    None
}

fn action_related_labels(action: &Value, active_manifest: Option<&str>) -> Vec<String> {
    action
        .get("parameters")
        .and_then(|p| p.get("relatedAssertions"))
        .and_then(|v| v.as_array())
        .map(|refs| {
            refs.iter()
                .filter_map(|r| local_assertion_label(r.get("url").and_then(|v| v.as_str()), active_manifest))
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

pub fn extract_soft_bindings(
    c2pa_data: &Value,
    algorithm_index: &Value,
    active_manifest: Option<&str>,
) -> Vec<Value> {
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
            // The join key is the instance-aware display label: the SDK can
            // split a repeated assertion into a base label and a separate
            // positive instance, and the bare base would collapse distinct
            // assertions onto one key — smearing any attribution across all
            // of them. Idempotent for projections that already fold the
            // instance in: a suffixed label passes through unchanged.
            let label = crate::c2pa_extract::display_assertion_label(assertion);
            if base_label(&label) != "c2pa.soft-binding" {
                continue;
            }
            let data = assertion.get("data").cloned().unwrap_or(Value::Null);
            let alg = data.get("alg").and_then(|v| v.as_str());
            let listing = alg.and_then(|a| algorithms.get(a));
            let block_count = data.get("blocks").and_then(|v| v.as_array()).map(|b| b.len()).unwrap_or(0);
            rows.push((label.clone(), json!({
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
            let refs = action_related_labels(action, active_manifest);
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
        let c = extract_soft_bindings(&json!({"assertions": []}), &index(), Some("self"));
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
        }), &index(), Some("self"));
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
        }), &index(), Some("self"));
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
        }), &index(), Some("self"));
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
        }), &index(), Some("self"));
        assert_eq!(c.len(), 2, "the attributed action joins its row — no standalone");
        assert_eq!(c[0]["watermarked_action"], Value::Null, "the first binding is not referenced");
        assert_eq!(c[1]["watermarked_action"], "bound", "the second binding carries the action");
    }

    #[test]
    fn legacy_reference_attributes_and_bound_outranks_it() {
        let legacy_only = extract_soft_bindings(&json!({
            "assertions": [{"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": []}}],
            "actions": [{"action": "c2pa.watermarked", "parameters": {"relatedAssertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.soft-binding"}]}}],
        }), &index(), Some("self"));
        assert_eq!(legacy_only[0]["watermarked_action"], "legacy");

        let both = extract_soft_bindings(&json!({
            "assertions": [{"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": []}}],
            "actions": [
                {"action": "c2pa.watermarked", "parameters": {"relatedAssertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.soft-binding"}]}},
                {"action": "c2pa.watermarked.bound", "parameters": {"relatedAssertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.soft-binding"}]}},
            ],
        }), &index(), Some("self"));
        assert_eq!(both.len(), 1, "both actions attribute to the same row");
        assert_eq!(both[0]["watermarked_action"], "bound", "bound outranks legacy on the same row");
    }

    #[test]
    fn unlisted_alg_is_reported_not_dropped() {
        let c = extract_soft_bindings(&json!({
            "assertions": [{"label": "c2pa.soft-binding", "data": {"alg": "com.example.unknown", "blocks": []}}]
        }), &index(), Some("self"));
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
        }), &index(), Some("self"));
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
        }), &index(), Some("self"));
        assert_eq!(c.len(), 1);
        assert_eq!(c[0]["alg"], Value::Null);
        assert_eq!(c[0]["watermarked_action"], "bound");
    }

    #[test]
    fn split_label_and_instance_form_matches_suffixed_references() {
        // the SDK's split representation: base label + separate positive
        // instance. The reference targets c2pa.soft-binding__1 — it must
        // attribute to the SECOND assertion only.
        let c = extract_soft_bindings(&json!({
            "assertions": [
                {"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": []}},
                {"label": "c2pa.soft-binding", "instance": 1, "data": {"alg": "com.adobe.trustmark.P", "blocks": []}},
            ],
            "actions": [{"action": "c2pa.watermarked.bound", "parameters": {"relatedAssertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.soft-binding__1"}]}}],
        }), &index(), Some("self"));
        assert_eq!(c.len(), 2, "the attributed action joins its row — no standalone");
        assert_eq!(c[0]["watermarked_action"], Value::Null, "the first binding is not referenced");
        assert_eq!(c[1]["watermarked_action"], "bound", "the split-form second instance carries the action");
    }

    #[test]
    fn already_suffixed_label_form_matches_without_instance() {
        // the pre-suffixed form: the label itself carries the suffix and no
        // instance field exists — the same reference attributes the same way.
        let c = extract_soft_bindings(&json!({
            "assertions": [
                {"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": []}},
                {"label": "c2pa.soft-binding__1", "data": {"alg": "com.adobe.trustmark.P", "blocks": []}},
            ],
            "actions": [{"action": "c2pa.watermarked.bound", "parameters": {"relatedAssertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.soft-binding__1"}]}}],
        }), &index(), Some("self"));
        assert_eq!(c[0]["watermarked_action"], Value::Null);
        assert_eq!(c[1]["watermarked_action"], "bound");
    }

    #[test]
    fn non_positive_instance_does_not_suffix_the_join_key() {
        // a zero or absent instance is not a spec suffix: the assertion IS
        // the bare label, and a bare reference attributes to it.
        let c = extract_soft_bindings(&json!({
            "assertions": [
                {"label": "c2pa.soft-binding", "instance": 0, "data": {"alg": "com.adobe.trustmark.Q", "blocks": []}},
            ],
            "actions": [{"action": "c2pa.watermarked.bound", "parameters": {"relatedAssertions": [{"url": "self#jumbf=c2pa.assertions/c2pa.soft-binding"}]}}],
        }), &index(), Some("self"));
        assert_eq!(c.len(), 1);
        assert_eq!(c[0]["watermarked_action"], "bound");
    }

    #[test]
    fn absolute_reference_to_active_manifest_attributes() {
        let c = extract_soft_bindings(&json!({
            "assertions": [
                {"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": []}},
            ],
            "actions": [{"action": "c2pa.watermarked.bound", "parameters": {"relatedAssertions": [{"url": "self#jumbf=/c2pa/self/c2pa.assertions/c2pa.soft-binding"}]}}],
        }), &index(), Some("self"));
        assert_eq!(c.len(), 1, "the active-manifest absolute reference attributes");
        assert_eq!(c[0]["watermarked_action"], "bound");
    }

    #[test]
    fn foreign_manifest_reference_never_attributes_even_when_label_matches() {
        // the trailing label is identical to the local binding's — but the
        // reference points into a foreign manifest, so it asserts nothing
        // about the local assertion.
        let c = extract_soft_bindings(&json!({
            "assertions": [
                {"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": []}},
            ],
            "actions": [{"action": "c2pa.watermarked.bound", "parameters": {"relatedAssertions": [{"url": "self#jumbf=/c2pa/urn:uuid:foreign/c2pa.assertions/c2pa.soft-binding"}]}}],
        }), &index(), Some("self"));
        assert_eq!(c.len(), 2, "the action stays unattributed — its own row");
        assert_eq!(c[0]["watermarked_action"], Value::Null);
        assert_eq!(c[1]["watermarked_action"], "bound");
        assert_eq!(c[1]["alg"], Value::Null);
    }

    #[test]
    fn unparseable_reference_never_attributes() {
        let c = extract_soft_bindings(&json!({
            "assertions": [
                {"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": []}},
            ],
            "actions": [{"action": "c2pa.watermarked.bound", "parameters": {"relatedAssertions": [{"url": "c2pa.soft-binding"}]}}],
        }), &index(), Some("self"));
        assert_eq!(c.len(), 2, "a bare label is not a reference — no attribution");
        assert_eq!(c[0]["watermarked_action"], Value::Null);
    }

    #[test]
    fn legacy_watermarked_action_maps_legacy() {
        let c = extract_soft_bindings(&json!({
            "assertions": [],
            "actions": [{"action": "c2pa.watermarked"}],
        }), &index(), Some("self"));
        assert_eq!(c.len(), 1);
        assert_eq!(c[0]["watermarked_action"], "legacy");
    }
}
