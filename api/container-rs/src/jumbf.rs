// Minimal read-only JUMBF walker for one narrow recovery job: the pinned
// engine's high-level Ingredient projection drops the spec-permitted
// `relatedAssertions` field of ingredient assertions, and no public reader
// representation (json, detailed json, crjson) preserves it. The raw
// assertion CBOR is still inside the asset's JUMBF, so this module walks the
// box structure directly and decodes just the ingredient assertions.
//
// Box layouts follow ISO/IEC 19566-5 as implemented by c2pa-rs: every box is
// a 4-byte big-endian size (covering the 8-byte header) plus a 4-byte type,
// with an 8-byte extended size when the size field is 1. A superbox (`jumb`)
// opens with a `jumd` description box — 16-byte type UUID, 1-byte toggles,
// null-terminated label when toggles & 0x03 == 0x03 — followed by content
// boxes. The C2PA manifest store is a `jumb` whose description UUID is c2pa;
// each manifest is a nested `jumb` (c2ma/c2md/c2um) labeled with the claim
// label; inside it the assertion store `jumb` (c2as) holds one `jumb` per
// assertion, labeled with the assertion label and carrying a `cbor` or `json`
// content box.
//
// Everything here is fail-closed: any malformed box, truncated read, or
// undecodable payload yields no recovery at all rather than a partial or
// panicking one. The recovered data is signed-record detail — the claim hash
// already covers these assertion bytes — so a parse failure must never
// influence the verdict; it only means the references stay absent, exactly
// as before this recovery existed.

use std::cell::Cell;

use base64::Engine as _;
use serde_json::{Map, Value};

const HEADER_SIZE: u64 = 8;
// Description-box type UUIDs, ASCII-derived per the C2PA specification.
const UUID_C2PA_BLOCK: [u8; 16] = *b"c2pa\x00\x11\x00\x10\x80\x00\x00\xAA\x00\x38\x9B\x71";
const UUID_MANIFEST_C2MA: [u8; 16] = *b"c2ma\x00\x11\x00\x10\x80\x00\x00\xAA\x00\x38\x9B\x71";
const UUID_MANIFEST_C2MD: [u8; 16] = *b"c2md\x00\x11\x00\x10\x80\x00\x00\xAA\x00\x38\x9B\x71";
const UUID_MANIFEST_C2UM: [u8; 16] = *b"c2um\x00\x11\x00\x10\x80\x00\x00\xAA\x00\x38\x9B\x71";
const UUID_ASSERTION_STORE: [u8; 16] = *b"c2as\x00\x11\x00\x10\x80\x00\x00\xAA\x00\x38\x9B\x71";

// Bound the walk so a hostile or corrupt store cannot turn recovery into a
// resource problem. Real stores hold a handful of manifests and dozens of
// assertions; these caps are far above anything legitimate.
const MAX_BOXES: usize = 4096;
const MAX_ASSERTION_PAYLOAD: u64 = 4 * 1024 * 1024;

struct BoxHeader {
    type_fourcc: [u8; 4],
    /// Total box size including the header, zero when the box runs to EOF.
    size: u64,
    /// Header length actually consumed (8 or 16 with the extended size).
    header_len: u64,
}

fn read_box_header(data: &[u8], pos: usize) -> Option<BoxHeader> {
    let bytes = data.get(pos..pos.checked_add(8)?)?;
    let size = u32::from_be_bytes(bytes[0..4].try_into().ok()?) as u64;
    let type_fourcc: [u8; 4] = bytes[4..8].try_into().ok()?;
    if size == 1 {
        let ext = data.get(pos + 8..pos.checked_add(16)?)?;
        let large = u64::from_be_bytes(ext.try_into().ok()?);
        Some(BoxHeader { type_fourcc, size: large, header_len: 16 })
    } else {
        Some(BoxHeader { type_fourcc, size, header_len: 8 })
    }
}

/// Content range of a box: (content_start, content_end) exclusive of the
/// header. Returns None when the declared size is impossible.
fn box_content(data_len: usize, pos: usize, header: &BoxHeader) -> Option<(usize, usize)> {
    let end = if header.size == 0 {
        data_len
    } else {
        pos.checked_add(header.size as usize)?
    };
    if end > data_len || header.size != 0 && header.size < header.header_len {
        return None;
    }
    let start = pos.checked_add(header.header_len as usize)?;
    if start > end {
        return None;
    }
    Some((start, end))
}

struct Description {
    uuid: [u8; 16],
    label: String,
}

