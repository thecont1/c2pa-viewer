// Port of packages/core/src/trust.js — trust-profile reads + SSRF scan.

use serde_json::{json, Value};

use crate::ssrf::is_blocked_host;

#[derive(Clone)]
pub struct Anchors {
    pub c2pa: String,
    pub tsa: String,
    pub itl: String,
    pub config: String,
    pub meta: serde_json::Value,
    pub cpl: serde_json::Value,
    pub softbinding: serde_json::Value,
}

/// scanUrlLiterals — find http(s):// literals in the asset bytes and check
/// their hosts against the SSRF guard. Mirrors the manual byte scan.
pub fn has_blocked_remote_url(bytes: &[u8]) -> bool {
    let n = bytes.len();
    if n < 9 {
        return false;
    }
    let lc = |c: u8| if c.is_ascii_uppercase() { c + 0x20 } else { c };
    let mut i = 0usize;
    while i + 8 < n {
        if lc(bytes[i]) == b'h' {
            let is_http = lc(bytes[i + 1]) == b't' && lc(bytes[i + 2]) == b't' && lc(bytes[i + 3]) == b'p';
            let is_https = is_http && lc(bytes[i + 4]) == b's';
            let sep = if is_https { 5 } else { 4 };
            // The separator must accept backslash-mixed forms: JSON producers
            // may escape slashes as \/. After the colon, skip any run of /
            // and \ — including an EMPTY run. The WHATWG parser treats every
            // one of these as an authority for special schemes: //, \/, \, a
            // single slash, and even zero separators (http:127.0.0.1 parses
            // to host 127.0.0.1). Requiring the colon only costs a few extra
            // URL parses on prose — cheap, and a blocked hit only DISABLES
            // remote fetching, which is the fail-safe direction.
            if is_http && bytes[i + sep] == b':' {
                let mut k = i + sep + 1;
                while k < n && (bytes[k] == b'/' || bytes[k] == b'\\') {
                    k += 1;
                }
                let mut end = k;
                while end < n && end - i < 2083 {
                    let c = bytes[end];
                    if c <= 0x20 || c == 0x22 || c == 0x27 || c == 0x3c || c == 0x3e || c == 0x60 || c >= 0x7f {
                        break;
                    }
                    end += 1;
                }
                if end > k {
                    if let Ok(literal) = std::str::from_utf8(&bytes[i..end]) {
                        if let Some(host) = url_host(literal) {
                            if is_blocked_host(&host) {
                                return true;
                            }
                        }
                    }
                    // urls with unparseable/empty hosts are ignored — the scanner is
                    // a pre-filter over raw bytes, not the fetch decision itself
                    i = end;
                    continue;
                }
            }
        }
        i += 1;
    }
    false
}

// Host extraction for a URL literal via the WHATWG parser — normalization
// matters for the SSRF check: percent-encoded octets are decoded, backslashes
// collapse to slashes, userinfo is separated correctly, and exotic IPv4 forms
// (decimal, hex, octal) canonicalize to dotted-quad before evaluation.
fn url_host(literal: &str) -> Option<String> {
    let parsed = url::Url::parse(literal).ok()?;
    // host_str() already carries the bracketed form for IPv6 literals —
    // wrapping it again produced [[::1]], which the bracket-strip in
    // is_blocked_host cannot parse, failing closed on EVERY IPv6 literal
    // including legitimate public ones.
    Some(parsed.host_str()?.to_string())
}

/// Build the c2pa 0.92 wire settings JSON for one read.
/// Mirrors what c2pa-node's resolveSettings produces: snake_cased
/// trust.anchors[] entries with trust_kind "manifest".
pub fn build_settings_json(anchors: &Anchors, profile: &str, remote_fetch: bool) -> String {
    let pem = if profile == "c2pa_and_itl" {
        format!("{}\n{}", anchors.c2pa, anchors.itl)
    } else {
        anchors.c2pa.clone()
    };
    let mut entry = json!({
        "trust_anchors": pem,
        "trust_uri": "manifest_system_anchors",
        "trust_kind": "manifest",
    });
    if !anchors.config.is_empty() {
        entry["trust_config"] = json!(anchors.config);
    }
    let settings = json!({
        "trust": {
            "anchors": [entry],
            "trust_config": anchors.config,
        },
        "verify": {
            "verify_trust": true,
            "remote_manifest_fetch": remote_fetch,
        },
    });
    settings.to_string()
}

pub struct TrustInfo {
    pub state: Option<String>,
    pub basis: Option<String>,
}

pub const TSA_APPLIED: bool = false;

