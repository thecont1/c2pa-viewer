// Port of packages/core/src/conformance.js — Conforming Products List join,
// revocation diagnostics, and C2PA 2.5 bounded process timestamps. Output
// must be identical, same key order.

use serde_json::{json, Value};

// ---------------------------------------------------------------------------
// Conforming Products List join
// ---------------------------------------------------------------------------

// See the JS mirror for the rationale: the join key is the leaf subject
// common name, computed only when the chain is Trusted (CA-verified CN), and
// the result is a display aid, never a validation input.
pub fn conforming_product(cpl_index: &Value, signature_info: &Value, trust_state: Option<&str>) -> Value {
    if trust_state != Some("Trusted") {
        return Value::Null;
    }
    let Some(products) = cpl_index.get("products").and_then(|v| v.as_object()) else {
        return Value::Null;
    };
    let cn = signature_info
        .get("common_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if cn.is_empty() {
        return Value::Null;
    }
    let Some(hit) = products.get(&cn) else {
        return Value::Null;
    };
    json!({
        "name": hit.get("name").cloned().unwrap_or(Value::Null),
        "organization": hit.get("organization").cloned().unwrap_or(Value::Null),
        "assurance_level": hit.get("assurance_level").cloned().unwrap_or(Value::Null),
        "record_count": hit.get("record_count").cloned().unwrap_or(Value::Null),
        "matched_by": "signer_common_name",
    })
}

// ---------------------------------------------------------------------------
// Revocation diagnostics
// ---------------------------------------------------------------------------

// See the JS mirror: no live fetching; c2pa-wasm emits no ocsp codes and
// c2pa-rs reports ocsp.skipped — both mean "not checked".
const OCSP_PREFIX: &str = "signingCredential.ocsp.";

pub fn extract_revocation(store: &Value) -> Value {
    let mut codes: Vec<String> = Vec::new();
    if let Some(active) = store
        .get("validation_results")
        .and_then(|v| v.get("activeManifest"))
    {
        for bucket in ["success", "informational", "failure"] {
            if let Some(Value::Array(entries)) = active.get(bucket) {
                for entry in entries {
                    if let Some(code) = entry.get("code").and_then(|v| v.as_str()) {
                        // See the JS mirror: ocsp.skipped is a non-portable
                        // c2pa-rs artifact meaning "not checked" — the status
                        // field encodes that, so it is excluded here.
                        if code.starts_with(OCSP_PREFIX)
                            && code != format!("{OCSP_PREFIX}skipped")
                            && !codes.iter().any(|c| c == code)
                        {
                            codes.push(code.to_string());
                        }
                    }
                }
            }
        }
    }
    let has = |suffix: &str| codes.iter().any(|c| c == &format!("{OCSP_PREFIX}{suffix}"));
    let status = if has("revoked") {
        "revoked"
    } else if has("unknown") || has("inaccessible") {
        "unknown"
    } else if has("notRevoked") {
        "not_revoked"
    } else {
        "not_checked"
    };
    json!({
        "status": status,
        "detail_codes": codes,
    })
}

// ---------------------------------------------------------------------------
// Bounded process timestamps (C2PA 2.5)
// ---------------------------------------------------------------------------

fn bounded_time(raw: &Value) -> Option<(String, &'static str)> {
    if let Some(s) = raw.as_str() {
        return Some((s.to_string(), "absolute"));
    }
    let value = raw.get("value").and_then(|v| v.as_str())?;
    // The spec default is absolute ONLY when the type is omitted — a present
    // but unrecognized type is not an absolute timestamp, and publishing it
    // as one would invent precision the signer never declared. The invalid
    // endpoint is omitted; a valid endpoint on the same assertion survives
    // because each field is parsed independently.
    match raw.get("timeStampType") {
        None => Some((value.to_string(), "absolute")),
        Some(kind) => match kind.as_str() {
            Some("absolute") => Some((value.to_string(), "absolute")),
            Some("lowerBound") => Some((value.to_string(), "lowerBound")),
            Some("upperBound") => Some((value.to_string(), "upperBound")),
            _ => None,
        },
    }
}