/// Parse a `jumd` payload. Only the UUID and label are needed; the optional
/// id/signature/salt tail is simply not read.
fn parse_description(content: &[u8]) -> Option<Description> {
    if content.len() < 17 {
        return None;
    }
    let uuid: [u8; 16] = content[0..16].try_into().ok()?;
    let toggles = content[16];
    if toggles & 0x03 != 0x03 {
        return None;
    }
    let rest = &content[17..];
    let nul = rest.iter().position(|&b| b == 0)?;
    let label = String::from_utf8_lossy(&rest[..nul]).into_owned();
    Some(Description { uuid, label })
}

/// Iterate the direct children of a superbox content region, invoking `f`
/// with (type, content slice, absolute position) for each. Stops at the
/// first malformed child — later siblings cannot be trusted once alignment
/// is lost.
fn walk_children(data: &[u8], start: usize, end: usize, budget: &Cell<usize>, mut f: impl FnMut(&[u8; 4], &[u8], usize)) {
    let mut pos = start;
    while pos + 8 <= end {
        if budget.get() == 0 {
            return;
        }
        budget.set(budget.get() - 1);
        let Some(header) = read_box_header(data, pos) else { return };
        let Some((cs, ce)) = box_content(end, pos, &header) else { return };
        // The content-start offset lets nested parsers re-enter the byte
        // slice without any pointer arithmetic.
        f(&header.type_fourcc, &data[cs..ce], cs);
        if header.size == 0 {
            return;
        }
        let Some(next) = pos.checked_add(header.size as usize) else { return };
        if next <= pos {
            return;
        }
        pos = next;
    }
}

/// Parse a superbox content region into (description, children range).
/// The first child box of a JUMBF superbox must be its `jumd` description.
fn superbox_parts<'a>(data: &'a [u8], start: usize, end: usize) -> Option<(Description, usize, usize)> {
    let header = read_box_header(data, start)?;
    if &header.type_fourcc != b"jumd" {
        return None;
    }
    let (cs, ce) = box_content(end, start, &header)?;
    let desc = parse_description(&data[cs..ce])?;
    let next = if header.size == 0 { return None } else { start.checked_add(header.size as usize)? };
    if next > end {
        return None;
    }
    Some((desc, next, end))
}

fn cbor_key_to_string(key: c2pa_cbor::Value) -> String {
    use c2pa_cbor::Value as Cbor;
    match key {
        Cbor::Text(s) => s,
        Cbor::Integer(i) => i.to_string(),
        Cbor::Bool(b) => b.to_string(),
        other => cbor_to_json(other).to_string(),
    }
}

/// Mirror c2pa-rs's json_b64 projection so recovered values are
/// indistinguishable from what the engine itself would have emitted: byte
/// strings become `b64'<base64>'` strings, tags unwrap, non-finite floats
/// become null, non-text map keys stringify.
fn cbor_to_json(value: c2pa_cbor::Value) -> Value {
    use c2pa_cbor::Value as Cbor;
    match value {
        Cbor::Null => Value::Null,
        Cbor::Bool(b) => Value::Bool(b),
        Cbor::Integer(i) => Value::Number(i.into()),
        Cbor::Float(f) => serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null),
        Cbor::Bytes(b) => Value::String(format!("b64'{}'", base64::engine::general_purpose::STANDARD.encode(b))),
        Cbor::Text(s) => Value::String(s),
        Cbor::Array(a) => Value::Array(a.into_iter().map(cbor_to_json).collect()),
        Cbor::Map(m) => {
            let mut obj = Map::with_capacity(m.len());
            for (k, v) in m {
                obj.insert(cbor_key_to_string(k), cbor_to_json(v));
            }
            Value::Object(obj)
        }
        Cbor::Tag(_, inner) => cbor_to_json(*inner),
    }
}

/// Decode one assertion content box payload to JSON.
fn decode_assertion_payload(type_fourcc: &[u8; 4], payload: &[u8]) -> Option<Value> {
    match type_fourcc {
        b"cbor" => {
            let value: c2pa_cbor::Value = c2pa_cbor::from_slice(payload).ok()?;
            Some(cbor_to_json(value))
        }
        b"json" => serde_json::from_slice(payload).ok(),
        // brotli-compressed content and everything else: no recovery. The
        // engine itself supports compression, but a compressed ingredient
        // assertion simply keeps the pre-recovery behavior.
        _ => None,
    }
}

/// One recovered ingredient assertion: the label exactly as assigned in the
/// manifest (including any `__N` instance suffix) and the decoded body.
pub struct IngredientAssertion {
    pub manifest_label: String,
    pub assertion_label: String,
    pub data: Value,
}

