// Port of packages/core/src/detect.js — magic-byte/content-type/extension detection.
// Unknown bytes are an error. Do not pretend they are JPEG.

pub fn detect_format(bytes: &[u8], content_type: &str, uri: &str) -> Result<&'static str, &'static str> {
    let u8s = &bytes[..bytes.len().min(256)];
    let b = |i: usize| u8s.get(i).copied().unwrap_or(0);
    let brand = |offset: usize, name: &[u8; 4]| {
        b(offset) == name[0] && b(offset + 1) == name[1] && b(offset + 2) == name[2] && b(offset + 3) == name[3]
    };
    if b(0) == 0xFF && b(1) == 0xD8 {
        return Ok("JPEG");
    }
    if b(0) == 0x89 && b(1) == 0x50 && b(2) == 0x4E && b(3) == 0x47 {
        return Ok("PNG");
    }
    if b(0) == 0x47 && b(1) == 0x49 && b(2) == 0x46 {
        return Ok("GIF");
    }
    if b(0) == 0x52 && b(1) == 0x49 && b(8) == 0x57 && b(9) == 0x45 {
        return Ok("WEBP");
    }
    if (b(0) == 0x49 && b(1) == 0x49 && b(2) == 0x2A) || (b(0) == 0x4D && b(1) == 0x4D && b(2) == 0x00) {
        return Ok("TIFF");
    }
    // ISO-BMFF file-type brands. The major brand is authoritative, and the
    // compatible-brand list matters because conforming AVIFs may use mif1 as
    // their major brand. heic/heix stay unsupported rather than mislabeled.
    if brand(4, b"ftyp") && u8s.len() >= 12 {
        let size32 = u32::from_be_bytes([b(0), b(1), b(2), b(3)]) as u64;
        // Extended-size boxes carry a 64-bit largesize at bytes 8-15: the
        // major brand moves to 16 and the compatible list to 24. When size32
        // is 1 the 32-bit value is a sentinel, never the scan bound.
        let large_size = size32 == 1;
        let major_offset = if large_size { 16 } else { 8 };
        if brand(major_offset, b"avif") || brand(major_offset, b"avis") {
            return Ok("AVIF");
        }
        let brands_start = if large_size { 24 } else { 16 };
        let header_min = if large_size { 24 } else { 16 };
        let declared: Option<u64> = if large_size {
            if u8s.len() >= 16 {
                Some(u64::from_be_bytes([b(8), b(9), b(10), b(11), b(12), b(13), b(14), b(15)]))
            } else {
                None
            }
        } else {
            Some(size32)
        };
        if let Some(declared) = declared {
            // The scan never leaves the declared box: a size shorter than the
            // box's own header is malformed and scans nothing (brands in
            // following boxes are not evidence), while size zero means the
            // box runs to end-of-file and the whole window is in scope.
            let scan_end = if declared == 0 {
                u8s.len()
            } else if declared < header_min {
                0
            } else {
                (declared as usize).min(u8s.len())
            };
            let mut offset = brands_start;
            while offset + 4 <= scan_end {
                if brand(offset, b"avif") || brand(offset, b"avis") {
                    return Ok("AVIF");
                }
                offset += 4;
            }
        }
    }
    let ct = content_type.to_lowercase();
    if ct.contains("png") {
        return Ok("PNG");
    }
    if ct.contains("jpeg") || ct.contains("jpg") {
        return Ok("JPEG");
    }
    if ct.contains("webp") {
        return Ok("WEBP");
    }
    if ct.contains("gif") {
        return Ok("GIF");
    }
    if ct.contains("tiff") {
        return Ok("TIFF");
    }
    if ct.contains("avif") {
        return Ok("AVIF");
    }
    let path = uri.split('?').next().unwrap_or("").to_lowercase();
    if path.ends_with(".png") {
        return Ok("PNG");
    }
    if path.ends_with(".webp") {
        return Ok("WEBP");
    }
    if path.ends_with(".gif") {
        return Ok("GIF");
    }
    if path.ends_with(".avif") {
        return Ok("AVIF");
    }
    if path.ends_with(".tif") || path.ends_with(".tiff") || path.ends_with(".dng") {
        return Ok("TIFF");
    }
    Err("unsupported_format")
}

pub fn image_mime(format: &str) -> String {
    format!(
        "image/{}",
        if format == "JPEG" {
            "jpeg".to_string()
        } else {
            format.to_lowercase()
        }
    )
}