pub fn extract_bounded_times(store: &Value) -> Value {
    let Some(active) = store.get("active_manifest").and_then(|v| v.as_str()) else {
        return Value::Null;
    };
    let Some(manifest) = store.get("manifests").and_then(|m| m.get(active)) else {
        return Value::Null;
    };
    let mut ranges: Vec<Value> = Vec::new();
    if let Some(Value::Array(assertions)) = manifest.get("assertions") {
        for assertion in assertions {
            let Some(metadata) = assertion.get("data").and_then(|d| d.get("metadata")) else {
                continue;
            };
            if !metadata.is_object() {
                continue;
            }
            let start = bounded_time(metadata.get("processStart").unwrap_or(&Value::Null));
            let end = bounded_time(metadata.get("processEnd").unwrap_or(&Value::Null));
            if start.is_none() && end.is_none() {
                continue;
            }
            ranges.push(json!({
                "label": assertion.get("label").cloned().unwrap_or(Value::Null),
                "start": start.as_ref().map(|(v, _)| json!(v)).unwrap_or(Value::Null),
                "start_type": start.as_ref().map(|(_, t)| json!(t)).unwrap_or(Value::Null),
                "end": end.as_ref().map(|(v, _)| json!(v)).unwrap_or(Value::Null),
                "end_type": end.as_ref().map(|(_, t)| json!(t)).unwrap_or(Value::Null),
            }));
        }
    }
    if ranges.is_empty() {
        return Value::Null;
    }
    json!({ "ranges": ranges })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpl_join_requires_trusted_state() {
        let index = json!({"products": {"pixel camera": {"name": "Pixel Camera", "organization": "Google LLC", "assurance_level": 2, "record_count": 3}}});
        let sig = json!({"common_name": "Pixel Camera"});
        let hit = conforming_product(&index, &sig, Some("Trusted"));
        assert_eq!(hit["name"], "Pixel Camera");
        assert_eq!(hit["assurance_level"], 2);
        assert_eq!(hit["record_count"], 3);
        assert_eq!(hit["matched_by"], "signer_common_name");
        assert_eq!(conforming_product(&index, &sig, Some("Valid")), Value::Null);
        assert_eq!(conforming_product(&index, &sig, None), Value::Null);
        assert_eq!(conforming_product(&index, &json!({"common_name": "nobody"}), Some("Trusted")), Value::Null);
    }

    #[test]
    fn revocation_status_precedence() {
        let store = |codes: Vec<&str>| {
            let failure: Vec<Value> = codes.iter().map(|c| json!({"code": c})).collect();
            json!({"validation_results": {"activeManifest": {"failure": failure}}})
        };
        let skipped = extract_revocation(&store(vec!["signingCredential.ocsp.skipped"]));
        assert_eq!(skipped["status"], "not_checked");
        assert_eq!(skipped["detail_codes"], json!([]));
        assert_eq!(extract_revocation(&store(vec![]))["status"], "not_checked");
        assert_eq!(extract_revocation(&store(vec!["signingCredential.ocsp.notRevoked"]))["status"], "not_revoked");
        assert_eq!(extract_revocation(&store(vec!["signingCredential.ocsp.notRevoked", "signingCredential.ocsp.revoked"]))["status"], "revoked");
        assert_eq!(extract_revocation(&store(vec!["signingCredential.ocsp.unknown"]))["status"], "unknown");
    }

    #[test]
    fn bounded_times_scalar_and_map_forms() {
        let store = json!({
            "active_manifest": "m",
            "manifests": {"m": {"assertions": [
                {"label": "c2pa.actions.v2", "data": {"metadata": {
                    "processStart": {"value": "2026-03-03T14:00:00Z", "timeStampType": "lowerBound"},
                    "processEnd": "2026-03-03T14:30:00Z"
                }}},
                {"label": "c2pa.hash.data", "data": {}}
            ]}}
        });
        let out = extract_bounded_times(&store);
        assert_eq!(out["ranges"][0]["start"], "2026-03-03T14:00:00Z");
        assert_eq!(out["ranges"][0]["start_type"], "lowerBound");
        assert_eq!(out["ranges"][0]["end"], "2026-03-03T14:30:00Z");
        assert_eq!(out["ranges"][0]["end_type"], "absolute");
        let empty = json!({"active_manifest": "m", "manifests": {"m": {"assertions": []}}});
        assert_eq!(extract_bounded_times(&empty), Value::Null);
    }

    #[test]
    fn unrecognized_timestamp_type_is_never_absolute() {
        // lockstep with conformance-regression.mjs: a present invalid type
        // omits only that endpoint; omission defaults absolute; explicit
        // absolute parses.
        let store = json!({
            "active_manifest": "m",
            "manifests": {"m": {"assertions": [
                {"label": "c2pa.actions.v2", "data": {"metadata": {
                    "processStart": {"value": "2026-03-03T14:00:00Z", "timeStampType": "lowerbound"},
                    "processEnd": {"value": "2026-03-03T14:30:00Z", "timeStampType": "upperBound"}
                }}}
            ]}}
        });
        let out = extract_bounded_times(&store);
        assert_eq!(out["ranges"][0]["start"], Value::Null, "the invalid endpoint is omitted");
        assert_eq!(out["ranges"][0]["start_type"], Value::Null);
        assert_eq!(out["ranges"][0]["end"], "2026-03-03T14:30:00Z", "the valid endpoint survives");
        assert_eq!(out["ranges"][0]["end_type"], "upperBound");

        let explicit = json!({
            "active_manifest": "m",
            "manifests": {"m": {"assertions": [
                {"label": "x", "data": {"metadata": {
                    "processStart": {"value": "2026-03-03T14:00:00Z", "timeStampType": "absolute"}
                }}}
            ]}}
        });
        assert_eq!(extract_bounded_times(&explicit)["ranges"][0]["start_type"], "absolute");

        let omitted = json!({
            "active_manifest": "m",
            "manifests": {"m": {"assertions": [
                {"label": "x", "data": {"metadata": {
                    "processStart": {"value": "2026-03-03T14:00:00Z"}
                }}}
            ]}}
        });
        assert_eq!(extract_bounded_times(&omitted)["ranges"][0]["start_type"], "absolute");
    }
}