/// Walk a C2PA manifest store JUMBF (the complete outer superbox, as
/// `load_jumbf_from_memory` returns it or as a sidecar stores it) and decode
/// every assertion whose label the predicate accepts. Anything malformed
/// along the way excludes only the affected branch.
fn assertions_matching(jumbf: &[u8], accept: impl Fn(&str) -> bool) -> Vec<IngredientAssertion> {
    let mut out = Vec::new();
    let budget = Cell::new(MAX_BOXES);

    let Some(outer) = read_box_header(jumbf, 0) else { return out };
    if &outer.type_fourcc != b"jumb" {
        return out;
    }
    let Some((os, oe)) = box_content(jumbf.len(), 0, &outer) else { return out };
    let Some((desc, children_start, children_end)) = superbox_parts(jumbf, os, oe) else { return out };
    if desc.uuid != UUID_C2PA_BLOCK {
        return out;
    }

    walk_children(jumbf, children_start, children_end, &budget, |type_fourcc, content, cs| {
        if type_fourcc != b"jumb" {
            return;
        }
        let Some((mdesc, mstart, mend)) = superbox_parts(jumbf, cs, cs + content.len()) else { return };
        if mdesc.uuid != UUID_MANIFEST_C2MA && mdesc.uuid != UUID_MANIFEST_C2MD && mdesc.uuid != UUID_MANIFEST_C2UM {
            // Update manifests and compressed manifests are out of scope for
            // recovery: the read never treats them as the active evidence.
            return;
        }
        let manifest_label = mdesc.label.clone();
        walk_children(jumbf, mstart, mend, &budget, |type_fourcc, content, cs| {
            if type_fourcc != b"jumb" {
                return;
            }
            let Some((sdesc, sstart, send)) = superbox_parts(jumbf, cs, cs + content.len()) else { return };
            if sdesc.uuid != UUID_ASSERTION_STORE {
                return;
            }
            walk_children(jumbf, sstart, send, &budget, |type_fourcc, content, cs| {
                if type_fourcc != b"jumb" {
                    return;
                }
                let Some((adesc, astart, aend)) = superbox_parts(jumbf, cs, cs + content.len()) else { return };
                if !accept(&adesc.label) {
                    return;
                }
                // The assertion content box: first non-description child.
                walk_children(jumbf, astart, aend, &budget, |type_fourcc, content, _cs| {
                    if content.len() as u64 > MAX_ASSERTION_PAYLOAD {
                        return;
                    }
                    if let Some(data) = decode_assertion_payload(type_fourcc, content) {
                        out.push(IngredientAssertion {
                            manifest_label: manifest_label.clone(),
                            assertion_label: adesc.label.clone(),
                            data,
                        });
                    }
                });
            });
        });
    });
    out
}

/// Decode every `c2pa.ingredient` assertion in the store.
pub fn ingredient_assertions(jumbf: &[u8]) -> Vec<IngredientAssertion> {
    assertions_matching(jumbf, |label| label.starts_with("c2pa.ingredient"))
}

/// Decode every actions assertion (`c2pa.actions` and `c2pa.actions.v2`,
/// including `__N` instance suffixes). The engine's typed projection of
/// these assertions round-trips through a model that only knows the legacy
/// `templateParameters` spelling — canonical `parameters` inside templates
/// never reach the resolver from the projection, so the raw signed bytes
/// are the only faithful source.
pub fn actions_assertions(jumbf: &[u8]) -> Vec<IngredientAssertion> {
    assertions_matching(jumbf, |label| {
        let base = match label.find("__") {
            Some(idx) if label[idx + 2..].chars().all(|c| c.is_ascii_digit()) && idx + 2 < label.len() => &label[..idx],
            _ => label,
        };
        base == "c2pa.actions" || base == "c2pa.actions.v2"
    })
}