#[cfg(test)]
mod tests {
    use super::detect_format;

    fn bmff(major: &[u8; 4], compatible: &[&[u8; 4]]) -> Vec<u8> {
        let size = 16 + compatible.len() * 4;
        let mut out = Vec::new();
        out.extend_from_slice(&(size as u32).to_be_bytes());
        out.extend_from_slice(b"ftyp");
        out.extend_from_slice(major);
        out.extend_from_slice(&[0, 0, 0, 0]);
        for brand in compatible {
            out.extend_from_slice(*brand);
        }
        out
    }

    #[test]
    fn detects_avif_major_brand() {
        assert_eq!(detect_format(&bmff(b"avif", &[]), "", "x.bin"), Ok("AVIF"));
        assert_eq!(detect_format(&bmff(b"avis", &[]), "", "x.bin"), Ok("AVIF"));
    }

    #[test]
    fn detects_avif_compatible_brand() {
        let bytes = bmff(b"mif1", &[b"mif1", b"avif"]);
        assert_eq!(detect_format(&bytes, "application/octet-stream", "x.bin"), Ok("AVIF"));
    }

    #[test]
    fn heic_is_not_mislabeled_avif() {
        let bytes = bmff(b"heic", &[b"mif1", b"heic"]);
        assert_eq!(detect_format(&bytes, "", "x.bin"), Err("unsupported_format"));
    }

    #[test]
    fn content_type_and_filename_fallbacks_detect_avif() {
        assert_eq!(detect_format(&[1, 2, 3], "image/avif", "x.bin"), Ok("AVIF"));
        assert_eq!(detect_format(&[1, 2, 3], "", "photo.avif"), Ok("AVIF"));
    }

    fn bmff_extended(major: &[u8; 4], compatible: &[&[u8; 4]]) -> Vec<u8> {
        let size = 24 + compatible.len() * 4;
        let mut out = Vec::new();
        out.extend_from_slice(&1u32.to_be_bytes());
        out.extend_from_slice(b"ftyp");
        out.extend_from_slice(&(size as u64).to_be_bytes());
        out.extend_from_slice(major);
        out.extend_from_slice(&[0, 0, 0, 0]);
        for brand in compatible {
            out.extend_from_slice(*brand);
        }
        out
    }

    #[test]
    fn detects_avif_in_extended_size_box() {
        let bytes = bmff_extended(b"mif1", &[b"mif1", b"avif"]);
        assert_eq!(detect_format(&bytes, "application/octet-stream", "x.bin"), Ok("AVIF"));
        assert_eq!(detect_format(&bmff_extended(b"avif", &[]), "", "x.bin"), Ok("AVIF"));
    }

    #[test]
    fn brand_bytes_in_a_following_box_are_not_scanned() {
        // ftyp declares size 16 — exactly its header, no compatible list —
        // so the avif bytes that follow belong to a different box and are
        // not evidence for this one.
        let mut out = Vec::new();
        out.extend_from_slice(&16u32.to_be_bytes());
        out.extend_from_slice(b"ftyp");
        out.extend_from_slice(b"mif1");
        out.extend_from_slice(&[0, 0, 0, 0]);
        out.extend_from_slice(&12u32.to_be_bytes());
        out.extend_from_slice(b"avif");
        out.extend_from_slice(&[0, 0, 0, 0]);
        assert_eq!(detect_format(&out, "", "x.bin"), Err("unsupported_format"));
    }

    #[test]
    fn malformed_short_box_scans_nothing() {
        // size 8 is shorter than the box's own header; the scan must not
        // start at all, however much avif-looking data follows.
        let mut out = Vec::new();
        out.extend_from_slice(&8u32.to_be_bytes());
        out.extend_from_slice(b"ftyp");
        out.extend_from_slice(b"mif1");
        out.extend_from_slice(&[0, 0, 0, 0]);
        out.extend_from_slice(b"avif");
        assert_eq!(detect_format(&out, "", "x.bin"), Err("unsupported_format"));
    }

    #[test]
    fn size_zero_box_scans_to_end_of_window() {
        let mut out = Vec::new();
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(b"ftyp");
        out.extend_from_slice(b"mif1");
        out.extend_from_slice(&[0, 0, 0, 0]);
        out.extend_from_slice(b"avif");
        assert_eq!(detect_format(&out, "", "x.bin"), Ok("AVIF"));
    }
}
