// Port of packages/core/src/detect.js — magic-byte/content-type/extension detection.
// Unknown bytes are an error. Do not pretend they are JPEG.

pub fn detect_format(bytes: &[u8], content_type: &str, uri: &str) -> Result<&'static str, &'static str> {
    let u8s = &bytes[..bytes.len().min(12)];
    let b = |i: usize| u8s.get(i).copied().unwrap_or(0);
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