/// Inject recovered `relatedAssertions` into the projected reader store JSON.
/// Matching is by exact assertion label within the same manifest — both sides
/// derive from the same assertion reference, so there is no positional
/// guessing. Ingredients whose assertion carried no such field are untouched,
/// and a mismatch in either direction is a silent no-op by design.
pub fn inject_ingredient_related_assertions(store: &mut Value, jumbf: &[u8]) {
    let recovered = ingredient_assertions(jumbf);
    if recovered.is_empty() {
        return;
    }
    let Some(manifests) = store.get_mut("manifests").and_then(|m| m.as_object_mut()) else { return };
    for (manifest_label, manifest) in manifests.iter_mut() {
        let rows: Vec<&IngredientAssertion> = recovered
            .iter()
            .filter(|r| &r.manifest_label == manifest_label && r.data.get("relatedAssertions").is_some())
            .collect();
        if rows.is_empty() {
            continue;
        }
        let Some(ingredients) = manifest.get_mut("ingredients").and_then(|i| i.as_array_mut()) else { continue };
        for ingredient in ingredients {
            let Some(label) = ingredient.get("label").and_then(|l| l.as_str()).map(|s| s.to_string()) else { continue };
            if let Some(row) = rows.iter().find(|r| r.assertion_label == label) {
                if let Some(refs) = row.data.get("relatedAssertions") {
                    if let Some(obj) = ingredient.as_object_mut() {
                        obj.insert("relatedAssertions".to_string(), refs.clone());
                    }
                }
            }
        }
    }
}

