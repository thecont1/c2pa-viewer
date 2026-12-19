/**
 * Image Metadata Visualization Script
 */

const metadataMappings = {
    exposureModes: { 0: 'Auto', 1: 'Manual', 2: 'Aperture Priority', 3: 'Shutter Priority' },
    meteringModes: { 0: 'Unknown', 1: 'Average', 2: 'Center-weighted', 3: 'Spot', 5: 'Matrix' },
    flashStates: { 0: 'No Flash', 1: 'Flash Fired' },
    whiteBalance: { 0: 'Auto', 1: 'Manual' },
    actions: {
        'c2pa.opened': {
            icon: '📂',
            description: 'Opened a pre-existing file'
        },
        'c2pa.color_adjustments': {
            icon: '🎨',
            description: 'Color adjustments'
        },
        'c2pa.cropped': {
            icon: '✂️',
            description: 'Used cropping tools, reducing or expanding visible content area'
        },
        'c2pa.drawing': {
            icon: '✏️',
            description: 'Used tools like pencils, brushes, erasers, or shape, path, or pen tools'
        },
        'c2pa.resized': {
            icon: '🔍',
            description: 'Changed dimensions or file size'
        },
        'c2pa.filtered': {
            icon: '🔮',
            description: 'Applied filters or effects'
        },
        'c2pa.created': {
            icon: '✨',
            description: 'Created a new asset'
        },
        'c2pa.repaired': {
            icon: '🩹',
            description: 'Repaired or reconstructed part of the asset'
        },
        'c2pa.reviewed': {
            icon: '👁️',
            description: 'Content was reviewed without being changed'
        },
        'c2pa.rendered': {
            icon: '🎬',
            description: 'Produced by interpreting structured source data (e.g. SVG or 3D scene data)'
        },
        'c2pa.modified': {
            icon: '✏️',
            description: 'Modified the content (general edit)'
        },
        'c2pa.watermarked': {
            icon: '💧',
            description: 'Embedded a watermark (legacy action name)'
        },
        'c2pa.watermarked.bound': {
            icon: '💧',
            description: 'Embedded a watermark bound to this asset'
        },
        'c2pa.watermarked.unbound': {
            icon: '💧',
            description: 'Embedded a watermark that is not bound to this asset'
        }
    },
    // Adobe Camera Raw parameter names to user-friendly labels
    acrParameters: {
        'Blacks2012': 'Blacks',
        'Clarity2012': 'Clarity',
        'Dehaze': 'Dehaze',
        'Exposure2012': 'Exposure',
        'Highlights2012': 'Highlights',
        'Shadows2012': 'Shadows',
        'Whites2012': 'Whites',
        'Contrast2012': 'Contrast',
        'Saturation': 'Saturation',
        'Vibrance': 'Vibrance',
        'Temperature': 'Temperature',
        'Tint': 'Tint',
        'LensProfileEnable': 'Lens Profile Correction',
        'LuminanceAdjustmentRed': 'Red Luminance',
        'LuminanceAdjustmentOrange': 'Orange Luminance',
        'LuminanceAdjustmentYellow': 'Yellow Luminance',
        'LuminanceAdjustmentGreen': 'Green Luminance',
        'LuminanceAdjustmentAqua': 'Aqua Luminance',
        'LuminanceAdjustmentBlue': 'Blue Luminance',
        'LuminanceAdjustmentPurple': 'Purple Luminance',
        'LuminanceAdjustmentMagenta': 'Magenta Luminance',
        'SaturationAdjustmentRed': 'Red Saturation',
        'SaturationAdjustmentOrange': 'Orange Saturation',
        'SaturationAdjustmentYellow': 'Yellow Saturation',
        'SaturationAdjustmentGreen': 'Green Saturation',
        'SaturationAdjustmentAqua': 'Aqua Saturation',
        'SaturationAdjustmentBlue': 'Blue Saturation',
        'SaturationAdjustmentPurple': 'Purple Saturation',
        'SaturationAdjustmentMagenta': 'Magenta Saturation',
        'HueAdjustmentRed': 'Red Hue',
        'HueAdjustmentOrange': 'Orange Hue',
        'HueAdjustmentYellow': 'Yellow Hue',
        'HueAdjustmentGreen': 'Green Hue',
        'HueAdjustmentAqua': 'Aqua Hue',
        'HueAdjustmentBlue': 'Blue Hue',
        'HueAdjustmentPurple': 'Purple Hue',
        'HueAdjustmentMagenta': 'Magenta Hue',
        'LuminanceSmoothing': 'Luminance Smoothing (Noise Reduction)',
        'ColorNoiseReduction': 'Color Noise Reduction',
        'Sharpness': 'Sharpness',
        'SharpenRadius': 'Sharpen Radius',
        'SharpenDetail': 'Sharpen Detail',
        'SharpenEdgeMasking': 'Sharpen Edge Masking',
        'PerspectiveRotate': 'Perspective Rotation',
        'PerspectiveVertical': 'Perspective Vertical',
        'PerspectiveHorizontal': 'Perspective Horizontal',
        'PerspectiveScale': 'Perspective Scale',
        'PerspectiveAspect': 'Perspective Aspect',
        'PerspectiveUpright': 'Perspective Upright',
        'Defringe': 'Defringe',
        'PostCropVignetteAmount': 'Post-Crop Vignette',
        'GrainAmount': 'Grain Amount',
        'Texture': 'Texture',
        'Look Table': 'Look/Preset',
        'Point Curve': 'Tone Curve',
        'Masking': 'Masking'
    }
};

async function extractParamsFromUrl() {
    const urlParams = new URLSearchParams(window.location.search);
    return {
        imageUri: urlParams.get('uri') || null
    };
}

async function loadExifMetadataFromApi(uri) {
    try {
        const data = await C2paApi.exifMetadata(uri);
        
        const imageKey = Object.keys(data)[0];
        return data[imageKey];
    } catch (error) {
        console.error('Error loading EXIF metadata from API:', error);
        displayError(`Failed to load metadata: ${error.message}`);
        return null;
    }
}


// HTML-escape for untrusted metadata interpolated into innerHTML — signed
// assets are attacker-controlled input, and the dashboard shares this origin
// (its API key sits in localStorage). Attribute breakouts and script injection
// through crafted IPTC/CreativeWork strings must not be possible.
function escHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// URL scheme allowlist for metadata-driven hrefs — escaping cannot stop a
// javascript: URL, so anything outside http(s)/mailto is dropped.
function safeUrl(url, { allowMailto = false } = {}) {
    const u = String(url ?? '').trim();
    const ok = /^https?:\/\//i.test(u) || (allowMailto && /^mailto:/i.test(u));
    return ok ? u : '#';
}

function displayError(message) {
    const sidebarContent = document.querySelector('.sidebar-content');
    sidebarContent.innerHTML = `
        <div class="error">
            <strong>Error:</strong> ${escHtml(message)}
        </div>
    `;
}

function showLoading() {
    // Show spinner on welcome screen (behind select button)
    const loader = document.getElementById('loadingIndicator');
    if (loader) {
        loader.style.display = 'block';
    }
    setImageMetadataVisible(false);
    
    // Hide sidebar sections during loading
    const sidebarContent = document.querySelector('.sidebar-content');
    const sections = sidebarContent.querySelectorAll('.thumbnail-section, .provenance-section, .metadata-grid, .description-section');
    sections.forEach(section => {
        if (section && section.style) {
            section.style.display = 'none';
        }
    });
}

function hideLoading() {
    // Hide spinner
    const loader = document.getElementById('loadingIndicator');
    if (loader) {
        loader.style.display = 'none';
    }
    
    // Show all sections
    const sidebarContent = document.querySelector('.sidebar-content');
    const sections = sidebarContent.querySelectorAll('.thumbnail-section, .provenance-section, .metadata-grid, .description-section');
    sections.forEach(section => {
        if (section && section.style) {
            section.style.display = 'block';
        }
    });
}

// The hero badge states the engine's verdict, never mere credential presence:
// a tampered asset carries credentials and must NOT read as verified. The
// established trichotomy is computed engine-side in both lanes, so the viewer
// does not re-litigate validation here. `verdictState` is the established
// answer ('valid_trusted' | 'valid_untrusted' | 'invalid') or null when the
// engine could not say — which is shown as caution, never confidence.
function establishedAnswerOf(aiDisclosure) {
    const questions = aiDisclosure && aiDisclosure.questions;
    const established = questions && questions.established;
    return established && typeof established.answer === 'string' ? established.answer : null;
}

// ---------------------------------------------------------------------------
// Stripped-manifest recovery (Phase 7)
//
// When local verification finds no embedded credentials, the viewer offers a
// free server-side recovery check: the jobs lane decodes watermark lookup
// keys from the pixels, resolves them against the manifest registry, and
// cryptographically validates any candidate. The offer is explicit consent —
// local verification never sends bytes anywhere, and this is the one flow
// that does, so the small print says exactly that. Result rendering reuses
// the standard provenance pipeline: the API projection passes the same
// provenance rows through verbatim, so recovered history renders with the
// full richness of embedded credentials, framed by an honest banner.
// ---------------------------------------------------------------------------

const RECOVERY_MAX_BYTES = 10 * 1024 * 1024;
const RECOVERY_POLL_MS = 2500;
const RECOVERY_TIMEOUT_MS = 3 * 60 * 1000;

let currentRecoverySource = null;
let recoveryPollTimer = null;

// — Ultra HDR (JPEG gain map) display mode —
// Ultra HDR JPEGs are ordinary baseline/progressive JPEGs — the SDR
// rendition — followed by a gain-map secondary image in an MPF container,
// signalled by hdrgm:Version in the primary XMP packet. HDR-capable browsers
// reconstruct the HDR rendition automatically. Because the SDR rendition is
// already in the file verbatim, showing it is not tone-mapping: strip the
// HDR signalling and the secondary image, and what remains IS the SDR image,
// byte-exact. The stripped copy is display-only — metadata panels keep
// reading the original file.
const hdrView = {
    source: null,        // File/Blob or URL string the bytes come from
    bytes: null,         // full source bytes, fetched lazily
    sdrUrl: null,        // object URL of the stripped SDR copy
    originalSrc: null,   // what mainImage.src held before the first toggle
    sdrMode: false,
};

function asciiAt(u8, offset, text) {
    if (offset + text.length > u8.length) return false;
    for (let i = 0; i < text.length; i++) {
        if (u8[offset + i] !== text.charCodeAt(i)) return false;
    }
    return true;
}

function detectUltraHdrJPEG(u8) {
    if (u8.length < 4 || u8[0] !== 0xFF || u8[1] !== 0xD8) return false;
    // The hdrgm signalling lives in the primary XMP packet, which cameras
    // write early (immediately after EXIF). 256 KiB of head covers even
    // large embedded thumbnails; the scan is a one-pass byte compare.
    const needle = 'hdrgm:Version';
    const end = Math.min(u8.length, 256 * 1024) - needle.length;
    outer: for (let i = 0; i < end; i++) {
        if (u8[i] !== 104) continue; // 'h'
        for (let j = 1; j < needle.length; j++) {
            if (u8[i + j] !== needle.charCodeAt(j)) continue outer;
        }
        return true;
    }
    return false;
}

// Walk the JPEG segment structure and copy everything except the HDR
// signalling (XMP packets, the MPF directory) and everything past the first
// image's EOI (the gain map). ICC and EXIF stay — color and orientation are
// part of the SDR rendition.
function extractSdrJpeg(u8) {
    if (u8.length < 4 || u8[0] !== 0xFF || u8[1] !== 0xD8) return null;
    const chunks = [];
    let size = 0;
    const push = (start, end) => { chunks.push(u8.subarray(start, end)); size += end - start; };
    push(0, 2);
    let pos = 2;
    while (pos + 3 < u8.length) {
        if (u8[pos] !== 0xFF) return null;
        const marker = u8[pos + 1];
        if (marker === 0xFF) { push(pos, pos + 1); pos += 1; continue; } // padding byte
        if (marker === 0xD8) return null; // second SOI before EOI — malformed primary
        if (marker === 0xD9) {
            push(pos, pos + 2);
            const out = new Uint8Array(size);
            let at = 0;
            for (const c of chunks) { out.set(c, at); at += c.length; }
            return out;
        }
        if (marker === 0x01) { push(pos, pos + 2); pos += 2; continue; } // TEM
        if (marker === 0xDA) {
            // Scan data: entropy bytes run until the first real marker — FF
            // in entropy data is always stuffed (FF00) or a restart (FFD0-D7).
            const len = (u8[pos + 2] << 8) | u8[pos + 3];
            let p = pos + 2 + len;
            while (p + 1 < u8.length) {
                if (u8[p] === 0xFF && u8[p + 1] !== 0x00 && !(u8[p + 1] >= 0xD0 && u8[p + 1] <= 0xD7)) break;
                p++;
            }
            push(pos, p);
            pos = p;
            continue;
        }
        const len = (u8[pos + 2] << 8) | u8[pos + 3];
        const end = pos + 2 + len;
        if (end > u8.length) return null;
        const isXmp = marker === 0xE1
            && (asciiAt(u8, pos + 4, 'http://ns.adobe.com/xap/1.0/')
                || asciiAt(u8, pos + 4, 'http://ns.adobe.com/xmp/extension/'));
        const isMpf = marker === 0xE2 && asciiAt(u8, pos + 4, 'MPF');
        if (!isXmp && !isMpf) push(pos, end);
        pos = end;
    }
    return null;
}

