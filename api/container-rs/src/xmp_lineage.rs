// Port of packages/core/src/xmp-lineage.js — narrow XMP lineage extraction.
// The classifier only needs enough structured history to distinguish a
// camera-native-raw → DNG conversion from a rendered-JPEG → DNG conversion.
// Everything here is best-effort evidence extraction, never asset validation.

use quick_xml::events::Event;
use quick_xml::{Reader, XmlVersion};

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

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|window| window == needle)
}

fn xmp_packet(bytes: &[u8]) -> Option<&[u8]> {
    // XMP in JPEG lives in the standard APP1 packet and is conventionally
    // rooted at <x:xmpmeta>. This deliberately avoids decoding whole image
    // bytes as text: only the packet itself is handed to the XML parser.
    let start = find_subslice(bytes, b"<x:xmpmeta")?;
    let close = b"</x:xmpmeta>";
    let end_start = find_subslice(&bytes[start..], close)? + start;
    Some(&bytes[start..end_start + close.len()])
}

fn nonempty(value: String) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() { None } else { Some(trimmed.to_string()) }
}

pub fn extract_xmp_lineage(bytes: &[u8]) -> Option<XmpLineage> {
    let packet = xmp_packet(bytes)?;
    let text = std::str::from_utf8(packet).ok()?;
    let mut reader = Reader::from_str(text);
    let mut out = XmpLineage::default();

    loop {
        let event = match reader.read_event() {
            Ok(event) => event,
            Err(_) => break,
        };
        match event {
            Event::Start(element) | Event::Empty(element) => {
                let local = element.local_name();
                let local_bytes = local.as_ref();
                let mut action = None;
                let mut parameters = None;
                for attr in element.attributes().flatten() {
                    let key = attr.key.local_name();
                    let key_bytes = key.as_ref();
                    let value = match attr.decoded_and_normalized_value(XmlVersion::Implicit1_0, reader.decoder()) {
                        Ok(value) => value.into_owned(),
                        Err(_) => continue,
                    };
                    match key_bytes {
                        b"PreservedFileName" if out.preserved_file_name.is_none() => {
                            out.preserved_file_name = nonempty(value);
                        }
                        b"RawFileName" if out.raw_file_name.is_none() => {
                            out.raw_file_name = nonempty(value);
                        }
                        b"action" => action = nonempty(value),
                        b"parameters" => parameters = nonempty(value),
                        _ => {}
                    }
                }
                if local_bytes == b"li" && (action.is_some() || parameters.is_some()) {
                    out.history.push(XmpHistoryEvent { action, parameters });
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }

    if out.preserved_file_name.is_none() && out.raw_file_name.is_none() && out.history.is_empty() {
        None
    } else {
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn absent_xmp_is_none() {
        assert!(extract_xmp_lineage(b"not a jpeg").is_none());
    }
}