pub fn trust_lists_meta(anchors: &Anchors) -> serde_json::Value {
    let meta = &anchors.meta;
    let lists = meta.get("lists").cloned().unwrap_or(json!({}));
    let c2pa = lists.get("c2pa").cloned().unwrap_or(json!({}));
    let itl = lists.get("itl").cloned().unwrap_or(json!({}));
    let tsa = lists.get("tsa").cloned().unwrap_or(json!({}));
    let null = serde_json::Value::Null;
    json!({
        "c2pa": {
            "commit": c2pa.get("commit").cloned().unwrap_or(null.clone()),
            "date": c2pa.get("commit_date").cloned().unwrap_or(null.clone()),
            "sequence_number": c2pa.get("sequence_number").cloned().unwrap_or(null.clone()),
            "issued_at": c2pa.get("issued_at").cloned().unwrap_or(null.clone()),
        },
        "itl": {
            "fetched_at": itl.get("fetched_at").cloned().unwrap_or(null.clone()),
        },
        "tsa": {
            "commit": tsa.get("commit").cloned().unwrap_or(null.clone()),
            "date": tsa.get("commit_date").cloned().unwrap_or(null.clone()),
            "sequence_number": tsa.get("sequence_number").cloned().unwrap_or(null.clone()),
            "issued_at": tsa.get("issued_at").cloned().unwrap_or(null.clone()),
        }
    })
}

pub fn trust_list_snapshot(entry: &serde_json::Value) -> serde_json::Value {
    match entry.get("sha256").and_then(|v| v.as_str()) {
        Some(hex) => json!(format!("sha256:{hex}")),
        None => serde_json::Value::Null,
    }
}

pub fn pinned_trust_list_uri(entry: &serde_json::Value, file: &str) -> serde_json::Value {
    if let Some(commit) = entry.get("commit").and_then(|v| v.as_str()) {
        return json!(format!("https://raw.githubusercontent.com/c2pa-org/conformance-public/{commit}/trust-list/{file}"));
    }
    entry.get("source_url").cloned().unwrap_or(serde_json::Value::Null)
}

pub fn trust_list_uris(anchors: &Anchors, profile: &str, tsa_applied: bool) -> serde_json::Value {
    let empty = json!({});
    let lists = anchors.meta.get("lists").unwrap_or(&empty);
    let null_entry = json!({});
    let c2pa = lists.get("c2pa").unwrap_or(&null_entry);
    let tsa = lists.get("tsa").unwrap_or(&null_entry);
    let itl = lists.get("itl").unwrap_or(&null_entry);
    let mut out = vec![json!({
        "uri": pinned_trust_list_uri(c2pa, "C2PA-TRUST-LIST.pem"),
        "type": "c2pa.trustList",
        "identifier": trust_list_snapshot(c2pa),
    })];
    if tsa_applied {
        out.push(json!({
            "uri": pinned_trust_list_uri(tsa, "C2PA-TSA-TRUST-LIST.pem"),
            "type": "c2pa.tsaTrustList",
            "identifier": trust_list_snapshot(tsa),
        }));
    }
    if profile == "c2pa_and_itl" {
        out.push(json!({
            "uri": itl.get("source_url").cloned().unwrap_or(serde_json::Value::Null),
            "type": "org.contentauthenticity.interimTrustList",
            "identifier": trust_list_snapshot(itl),
        }));
    }
    json!(out)
}

pub fn trust_presentation(anchors: &Anchors, profile: &str) -> serde_json::Value {
    let empty = json!({});
    let lists = anchors.meta.get("lists").unwrap_or(&empty);
    let null_entry = json!({});
    let c2pa = lists.get("c2pa").unwrap_or(&null_entry);
    let tsa = lists.get("tsa").unwrap_or(&null_entry);
    json!({
        "trust_list_snapshot": trust_list_snapshot(c2pa),
        "tsa_list_snapshot": if TSA_APPLIED { trust_list_snapshot(tsa) } else { serde_json::Value::Null },
        "tsa_applied": TSA_APPLIED,
        "trust_list_uris": trust_list_uris(anchors, profile, TSA_APPLIED),
        "warnings": [],
    })
}

pub fn itl_freeze_warnings(basis: Option<&str>, signed_at: Option<&str>) -> serde_json::Value {
    if basis != Some("interim_trust_list") {
        return json!([]);
    }
    let Some(signed_at) = signed_at else { return json!([]) };
    let Ok(signed) = chrono::DateTime::parse_from_rfc3339(signed_at) else { return json!([]) };
    let freeze = chrono::DateTime::parse_from_rfc3339("2026-01-01T00:00:00+00:00").unwrap();
    if signed < freeze {
        return json!([]);
    }
    json!([{
        "code": "creds.itl.post_freeze",
        "signed_at": signed_at,
        "message": "Signed after the Interim Trust List was frozen on 1 January 2026. Trusted for legacy support only.",
    }])
}

