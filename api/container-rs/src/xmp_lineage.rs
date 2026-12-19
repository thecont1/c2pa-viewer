// Port of packages/core/src/xmp-lineage.js — narrow XMP lineage extraction.
// The classifier only needs enough structured history to distinguish a
// camera-native-raw → DNG conversion from a rendered-JPEG → DNG conversion.
// Everything here is best-effort evidence extraction, never asset validation.

use quick_xml::events::{BytesStart, Event};
use quick_xml::name::{Namespace, NamespaceResolver, ResolveResult};
use quick_xml::reader::NsReader;
use quick_xml::{Decoder, XmlVersion};

const NS_RDF: &[u8] = b"http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const NS_XMP_MM: &[u8] = b"http://ns.adobe.com/xap/1.0/mm/";
const NS_ST_EVT: &[u8] = b"http://ns.adobe.com/xap/1.0/sType/ResourceEvent#";
const NS_CRS: &[u8] = b"http://ns.adobe.com/camera-raw-settings/1.0/";
const NS_XMP_META: &[u8] = b"adobe:ns:meta/";

#[derive(Clone, Debug, Default)]
pub struct XmpHistoryEvent {
    pub action: Option<String>,
    pub parameters: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct XmpLineage {
    pub preserved_file_name: Option<String>,
    pub raw_file_name: Option<String>,
    pub history: Vec<XmpHistoryEvent>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TextTarget {
    PreservedFileName,
    RawFileName,
    Action,
    Parameters,
}

struct TextCapture {
    target: TextTarget,
    depth: usize,
    value: String,
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn xmpmeta_qname_at(bytes: &[u8], start: usize) -> Option<&[u8]> {
    if bytes.get(start) != Some(&b'<') {
        return None;
    }
    if matches!(
        bytes.get(start + 1),
        Some(&b'/') | Some(&b'?') | Some(&b'!')
    ) {
        return None;
    }
    let mut end = start + 1;
    while end < bytes.len() && !matches!(bytes[end], b' ' | b'\t' | b'\r' | b'\n' | b'/' | b'>') {
        end += 1;
    }
    let qname = &bytes[start + 1..end];
    let local = qname.rsplit(|byte| *byte == b':').next()?;
    if local == b"xmpmeta" {
        Some(qname)
    } else {
        None
    }
}

fn find_close_tag(bytes: &[u8], from: usize, qname: &[u8]) -> Option<usize> {
    let mut needle = Vec::with_capacity(qname.len() + 3);
    needle.extend_from_slice(b"</");
    needle.extend_from_slice(qname);
    let mut offset = from;
    while offset < bytes.len() {
        let relative = find_subslice(&bytes[offset..], &needle)?;
        let position = offset + relative;
        let mut end = position + needle.len();
        while end < bytes.len() && matches!(bytes[end], b' ' | b'\t' | b'\r' | b'\n') {
            end += 1;
        }
        if end < bytes.len() && bytes[end] == b'>' {
            return Some(end + 1);
        }
        offset = position + 1;
    }
    None
}

fn packet_root_is_xmpmeta(packet: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(packet) else {
        return false;
    };
    let mut reader = NsReader::from_str(text);
    loop {
        match reader.read_event() {
            Ok(Event::Start(element)) | Ok(Event::Empty(element)) => {
                let element_ns = reader.resolver().resolve_element(element.name()).0;
                return element_is(
                    &element_ns,
                    element.local_name().as_ref(),
                    NS_XMP_META,
                    b"xmpmeta",
                );
            }
            Ok(Event::Eof) => return false,
            Err(_) => return false,
            _ => {}
        }
    }
}

fn xmp_packet(bytes: &[u8]) -> Option<&[u8]> {
    // Locate the packet by its expanded xmpmeta wrapper rather than by the
    // conventional `x` prefix. Prefixes are only namespace aliases in XML.
    // The candidate bounds are still byte-delimited before XML parsing, so
    // the parser is never handed whole image bytes. The root check rejects
    // lookalike elements in other namespaces before any evidence is read.
    for (start, byte) in bytes.iter().enumerate() {
        if *byte != b'<' {
            continue;
        }
        let Some(qname) = xmpmeta_qname_at(bytes, start) else {
            continue;
        };
        let Some(end) = find_close_tag(bytes, start + 1, qname) else {
            continue;
        };
        let packet = &bytes[start..end];
        if packet_root_is_xmpmeta(packet) {
            return Some(packet);
        }
    }
    None
}

fn nonempty(value: String) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn namespace_matches(result: &ResolveResult<'_>, expected: &[u8]) -> bool {
    match result {
        ResolveResult::Bound(Namespace(actual)) => *actual == expected,
        _ => false,
    }
}

fn element_is(result: &ResolveResult<'_>, local: &[u8], namespace: &[u8], name: &[u8]) -> bool {
    namespace_matches(result, namespace) && local == name
}

fn append_attr_value(slot: &mut Option<String>, value: String) {
    if slot.is_none() {
        *slot = nonempty(value);
    }
}

fn start_capture(capture: &mut Option<TextCapture>, target: TextTarget, depth: usize) {
    if capture.is_none() {
        *capture = Some(TextCapture {
            target,
            depth,
            value: String::new(),
        });
    }
}

fn handle_open_element(
    element: &BytesStart<'_>,
    element_ns: &ResolveResult<'_>,
    resolver: &NamespaceResolver,
    decoder: Decoder,
    depth: usize,
    out: &mut XmpLineage,
    history_depth: &mut Option<usize>,
    event: &mut Option<XmpHistoryEvent>,
    event_depth: &mut Option<usize>,
    event_description_depth: &mut Option<usize>,
    capture: &mut Option<TextCapture>,
) -> bool {
    let local = element.local_name();
    let local = local.as_ref();
    let is_history_container = element_is(element_ns, local, NS_XMP_MM, b"History");
    let is_history_entry = element_is(element_ns, local, NS_RDF, b"li");

    if is_history_container && history_depth.is_none() {
        *history_depth = Some(depth);
    }
    if history_depth.is_some() && is_history_entry && event.is_none() {
        *event = Some(XmpHistoryEvent::default());
        *event_depth = Some(depth);
    }

    let is_event_description = element_is(element_ns, local, NS_RDF, b"Description")
        && matches!(*event_depth, Some(open) if open + 1 == depth);
    if is_event_description {
        *event_description_depth = Some(depth);
    }
    let mut seen_attributes: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
    for attr in element.attributes() {
        let attr = match attr {
            Ok(attr) => attr,
            Err(_) => return false,
        };
        let value = match attr.decoded_and_normalized_value(XmlVersion::Implicit1_0, decoder) {
            Ok(value) => value.into_owned(),
            Err(_) => return false,
        };
        let (attr_ns, attr_local) = resolver.resolve_attribute(attr.key);
        let attr_local = attr_local.as_ref();
        let namespace_key = match &attr_ns {
            ResolveResult::Bound(Namespace(namespace)) => namespace.to_vec(),
            ResolveResult::Unbound => Vec::new(),
            ResolveResult::Unknown(_) => return false,
        };
        let expanded_name = (namespace_key, attr_local.to_vec());
        if seen_attributes.contains(&expanded_name) {
            return false;
        }
        seen_attributes.push(expanded_name);
        if namespace_matches(&attr_ns, NS_XMP_MM) && attr_local == b"PreservedFileName" {
            append_attr_value(&mut out.preserved_file_name, value);
        } else if namespace_matches(&attr_ns, NS_CRS) && attr_local == b"RawFileName" {
            append_attr_value(&mut out.raw_file_name, value);
        } else if (*event_depth == Some(depth) || is_event_description)
            && namespace_matches(&attr_ns, NS_ST_EVT)
        {
            if let Some(current) = event.as_mut() {
                match attr_local {
                    b"action" => append_attr_value(&mut current.action, value),
                    b"parameters" => append_attr_value(&mut current.parameters, value),
                    _ => {}
                }
            }
        }
    }

    if element_is(element_ns, local, NS_XMP_MM, b"PreservedFileName")
        && out.preserved_file_name.is_none()
    {
        start_capture(capture, TextTarget::PreservedFileName, depth);
    } else if element_is(element_ns, local, NS_CRS, b"RawFileName") && out.raw_file_name.is_none() {
        start_capture(capture, TextTarget::RawFileName, depth);
    } else if let Some(event_start) = *event_depth {
        let in_event_resource = depth == event_start + 1
            || (depth == event_start + 2 && *event_description_depth == Some(depth - 1));
        if in_event_resource && namespace_matches(element_ns, NS_ST_EVT) {
            if let Some(current) = event.as_ref() {
                match local {
                    b"action" if current.action.is_none() => {
                        start_capture(capture, TextTarget::Action, depth)
                    }
                    b"parameters" if current.parameters.is_none() => {
                        start_capture(capture, TextTarget::Parameters, depth)
                    }
                    _ => {}
                }
            }
        }
    }

    true
}

fn finish_capture(capture: TextCapture, out: &mut XmpLineage, event: &mut Option<XmpHistoryEvent>) {
    let Some(value) = nonempty(capture.value) else {
        return;
    };
    match capture.target {
        TextTarget::PreservedFileName => {
            if out.preserved_file_name.is_none() {
                out.preserved_file_name = Some(value);
            }
        }
        TextTarget::RawFileName => {
            if out.raw_file_name.is_none() {
                out.raw_file_name = Some(value);
            }
        }
        TextTarget::Action => {
            if let Some(current) = event.as_mut() {
                if current.action.is_none() {
                    current.action = Some(value);
                }
            }
        }
        TextTarget::Parameters => {
            if let Some(current) = event.as_mut() {
                if current.parameters.is_none() {
                    current.parameters = Some(value);
                }
            }
        }
    }
}

fn normalize_event(mut event: XmpHistoryEvent) -> XmpHistoryEvent {
    event.action = event.action.and_then(nonempty);
    event.parameters = event.parameters.and_then(nonempty);
    event
}

fn handle_close_element(
    is_history_container: bool,
    is_history_entry: bool,
    is_event_description: bool,
    depth: usize,
    out: &mut XmpLineage,
    history_depth: &mut Option<usize>,
    event: &mut Option<XmpHistoryEvent>,
    event_depth: &mut Option<usize>,
    event_description_depth: &mut Option<usize>,
    capture: &mut Option<TextCapture>,
) {
    if capture.as_ref().map(|current| current.depth) == Some(depth) {
        if let Some(current) = capture.take() {
            finish_capture(current, out, event);
        }
    }

    if is_history_entry && *event_depth == Some(depth) {
        if let Some(current) = event.take() {
            let current = normalize_event(current);
            if current.action.is_some() || current.parameters.is_some() {
                out.history.push(current);
            }
        }
        *event_depth = None;
    }
    if is_event_description && *event_description_depth == Some(depth) {
        *event_description_depth = None;
    }
    if is_history_container && *history_depth == Some(depth) {
        *history_depth = None;
    }
}

fn append_capture_text(capture: &mut Option<TextCapture>, value: &str) {
    if let Some(current) = capture.as_mut() {
        current.value.push_str(value);
    }
}

pub fn extract_xmp_lineage(bytes: &[u8]) -> Option<XmpLineage> {
    let packet = xmp_packet(bytes)?;
    let text = std::str::from_utf8(packet).ok()?;
    let mut reader = NsReader::from_str(text);
    let mut out = XmpLineage::default();
    let mut depth = 0usize;
    let mut history_depth = None;
    let mut event = None;
    let mut event_depth = None;
    let mut event_description_depth = None;
    let mut capture = None;
    let mut malformed = false;

    loop {
        let xml_event = match reader.read_event() {
            Ok(event) => event,
            Err(_) => {
                malformed = true;
                break;
            }
        };
        match xml_event {
            Event::Start(element) => {
                depth += 1;
                let element_ns = reader.resolver().resolve_element(element.name()).0;
                if !handle_open_element(
                    &element,
                    &element_ns,
                    reader.resolver(),
                    reader.decoder(),
                    depth,
                    &mut out,
                    &mut history_depth,
                    &mut event,
                    &mut event_depth,
                    &mut event_description_depth,
                    &mut capture,
                ) {
                    malformed = true;
                    break;
                }
            }
            Event::Empty(element) => {
                let element_depth = depth + 1;
                let element_ns = reader.resolver().resolve_element(element.name()).0;
                let local = element.local_name();
                let is_history_container =
                    element_is(&element_ns, local.as_ref(), NS_XMP_MM, b"History");
                let is_history_entry = element_is(&element_ns, local.as_ref(), NS_RDF, b"li");
                let is_event_description =
                    element_is(&element_ns, local.as_ref(), NS_RDF, b"Description")
                        && matches!(event_depth, Some(open) if open + 1 == element_depth);
                if !handle_open_element(
                    &element,
                    &element_ns,
                    reader.resolver(),
                    reader.decoder(),
                    element_depth,
                    &mut out,
                    &mut history_depth,
                    &mut event,
                    &mut event_depth,
                    &mut event_description_depth,
                    &mut capture,
                ) {
                    malformed = true;
                    break;
                }
                handle_close_element(
                    is_history_container,
                    is_history_entry,
                    is_event_description,
                    element_depth,
                    &mut out,
                    &mut history_depth,
                    &mut event,
                    &mut event_depth,
                    &mut event_description_depth,
                    &mut capture,
                );
            }
            Event::End(element) => {
                let element_ns = reader.resolver().resolve_element(element.name()).0;
                let local = element.local_name();
                let is_history_container =
                    element_is(&element_ns, local.as_ref(), NS_XMP_MM, b"History");
                let is_history_entry = element_is(&element_ns, local.as_ref(), NS_RDF, b"li");
                let is_event_description =
                    element_is(&element_ns, local.as_ref(), NS_RDF, b"Description")
                        && matches!(event_depth, Some(open) if open + 1 == depth);
                handle_close_element(
                    is_history_container,
                    is_history_entry,
                    is_event_description,
                    depth,
                    &mut out,
                    &mut history_depth,
                    &mut event,
                    &mut event_depth,
                    &mut event_description_depth,
                    &mut capture,
                );
                depth = depth.saturating_sub(1);
            }
            Event::Text(text) => {
                if let Ok(value) = text.xml_content(XmlVersion::Implicit1_0) {
                    append_capture_text(&mut capture, &value);
                }
            }
            Event::CData(text) => {
                if let Ok(value) = text.xml_content(XmlVersion::Implicit1_0) {
                    append_capture_text(&mut capture, &value);
                }
            }
            Event::GeneralRef(reference) => {
                let resolved = match reference.resolve_char_ref() {
                    Ok(Some(ch)) => Some(ch.to_string()),
                    _ => match &reference[..] {
                        b"lt" => Some("<".to_string()),
                        b"gt" => Some(">".to_string()),
                        b"amp" => Some("&".to_string()),
                        b"apos" => Some("'".to_string()),
                        b"quot" => Some("\"".to_string()),
                        _ => None,
                    },
                };
                if let Some(value) = resolved {
                    append_capture_text(&mut capture, &value);
                } else {
                    malformed = true;
                    break;
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }

    if malformed
        || (out.preserved_file_name.is_none()
            && out.raw_file_name.is_none()
            && out.history.is_empty())
    {
        None
    } else {
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet(xml: &str) -> Vec<u8> {
        xml.as_bytes().to_vec()
    }

    #[test]
    fn extracts_lightroom_conversion_lineage_from_real_fixture() {
        let bytes = include_bytes!("../../../fixtures/DSCF9243.jpg");
        let lineage = extract_xmp_lineage(bytes).expect("xmp lineage");
        assert_eq!(lineage.preserved_file_name.as_deref(), Some("DSCF9243.RAF"));
        assert!(lineage.history.iter().any(|event| {
            event.action.as_deref() == Some("converted")
                && event.parameters.as_deref() == Some("from image/x-fuji-raw to image/dng")
        }));
    }

    #[test]
    fn reads_resource_event_fields_as_element_text() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
                               xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
                               xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/">
                <xmpMM:PreservedFileName>DSCF0001.RAF</xmpMM:PreservedFileName>
                <crs:RawFileName>backup.dng</crs:RawFileName>
                <xmpMM:History><rdf:Seq><rdf:li>
                  <stEvt:action>converted</stEvt:action>
                  <stEvt:parameters>from image/jpeg to image/dng</stEvt:parameters>
                </rdf:li></rdf:Seq></xmpMM:History>
              </rdf:Description>
            </rdf:RDF>
          </x:xmpmeta>"##;
        let lineage = extract_xmp_lineage(&packet(xml)).expect("xmp lineage");
        assert_eq!(lineage.preserved_file_name.as_deref(), Some("DSCF0001.RAF"));
        assert_eq!(lineage.raw_file_name.as_deref(), Some("backup.dng"));
        assert_eq!(lineage.history.len(), 1);
        assert_eq!(lineage.history[0].action.as_deref(), Some("converted"));
        assert_eq!(
            lineage.history[0].parameters.as_deref(),
            Some("from image/jpeg to image/dng")
        );
    }

    #[test]
    fn namespace_uri_not_prefix_controls_acceptance() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:mm="http://ns.adobe.com/xap/1.0/mm/"
                               xmlns:evt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
                               mm:PreservedFileName="DSCF0001.RAF">
                <mm:History><rdf:Seq><rdf:li evt:action="converted" evt:parameters="from image/x-fuji-raw to image/dng"/></rdf:Seq></mm:History>
              </rdf:Description>
            </rdf:RDF>
          </x:xmpmeta>"##;
        let lineage = extract_xmp_lineage(&packet(xml)).expect("xmp lineage");
        assert_eq!(lineage.preserved_file_name.as_deref(), Some("DSCF0001.RAF"));
        assert_eq!(lineage.history.len(), 1);
    }

    #[test]
    fn wrong_namespaces_are_rejected() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://evil.example/mm/"
                               xmlns:stEvt="http://evil.example/resource-event#"
                               xmpMM:PreservedFileName="EVIL.RAF">
                <xmpMM:History><rdf:Seq><rdf:li stEvt:action="converted" stEvt:parameters="from image/x-fuji-raw to image/dng"/></rdf:Seq></xmpMM:History>
              </rdf:Description>
            </rdf:RDF>
          </x:xmpmeta>"##;
        assert!(extract_xmp_lineage(&packet(xml)).is_none());
    }

    #[test]
    fn wrong_resource_event_namespace_is_rejected_inside_history() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
                               xmlns:stEvt="http://evil.example/resource-event#"
                               xmpMM:PreservedFileName="DSCF0001.RAF">
                <xmpMM:History><rdf:Seq><rdf:li stEvt:action="converted" stEvt:parameters="from image/x-fuji-raw to image/dng"/></rdf:Seq></xmpMM:History>
              </rdf:Description>
            </rdf:RDF>
          </x:xmpmeta>"##;
        let lineage = extract_xmp_lineage(&packet(xml)).expect("xmp lineage");
        assert_eq!(lineage.preserved_file_name.as_deref(), Some("DSCF0001.RAF"));
        assert!(lineage.history.is_empty());
    }

    #[test]
    fn resource_events_outside_xmpmm_history_are_ignored() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
                               xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#">
                <rdf:Seq><rdf:li stEvt:action="converted" stEvt:parameters="from image/jpeg to image/dng"/></rdf:Seq>
                <xmpMM:PreservedFileName>DSCF0001.RAF</xmpMM:PreservedFileName>
              </rdf:Description>
            </rdf:RDF>
          </x:xmpmeta>"##;
        let lineage = extract_xmp_lineage(&packet(xml)).expect("xmp lineage");
        assert_eq!(lineage.preserved_file_name.as_deref(), Some("DSCF0001.RAF"));
        assert!(lineage.history.is_empty());
    }

    #[test]
    fn nested_history_does_not_clear_outer_history_scope() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
                               xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#">
                <xmpMM:History><rdf:Seq>
                  <rdf:li><xmpMM:History><rdf:Seq><rdf:li stEvt:action="converted" stEvt:parameters="from image/x-fuji-raw to image/dng"/></rdf:Seq></xmpMM:History></rdf:li>
                  <rdf:li stEvt:action="converted" stEvt:parameters="from image/jpeg to image/dng"/>
                </rdf:Seq></xmpMM:History>
              </rdf:Description>
            </rdf:RDF>
          </x:xmpmeta>"##;
        let lineage = extract_xmp_lineage(&packet(xml)).expect("xmp lineage");
        assert_eq!(lineage.history.len(), 1);
        assert_eq!(
            lineage.history[0].parameters.as_deref(),
            Some("from image/jpeg to image/dng")
        );
    }

    #[test]
    fn resource_event_attributes_on_direct_rdf_description_are_read() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
                               xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#">
                <xmpMM:History><rdf:Seq><rdf:li><rdf:Description stEvt:action="converted" stEvt:parameters="from image/jpeg to image/dng"/></rdf:li></rdf:Seq></xmpMM:History>
              </rdf:Description>
            </rdf:RDF>
          </x:xmpmeta>"##;
        let lineage = extract_xmp_lineage(&packet(xml)).expect("xmp lineage");
        assert_eq!(lineage.history.len(), 1);
        assert_eq!(lineage.history[0].action.as_deref(), Some("converted"));
        assert_eq!(
            lineage.history[0].parameters.as_deref(),
            Some("from image/jpeg to image/dng")
        );
    }