async function hdrSourceBytes() {
    if (hdrView.bytes) return hdrView.bytes;
    const src = hdrView.source;
    if (!src) return null;
    try {
        if (typeof src === 'string') {
            const resp = await fetch(src);
            if (!resp.ok) return null;
            hdrView.bytes = new Uint8Array(await resp.arrayBuffer());
        } else {
            hdrView.bytes = new Uint8Array(await src.arrayBuffer());
        }
        return hdrView.bytes;
    } catch {
        return null;
    }
}

function resetHdrToggle() {
    if (hdrView.sdrUrl) { URL.revokeObjectURL(hdrView.sdrUrl); }
    hdrView.source = null;
    hdrView.bytes = null;
    hdrView.sdrUrl = null;
    hdrView.originalSrc = null;
    hdrView.sdrMode = false;
    const btn = document.getElementById('hdrToggle');
    if (btn) {
        btn.style.display = 'none';
        btn.setAttribute('aria-pressed', 'false');
    }
}

function renderHdrToggle() {
    const btn = document.getElementById('hdrToggle');
    if (!btn) return;
    btn.setAttribute('aria-pressed', hdrView.sdrMode ? 'true' : 'false');
    btn.setAttribute('aria-label', hdrView.sdrMode ? 'Show HDR version' : 'Show SDR version');
    btn.title = hdrView.sdrMode ? 'Show HDR version' : 'Show SDR version';
}

// Called by both image flows once the image is displayed. Detection reads
// only the head of the file; the full bytes are fetched lazily on the first
// toggle. Failures degrade silently to no button — HDR display is an
// enhancement, never a blocker.
async function setupHdrToggle(source) {
    resetHdrToggle();
    const btn = document.getElementById('hdrToggle');
    if (!btn || !source) return;
    try {
        let head;
        if (typeof source === 'string') {
            // data:/blob:/http(s) — fetch the head; servers may ignore Range,
            // in which case the whole body arrives and the scan still only
            // reads the head. data: URLs are already in memory either way.
            const resp = await fetch(source, { headers: { Range: 'bytes=0-262143' } });
            if (!resp.ok) return;
            head = new Uint8Array(await resp.arrayBuffer());
        } else {
            head = new Uint8Array(await source.slice(0, 256 * 1024).arrayBuffer());
        }
        if (!detectUltraHdrJPEG(head)) return;
        hdrView.source = source;
        btn.style.display = '';
        renderHdrToggle();
    } catch {
        // unreadable bytes — no HDR affordance
    }
}

function initHdrToggle() {
    const btn = document.getElementById('hdrToggle');
    if (!btn) return;
    btn.addEventListener('click', async () => {
        const mainImage = document.getElementById('mainImage');
        if (!mainImage || !hdrView.source) return;
        if (!hdrView.sdrUrl) {
            const bytes = await hdrSourceBytes();
            const sdr = bytes && extractSdrJpeg(bytes);
            if (!sdr) return; // malformed — stay in HDR, no state change
            hdrView.sdrUrl = URL.createObjectURL(new Blob([sdr], { type: 'image/jpeg' }));
        }
        if (!hdrView.originalSrc) hdrView.originalSrc = mainImage.src;
        hdrView.sdrMode = !hdrView.sdrMode;
        mainImage.src = hdrView.sdrMode ? hdrView.sdrUrl : hdrView.originalSrc;
        renderHdrToggle();
    });
}

function resetRecoveryPanel() {
    currentRecoverySource = null;
    if (recoveryPollTimer) { clearTimeout(recoveryPollTimer); recoveryPollTimer = null; }
    const panel = document.getElementById('recoveryPanel');
    if (panel) { panel.style.display = 'none'; panel.innerHTML = ''; }
}

function recoveryPanel() {
    return document.getElementById('recoveryPanel');
}

function offerRecovery(source) {
    const panel = recoveryPanel();
    if (!panel) return;
    currentRecoverySource = source;
    const disclosure = source.type === 'upload'
        ? 'The image file is uploaded to c2pa.creds.im for this check — local verification never sends it anywhere.'
        : 'The image is fetched and checked on c2pa.creds.im servers.';
    panel.innerHTML = `
        <div class="recovery-offer">
            <p class="recovery-lead">No credentials are embedded in this image.</p>
            <p class="recovery-copy">If it reached you through social media or messaging apps, credentials may have been stripped along the way. A free check can look for a signed original through the watermark in the pixels.</p>
            <button type="button" class="recovery-action" id="recoveryStartBtn">Check for recovered provenance</button>
            <p class="recovery-smallprint">${escHtml(disclosure)} Free checks are limited per day.</p>
        </div>
    `;
    panel.style.display = 'block';
    const btn = document.getElementById('recoveryStartBtn');
    if (btn) btn.addEventListener('click', startRecoveryCheck);
}

function renderRecoveryState(html) {
    const panel = recoveryPanel();
    if (!panel) return;
    panel.innerHTML = html;
    panel.style.display = 'block';
}

function renderRecoveryPending() {
    renderRecoveryState(`
        <div class="recovery-pending">
            <p class="recovery-lead">Checking for a signed original…</p>
            <p class="recovery-copy">This can take up to a minute. The pixels are examined for a watermark, and any hit is verified cryptographically against the signed original.</p>
            <div class="recovery-spinner" aria-hidden="true"></div>
        </div>
    `);
}

function renderRecoveryTerminal(title, copy, tone) {
    renderRecoveryState(`
        <div class="recovery-result recovery-${tone}">
            <p class="recovery-lead">${escHtml(title)}</p>
            <p class="recovery-copy">${escHtml(copy)}</p>
        </div>
    `);
}

async function startRecoveryCheck() {
    const source = currentRecoverySource;
    if (!source) return;
    renderRecoveryPending();
    try {
        if (source.type === 'upload' && source.file.size > RECOVERY_MAX_BYTES) {
            renderRecoveryTerminal(
                'This image is too large for the free check',
                'The free recovery check accepts images up to 10 MB. Larger images can be verified programmatically with an API key.',
                'negative',
            );
            return;
        }
        let resp;
        if (source.type === 'upload') {
            resp = await fetch('/v1/recovery', {
                method: 'POST',
                headers: { 'content-type': source.file.type || 'application/octet-stream' },
                body: source.file,
            });
        } else {
            resp = await fetch('/v1/recovery', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: source.uri }),
            });
        }
        if (resp.status === 429) {
            const body = await resp.json().catch(() => null);
            if (body && body.code === 'free_allowance_exhausted') {
                renderRecoveryTerminal(
                    'You\u2019ve used today\u2019s free recovery checks',
                    'The free allowance resets at midnight UTC. Verification with an API key is never limited by the free budget — see c2pa.creds.im/integrate.',
                    'negative',
                );
            } else {
                renderRecoveryTerminal(
                    'Today\u2019s free recovery budget is spent',
                    'The free service resets at midnight UTC. This cap only exists because watermark recovery is real computing cost — verification with an API key is never affected by it.',
                    'negative',
                );
            }
            return;
        }
        if (resp.status === 403) {
            renderRecoveryTerminal('Server check unavailable here', 'The recovery check is only available on c2pa.creds.im.', 'negative');
            return;
        }
        if (!resp.ok) {
            const body = await resp.json().catch(() => null);
            renderRecoveryTerminal('The check could not be started', (body && body.detail) || 'Something went wrong — try again later.', 'negative');
            return;
        }
        const created = await resp.json();
        pollRecoveryJob(created.job_id, Date.now());
    } catch (e) {
        renderRecoveryTerminal('The check is unavailable', 'The recovery service could not be reached — it may not be deployed in this environment.', 'negative');
    }
}

async function pollRecoveryJob(jobId, startedAt) {
    const remaining = RECOVERY_TIMEOUT_MS - (Date.now() - startedAt);
    if (remaining <= 0) {
        renderRecoveryTerminal('The check is taking unusually long', 'The service is busy — try again later.', 'negative');
        return;
    }
    // The deadline binds the in-flight work too, not just the polling loop:
    // a fetch — or a response body that never finishes — would otherwise
    // suspend the deadline indefinitely. The abort signal reaches both the
    // request and the pending body read; expiry renders the same timeout
    // outcome as an expired loop.
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), remaining);
    try {
        const resp = await fetch(`/v1/recovery/${jobId}`, { signal: controller.signal });
        if (!resp.ok) {
            renderRecoveryTerminal('The check result is unavailable', 'Something went wrong — try again later.', 'negative');
            return;
        }
        const job = await resp.json();
        if (job.status === 'succeeded') {
            renderRecoveryOutcome(job.result);
            return;
        }
        if (job.status === 'failed') {
            renderRecoveryTerminal('The check failed', 'The image could not be processed — it may be corrupt or in an unsupported format.', 'negative');
            return;
        }
        recoveryPollTimer = setTimeout(() => pollRecoveryJob(jobId, startedAt), RECOVERY_POLL_MS);
    } catch (e) {
        if (controller.signal.aborted && Date.now() - startedAt >= RECOVERY_TIMEOUT_MS) {
            renderRecoveryTerminal('The check is taking unusually long', 'The service is busy — try again later.', 'negative');
            return;
        }
        recoveryPollTimer = setTimeout(() => pollRecoveryJob(jobId, startedAt), RECOVERY_POLL_MS * 2);
    } finally {
        clearTimeout(abortTimer);
    }
}

// The API VerifyResult and the browser-lane metadata share their core shapes
// by construction — both are projections of the same core analysis, and the
// provenance rows pass through verbatim. The mapping is therefore thin; what
// differs is nesting, not structure.
function apiResultToViewerMetadata(result) {
    const am = result.active_manifest || {};
    const trustLists = (result.engine && result.engine.trust_lists) || null;
    const thumbs = result.thumbnails || {};
    const ingredient = Array.isArray(thumbs.ingredient_thumbnails) && thumbs.ingredient_thumbnails[0];
    return {
        provenance: result.provenance || [],
        trust: trustLists ? { lists: trustLists, warnings: (result.trust && result.trust.warnings) || [] } : null,
        digital_source_type: am.digital_source_type || null,
        inferred_hints: am.inferred_hints || [],
        ai_disclosure: am.ai_disclosure || null,
        soft_bindings: am.soft_bindings || [],
        durability: result.durability ?? null,
        revocation: am.revocation ?? null,
        conforming_product: am.conforming_product ?? null,
        identity: am.identity ?? null,
        author_info: am.author || null,
        chain: [],
        thumbnails: ingredient ? { ingredient_thumbnail: ingredient.data_base64 } : {},
    };
}

