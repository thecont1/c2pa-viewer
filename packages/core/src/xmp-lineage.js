// Narrow XMP lineage extraction for source-type evidence.
//
// This is deliberately not a general XMP projection. The classifier needs
// only the fields that can disambiguate an Adobe DNG parent: whether the
// conversion chain began in a camera-native raw format or in an already
// rendered format such as JPEG. Everything is best-effort and internal to
// verification; malformed or absent XMP yields null, never an error.

import { parse as exifrParse } from 'exifr/dist/full.esm.mjs';

function firstText(value) {
    if (Array.isArray(value)) value = value[0];
    if (value === undefined || value === null) return null;
    const text = String(value).trim();
    return text || null;
}

function normalizeHistory(value) {
    if (!value) return [];
    const rows = Array.isArray(value) ? value : [value];
    return rows.map((row) => {
        if (!row || typeof row !== 'object') return null;
        const action = firstText(row.action ?? row.Action);
        const parameters = firstText(row.parameters ?? row.Parameters);
        if (!action && !parameters) return null;
        return { action, parameters };
    }).filter(Boolean);
}

export async function extractXmpLineage(bytes) {
    let parsed;
    try {
        parsed = await exifrParse(bytes, {
            exif: false,
            gps: false,
            ifd1: false,
            interop: false,
            makerNote: false,
            userComment: false,
            xmp: true,
            iptc: false,
            icc: false,
            jfif: false,
            ihdr: false,
            translateValues: true,
            reviveValues: true,
            sanitize: true,
        });
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;

    const lineage = {
        preserved_file_name: firstText(parsed.PreservedFileName ?? parsed.preservedFileName),
        raw_file_name: firstText(parsed.RawFileName ?? parsed.rawFileName),
        history: normalizeHistory(parsed.History ?? parsed.history),
    };
    if (!lineage.preserved_file_name && !lineage.raw_file_name && !lineage.history.length) return null;
    return lineage;
}
