// Port of packages/core/src/soft-bindings.js — keep the two in lockstep.
//
// Two distinct signed declarations matter for durability: the
// c2pa.soft-binding ASSERTION (algorithm + binding value blocks) and the
// c2pa.watermarked[.bound|.unbound] ACTION (that watermarking happened, and
// whether for the purpose of creating a soft binding). Detection and
// recovery are NOT this layer — these entries are declarations in the
// signed record, nothing more.

use serde_json::{json, Value};

fn watermarked_action(actions: &[&Value]) -> Option<&'static str> {
    for action in actions {
        match action.get("action").and_then(|v| v.as_str()) {
            Some("c2pa.watermarked.bound") => return Some("bound"),
            Some("c2pa.watermarked.unbound") => return Some("unbound"),
            Some("c2pa.watermarked") => return Some("legacy"),
            _ => continue,
        }
    }
    None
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
    let watermarked = watermarked_action(&actions);
    let mut bindings = Vec::new();

    if let Some(Value::Array(assertions)) = c2pa_data.get("assertions") {
        for assertion in assertions {
            let label = assertion.get("label").and_then(|v| v.as_str()).unwrap_or("");
            if base_label(label) != "c2pa.soft-binding" {
                continue;
            }
            let data = assertion.get("data").cloned().unwrap_or(Value::Null);
            if !data.is_object() {
                bindings.push(json!({
                    "alg": null, "list_id": null, "type": null, "listed": false,
                    "name": null, "block_count": 0, "watermarked_action": watermarked,
                }));
                continue;
            }
            let alg = data.get("alg").and_then(|v| v.as_str());
            let listing = alg.and_then(|a| algorithms.get(a));
            let block_count = data.get("blocks").and_then(|v| v.as_array()).map(|b| b.len()).unwrap_or(0);
            bindings.push(json!({
                "alg": alg,
                "list_id": listing.and_then(|l| l.get("id")).cloned().unwrap_or(Value::Null),
                "type": listing.and_then(|l| l.get("type")).cloned().unwrap_or(Value::Null),
                "listed": listing.is_some(),
                "name": data.get("name").and_then(|v| v.as_str()),
                "block_count": block_count,
                "watermarked_action": watermarked,
            }));
        }
    }

    // A watermarked action with no soft-binding assertion is a malformed
    // manifest — but the declaration still happened, and hiding it would
    // misreport the signed record.
    if bindings.is_empty() && watermarked.is_some() {
        bindings.push(json!({
            "alg": null, "list_id": null, "type": null, "listed": false,
            "name": null, "block_count": 0, "watermarked_action": watermarked,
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
        let c = extract_soft_bindings(&json!({
            "assertions": [
                {"label": "c2pa.soft-binding", "data": {"alg": "com.adobe.trustmark.Q", "blocks": [{"scope": {}, "value": [1,2,3]}]}},
            ],
            "actions": [{"action": "c2pa.watermarked.bound"}],
        }), &index());
        assert_eq!(c.len(), 1);
        assert_eq!(c[0]["alg"], "com.adobe.trustmark.Q");
        assert_eq!(c[0]["list_id"], 4);
        assert_eq!(c[0]["type"], "watermark");
        assert_eq!(c[0]["listed"], true);
        assert_eq!(c[0]["block_count"], 1);
        assert_eq!(c[0]["watermarked_action"], "bound");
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
    fn orphaned_watermarked_action_surfaces_as_broken_declaration() {
        let c = extract_soft_bindings(&json!({
            "assertions": [],
            "actions": [{"action": "c2pa.watermarked.unbound"}],
        }), &index());
        assert_eq!(c.len(), 1);
        assert_eq!(c[0]["alg"], Value::Null);
        assert_eq!(c[0]["watermarked_action"], "unbound");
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