function renderRecoveryOutcome(result) {
    if (!result || typeof result !== 'object') {
        renderRecoveryTerminal('The check returned nothing usable', 'Something went wrong — try again later.', 'negative');
        return;
    }

    // Edge case before everything else: the server engine found embedded
    // credentials the browser lane could not read — no recovery involved.
    const recovery = result.recovery || null;
    if (!recovery && result.status && result.status !== 'no_manifest') {
        renderViewerMetadataFromApi(result);
        // The browser lane already wrote its status card — most likely "No
        // Credentials Found", since it could not read these credentials at
        // all — and nothing has corrected it. The API verdict vocabulary is
        // the same verdict in different words; the mapping is explicit
        // rather than a passthrough so an unrecognized API status degrades
        // to the unknown-outcome card instead of a false pass.
        const apiVerdict = { trusted: 'valid_trusted', valid_untrusted: 'valid_untrusted', invalid: 'invalid' }[result.status] || null;
        updateC2PAStatus(true, (result.provenance || []).length, apiVerdict);
        renderRecoveryBanner(
            'Credentials found by the server engine',
            'This image does carry credentials — the server-side engine reads formats the browser engine cannot. Everything below is embedded in this copy.',
            'positive',
        );
        return;
    }

    if (!recovery || !recovery.status) {
        renderRecoveryTerminal('No evidence of prior signing', 'No credentials are embedded, and no watermark evidence of a signed original was found. This image may never have been signed, may have been signed without a durable watermark, or its watermark may not have survived.', 'negative');
        return;
    }

    if (recovery.status === 'recovered' && recovery.recovered_result) {
        const recoveredResult = {
            ...recovery.recovered_result,
            provenance: Array.isArray(recovery.recovered_result.provenance)
                ? recovery.recovered_result.provenance.map((row) => row && row.verification === 'Asset Binding Failed'
                    ? {
                        ...row,
                        verification_note: 'Expected here: recompression changed the file, so the signed byte fingerprint no longer matches. The watermark is the binding for this recovered copy.',
                    }
                    : row)
                : recovery.recovered_result.provenance,
        };
        renderViewerMetadataFromApi(recoveredResult);
        renderRecoveryBanner(
            'Signed original recovered',
            'This copy had its credentials stripped in transit — typically by a platform re-save or screenshot — but the pixels carry a watermark that led back to the original signed record. That record\u2019s signature checks out cryptographically. Everything below is the recovered original provenance, not evidence embedded in this copy.',
            'positive',
        );
        updateC2PAStatusRecovered();
        return;
    }

    if (recovery.status === 'unresolved') {
        renderRecoveryTerminal(
            'Watermark lookup unresolved',
            'A watermark payload decoded from this image was used as a lookup key, but the registry search is unresolved — no record declares it. The record may never have been verified through this service, or the watermark reading was noise — extraction occasionally produces plausible-looking bits from ordinary images.',
            'inconclusive',
        );
        return;
    }

    if (recovery.status === 'check_incomplete') {
        renderRecoveryTerminal(
            'Watermark check did not complete',
            'The watermark recovery check could not finish — the image pixels or the decoder did not survive the attempt. An incomplete check is not a negative result: this image may or may not carry a watermark.',
            'inconclusive',
        );
        return;
    }

    if (recovery.status === 'resolved_unvalidated') {
        renderRecoveryTerminal(
            'Inconclusive watermark evidence',
            'The watermark reading led to candidate records, but none cryptographically matches this image. Most likely the reading was noise — this says nothing about whether the image was ever signed.',
            'inconclusive',
        );
        return;
    }

    // no_lookup_keys and anything else: the honest negative.
    renderRecoveryTerminal('No evidence of prior signing', 'No credentials are embedded, and no watermark evidence of a signed original was found. This image may never have been signed, may have been signed without a durable watermark, or its watermark may not have survived.', 'negative');
}

function renderViewerMetadataFromApi(result) {
    const meta = apiResultToViewerMetadata(result);
    const hasProvenance = meta.provenance.length > 0;
    renderC2PAMetadata(hasProvenance ? meta.provenance : null, hasProvenance, meta.trust, { revocation: meta.revocation, conforming_product: meta.conforming_product });
    renderAiInvolvement(meta.ai_disclosure, meta.digital_source_type, meta.provenance);
    renderNamedActor(meta.identity);
    if (meta.author_info) renderAuthorInfo(meta.author_info);
    updateDigitalSourceType(meta.digital_source_type, meta.inferred_hints);
    renderCredentialDurability({
        softBindings: meta.soft_bindings,
        durability: meta.durability,
        hasCredentials: hasProvenance,
    });
    if (meta.thumbnails && meta.thumbnails.ingredient_thumbnail) renderSourceThumbnail(meta.thumbnails);
}

function renderRecoveryBanner(title, copy, tone) {
    const panel = recoveryPanel();
    if (!panel) return;
    panel.innerHTML = `
        <div class="recovery-result recovery-${tone}">
            <p class="recovery-lead">${escHtml(title)}</p>
            <p class="recovery-copy">${escHtml(copy)}</p>
        </div>
    `;
    panel.style.display = 'block';
}

function updateC2PAStatusRecovered() {
    const statusCard = document.getElementById('ccStatusCard');
    const statusValue = document.getElementById('ccStatusValue');
    const statusSubline = document.getElementById('ccStatusSubline');
    if (!statusCard || !statusValue) return;
    statusCard.classList.remove('verified', 'unverified', 'invalid', 'empty');
    statusCard.dataset.state = 'recovered';
    statusValue.textContent = 'Credentials Recovered';
    if (statusSubline) statusSubline.textContent = 'Stripped in transit — the signed original checks out.';
}

function updateC2PAStatus(hasC2PA, provenanceCount = 0, verdictState = null) {
    const statusCard = document.getElementById('ccStatusCard');
    const statusValue = document.getElementById('ccStatusValue');
    const statusSubline = document.getElementById('ccStatusSubline');

    if (!statusCard || !statusValue) return;

    statusCard.classList.remove('verified', 'unverified', 'invalid', 'empty');

    if (!hasC2PA) {
        statusCard.dataset.state = 'none';
        statusValue.textContent = 'No Credentials Found';
        if (statusSubline) statusSubline.textContent = 'Nothing here vouches for this image.';
        return;
    }

    if (verdictState === 'invalid') {
        statusCard.dataset.state = 'invalid';
        statusValue.textContent = 'Verification Failed';
        if (statusSubline) statusSubline.textContent = 'The credential failed validation. Treat every claim in it as untrustworthy.';
        return;
    }

    if (verdictState === 'valid_trusted') {
        statusCard.dataset.state = 'valid_trusted';
        statusValue.textContent = 'Authenticity Verified';
        if (statusSubline) statusSubline.textContent = 'Valid signature by a trusted signer.';
        return;
    }

    if (verdictState === 'valid_untrusted') {
        // The cryptography holds but no trust list vouches for the signer —
        // caution, neither confidence nor alarm.
        statusCard.dataset.state = 'valid_untrusted';
        statusValue.textContent = 'Signature Valid';
        if (statusSubline) statusSubline.textContent = 'The signer is not on a trust list.';
        return;
    }

    // Anything else — null, 'unknown', or a value this build does not
    // recognize — means the engine could not establish a verification
    // outcome. Unknown is not a passing grade: never present it as one.
    statusCard.dataset.state = 'unknown';
    statusValue.textContent = 'Verification status unknown';
    if (statusSubline) statusSubline.textContent = 'The verification outcome could not be determined — treat every claim as unverified.';
}

function updateDigitalSourceType(digitalSourceType, hints) {
    const section = document.getElementById('digitalSourceSection');
    const card = document.getElementById('digitalSourceCard');
    const label = document.getElementById('digitalSourceLabel');
    const hintEl = document.getElementById('digitalSourceHint');

    if (!section || !card || !label) return;

    if (digitalSourceType && digitalSourceType.label) {
        section.style.display = 'block';
        card.classList.remove('verified', 'declared', 'ai-generated', 'undeclared', 'inferred-ai', 'ingredient-evidence');
        const code = digitalSourceType.code;
        const basis = digitalSourceType.basis;
        const aiCodes = new Set([
            'trainedAlgorithmicMedia',
            'algorithmicallyEnhanced',
            'compositeWithTrainedAlgorithmicMedia',
            'algorithmicMedia',
        ]);
        const declared = code && (basis === 'signed_action' || basis === 'signed_metadata');
        const ingredientEvidence = code && basis === 'ingredient';
        const hint = Array.isArray(hints) && hints[0];

        if (!declared) {
            card.classList.add('undeclared');
            // Layperson framing: when the signer stayed silent but evidence
            // exists, the evidence IS the answer to "where did this come
            // from" — lead with it in plain language, grade it in the
            // subline. The dashed border is the honest visual grade: same
            // color family as declared evidence, but not solid.
            const nbsp = '\u00a0';
            const inferredHeadlines = {
                'compositeWithTrainedAlgorithmicMedia': `Edited with Generative${nbsp}AI`,
                'trainedAlgorithmicMedia': 'AI-generated',
                'algorithmicallyEnhanced': `Enhanced with${nbsp}AI`,
            };
            if (ingredientEvidence) {
                card.classList.add('ingredient-evidence');
            }
            if (hint && aiCodes.has(hint.code)) {
                card.classList.add('inferred-ai');
                label.textContent = inferredHeadlines[hint.code] || hint.label;
            } else {
                label.textContent = digitalSourceType.label;
            }
        } else {
            label.textContent = digitalSourceType.label;
            if (aiCodes.has(code)) {
                card.classList.add('ai-generated');
            } else {
                // A declared capture type is a fact about the content, not a
                // trust state — it gets typographic weight, not the green that
                // belongs to verification alone.
                card.classList.add('declared');
            }
        }
        if (hintEl) {
            let hintText = '';
            if (!declared) {
                if (hint && aiCodes.has(hint.code)) {
                    if (hint.basis === 'signed_action') {
                        hintText = 'The signer didn’t declare a source type — but the signed edit history explicitly records generative AI content.';
                    } else {
                        hintText = hint.reason === 'action'
                            ? 'The signer didn’t declare a source type — but the signed edit history shows AI-generated content was added.'
                            : 'The signer didn’t declare a source type — the signing tool’s identity suggests AI involvement.';
                    }
                } else if (ingredientEvidence) {
                    hintText = 'The signer didn’t declare the asset’s source type directly — the signed ingredient chain is the evidence for this classification.';
                } else {
                    hintText = 'The signer didn’t say how this image was made.';
                }
            }
            hintEl.textContent = hintText;
        }
    } else {
        section.style.display = 'none';
        if (hintEl) hintEl.textContent = '';
    }
}

function isWatermarkSoftBinding(binding) {
    if (!binding || typeof binding !== 'object') return false;
    const alg = String(binding.alg || '').toLowerCase();
    return binding.type === 'watermark' || alg.includes('watermark') || alg.includes('trustmark') || !!binding.watermarked_action;
}

function durabilityCoverage(rows) {
    let matched = 0;
    let total = 0;
    for (const row of rows) {
        const coverage = row && row.coverage;
        if (!coverage) continue;
        matched += Number(coverage.matched) || 0;
        total += Number(coverage.total) || 0;
    }
    return { matched, total };
}

function incompleteDurabilityHint(rows) {
    const detections = rows.map((row) => row && row.detection);
    if (detections.includes('unsupported_variant')) {
        return 'The signed record declares a watermark variant this verifier cannot decode yet. Whether it survives in the pixels is unknown.';
    }
    if (detections.includes('unchecked_scope')) {
        return 'The declaration is region- or time-scoped, but this verifier can check whole-image watermark payloads only.';
    }
    if (detections.includes('not_checked')) {
        return 'This image falls outside the verifier’s safety limits for pixel inspection, so the watermark check did not run.';
    }
    return 'The signed record declares a watermark, but this check could not determine whether it survives in the pixels.';
}

