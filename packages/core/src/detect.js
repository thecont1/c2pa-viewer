// Format detection ported verbatim from src/compute.js (was server.py).

export function detectFormat(bytes, contentType, uri) {
    // new Uint8Array(typedArray, byteOffset, length) IGNORES the offset/length
    // arguments and copies the entire input — a 20 MiB asset would be copied
    // whole just to sniff the file-type box. subarray shares memory for Uint8Array
    // inputs; the ArrayBuffer overload does support offset/length.
    const sniffLength = Math.min(256, bytes.byteLength);
    const u8 = bytes instanceof Uint8Array
        ? bytes.subarray(0, sniffLength)
        : new Uint8Array(bytes, 0, sniffLength);
    if (u8[0] === 0xFF && u8[1] === 0xD8) return 'JPEG';
    if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4E && u8[3] === 0x47) return 'PNG';
    if (u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46) return 'GIF';
    if (u8[0] === 0x52 && u8[1] === 0x49 && u8[8] === 0x57 && u8[9] === 0x45) return 'WEBP';
    if ((u8[0] === 0x49 && u8[1] === 0x49 && u8[2] === 0x2A) ||
        (u8[0] === 0x4D && u8[1] === 0x4D && u8[2] === 0x00)) return 'TIFF';
    // ISO-BMFF brands: bytes 4-7 are 'ftyp'. Only the avif/avis brands count —
    // heic/heix/mif1 belong to HEIF and stay unsupported rather than mislabeled.
    // The major brand is authoritative, and the compatible-brand list matters
    // too: conforming files may use mif1 as the major brand while declaring
    // avif compatibility. Bound the scan by the declared box size and the
    // bytes actually available.
    const isBrand = (offset, brand) => (
        u8[offset] === brand.charCodeAt(0) &&
        u8[offset + 1] === brand.charCodeAt(1) &&
        u8[offset + 2] === brand.charCodeAt(2) &&
        u8[offset + 3] === brand.charCodeAt(3)
    );
    if (isBrand(4, 'ftyp') && u8.byteLength >= 12) {
        const declaredSize = ((u8[0] << 24) | (u8[1] << 16) | (u8[2] << 8) | u8[3]) >>> 0;
        const largeSize = declaredSize === 1;
        const majorOffset = largeSize ? 16 : 8;
        if ((isBrand(majorOffset, 'avif') || isBrand(majorOffset, 'avis'))) return 'AVIF';
        const brandsStart = largeSize ? 24 : 16;
        const boxEnd = declaredSize >= brandsStart ? Math.min(declaredSize, u8.byteLength) : u8.byteLength;
        for (let offset = brandsStart; offset + 4 <= boxEnd; offset += 4) {
            if (isBrand(offset, 'avif') || isBrand(offset, 'avis')) return 'AVIF';
        }
    }
    const ct = (contentType || '').toLowerCase();
    if (ct.includes('png')) return 'PNG';
    if (ct.includes('jpeg') || ct.includes('jpg')) return 'JPEG';
    if (ct.includes('webp')) return 'WEBP';
    if (ct.includes('gif')) return 'GIF';
    if (ct.includes('tiff')) return 'TIFF';
    if (ct.includes('avif')) return 'AVIF';
    const path = (uri || '').split('?')[0].toLowerCase();
    if (path.endsWith('.png')) return 'PNG';
    if (path.endsWith('.webp')) return 'WEBP';
    if (path.endsWith('.gif')) return 'GIF';
    if (path.endsWith('.avif')) return 'AVIF';
    if (path.endsWith('.tif') || path.endsWith('.tiff') || path.endsWith('.dng')) return 'TIFF';
    const err = new Error('unsupported_format');
    err.code = 'unsupported_format';
    err.name = 'UnsupportedFormatError';
    throw err;
}

// `image/jpeg`-style MIME for a detectFormat() result.
export function imageMime(format) {
    return `image/${format === 'JPEG' ? 'jpeg' : format.toLowerCase()}`;
}