pub fn signer_trust_label(state: Option<&str>, basis: Option<&str>) -> Option<&'static str> {
    match (state, basis) {
        (Some("Trusted"), Some("c2pa_trust_list")) => Some("Trusted — C2PA Trust List"),
        (Some("Trusted"), Some("interim_trust_list")) => Some("Trusted — Interim Trust List (legacy)"),
        (Some("Valid"), Some("none")) => Some("Signer not on a trust list"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_blocks_plain_loopback() {
        assert!(has_blocked_remote_url(br#""url": "http://127.0.0.1/x""#));
    }

    #[test]
    fn scan_blocks_json_escaped_slashes() {
        // JSON producers may escape / as \/ — the scan must see through it.
        assert!(has_blocked_remote_url(br#""url": "http:\/\/127.0.0.1\/secret""#));
        assert!(has_blocked_remote_url(br#""url": "http:\/\/169.254.169.254\/latest""#));
    }

    #[test]
    fn scan_allows_public_hosts_both_forms() {
        assert!(!has_blocked_remote_url(br#""url": "http://example.com/x""#));
        assert!(!has_blocked_remote_url(br#""url": "https:\/\/example.com\/x""#));
    }

    #[test]
    fn scan_blocks_private_and_nat64_forms() {
        assert!(has_blocked_remote_url(br#""u":"https://10.0.0.1/""#));
        assert!(has_blocked_remote_url(br#""u":"https://[64:ff9b::7f00:1]/""#));
        assert!(has_blocked_remote_url(br#""u":"https://[::1]/""#));
    }

    #[test]
    fn scan_allows_public_ipv6() {
        // 2606:4700:4700::1111 is Cloudflare public DNS — globally routable.
        assert!(!has_blocked_remote_url(br#""u":"https://[2606:4700:4700::1111]/""#));
    }

    #[test]
    fn scan_192_0_narrowing() {
        assert!(crate::ssrf::is_blocked_host("192.0.0.1"));   // protocol assignments /24
        assert!(crate::ssrf::is_blocked_host("192.0.2.1"));   // TEST-NET-1 documentation
        assert!(!crate::ssrf::is_blocked_host("192.0.3.1"));  // ordinary public space
    }

    #[test]
    fn itl_freeze_warning_branches() {
        let post = itl_freeze_warnings(Some("interim_trust_list"), Some("2026-01-01T00:00:00+00:00"));
        assert_eq!(post[0]["code"], "creds.itl.post_freeze");
        let pre = itl_freeze_warnings(Some("interim_trust_list"), Some("2025-12-31T23:59:59+00:00"));
        assert_eq!(pre, json!([]));
        let missing = itl_freeze_warnings(Some("interim_trust_list"), None);
        assert_eq!(missing, json!([]));
        let c2pa_basis = itl_freeze_warnings(Some("c2pa_trust_list"), Some("2026-01-06T10:48:19+00:00"));
        assert_eq!(c2pa_basis, json!([]));
    }

    #[test]
    fn trust_snapshot_and_uri_derivation() {
        let anchors = Anchors {
            c2pa: String::new(),
            tsa: String::new(),
            itl: String::new(),
            config: String::new(),
            meta: json!({"lists": {
                "c2pa": {"sha256":"aa", "commit":"deadbeef", "source_url":"https://source/c2pa"},
                "tsa": {"sha256":"bb", "commit":"cafe", "source_url":"https://source/tsa"},
                "itl": {"sha256":"cc", "source_url":"https://source/itl"}
            }}),
            cpl: json!({}),
            softbinding: json!({}),
        };
        let presentation = trust_presentation(&anchors, "c2pa_and_itl");
        assert_eq!(presentation["trust_list_snapshot"], "sha256:aa");
        assert_eq!(presentation["tsa_list_snapshot"], Value::Null);
        assert_eq!(presentation["tsa_applied"], false);
        assert_eq!(presentation["trust_list_uris"][0]["uri"], "https://raw.githubusercontent.com/c2pa-org/conformance-public/deadbeef/trust-list/C2PA-TRUST-LIST.pem");
        assert_eq!(presentation["trust_list_uris"].as_array().unwrap().len(), 2);
        let c2pa_only = trust_presentation(&anchors, "c2pa");
        assert_eq!(c2pa_only["trust_list_uris"].as_array().unwrap().len(), 1);
    }

}