// Soft-binding declarations and pixel-detection results are separate
// evidentiary layers. This card makes that difference explicit: a valid
// manifest can be cryptographically sound and still disappear forever when a
// platform strips metadata.
function renderCredentialDurability({ softBindings = [], durability = null, hasCredentials = false } = {}) {
    const section = document.getElementById('credentialDurabilitySection');
    const card = document.getElementById('credentialDurabilityCard');
    const label = document.getElementById('credentialDurabilityLabel');
    const hint = document.getElementById('credentialDurabilityHint');
    if (!section || !card || !label || !hint) return;

    card.classList.remove('verified', 'declared', 'attention', 'incomplete', 'manifest-only');
    if (!hasCredentials) {
        section.hidden = true;
        label.textContent = '';
        hint.textContent = '';
        return;
    }

    const bindings = Array.isArray(softBindings) ? softBindings.filter(Boolean) : [];
    let state;
    let value;
    let copy;

    if (!bindings.length) {
        state = 'manifest-only';
        value = 'Embedded metadata only';
        copy = 'No durable watermark is declared in the signed record. If a platform strips this metadata, watermark recovery cannot bring the credential back.';
    } else {
        const watermarkBindings = bindings.filter(isWatermarkSoftBinding);
        if (!watermarkBindings.length) {
            state = 'declared';
            value = 'Soft binding declared';
            copy = 'The signed record declares a non-watermark soft binding. This verifier’s recovery lane currently resolves supported watermark bindings only.';
        } else {
            const rows = durability && Array.isArray(durability.bindings) ? durability.bindings.filter(Boolean) : [];
            if (!rows.length) {
                state = 'declared';
                value = 'Watermark declared, unchecked';
                copy = 'The signed record declares a durable watermark that can act as a recovery key. This check did not look for it in the pixels, so survival is unverified here.';
            } else {
                const detections = rows.map((row) => row && row.detection);
                const exact = detections.filter((d) => d === 'matched').length;
                const partial = detections.filter((d) => d === 'partial_match').length;
                if (exact === rows.length) {
                    state = 'verified';
                    value = 'Durable watermark verified';
                    copy = 'A watermark in the pixels exactly matches the signed declaration. If metadata is stripped, the watermark can still lead back to this signed record.';
                } else if (detections.includes('mismatch')) {
                    state = 'attention';
                    value = 'Watermark payload mismatch';
                    copy = 'A watermark decodes in the pixels, but its payload does not match the signed declaration. Recovery evidence is uncertain.';
                } else if (exact > 0 || partial > 0) {
                    const coverage = durabilityCoverage(rows);
                    state = 'incomplete';
                    value = 'Watermark partly verified';
                    copy = coverage.total
                        ? `${coverage.matched} of ${coverage.total} declared watermark blocks match the pixels. Recovery may still be possible, but durable coverage is incomplete.`
                        : 'At least one declared watermark partly matches the pixels, but durable coverage is incomplete.';
                } else if (detections.every((d) => d === 'not_detected')) {
                    state = 'attention';
                    value = 'Declared watermark not detected';
                    copy = 'The signed record declares a watermark, but none was detected in these pixels. It may never have been embedded, or it may not have survived recompression.';
                } else {
                    state = 'incomplete';
                    value = 'Durability check incomplete';
                    copy = incompleteDurabilityHint(rows);
                }
            }
        }
    }

    card.classList.add(state);
    label.textContent = value;
    hint.textContent = copy;
    section.hidden = false;
}

function renderPhotographyMetadata(metadata) {
    const photography = metadata.photography || {};
    
    setFullText('cameraMake', photography.camera_make || 'Unknown');
    setFullText('cameraModel', photography.camera_model || 'Unknown');
    setFullText('lensModel', photography.lens_model || 'Unknown');
    setFullText('aperture', photography.aperture || 'Unknown');
    setFullText('shutterSpeed', photography.shutter_speed || 'Unknown');
    setFullText('iso', photography.iso || 'Unknown');
    setFullText('focalLength', photography.focal_length || 'Unknown');
    setFullText('dateOriginal', photography.date_original || 'Unknown');
    setFullText('dateDigitized', photography.date_digitized || 'Unknown');
    // Handle case where artist might be an object or array
    const artistValue = typeof photography.artist === 'string' ? photography.artist : 
                       Array.isArray(photography.artist) ? photography.artist.join(', ') : 
                       'Unknown';
    setFullText('artist', artistValue);
    setFullText('colorSpace', photography.color_space || 'Unknown');
    setFullText('colorProfile', photography.color_profile || 'Unknown');
}

function renderIPTCMetadata(metadata) {
    const iptc = metadata.iptc || {};
    
    // Build description section with title and description
    const descSection = document.querySelector('.description-section');
    let html = '<h2 class="section-title">IPTC Metadata</h2>';
    
    // Add title if available
    if (iptc.title) {
        html += `<h3 class="iptc-title">${escHtml(iptc.title)}</h3>`;
    }
    
    // Add description
    const description = iptc.description || metadata.photography?.description || 'No description available';
    html += `<p class="description-text">${escHtml(description)}</p>`;
    
    // Add location if available
    if (iptc.location || iptc.city) {
        const location = [iptc.location, iptc.city].filter(Boolean).join(', ');
        html += `<p class="iptc-location">📍 ${escHtml(location)}</p>`;
    }
    
    // Add keywords if available
    if (iptc.keywords) {
        html += `<p class="iptc-keywords"><strong>Keywords:</strong> ${escHtml(iptc.keywords)}</p>`;
    }
    
    descSection.innerHTML = html;
}

function renderGPSMetadata(metadata) {
    const gps = metadata.gps || {};
    const locationSection = Array.from(document.querySelectorAll('.metadata-section')).find(section => 
        section.querySelector('h2') && section.querySelector('h2').textContent.includes('Location')
    );
    
    if (gps.latitude && gps.longitude && gps.latitude !== 'None' && gps.longitude !== 'None') {
        // Format latitude and longitude with degree symbols and directions
        let lat = parseFloat(gps.latitude);
        let lon = parseFloat(gps.longitude);
        
        const latDirection = lat >= 0 ? 'N' : 'S';
        const lonDirection = lon >= 0 ? 'E' : 'W';
        
        lat = Math.abs(lat);
        lon = Math.abs(lon);
        
        const latDeg = Math.floor(lat);
        const latMin = Math.floor((lat - latDeg) * 60);
        const latSec = ((lat - latDeg - latMin / 60) * 3600).toFixed(2);
        
        const lonDeg = Math.floor(lon);
        const lonMin = Math.floor((lon - lonDeg) * 60);
        const lonSec = ((lon - lonDeg - lonMin / 60) * 3600).toFixed(2);
        
        const formattedLat = `${latDeg}°${latMin}'${latSec}" ${latDirection}`;
        const formattedLon = `${lonDeg}°${lonMin}'${lonSec}" ${lonDirection}`;
        
        const gpsElement = document.getElementById('gpsCoordinates');
        const gpsItem = document.getElementById('gpsItem');
        if (gpsElement) {
            const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(gps.latitude)},${encodeURIComponent(gps.longitude)}`;
            gpsElement.innerHTML = `<a href="${escHtml(mapsUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(formattedLat)}, ${escHtml(formattedLon)}</a>`;
        }
        if (gpsItem) {
            gpsItem.style.display = 'flex';
        }
        
        // Show location section (legacy)
        if (locationSection) {
            locationSection.style.display = 'block';
        }
    } else {
        // Hide GPS item
        const gpsItem = document.getElementById('gpsItem');
        if (gpsItem) {
            gpsItem.style.display = 'none';
        }
        
        // Hide location section if GPS coordinates are not available (legacy)
        if (locationSection) {
            locationSection.style.display = 'none';
        }
    }
}

function setFullText(elementId, text) {
    const element = document.getElementById(elementId);
    if (!element) return;
    
    element.textContent = text;
    element.classList.remove('tooltip');
    element.removeAttribute('data-tooltip');
}

function renderExifMetadata(metadata) {
    const exif = metadata.exif || {};
    
    setFullText('format', metadata.format || 'JPEG');
    setFullText('resolution', 
        exif.XResolution && exif.YResolution 
            ? `${exif.XResolution} x ${exif.YResolution} DPI` 
            : 'Unknown');
    setFullText('dimensions', 
        metadata.width && metadata.height 
            ? `${metadata.width} × ${metadata.height}` 
            : 'Unknown');
    setFullText('fileSize', 
        metadata.file_size_bytes ? `${metadata.file_size_mb} MB (${metadata.file_size_bytes.toLocaleString()} bytes)` : 'Unknown');
    setFullText('software', exif.Software || 'Unknown');
    
    setFullText('exposureMode',
        exif.ExposureMode !== undefined ? metadataMappings.exposureModes[exif.ExposureMode] || 'Unknown' : 'Unknown');
    
    setFullText('meteringMode', 
        exif.MeteringMode !== undefined ? metadataMappings.meteringModes[exif.MeteringMode] || 'Unknown' : 'Unknown');
    
    setFullText('flash', 
        exif.Flash !== undefined ? metadataMappings.flashStates[exif.Flash] || 'Unknown' : 'Unknown');
    
    setFullText('whiteBalance', 
        exif.WhiteBalance !== undefined ? metadataMappings.whiteBalance[exif.WhiteBalance] || 'Unknown' : 'Unknown');
}

async function loadC2PAMetadataFromApi(uri) {
    try {
        const data = await C2paApi.c2paMetadata(uri);
        return {
            provenance: data.provenance,
            thumbnails: data.thumbnails || {},
            digital_source_type: data.digital_source_type || null,
            inferred_hints: data.inferred_hints || [],
            ai_disclosure: data.ai_disclosure ?? null,
            soft_bindings: data.soft_bindings || [],
            durability: data.durability ?? null,
            linked_resources: data.linked_resources ?? null,
            identity: data.identity ?? null,
            revocation: data.revocation ?? null,
            conforming_product: data.conforming_product ?? null,
            bounded_times: data.bounded_times ?? null,
            chain: data.chain || [],
            trust: data.trust ?? null,
            author_info: data.author_info || null
        };
    } catch (error) {
        console.error('Error loading C2PA metadata:', error);
        return null;
    }
}

// Delegated handler for the expand/collapse buttons rendered into
// #provenanceList via innerHTML (keeps CSP free of 'unsafe-inline').
document.addEventListener('click', (e) => {
    if (e.target.closest('#provenanceList .expand-btn')) {
        toggleProvenanceExpansion();
    }
});

function toggleProvenanceExpansion() {
    const collapsedItems = document.querySelectorAll('.collapsed-item');
    const toggleBtn = document.getElementById('provenanceToggle');
    const collapseBtn = document.getElementById('provenanceCollapse');
    const isExpanded = collapseBtn && collapseBtn.style.display !== 'none';
    
    collapsedItems.forEach(item => {
        item.style.display = isExpanded ? 'none' : 'block';
    });
    
    if (toggleBtn) {
        toggleBtn.style.display = isExpanded ? 'block' : 'none';
    }
    if (collapseBtn) {
        collapseBtn.style.display = isExpanded ? 'none' : 'block';
    }
}

function getActionLabel(item) {
    // Extract a human-readable label from the action
    if (item.action) {
        // Convert c2pa.action_name to "Action Name"
        const actionName = item.action.replace('c2pa.', '').replace(/_/g, ' ');
        return actionName.charAt(0).toUpperCase() + actionName.slice(1);
    }
    return 'Action';
}

function formatActionParameters(parameters) {
    // Format action parameters into a readable description
    if (!parameters || Object.keys(parameters).length === 0) {
        return null;
    }
    
    // Handle Adobe Camera Raw parameters
    const acrKey = parameters['com.adobe.acr'];
    const acrValue = parameters['com.adobe.acr.value'];
    
    if (acrKey && acrValue !== undefined) {
        const friendlyName = metadataMappings.acrParameters[acrKey] || acrKey;
        
        // Format the value with appropriate sign for numbers
        let formattedValue = acrValue;
        if (!isNaN(parseFloat(acrValue)) && acrValue !== 'Masking changed' && !acrValue.includes('Changed')) {
            const numVal = parseFloat(acrValue);
            // For exposure values that might be in hundredths
            if (acrKey === 'Exposure2012' && Math.abs(numVal) > 10) {
                formattedValue = (numVal / 100).toFixed(2);
            }
            // Add + sign for positive numbers (except for certain parameters)
            if (numVal > 0 && !['Masking', 'Look Table', 'Point Curve', 'LensProfileEnable'].includes(acrKey)) {
                formattedValue = '+' + formattedValue;
            }
        }
        
        // Special handling for specific parameter types
        if (acrValue === 'Masking changed') {
            return 'Masking was modified';
        }
        if (acrValue.includes('Changed')) {
            return `${friendlyName} was modified`;
        }
        if (acrKey === 'LensProfileEnable' && acrValue === '1') {
            return `${friendlyName} enabled`;
        }
        
        return `${friendlyName}: ${formattedValue}`;
    }
    
    // Handle ingredients (for opened action)
    if (parameters.ingredients) {
        return 'Opened source file';
    }
    
    // Generic fallback - format all key-value pairs
    const parts = [];
    for (const [key, value] of Object.entries(parameters)) {
        if (key.startsWith('com.')) continue; // Skip Adobe-specific keys
        if (typeof value === 'object') continue; // Skip nested objects
        parts.push(`${key}: ${value}`);
    }
    
    return parts.length > 0 ? parts.join(', ') : null;
}