/// Inject recovered template data into the projected actions assertions.
///
/// The engine's typed round-trip of `c2pa.actions`/`c2pa.actions.v2` knows
/// only the legacy `templateParameters` spelling, so the canonical
/// `parameters` key — and any other spec-evolved field — never reaches the
/// projection. Extraction honesty is about the signed bytes, not the SDK
/// version: merge every key the raw template carries that the projection
/// dropped, never overwriting what the projection has. Template arrays
/// correspond by index (the typed round-trip preserves order and count);
/// a count mismatch means the parse diverged structurally and nothing is
/// injected for that assertion.
pub fn inject_action_template_data(store: &mut Value, jumbf: &[u8]) {
    let recovered = actions_assertions(jumbf);
    if recovered.is_empty() {
        return;
    }
    let Some(manifests) = store.get_mut("manifests").and_then(|m| m.as_object_mut()) else { return };
    for (manifest_label, manifest) in manifests.iter_mut() {
        let rows: Vec<&IngredientAssertion> = recovered
            .iter()
            .filter(|r| &r.manifest_label == manifest_label)
            .collect();
        if rows.is_empty() {
            continue;
        }
        let Some(assertions) = manifest.get_mut("assertions").and_then(|a| a.as_array_mut()) else { continue };
        for assertion in assertions.iter_mut() {
            let display = crate::c2pa_extract::display_assertion_label(assertion);
            let Some(row) = rows.iter().find(|r| r.assertion_label == display) else { continue };
            let Some(raw_templates) = row.data.get("templates").and_then(|v| v.as_array()) else { continue };
            if raw_templates.is_empty() {
                continue;
            }
            let Some(obj) = assertion.as_object_mut() else { continue };
            let Some(data) = obj.get_mut("data").and_then(|d| d.as_object_mut()) else { continue };
            match data.get_mut("templates").and_then(|t| t.as_array_mut()) {
                Some(projected) if projected.len() == raw_templates.len() => {
                    for (index, raw_template) in raw_templates.iter().enumerate() {
                        let Some(raw_obj) = raw_template.as_object() else { continue };
                        let Some(proj_obj) = projected[index].as_object_mut() else { continue };
                        for (key, value) in raw_obj {
                            if !proj_obj.contains_key(key) {
                                proj_obj.insert(key.clone(), value.clone());
                            }
                        }
                    }
                }
                Some(_) => {
                    // Count mismatch: the typed parse diverged structurally
                    // from the signed bytes — injecting by index would guess.
                }
                None => {
                    data.insert("templates".to_string(), Value::Array(raw_templates.clone()));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chain_jumbf() -> Vec<u8> {
        let bytes = std::fs::read("../../fixtures/chain.jpg").expect("fixture");
        c2pa::jumbf_io::load_jumbf_from_memory("image/jpeg", &bytes).expect("jumbf")
    }

    #[test]
    fn recovers_the_chain_fixture_ingredient_assertion() {
        let rows = ingredient_assertions(&chain_jumbf());
        assert_eq!(rows.len(), 1, "chain.jpg carries exactly one ingredient assertion");
        let row = &rows[0];
        assert_eq!(row.assertion_label, "c2pa.ingredient.v3");
        assert!(row.manifest_label.starts_with("urn:c2pa:"), "manifest label: {}", row.manifest_label);
        assert_eq!(row.data.get("relationship").and_then(|v| v.as_str()), Some("parentOf"));
        assert!(row.data.get("dc:title").is_some() || row.data.get("title").is_some(),
            "ingredient body should decode its title field: {}", row.data);
        println!("INGREDIENT BODY: {}", serde_json::to_string_pretty(&row.data).unwrap());
    }

    #[test]
    fn byte_strings_use_the_engine_b64_wrapping() {
        let json = cbor_to_json(c2pa_cbor::Value::Bytes(vec![0x90, 0x76]));
        assert_eq!(json, Value::String("b64'kHY='".to_string()));
    }

    #[test]
    fn malformed_inputs_yield_no_rows_and_no_panic() {
        assert!(ingredient_assertions(&[]).is_empty());
        assert!(ingredient_assertions(&[0u8; 8]).is_empty());
        assert!(ingredient_assertions(b"\x00\x00\x00\x08jumb").is_empty());
        // Truncated superbox: declares a huge size with no content behind it.
        let mut bad = b"\x00\x00\x10\x00jumb".to_vec();
        bad.extend_from_slice(&[0u8; 4]);
        assert!(ingredient_assertions(&bad).is_empty());
        // A valid outer box with a garbage payload.
        let mut garbage = b"\x00\x00\x00\x10jumb".to_vec();
        garbage.extend_from_slice(b"\xff\xff\xff\xff\xff\xff\xff\xff");
        assert!(ingredient_assertions(&garbage).is_empty());
    }

    #[test]
    fn injection_matches_by_exact_label_within_the_manifest() {
        let jumbf = chain_jumbf();
        let rows = ingredient_assertions(&jumbf);
        let manifest_label = rows[0].manifest_label.clone();
        let mut manifests = Map::new();
        manifests.insert(manifest_label.clone(), serde_json::json!({
            "ingredients": [
                {"label": "c2pa.ingredient.v3", "title": "a.jpg"},
                {"label": "c2pa.ingredient.v3__1", "title": "b.jpg"}
            ]
        }));
        manifests.insert("urn:c2pa:other".to_string(), serde_json::json!({
            "ingredients": [{"label": "c2pa.ingredient.v3", "title": "c.jpg"}]
        }));
        let mut store = serde_json::json!({ "manifests": manifests });
        // chain.jpg's ingredient carries no relatedAssertions, so injection is
        // a no-op here — proving no spurious field appears.
        inject_ingredient_related_assertions(&mut store, &jumbf);
        let ings = store["manifests"][manifest_label.as_str()]["ingredients"].as_array().unwrap();
        assert!(ings.iter().all(|i| i.get("relatedAssertions").is_none()));
    }

    /// The positive-injection half of the matching contract: a fixture whose
    /// ingredient really carries a relatedAssertions reference. The reference
    /// must land on exactly one ingredient — the exact manifest-and-label
    /// pair — and on nothing else: not the `__1` suffix sibling, not the
    /// same-labeled ingredient of a different manifest.
    #[test]
    fn injection_adds_the_reference_only_to_the_exact_match() {
        let bytes = std::fs::read("../../fixtures/ingredient-related.jpg").expect("fixture");
        let jumbf = c2pa::jumbf_io::load_jumbf_from_memory("image/jpeg", &bytes).expect("jumbf");
        let rows = ingredient_assertions(&jumbf);
        let row = rows
            .iter()
            .find(|r| r.data.get("relatedAssertions").is_some())
            .expect("ingredient-related.jpg carries a reference-bearing ingredient — otherwise this test is a no-op");
        let manifest_label = row.manifest_label.clone();
        let assertion_label = row.assertion_label.clone();
        let expected_refs = row.data.get("relatedAssertions").unwrap().clone();

        let mut manifests = Map::new();
        manifests.insert(manifest_label.clone(), serde_json::json!({
            "ingredients": [
                {"label": assertion_label, "title": "exact.jpg"},
                {"label": format!("{assertion_label}__1"), "title": "sibling.jpg"}
            ]
        }));
        manifests.insert("urn:c2pa:other".to_string(), serde_json::json!({
            "ingredients": [{"label": assertion_label, "title": "foreign.jpg"}]
        }));
        let mut store = serde_json::json!({ "manifests": manifests });

        inject_ingredient_related_assertions(&mut store, &jumbf);

        let ings = store["manifests"][manifest_label.as_str()]["ingredients"].as_array().unwrap();
        assert_eq!(
            ings[0].get("relatedAssertions"),
            Some(&expected_refs),
            "the exact manifest-and-label pair receives the reference"
        );
        assert!(
            ings[1].get("relatedAssertions").is_none(),
            "the suffix sibling must not receive the reference"
        );
        let foreign = store["manifests"]["urn:c2pa:other"]["ingredients"].as_array().unwrap();
        assert!(
            foreign[0].get("relatedAssertions").is_none(),
            "the same-labeled ingredient of another manifest must not receive the reference"
        );
    }


}
