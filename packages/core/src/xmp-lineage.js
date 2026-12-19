// Narrow XMP lineage extraction for source-type evidence.
//
// This is deliberately not a general XMP projection. The classifier needs
// only the fields that can disambiguate an Adobe DNG parent: whether the
// conversion chain began in a camera-native raw format or in an already
// rendered format such as JPEG. Everything is best-effort and internal to
// verification; malformed or absent XMP yields null, never an error.

import { parse as exifrParse } from 'exifr/dist/full.esm.mjs';
import sax from 'sax';

const NS_RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const NS_XMP_MM = 'http://ns.adobe.com/xap/1.0/mm/';
const NS_ST_EVT = 'http://ns.adobe.com/xap/1.0/sType/ResourceEvent#';
const NS_CRS = 'http://ns.adobe.com/camera-raw-settings/1.0/';
const NS_XMP_META = 'adobe:ns:meta/';

function nonempty(value) {
    const text = String(value ?? '').trim();
    return text || null;
}

function assignFirst(container, key, value) {
    if (container[key] == null) container[key] = nonempty(value);
}

function startCapture(capture, target, depth) {
    if (capture.current) return;
    capture.current = { target, depth, value: '' };
}

function finishCapture(capture, lineage, event) {
    const value = nonempty(capture.value);
    if (!value) return;
    if (capture.target === 'preserved_file_name') {
        if (!lineage.preserved_file_name) lineage.preserved_file_name = value;
    } else if (capture.target === 'raw_file_name') {
        if (!lineage.raw_file_name) lineage.raw_file_name = value;
    } else if (event) {
        if (capture.target === 'action' && !event.action) event.action = value;
        if (capture.target === 'parameters' && !event.parameters) event.parameters = value;
    }
}

function normalizeEvent(event) {
    event.action = nonempty(event.action);
    event.parameters = nonempty(event.parameters);
    return event;
}

function parseXmpPacket(packet) {
    const lineage = { preserved_file_name: null, raw_file_name: null, history: [] };
    const parser = sax.parser(true, { xmlns: true, strictEntities: true });
    const stack = [];
    const capture = { current: null };
    let depth = 0;
    let historyDepth = null;
    let event = null;
    let eventDepth = null;
    let malformed = false;
    let pendingAttributes = [];
    let rootSeen = false;

    parser.onerror = () => {
        malformed = true;
    };

    parser.onattribute = (attr) => {
        if (pendingAttributes.some((seen) => seen.uri === attr.uri && seen.local === attr.local)) {
            malformed = true;
        }
        pendingAttributes.push(attr);
    };

    parser.onopentag = (node) => {
        pendingAttributes = [];
        depth += 1;
        if (!rootSeen) {
            rootSeen = true;
            const validXmpRoot = node.uri === NS_XMP_META && node.local === 'xmpmeta';
            const validRdfRoot = node.uri === NS_RDF && node.local === 'RDF';
            if (!validXmpRoot && !validRdfRoot) malformed = true;
        }
        const parent = stack[stack.length - 1];
        const isHistoryContainer = node.uri === NS_XMP_MM && node.local === 'History';
        const isHistoryEntry = node.uri === NS_RDF && node.local === 'li';
        const isEventDescription = node.uri === NS_RDF && node.local === 'Description' && eventDepth === depth - 1;
        stack.push({ depth, isHistoryContainer, isHistoryEntry, isEventDescription });

        if (isHistoryContainer && historyDepth === null) historyDepth = depth;
        if (historyDepth !== null && isHistoryEntry && !event) {
            event = { action: null, parameters: null };
            eventDepth = depth;
        }

        for (const attr of Object.values(node.attributes || {})) {
            if (!attr || typeof attr !== 'object') continue;
            if (attr.uri === NS_XMP_MM && attr.local === 'PreservedFileName') {
                assignFirst(lineage, 'preserved_file_name', attr.value);
            } else if (attr.uri === NS_CRS && attr.local === 'RawFileName') {
                assignFirst(lineage, 'raw_file_name', attr.value);
            } else if ((eventDepth === depth || isEventDescription) && attr.uri === NS_ST_EVT && event) {
                if (attr.local === 'action') assignFirst(event, 'action', attr.value);
                if (attr.local === 'parameters') assignFirst(event, 'parameters', attr.value);
            }
        }

        if (node.uri === NS_XMP_MM && node.local === 'PreservedFileName' && !lineage.preserved_file_name) {
            startCapture(capture, 'preserved_file_name', depth);
        } else if (node.uri === NS_CRS && node.local === 'RawFileName' && !lineage.raw_file_name) {
            startCapture(capture, 'raw_file_name', depth);
        } else if (eventDepth !== null && node.uri === NS_ST_EVT && event) {
            const inEventResource = depth === eventDepth + 1
                || (depth === eventDepth + 2 && parent && parent.isEventDescription);
            if (inEventResource && node.local === 'action' && !event.action) startCapture(capture, 'action', depth);
            if (inEventResource && node.local === 'parameters' && !event.parameters) startCapture(capture, 'parameters', depth);
        }
    };

    parser.ontext = (text) => {
        if (capture.current) capture.current.value += text;
    };
    parser.oncdata = (text) => {
        if (capture.current) capture.current.value += text;
    };

    parser.onclosetag = () => {
        const closed = stack.pop() || {};
        if (capture.current && capture.current.depth === depth) {
            const current = capture.current;
            capture.current = null;
            finishCapture(current, lineage, event);
        }
        if (closed.isHistoryEntry && eventDepth === depth && event) {
            const normalized = normalizeEvent(event);
            if (normalized.action || normalized.parameters) lineage.history.push(normalized);
            event = null;
            eventDepth = null;
        }
        if (closed.isHistoryContainer && historyDepth === depth) historyDepth = null;
        depth -= 1;
    };

    try {
        parser.write(packet.replace(/\0+$/g, '')).close();
    } catch {
        malformed = true;
    }
    if (malformed) return null;
    if (!lineage.preserved_file_name && !lineage.raw_file_name && !lineage.history.length) return null;
    return lineage;
}

function xmpPayload(packet) {
    // PNG iTXt frames XMP as keyword NUL, compression flag/method,
    // language-tag NUL, translated-keyword NUL, then the XML text. exifr
    // passes the complete chunk through when parsing is disabled, so remove
    // that container header here. JPEG/TIFF extraction already starts at the
    // XML packet and is returned unchanged.
    const keyword = 'XML:com.adobe.xmp';
    if (!packet.startsWith(keyword)) return packet;
    let offset = keyword.length;
    if (packet.charCodeAt(offset) !== 0) return null;
    offset += 1;
    const compressionFlag = packet.charCodeAt(offset);
    const compressionMethod = packet.charCodeAt(offset + 1);
    if (compressionFlag !== 0 || compressionMethod !== 0) return null;
    offset += 2;
    const languageEnd = packet.indexOf('\0', offset);
    if (languageEnd < 0) return null;
    const translatedEnd = packet.indexOf('\0', languageEnd + 1);
    if (translatedEnd < 0) return null;
    return packet.slice(translatedEnd + 1);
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
            xmp: { parse: false, multiSegment: true },
            iptc: false,
            icc: false,
            jfif: false,
            ihdr: false,
            silentErrors: true,
        });
    } catch {
        return null;
    }
    if (!parsed || typeof parsed.xmp !== 'string') return null;
    const packet = xmpPayload(parsed.xmp);
    return packet ? parseXmpPacket(packet) : null;
}