function renderC2PAMetadata(provenance, hasC2PA = true, trustInfo = null, verificationExtras = null) {
    const provenanceList = document.getElementById('provenanceList');
    const provenanceEmpty = document.getElementById('provenanceEmpty');
    
    if (!provenance || provenance.length === 0) {
        provenanceList.style.display = 'none';
        provenanceEmpty.style.display = 'flex';
        return;
    }
    
    // Show list, hide empty state
    provenanceList.style.display = 'block';
    provenanceEmpty.style.display = 'none';
    
    // Extract author info from provenance
    const authors = [];
    const filteredProvenance = provenance.filter(item => {
        if (item.name === 'Author' && item.author_details) {
            authors.push(item);
            return authors.length > 1;
        }
        return true;
    });

    if (authors[0]) {
        renderAuthorInfo(authors[0].author_details);
    }
    
    const totalItems = filteredProvenance.length;
    const shouldCollapse = totalItems >= 6; // Need at least 6 items to show collapse button
    
    let html = '';
    
    // Helper to render a single item
    function renderItem(item, isHidden = false) {
        const hiddenClass = isHidden ? 'style="display: none;"' : '';
        const collapsedClass = isHidden ? 'collapsed-item' : '';
        
        if (item.name === 'Action' && item.action) {
            const actionInfo = metadataMappings.actions[item.action];
            const icon = actionInfo?.icon || '📋';
            const actionLabel = getActionLabel(item);
            
            // Get specific parameter description or fall back to generic description
            const paramDescription = formatActionParameters(item.parameters);
            const description = paramDescription || actionInfo?.description || item.action;
            
            return `
                <li class="provenance-item ${collapsedClass}" ${hiddenClass}>
                    <strong>${icon} ${escHtml(actionLabel)}</strong>
                    <p>${escHtml(description)}</p>
                    ${item.software ? `<p class="timestamp">Tool: ${escHtml(item.software)}</p>` : ''}
                    ${item.when ? `<p class="timestamp">${escHtml(item.when)}</p>` : ''}
                    ${item.when_iso ? `<p class="timestamp">${escHtml(item.when_iso)}</p>` : ''}
                </li>
            `;
        } else if (item.name === 'Ingredient') {
            return `
                <li class="provenance-item verified ${collapsedClass}" ${hiddenClass}>
                    <strong>📸 Original Image</strong>
                    <p>Source image with embedded C2PA metadata</p>
                    ${item.relationship ? `<p class="timestamp">Relationship: ${escHtml(item.relationship)}</p>` : ''}
                </li>
            `;
        } else if (item.trust) {
            return `
                <li class="provenance-item ${item.trust.startsWith('Trusted') ? 'verified' : ''} ${collapsedClass}" ${hiddenClass}>
                    <strong>🔏 Signer Trust</strong>
                    <p>${escHtml(item.trust)}</p>
                    ${trustInfo && trustInfo.lists && trustInfo.lists.c2pa && trustInfo.lists.c2pa.issued_at ? `<p class="timestamp">Trust list as of ${escHtml(String(trustInfo.lists.c2pa.issued_at).slice(0, 10))}</p>` : ''}
                    ${((trustInfo && trustInfo.warnings) || []).map(w => `<p class="trust-warning">${escHtml(w.message || '')}</p>`).join('')}
                    ${verificationExtras && verificationExtras.revocation ? `<p class="timestamp">Revocation: ${escHtml(revocationStatusText(verificationExtras.revocation.status))}</p>` : ''}
                    ${verificationExtras && verificationExtras.conforming_product ? `<p class="timestamp">Conforming product: ${escHtml(conformingProductText(verificationExtras.conforming_product))}</p>` : ''}
                </li>
            `;
        } else if (item.verification) {
            const verified = item.verification === 'Signature Valid';
            const attention = !verified && (
                item.verification.includes('Invalid')
                || item.verification.includes('Failed')
                || item.verification.includes('Not Trusted')
            );
            const marker = verified ? '✓' : attention ? '⚠' : '?';
            return `
                <li class="provenance-item ${verified ? 'verified' : ''} ${attention ? 'attention' : ''} ${collapsedClass}" ${hiddenClass}>
                    <strong>${marker} Verification</strong>
                    <p>${escHtml(item.verification)}</p>
                    ${item.verification_note ? `<p class="timestamp">${escHtml(item.verification_note)}</p>` : ''}
                    ${item.issuer ? `<p class="timestamp">Issuer: ${escHtml(item.issuer)}</p>` : ''}
                </li>
            `;
        } else if (item.generator) {
            return `
                <li class="provenance-item ${collapsedClass}" ${hiddenClass}>
                    <strong>⚙️ Claim Generator</strong>
                    <p>${escHtml(item.generator)}</p>
                    ${item.version ? `<p class="timestamp">Version: ${escHtml(item.version)}</p>` : ''}
                </li>
            `;
        } else if (item.issuer && item.name === 'Issued By') {
            return `
                <li class="provenance-item ${collapsedClass}" ${hiddenClass}>
                    <strong>🏛️ Issued By</strong>
                    <p>${escHtml(item.issuer)}</p>
                </li>
            `;
        } else if (item.date && item.name === 'Issued On') {
            return `
                <li class="provenance-item ${collapsedClass}" ${hiddenClass}>
                    <strong>📅 Issued On</strong>
                    <p>${escHtml(item.date)}</p>
                    ${item.date_iso ? `<p class="timestamp">${escHtml(item.date_iso)}</p>` : ''}
                </li>
            `;
        } else if (item.name === 'Copyright' && item.copyright) {
            return `
                <li class="provenance-item ${collapsedClass}" ${hiddenClass}>
                    <strong>© Copyright</strong>
                    <p>${escHtml(item.copyright)}</p>
                </li>
            `;
        } else if (item.name === 'History completeness' && item.statement) {
            return `
                <li class="provenance-item ${collapsedClass}" ${hiddenClass}>
                    <strong>History completeness</strong>
                    <p>${escHtml(item.statement)}</p>
                </li>
            `;
        } else if (item.author) {
            return `
                <li class="provenance-item verified ${collapsedClass}" ${hiddenClass}>
                    <strong>👤 Author</strong>
                    <p>${escHtml(item.author)}</p>
                </li>
            `;
        } else if (item.title) {
            return `
                <li class="provenance-item ${collapsedClass}" ${hiddenClass}>
                    <strong>📝 Title</strong>
                    <p>${escHtml(item.title)}</p>
                </li>
            `;
        }
        return '';
    }
    
    // Show first 3 items (or all if less than 6)
    const visibleCount = shouldCollapse ? 3 : totalItems;
    for (let i = 0; i < visibleCount && i < totalItems - 1; i++) {
        html += renderItem(filteredProvenance[i], false);
    }
    
    // Add collapsed middle items and collapse button (if needed)
    if (shouldCollapse) {
        // Hidden count = total - 4 (first 3 visible + Verification visible)
        const hiddenCount = totalItems - 4;
        for (let i = 3; i < totalItems - 1; i++) {
            html += renderItem(filteredProvenance[i], true);
        }
        
        // Add expand/collapse button
        html += `
            <li class="provenance-item expand-toggle" id="provenanceToggle">
                <button class="expand-btn" type="button">
                    <span>+${hiddenCount} more entries</span>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                        <polyline points="6 9 12 15 18 9"></polyline>
                    </svg>
                </button>
            </li>
            <li class="provenance-item collapse-toggle" id="provenanceCollapse" style="display: none;">
                <button class="expand-btn" type="button">
                    <span>Show less</span>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                        <polyline points="18 15 12 9 6 15"></polyline>
                    </svg>
                </button>
            </li>
        `;
        
        // Show last item (Verification)
        html += renderItem(filteredProvenance[totalItems - 1], false);
    } else {
        // No collapse: the first loop already rendered every row except the
        // last (the i < totalItems - 1 guard), so only the final row remains.
        // Re-rendering the middle rows here duplicated them.
        html += renderItem(filteredProvenance[totalItems - 1], false);
    }
    
    provenanceList.innerHTML = html;
}

function chainVerdictText(node) {
    if (node.missing) return 'Not verified';
    if (node.signature === 'invalid') return 'Signature invalid';
    if (node.signature === 'valid') {
        if (node.signer_trust === 'trusted') return 'Signature valid · Trusted';
        if (node.signer_trust === 'untrusted') return 'Signature valid · Untrusted signer';
        return 'Signature valid';
    }
    return 'Not verified';
}

function oversightText(level) {
    return typeof level === 'string' && level ? level.replaceAll('_', ' ') : null;
}

function disclosureLine(disclosure) {
    const name = disclosure.model_name || disclosure.model_type || 'Unnamed model';
    const oversight = oversightText(disclosure.human_oversight_level);
    return oversight ? `${name} · human oversight: ${oversight}` : name;
}

// The softwareAgent is where the layperson-meaningful evidence lives:
// "c2pa.drawing" is jargon, but "Adobe Firefly" is a name people recognize.
// The flattened action list never reaches the viewer (c2pa_data stays in the
// worker), but every action is already projected into the provenance rows as
// { name: 'Action', action, software } — join against those instead.
// The producer's agent list is authoritative: it is built from the exact
// actions that qualified as AI edits. The name-join below is the fallback
// for data captured before the producer emitted agents, and it can over-
// credit: a generative c2pa.edited and an ordinary c2pa.edited share the
// action name, so the join cannot exclude the ordinary editor's software.
function aiEditAgents(editActionNames, provenance, producerAgents) {
    if (Array.isArray(producerAgents)) {
        const distinct = [];
        for (const agent of producerAgents) {
            const name = typeof agent === 'string' ? agent.trim() : '';
            if (name && !distinct.includes(name)) distinct.push(name);
        }
        return distinct;
    }
    const names = new Set(editActionNames || []);
    const agents = [];
    for (const row of provenance || []) {
        if (!row || row.name !== 'Action' || !names.has(row.action)) continue;
        const agent = typeof row.software === 'string' ? row.software.trim() : '';
        if (agent && !agents.includes(agent)) agents.push(agent);
    }
    return agents;
}

// Rows carry a tone: 'attention' marks the content-affirmative answers a
// layperson scans for — AI-generated or AI-edited content — rendered in the
// alert color. Publisher disclosure is meta-information about the signer's
// process, not a content property, so it never gets the alarm treatment.
function aiAnswerRows(ai, digitalSourceType, provenance) {
    const questions = ai && ai.questions ? ai.questions : {};
    const original = questions.original_generated || {};
    const edits = questions.subsequent_ai_edits || {};
    const ingredients = questions.ai_ingredients || {};
    const publisher = questions.publisher_disclosure || {};
    const established = questions.established || {};
    const dstLabel = (digitalSourceType && digitalSourceType.label) || 'the declared source type';

    let originalText = 'Not declared.';
    let originalTone = null;
    if (original.answer === 'yes') {
        originalText = 'Yes — declared by the signer as AI-generated.';
        originalTone = 'attention';
    } else if (original.answer === 'partial') {
        originalText = 'Partly — declared as a composite that includes AI-generated content.';
        originalTone = 'attention';
    } else if (original.answer === 'no') {
        const declared = original.basis === 'signed_action' || original.basis === 'signed_metadata';
        originalText = declared
            ? `No — declared by the signer as ${dstLabel}.`
            : `No — the signed ingredient chain indicates ${dstLabel}.`;
    }

    let editsText = 'No AI edits recorded, but the history may be incomplete.';
    let editsTone = null;
    if (edits.answer === 'yes') {
        const agents = aiEditAgents(edits.actions, provenance, edits.agents);
        editsText = agents.length
            ? `Yes — generative AI (${agents.join(', ')}) was used to edit this image.`
            : `Yes — the signed history records generative-AI edits (${(edits.actions || []).join(', ')}).`;
        editsTone = 'attention';
    } else if (edits.answer === 'no') {
        editsText = 'No AI edits recorded, and the signer declares the history is complete.';
    }

    let ingredientsText = 'No ingredient declares AI generation.';
    let ingredientsTone = null;
    if (ingredients.answer === 'yes') {
        const titles = (ingredients.ingredients || []).map((title) => title || 'Untitled ingredient');
        ingredientsText = `Yes — ${titles.join(', ')}.`;
        ingredientsTone = 'attention';
    }

    let establishedText = 'Signature status unknown.';
    if (established.answer === 'valid_trusted') establishedText = 'These answers come from a valid signature by a trusted signer.';
    else if (established.answer === 'valid_untrusted') establishedText = 'Valid signature, but the signer is not on a trust list.';
    else if (established.answer === 'invalid') establishedText = 'The credential failed validation; treat these answers as unverified.';

    return [
        { q: 'Was the original generated by AI?', a: originalText, tone: originalTone },
        { q: 'Was generative AI used in later edits?', a: editsText, tone: editsTone },
        { q: 'Were AI-generated elements incorporated?', a: ingredientsText, tone: ingredientsTone },
        { q: 'What does the publisher disclose?', a: publisher.answer === 'yes' ? null : 'No AI disclosure assertion.', tone: null },
        { q: 'Can this be established?', a: establishedText, tone: null },
    ];
}