    #[test]
    fn xmp_wrapper_prefix_is_namespace_equivalent() {
        let xml = r##"<meta:xmpmeta xmlns:meta="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
                               xmpMM:PreservedFileName="DSCF0001.RAF"/>
            </rdf:RDF>
          </meta:xmpmeta>"##;
        let lineage = extract_xmp_lineage(&packet(xml)).expect("xmp lineage");
        assert_eq!(lineage.preserved_file_name.as_deref(), Some("DSCF0001.RAF"));
    }

    #[test]
    fn wrong_xmp_wrapper_namespace_is_rejected() {
        let xml = r##"<meta:xmpmeta xmlns:meta="http://evil.example/meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
                               xmpMM:PreservedFileName="EVIL.RAF"/>
            </rdf:RDF>
          </meta:xmpmeta>"##;
        assert!(extract_xmp_lineage(&packet(xml)).is_none());
    }

    #[test]
    fn resource_event_elements_in_deeper_resources_are_ignored() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
                               xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
                               xmlns:ext="http://example.com/deep">
                <xmpMM:History><rdf:Seq><rdf:li><ext:Nested rdf:parseType="Resource">
                  <stEvt:action>converted</stEvt:action>
                  <stEvt:parameters>from image/x-fuji-raw to image/dng</stEvt:parameters>
                </ext:Nested></rdf:li></rdf:Seq></xmpMM:History>
              </rdf:Description>
            </rdf:RDF>
          </x:xmpmeta>"##;
        assert!(extract_xmp_lineage(&packet(xml)).is_none());
    }

    #[test]
    fn resource_event_elements_on_direct_rdf_description_are_read() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
                               xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#">
                <xmpMM:History><rdf:Seq><rdf:li><rdf:Description>
                  <stEvt:action>converted</stEvt:action>
                  <stEvt:parameters>from image/jpeg to image/dng</stEvt:parameters>
                </rdf:Description></rdf:li></rdf:Seq></xmpMM:History>
              </rdf:Description>
            </rdf:RDF>
          </x:xmpmeta>"##;
        let lineage = extract_xmp_lineage(&packet(xml)).expect("xmp lineage");
        assert_eq!(lineage.history.len(), 1);
        assert_eq!(
            lineage.history[0].parameters.as_deref(),
            Some("from image/jpeg to image/dng")
        );
    }

    #[test]
    fn duplicate_expanded_attributes_reject_the_packet() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:mm="http://ns.adobe.com/xap/1.0/mm/"
                               xmlns:alias="http://ns.adobe.com/xap/1.0/mm/"
                               mm:PreservedFileName="DSCF0001.RAF"
                               alias:PreservedFileName="EVIL.RAF"/>
            </rdf:RDF>
          </x:xmpmeta>"##;
        assert!(extract_xmp_lineage(&packet(xml)).is_none());
    }

    #[test]
    fn duplicate_attributes_reject_the_packet() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
                               xmpMM:PreservedFileName="DSCF0001.RAF"
                               xmpMM:PreservedFileName="EVIL.RAF"/>
            </rdf:RDF>
          </x:xmpmeta>"##;
        assert!(extract_xmp_lineage(&packet(xml)).is_none());
    }

    #[test]
    fn unresolved_xml_references_reject_the_packet() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/">
                <xmpMM:PreservedFileName>A&nbsp;B.RAF</xmpMM:PreservedFileName>
              </rdf:Description>
            </rdf:RDF>
          </x:xmpmeta>"##;
        assert!(extract_xmp_lineage(&packet(xml)).is_none());
    }

    #[test]
    fn predefined_xml_references_remain_valid() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/">
                <xmpMM:PreservedFileName>A&amp;B.RAF</xmpMM:PreservedFileName>
              </rdf:Description>
            </rdf:RDF>
          </x:xmpmeta>"##;
        let lineage = extract_xmp_lineage(&packet(xml)).expect("xmp lineage");
        assert_eq!(lineage.preserved_file_name.as_deref(), Some("A&B.RAF"));
    }

    #[test]
    fn malformed_xmp_yields_no_partial_lineage() {
        let xml = r##"<x:xmpmeta xmlns:x="adobe:ns:meta/">
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
              <rdf:Description xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmpMM:PreservedFileName="DSCF0001.RAF">
            </rdf:RDF>
          </x:xmpmeta>"##;
        assert!(extract_xmp_lineage(&packet(xml)).is_none());
    }

    #[test]
    fn absent_xmp_is_none() {
        assert!(extract_xmp_lineage(b"not a jpeg").is_none());
    }
}