// Progressive disclosure, per the design principle "verdict first, evidence
// second": when nothing in the signed record indicates AI and the credential
// is valid, the five negative answers are evidence, not verdict — they
// collapse behind a single honest summary line. Any affirmative answer, or a
// broken credential (whose negatives mean nothing), expands the full detail.
function aiSectionIsAffirmative(aiDisclosure) {
    const questions = (aiDisclosure && aiDisclosure.questions) || {};
    const affirmative = (entry) => entry && (entry.answer === 'yes' || entry.answer === 'partial');
    return affirmative(questions.original_generated)
        || affirmative(questions.subsequent_ai_edits)
        || affirmative(questions.ai_ingredients)
        || affirmative(questions.publisher_disclosure)
        || (Array.isArray(aiDisclosure.disclosures) && aiDisclosure.disclosures.length > 0);
}

function renderAiInvolvement(aiDisclosure, digitalSourceType, provenance) {
    const section = document.getElementById('aiInvolvementSection');
    const list = document.getElementById('aiInvolvementList');
    const summary = document.getElementById('aiSummary');
    const summaryText = document.getElementById('aiSummaryText');
    const detailWrap = document.getElementById('aiDetailWrap');
    if (!section || !list) return;
    if (!aiDisclosure || !aiDisclosure.questions) {
        list.innerHTML = '';
        section.hidden = true;
        return;
    }

    const rows = aiAnswerRows(aiDisclosure, digitalSourceType, provenance);
    let html = '';
    for (const { q, a, tone } of rows) {
        html += `<div class="ai-involvement-row"><dt>${escHtml(q)}</dt>`;
        if (a !== null) {
            html += `<dd${tone === 'attention' ? ' class="ai-attention"' : ''}>${escHtml(a)}</dd>`;
        } else {
            html += '<dd>';
            for (const disclosure of aiDisclosure.disclosures || []) {
                html += `<span class="ai-disclosure-line">${escHtml(disclosureLine(disclosure))}</span>`;
            }
            html += '</dd>';
        }
        html += '</div>';
    }
    list.innerHTML = html;

    const established = establishedAnswerOf(aiDisclosure);
    const collapsible = !aiSectionIsAffirmative(aiDisclosure)
        && (established === 'valid_trusted' || established === 'valid_untrusted');

    if (summary && summaryText && detailWrap) {
        if (collapsible) {
            summaryText.textContent = 'No AI involvement in the signed record.';
            setAiDetailExpanded(false);
            summary.hidden = false;
        } else {
            if (aiSectionIsAffirmative(aiDisclosure)) {
                summaryText.textContent = 'AI involvement declared in the signed record.';
            } else if (established === 'invalid') {
                summaryText.textContent = 'AI answers unverified — the credential failed validation.';
            } else if (established !== 'valid_trusted' && established !== 'valid_untrusted') {
                // No affirmative answer, but the engine never established a
                // verification outcome either — a confident negative would
                // overclaim what the signed record proves.
                summaryText.textContent = 'AI answers could not be verified.';
            } else {
                summaryText.textContent = 'No AI involvement in the signed record.';
            }
            setAiDetailExpanded(true);
            summary.hidden = false;
        }
    }
    section.hidden = false;
}

function setAiDetailExpanded(expanded) {
    const summary = document.getElementById('aiSummary');
    const detailWrap = document.getElementById('aiDetailWrap');
    if (!summary || !detailWrap) return;
    summary.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    detailWrap.classList.toggle('expanded', expanded);
}

document.addEventListener('click', (e) => {
    const summary = e.target.closest('#aiSummary');
    if (!summary) return;
    setAiDetailExpanded(summary.getAttribute('aria-expanded') !== 'true');
});

function revocationStatusText(status) {
    if (status === 'revoked') return 'revoked';
    if (status === 'not_revoked') return 'not revoked (embedded status)';
    if (status === 'unknown') return 'unknown';
    return 'not checked';
}

function conformingProductText(product) {
    const parts = [];
    if (product.name) parts.push(product.name);
    if (product.organization) parts.push(product.organization);
    const assurance = typeof product.assurance_level === 'number' ? `assurance level ${product.assurance_level}` : null;
    const base = parts.length ? parts.join(' — ') : 'Listed product';
    return assurance ? `${base} (${assurance})` : base;
}

function identityOutcomeText(outcome) {
    if (outcome === 'trusted') return 'Identity verified by a trusted credential.';
    if (outcome === 'well_formed') return 'Identity is well-formed; trust was not established.';
    if (outcome === 'untrusted') return 'Identity signature is valid, but the credential is not trusted.';
    if (outcome === 'invalid') return 'Identity assertion failed validation.';
    return 'Identity status unknown.';
}

function identityCredentialType(kind) {
    if (kind === 'x509') return 'X.509 certificate';
    if (kind === 'identity_claims_aggregation') return 'Identity claims aggregation';
    return 'Unknown';
}

function verifiedIdentityText(identity) {
    const parts = [];
    if (identity.name) parts.push(identity.name);
    if (identity.username) parts.push(`@${identity.username}`);
    if (identity.type) parts.push(identity.type);
    const providerName = identity.provider && typeof identity.provider === 'object' ? identity.provider.name : null;
    if (providerName) parts.push(`via ${providerName}`);
    if (identity.uri) parts.push(identity.uri);
    return parts.length ? parts.join(' · ') : 'Verified identity';
}

function renderNamedActor(identity) {
    const section = document.getElementById('identitySection');
    const list = document.getElementById('identityList');
    if (!section || !list) return;
    if (!Array.isArray(identity) || identity.length === 0) {
        list.innerHTML = '';
        section.hidden = true;
        return;
    }

    let html = '';
    for (const item of identity) {
        const actor = item.named_actor || null;
        const heading = actor && actor.name ? actor.name : 'Identity assertion';
        const referenced = Array.isArray(item.referenced_assertions) && item.referenced_assertions.length
            ? item.referenced_assertions.join(', ')
            : 'No referenced assertions.';
        html += `<section class="identity-actor">
            <h3 class="identity-actor-title">${escHtml(heading)}</h3>
            <dl class="identity-rows">
                <div class="identity-row"><dt>Credential type</dt><dd>${escHtml(identityCredentialType(item.kind))}</dd></div>
                <div class="identity-row"><dt>Outcome</dt><dd>${escHtml(identityOutcomeText(item.outcome))}</dd></div>
                <div class="identity-row"><dt>Signs for</dt><dd>${escHtml(referenced)}</dd></div>`;
        if (actor && Array.isArray(actor.verified_identities) && actor.verified_identities.length) {
            html += '<div class="identity-row"><dt>Verified identities</dt><dd>';
            for (const verified of actor.verified_identities) {
                html += `<span class="identity-verified-line">${escHtml(verifiedIdentityText(verified))}</span>`;
            }
            html += '</dd></div>';
        }
        html += '</dl></section>';
    }
    list.innerHTML = html;
    section.hidden = false;
}

function renderProvenanceChain(chain) {
    const section = document.getElementById('chainSection');
    const list = document.getElementById('chainList');
    if (!section || !list) return;
    if (!Array.isArray(chain) || chain.length < 2) {
        list.innerHTML = '';
        section.hidden = true;
        return;
    }

    let html = '';
    for (const node of chain) {
        const depth = Number.isInteger(node.depth) ? Math.max(0, Math.min(node.depth, 16)) : 0;
        const title = node.title || node.label || 'Untitled manifest';
        const verdict = chainVerdictText(node);
        const verdictClass = node.missing || node.signature !== 'valid'
            ? (node.signature === 'invalid' ? 'invalid' : 'unknown')
            : 'valid';
        const indent = depth
            ? `margin-left: calc(${Array(depth).fill('var(--space-5)').join(' + ')});`
            : '';
        html += `
            <li class="chain-node chain-node-${verdictClass}" style="${indent}">
                <div class="chain-node-head">
                    <strong>${escHtml(title)}</strong>
                    <span class="chain-verdict chain-verdict-${verdictClass}">${escHtml(verdict)}</span>
                </div>
                ${node.claim_generator ? `<p>Claim generator: ${escHtml(node.claim_generator)}</p>` : ''}
                ${depth > 0 ? `<p>via ${escHtml(node.via || 'unknown relationship')}</p>` : ''}
                ${node.missing ? '<p>Manifest referenced but not in this file</p>' : ''}
            </li>
        `;
    }
    list.innerHTML = html;
    section.hidden = false;
}

function renderAuthorInfo(authorInfo) {
    // Update Artist field with C2PA author name if available
    const artistField = document.getElementById('artist');
    // Check multiple possible author name fields: name, author, identifier
    const authorName = authorInfo.name || authorInfo.author || authorInfo.identifier;
    if (authorName && typeof authorName === 'string' && authorName.trim() && artistField) {
        // If EXIF artist is empty or 'Unknown', use C2PA author
        if (!artistField.textContent || artistField.textContent === 'Unknown') {
            artistField.textContent = authorName.trim();
        }
    }
    
    // Website
    const websiteItem = document.getElementById('authorWebsiteItem');
    const websiteValue = document.getElementById('authorWebsite');
    if (authorInfo.url && websiteItem && websiteValue) {
        {
            const u = String(authorInfo.url);
            websiteValue.innerHTML = `<a href="${escHtml(safeUrl(u))}" target="_blank" rel="noopener">${escHtml(u.replace(/^https?:\/\//, '').replace(/\/$/, ''))}</a>`;
        }
        websiteItem.style.display = 'flex';
    } else if (websiteItem) {
        websiteItem.style.display = 'none';
    }
    
    // Email
    const emailItem = document.getElementById('authorEmailItem');
    const emailValue = document.getElementById('authorEmail');
    if (authorInfo.email && emailItem && emailValue) {
        emailValue.innerHTML = `<a href="${escHtml(safeUrl('mailto:' + authorInfo.email, { allowMailto: true }))}">${escHtml(authorInfo.email)}</a>`;
        emailItem.style.display = 'flex';
    } else if (emailItem) {
        emailItem.style.display = 'none';
    }
    
    // Phone
    const phoneItem = document.getElementById('authorPhoneItem');
    const phoneValue = document.getElementById('authorPhone');
    if (authorInfo.telephone && phoneItem && phoneValue) {
        phoneValue.textContent = authorInfo.telephone;
        phoneItem.style.display = 'flex';
    } else if (phoneItem) {
        phoneItem.style.display = 'none';
    }
    
    // Job Title
    const jobItem = document.getElementById('authorJobItem');
    const jobValue = document.getElementById('authorJob');
    if (authorInfo.jobTitle && jobItem && jobValue) {
        jobValue.textContent = authorInfo.jobTitle;
        jobItem.style.display = 'flex';
    } else if (jobItem) {
        jobItem.style.display = 'none';
    }
    
    // Organization
    const orgItem = document.getElementById('authorOrgItem');
    const orgValue = document.getElementById('authorOrg');
    if (authorInfo.worksFor && orgItem && orgValue) {
        orgValue.textContent = authorInfo.worksFor;
        orgItem.style.display = 'flex';
    } else if (orgItem) {
        orgItem.style.display = 'none';
    }
    
    // Social Media Links
    const socialContainer = document.getElementById('authorSocial');
    const socialLinks = document.getElementById('socialLinks');
    
    // Collect all social links from various possible fields (avoid duplicates)
    const allSocialLinks = new Set();
    
    // Add links from sameAs array
    if (authorInfo.sameAs && Array.isArray(authorInfo.sameAs)) {
        authorInfo.sameAs.forEach(url => {
            if (typeof url === 'string' && url.trim()) {
                allSocialLinks.add(url.trim());
            }
        });
    }
    
    // Add links from social_links object (new format with instagram, twitter, linkedin keys)
    if (authorInfo.social_links && typeof authorInfo.social_links === 'object') {
        Object.entries(authorInfo.social_links).forEach(([platform, url]) => {
            if (url && typeof url === 'string' && url.trim()) {
                allSocialLinks.add(url.trim());
            }
        });
    }
    
    // Also check 'url' field directly (common in C2PA CreativeWork)
    if (authorInfo.url && typeof authorInfo.url === 'string') {
        const urlLower = authorInfo.url.toLowerCase();
        // Only add if it's a social media URL (not just a personal website)
        if ((urlLower.includes('instagram') || urlLower.includes('twitter') || 
             urlLower.includes('linkedin') || urlLower.includes('facebook'))) {
            allSocialLinks.add(authorInfo.url.trim());
        }
    }
    
    // Check 'url' array if it exists
    if (authorInfo.url && Array.isArray(authorInfo.url)) {
        authorInfo.url.forEach(url => {
            if (typeof url === 'string' && url.trim()) {
                const urlLower = url.toLowerCase();
                if (urlLower.includes('instagram') || urlLower.includes('twitter') || 
                    urlLower.includes('linkedin') || urlLower.includes('facebook')) {
                    allSocialLinks.add(url.trim());
                }
            }
        });
    }
    
    // Show social media container only if we have social links
    if (socialContainer && socialLinks) {
        if (allSocialLinks.size > 0) {
            let socialHtml = '';
            allSocialLinks.forEach(url => {
                const platform = getSocialPlatform(url);
                const platformLabel = platform === 'website' ? 'website' : `${platform} profile`;
                socialHtml += `<a href="${escHtml(safeUrl(url))}" target="_blank" rel="noopener" class="social-link ${escHtml(platform)}" title="${escHtml(platform)}" aria-label="Visit ${escHtml(platformLabel)}">${getSocialIcon(platform)}</a>`;
            });
            socialLinks.innerHTML = socialHtml;
            socialContainer.style.display = 'flex';
        } else {
            socialLinks.innerHTML = '';
            socialContainer.style.display = 'none';
        }
    }
}

function getSocialPlatform(url) {
    const domain = url.toLowerCase();
    if (domain.includes('instagram')) return 'instagram';
    if (domain.includes('twitter') || domain.includes('x.com')) return 'twitter';
    if (domain.includes('facebook')) return 'facebook';
    if (domain.includes('linkedin')) return 'linkedin';
    if (domain.includes('youtube')) return 'youtube';
    if (domain.includes('tiktok')) return 'tiktok';
    if (domain.includes('behance')) return 'behance';
    if (domain.includes('dribbble')) return 'dribbble';
    if (domain.includes('github')) return 'github';
    if (domain.includes('flickr')) return 'flickr';
    if (domain.includes('500px')) return '500px';
    if (domain.includes('unsplash')) return 'unsplash';
    return 'website';
}

function getSocialIcon(platform) {
    // SVG icons for social media platforms
    const icons = {
        instagram: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zm0-2.163c-3.259 0-3.667.014-4.947.072-4.358.2-6.78 2.618-6.98 6.98-.059 1.281-.073 1.689-.073 4.948 0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98 1.281.058 1.689.072 4.948.072 3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98-1.281-.059-1.69-.073-4.949-.073zm0 5.838c-3.403 0-6.162 2.759-6.162 6.162s2.759 6.163 6.162 6.163 6.162-2.759 6.162-6.163c0-3.403-2.759-6.162-6.162-6.162zm0 10.162c-2.209 0-4-1.79-4-4 0-2.209 1.791-4 4-4s4 1.791 4 4c0 2.21-1.791 4-4 4zm6.406-11.845c-.796 0-1.441.645-1.441 1.44s.645 1.44 1.441 1.44c.795 0 1.439-.645 1.439-1.44s-.644-1.44-1.439-1.44z"/></svg>`,
        twitter: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>`,
        linkedin: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433c-1.144 0-2.063-.926-2.063-2.065 0-1.138.92-2.063 2.063-2.063 1.14 0 2.064.925 2.064 2.063 0 1.139-.925 2.065-2.064 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z"/></svg>`,
        facebook: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>`,
        youtube: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>`,
        tiktok: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z"/></svg>`,
        behance: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M22 7h-7V5h7v2zm1.726 10c-.442 1.297-2.029 3-5.101 3-3.074 0-5.564-1.729-5.564-5.675 0-3.91 2.325-5.92 5.466-5.92 3.082 0 4.964 1.782 5.375 4.426.078.506.109 1.188.095 2.14H15.97c.13 3.211 3.483 3.312 4.588 2.029h3.168zm-7.686-4h4.965c-.105-1.547-1.136-2.219-2.477-2.219-1.466 0-2.277.768-2.488 2.219zm-9.574 6.988H0V5.021h6.953c5.476.081 5.58 5.444 2.72 6.906 3.461 1.26 3.577 8.061-3.207 8.061zM3 11h3.584c2.508 0 2.906-3-.312-3H3v3zm3.391 3H3v3.016h3.341c3.055 0 2.868-3.016.05-3.016z"/></svg>`,
        dribbble: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M12 24C5.385 24 0 18.615 0 12S5.385 0 12 0s12 5.385 12 12-5.385 12-12 12zm10.12-10.358c-.35-.11-3.17-.953-6.384-.438 1.34 3.684 1.887 6.684 1.992 7.308 2.3-1.555 3.936-4.02 4.395-6.87zm-6.115 7.808c-.153-.9-.75-4.032-2.19-7.77l-.066.02c-5.79 2.015-7.86 6.025-8.04 6.4 1.73 1.36 3.94 2.166 6.27 2.166 1.42 0 2.77-.29 4-.814zm-11.62-2.58c.232-.4 3.045-5.055 8.332-6.765.135-.045.27-.084.405-.12-.26-.585-.54-1.167-.832-1.74C7.17 11.775 2.206 11.71 1.756 11.7l-.004.312c0 2.633.998 5.037 2.634 6.855zm-2.42-8.955c.46.008 4.683.026 9.477-1.248-1.698-3.018-3.53-5.558-3.8-5.928-2.868 1.35-5.01 3.99-5.676 7.17zM9.6 2.052c.282.38 2.145 2.914 3.822 6 3.645-1.365 5.19-3.44 5.373-3.702-1.81-1.61-4.19-2.586-6.795-2.586-.825 0-1.63.1-2.4.285zm10.335 3.483c-.218.29-1.935 2.493-5.724 4.04.24.49.47.985.68 1.486.08.18.15.36.22.53 3.41-.43 6.8.26 7.14.33-.02-2.42-.88-4.64-2.31-6.38z"/></svg>`,
        github: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M12 0C5.374 0 0 5.373 0 12c0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23A11.509 11.509 0 0112 5.803c1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576C20.566 21.797 24 17.3 24 12c0-6.627-5.373-12-12-12z"/></svg>`,
        flickr: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M12 0C5.373 0 0 5.373 0 12s5.373 12 12 12 12-5.373 12-12S18.627 0 12 0zm0 22C6.486 22 2 17.514 2 12S6.486 2 12 2s10 4.486 10 10-4.486 10-10 10zm0-16c-3.314 0-6 2.686-6 6s2.686 6 6 6 6-2.686 6-6-2.686-6-6-6zm0 10c-2.206 0-4 1.794-4 4s1.794 4 4 4 4-1.794 4-4-1.794-4-4-4z"/></svg>`,
        '500px': `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M12 0C5.376 0 0 5.376 0 12s5.376 12 12 12 12-5.376 12-12S18.624 0 12 0zm0 22.08c-1.336 0-2.436-1.08-2.436-2.436 0-1.344 1.08-2.436 2.436-2.436 1.344 0 2.436 1.08 2.436 2.436 0 1.344-1.08 2.436-2.436 2.436zm5.04-9.72c-1.548-1.488-4.104-1.8-6.336-1.04-1.02.344-2.04.66-3.12.96-2.544.72-4.728.24-6.576-.24l.96 5.88c1.44 1.08 3.24 1.68 5.16 1.68 2.88 0 5.04-1.32 6.136-2.904.473-.685.751-1.496.751-2.376 0-1.776-1.416-3.24-3.031-3.24v.24z"/></svg>`,
        unsplash: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M7.5 6.75V0h9v6.75h-9zm9 3.75H24V24H0V10.5h7.5v6.75h9V10.5z"/></svg>`,
        website: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/></svg>`
    };
    return icons[platform] || icons.website;
}

function renderProvenance(metadata) {
    const provenanceSection = document.querySelector('.provenance-list');
    provenanceSection.innerHTML = `
        <li class="provenance-item">
            <strong>Ingredient Image</strong>
            <p>Source image embedded within C2PA metadata</p>
        </li>
        <li class="provenance-item">
            <strong>Original Capture</strong>
            <p>Taken on ${escHtml(formatDate(metadata.photography?.date_original))} with ${escHtml(metadata.photography?.camera_make)} ${escHtml(metadata.photography?.camera_model)}</p>
        </li>
        <li class="provenance-item">
            <strong>Post-processing</strong>
            <p>Edited in ${escHtml(metadata.exif?.Software)}</p>
        </li>
        <li class="provenance-item">
            <strong>Final Version</strong>
            <p>Saved on ${escHtml(formatDate(metadata.exif?.DateTime))} as ${escHtml(metadata.format)} format</p>
        </li>
        <li class="provenance-item">
            <span class="c2pa-verification" style="display: inline-flex;">✓ C2PA Verified</span>
        </li>
    `;
}

function formatDate(dateString) {
    if (!dateString) return 'Unknown';
    return dateString.replace(':', '-').replace(':', '-').replace(' ', ' at ');
}

function renderSourceThumbnail(thumbnails) {
    const sourceImage = document.getElementById('sourceImage');
    const placeholder = document.getElementById('thumbnailPlaceholder');
    
    if (thumbnails?.ingredient_thumbnail) {
        sourceImage.src = `data:image/jpeg;base64,${thumbnails.ingredient_thumbnail}`;
        sourceImage.style.display = 'block';
        
        if (placeholder) {
            placeholder.style.display = 'none';
        }
        
        sourceImage.addEventListener('load', function() {
            this.style.margin = '0 auto';
        });
        
        sourceImage.addEventListener('error', function() {
            this.style.display = 'none';
            if (placeholder) {
                placeholder.style.display = 'flex';
            }
        });
    } else {
        sourceImage.style.display = 'none';
        if (placeholder) {
            placeholder.style.display = 'flex';
        }
    }
}

function clearAllMetadata() {
    // Clear Image Overview
    const sourceImage = document.getElementById('sourceImage');
    const thumbnailPlaceholder = document.getElementById('thumbnailPlaceholder');
    const overviewDimensions = document.getElementById('overviewDimensions');
    const overviewFileSize = document.getElementById('overviewFileSize');
    
    if (sourceImage) {
        sourceImage.src = '';
        sourceImage.style.display = 'none';
    }
    if (thumbnailPlaceholder) {
        thumbnailPlaceholder.style.display = 'flex';
    }
    setCredentialHeaderVisible(false);
    setImageMetadataVisible(false);
    if (overviewDimensions) {
        overviewDimensions.textContent = '';
    }
    if (overviewFileSize) {
        overviewFileSize.textContent = '';
    }
    
    // Clear Technical Details
    const fields = ['cameraMake', 'cameraModel', 'lensModel', 'exposureMode', 'whiteBalance', 
                   'flash', 'aperture', 'shutterSpeed', 'iso', 'focalLength', 'resolution',
                   'dimensions', 'colorSpace', 'colorProfile', 'software'];
    fields.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = '';
    });
    
    // Clear Creator Information
    const artist = document.getElementById('artist');
    const dateOriginal = document.getElementById('dateOriginal');
    const dateDigitized = document.getElementById('dateDigitized');
    const gpsCoordinates = document.getElementById('gpsCoordinates');
    const gpsItem = document.getElementById('gpsItem');
    
    if (artist) artist.textContent = '';
    if (dateOriginal) dateOriginal.textContent = '';
    if (dateDigitized) dateDigitized.textContent = '';
    if (gpsCoordinates) gpsCoordinates.textContent = '';
    if (gpsItem) gpsItem.style.display = 'none';
    
    // Clear Author contact info
    const authorFields = ['authorWebsite', 'authorEmail', 'authorPhone', 'authorJob', 'authorOrg'];
    const authorItems = ['authorWebsiteItem', 'authorEmailItem', 'authorPhoneItem', 'authorJobItem', 'authorOrgItem'];
    
    authorFields.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = '';
    });
    authorItems.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    });
    
    // Clear Social Media
    const socialLinks = document.getElementById('socialLinks');
    const authorSocial = document.getElementById('authorSocial');
    if (socialLinks) socialLinks.innerHTML = '';
    if (authorSocial) authorSocial.style.display = 'none';
    
    // Clear Provenance
    const provenanceList = document.getElementById('provenanceList');
    const provenanceEmpty = document.getElementById('provenanceEmpty');
    if (provenanceList) {
        provenanceList.innerHTML = '';
        provenanceList.style.display = 'none';
    }
    if (provenanceEmpty) {
        provenanceEmpty.style.display = 'flex';
    }
    renderProvenanceChain(null);
    renderAiInvolvement(null, null, null);
    renderNamedActor(null);
    renderCredentialDurability({ hasCredentials: false });
    
    // Clear Description
    const imageDescription = document.getElementById('imageDescription');
    if (imageDescription) imageDescription.textContent = '';
}

async function uploadImageFile(file) {
    // Clear previous metadata before loading new image
    clearAllMetadata();
    resetRecoveryPanel();
    
    showLoading();
    
    try {
        const data = await C2paApi.uploadMetadata(file);
        const imageKey = Object.keys(data)[0];
        const metadata = data[imageKey];
        
        // Display the image
        const mainImage = document.getElementById('mainImage');
        mainImage.src = metadata.image_data;
        mainImage.style.display = 'block';
        setupHdrToggle(file);
        
        // Hide drag and drop zone completely to reveal main image
        const dragDropZone = document.getElementById('dragDropZone');
        if (dragDropZone) {
            dragDropZone.classList.add('hidden');
        }
        
        setCredentialHeaderVisible(true);
        setImageMetadataVisible(true);
        
        hideLoading();
        
        // Render metadata - this will "bring to life" the empty fields
        try {
            renderPhotographyMetadata(metadata);
            renderExifMetadata(metadata);
            renderGPSMetadata(metadata);
            renderIPTCMetadata(metadata);
        } catch (renderError) {
            console.error('Error rendering metadata:', renderError);
        }
        
        // Update Content Credentials status
        const hasProvenance = metadata.provenance && metadata.provenance.length > 0;
        updateC2PAStatus(hasProvenance, metadata.provenance?.length || 0, establishedAnswerOf(metadata.ai_disclosure));
        
        // Render C2PA provenance data from upload response
        if (hasProvenance) {
            renderC2PAMetadata(metadata.provenance, true, metadata.trust, { revocation: metadata.revocation, conforming_product: metadata.conforming_product });
        } else {
            renderC2PAMetadata(null, false);
            offerRecovery({ type: 'upload', file });
        }
        renderProvenanceChain(metadata.chain);
        renderAiInvolvement(metadata.ai_disclosure, metadata.digital_source_type, metadata.provenance);
        renderNamedActor(metadata.identity);
        
        // Render author info from C2PA data if available
        if (metadata.author_info) {
            renderAuthorInfo(metadata.author_info);
        }
        
        // Update digital source type badge and durability evidence
        updateDigitalSourceType(metadata.digital_source_type, metadata.inferred_hints);
        renderCredentialDurability({
            softBindings: metadata.soft_bindings,
            durability: metadata.durability,
            hasCredentials: hasProvenance,
        });
        
        // Load and display C2PA metadata
        if (metadata.thumbnails && metadata.thumbnails.ingredient_thumbnail) {
            const sourceImage = document.getElementById('sourceImage');
            sourceImage.src = `data:image/jpeg;base64,${metadata.thumbnails.ingredient_thumbnail}`;
            sourceImage.style.display = 'block';
            
            const placeholder = document.getElementById('thumbnailPlaceholder');
            if (placeholder) {
                placeholder.style.display = 'none';
            }
            
            sourceImage.addEventListener('load', function() {
                this.style.margin = '0 auto';
            });
        }
        
    } catch (error) {
        console.error('Error uploading image:', error);
        hideLoading();
        displayError(`Failed to upload image: ${error.message}`);
    }
}

function setupDragAndDrop() {
    const dropZone = document.getElementById('dropZone');
    const dragDropZone = document.getElementById('dragDropZone');
    const fileInput = document.getElementById('fileInput');
    
    if (!dropZone || !dragDropZone || !fileInput) {
        console.error('Required elements not found for drag and drop');
        return;
    }
    
    // Prevent default drag behaviors on the whole document
    function preventDefaults(e) {
        e.preventDefault();
        e.stopPropagation();
    }
    
    ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
        document.body.addEventListener(eventName, preventDefaults, false);
    });
    
    // Highlight drop zone when dragging over
    function highlight(e) {
        dragDropZone.classList.add('dragover');
    }
    
    function unhighlight(e) {
        dragDropZone.classList.remove('dragover');
    }
    
    ['dragenter', 'dragover'].forEach(eventName => {
        dropZone.addEventListener(eventName, highlight, false);
    });
    
    ['dragleave', 'drop'].forEach(eventName => {
        dropZone.addEventListener(eventName, unhighlight, false);
    });
    
    // Handle dropped files
    function handleDrop(e) {
        const dt = e.dataTransfer;
        const files = dt.files;
        
        if (files.length > 0 && files[0].type.startsWith('image/')) {
            uploadImageFile(files[0]);
        } else if (files.length > 0) {
            displayError('Please select a valid image file');
        }
    }
    
    dropZone.addEventListener('drop', handleDrop, false);
    
    // Handle file selection via button
    fileInput.addEventListener('change', function(e) {
        if (e.target.files && e.target.files.length > 0) {
            uploadImageFile(e.target.files[0]);
        }
    });
    
    // Note: Clicking on the "select a file" label will trigger the file input
    // via the label's "for" attribute. Drag and drop still works anywhere.
}

async function init() {
    const params = await extractParamsFromUrl();
    
    // Always set up drag and drop (works even when image is showing)
    setupDragAndDrop();
    
    if (!params.imageUri) {
        // Sidebar now shows empty template with em-dashes by default
        // No placeholder needed - all sections visible with empty state
        
        return;
    }
    
    showLoading();
    
    try {
        // Load EXIF/IPTC/GPS metadata (fast, no cryptographic verification)
        const metadata = await loadExifMetadataFromApi(params.imageUri);
        
        if (metadata) {
            const mainImage = document.getElementById('mainImage');
            if (metadata.image_data) {
                mainImage.src = metadata.image_data;
            } else {
                mainImage.src = params.imageUri;
            }
            mainImage.style.display = 'block';
            setupHdrToggle(metadata.image_data || params.imageUri);
            
            // Hide the welcome zone completely when image loads
            const dragDropZone = document.getElementById('dragDropZone');
            if (dragDropZone) {
                dragDropZone.classList.add('hidden');
            }
            
            hideLoading();
            
            // Check if C2PA verification container exists before accessing style
            const c2paVerificationContainer = document.querySelector('.c2pa-verification-container');
            if (c2paVerificationContainer) {
                c2paVerificationContainer.style.display = 'block';
            }
            
            setCredentialHeaderVisible(true);
            setImageMetadataVisible(true);
            renderPhotographyMetadata(metadata);
            renderExifMetadata(metadata);
            renderGPSMetadata(metadata);
            renderIPTCMetadata(metadata);
            
            // Load C2PA metadata (slower, involves cryptographic verification)
            const c2paData = await loadC2PAMetadataFromApi(params.imageUri);
            if (c2paData && c2paData.provenance && c2paData.provenance.length > 0) {
                updateC2PAStatus(true, c2paData.provenance.length, establishedAnswerOf(c2paData.ai_disclosure));
                renderC2PAMetadata(c2paData.provenance, true, c2paData.trust, { revocation: c2paData.revocation, conforming_product: c2paData.conforming_product });
            } else {
                updateC2PAStatus(false, 0, null);
                renderC2PAMetadata(null, false);
                offerRecovery({ type: 'uri', uri: params.imageUri });
            }
            renderProvenanceChain(c2paData && c2paData.chain);
            renderAiInvolvement(c2paData && c2paData.ai_disclosure, c2paData && c2paData.digital_source_type, c2paData && c2paData.provenance);
            renderNamedActor(c2paData && c2paData.identity);
            
            // Render author info from C2PA data if available
            if (c2paData && c2paData.author_info) {
                renderAuthorInfo(c2paData.author_info);
            }
            
            // Update digital source type badge and durability evidence
            updateDigitalSourceType(c2paData?.digital_source_type, c2paData?.inferred_hints);
            renderCredentialDurability({
                softBindings: c2paData?.soft_bindings,
                durability: c2paData?.durability,
                hasCredentials: !!(c2paData && c2paData.provenance && c2paData.provenance.length > 0),
            });
            
            // Render thumbnails from C2PA data
            renderSourceThumbnail(c2paData?.thumbnails);
        }
    } catch (error) {
        console.error('Error initializing:', error);
        hideLoading();
        displayError(`Failed to initialize: ${error.message}`);
    }
}

// Theme Management
function initTheme() {
    const themeToggle = document.getElementById('themeToggle');
    const html = document.documentElement;

    // Load saved theme or default to light
    const savedTheme = localStorage.getItem('creds-theme') || localStorage.getItem('theme') || 'light';
    html.setAttribute('data-theme', savedTheme);

    if (!themeToggle) return;

    function renderThemeToggle() {
        const dark = html.getAttribute('data-theme') === 'dark';
        themeToggle.setAttribute('aria-pressed', dark ? 'true' : 'false');
        themeToggle.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
    }

    // Toggle theme on button click
    themeToggle.addEventListener('click', () => {
        const currentTheme = html.getAttribute('data-theme');
        const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
        html.setAttribute('data-theme', newTheme);
        localStorage.setItem('creds-theme', newTheme);
        renderThemeToggle();
    });
    renderThemeToggle();
}

// Reset Button - Go back to welcome page
function initResetButton() {
    const resetBtn = document.getElementById('resetBtn');
    if (!resetBtn) return;

    resetBtn.addEventListener('click', () => {
        // Scroll to top (especially important for mobile)
        window.scrollTo({ top: 0, behavior: 'smooth' });
        
        // Clear URL parameters to go back to welcome state
        window.history.pushState({}, '', window.location.pathname);
        
        // Clear all metadata
        clearAllMetadata();
        
        // Hide main image
        const mainImage = document.getElementById('mainImage');
        if (mainImage) {
            mainImage.src = '';
            mainImage.style.display = 'none';
        }
        
        // Show welcome zone again
        const dragDropZone = document.getElementById('dragDropZone');
        if (dragDropZone) {
            dragDropZone.classList.remove('hidden');
        }
        
        // Reset C2PA status
        updateC2PAStatus(false, 0, null);
        
        // Reset digital source type
        updateDigitalSourceType(null);
        
        // Reset HDR display mode
        resetHdrToggle();
    });
}

// Info Button - Show About modal
function initInfoButton() {
    const infoBtn = document.getElementById('infoBtn');
    const aboutModal = document.getElementById('aboutModal');
    const modalClose = document.getElementById('modalClose');
    
    if (!infoBtn || !aboutModal) return;

    // Open modal
    infoBtn.addEventListener('click', () => {
        aboutModal.classList.add('active');
        document.body.style.overflow = 'hidden';
    });

    // Close modal on close button
    if (modalClose) {
        modalClose.addEventListener('click', () => {
            aboutModal.classList.remove('active');
            document.body.style.overflow = '';
        });
    }

    // Close modal on overlay click
    aboutModal.addEventListener('click', (e) => {
        if (e.target === aboutModal) {
            aboutModal.classList.remove('active');
            document.body.style.overflow = '';
        }
    });

    // Close modal on Escape key
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && aboutModal.classList.contains('active')) {
            aboutModal.classList.remove('active');
            document.body.style.overflow = '';
        }
    });
}

// Reveal the Content Credentials lockup once an image is loaded.
function setCredentialHeaderVisible(visible) {
    const credentialHeader = document.getElementById('credentialHeader');
    if (!credentialHeader) return;
    credentialHeader.classList.toggle('has-content', visible);
}

function setImageMetadataVisible(visible) {
    const metadataDock = document.getElementById('imageMetadataDock');
    if (!metadataDock) return;
    metadataDock.hidden = !visible;
}

// Initialize theme when DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
        initHdrToggle();
    initTheme();
        initResetButton();
        initInfoButton();
        init();
    });
} else {
    initTheme();
    initResetButton();
    initInfoButton();
    init();
}