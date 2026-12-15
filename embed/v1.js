(function () {
  'use strict';

  const API_BASE = 'https://c2pa.creds.im';
  const KEY_RE = /^c2pa_pub_[0-9a-zA-Z]{32}$/;
  const SAFE_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
  const scriptKey = document.currentScript && document.currentScript.getAttribute('data-key');
  const miniCache = new Map();
  const fullCache = new Map();
  const miniPending = new Map();
  const fullPending = new Map();
  const imageState = new WeakMap();
  const positionedBadges = new Set();
  let config = {};
  let observer = null;
  let mutations = null;
  let initialized = false;
  let miniQueue = [];
  let queueRunning = false;
  let nextMiniAt = 0;
  let backoffMs = 1000;
  let overlay = null;
  let dialog = null;
  let closeButton = null;
  let statusHeading = null;
  let content = null;
  let lastFocus = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  }

  function selectedKey() {
    const key = config.key || scriptKey || '';
    if (!KEY_RE.test(key)) throw new Error('C2PAEmbed requires a valid c2pa_pub_ publishable site key.');
    return key;
  }

  async function canonicalUrl(imgOrUrl) {
    let raw;
    if (typeof imgOrUrl === 'string') raw = imgOrUrl;
    else if (imgOrUrl && imgOrUrl.tagName === 'IMG') {
      raw = typeof config.resolveImageUrl === 'function'
        ? await config.resolveImageUrl(imgOrUrl)
        : (imgOrUrl.currentSrc || imgOrUrl.src);
    } else {
      throw new TypeError('Expected an image element or an image URL.');
    }
    let url;
    try { url = new URL(String(raw || ''), document.baseURI); }
    catch { throw new Error('Image URL is not valid.'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only HTTP and HTTPS image URLs can be verified.');
    return url.href;
  }

  async function requestJson(path, options) {
    const response = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${selectedKey()}`,
        ...(options && options.headers ? options.headers : {}),
      },
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error((data && data.detail) || `Verification request failed (${response.status}).`);
      error.status = response.status;
      error.retryAfter = response.headers.get('Retry-After');
      throw error;
    }
    return data;
  }

  function enqueueMini(url) {
    if (miniCache.has(url)) return Promise.resolve(miniCache.get(url));
    if (miniPending.has(url)) return miniPending.get(url);
    const promise = new Promise((resolve, reject) => miniQueue.push({ url, resolve, reject, attempts: 0 }));
    miniPending.set(url, promise);
    drainMiniQueue();
    return promise;
  }

  async function drainMiniQueue() {
    if (queueRunning) return;
    queueRunning = true;
    try {
      while (miniQueue.length) {
        const job = miniQueue.shift();
        await sleep(nextMiniAt - Date.now());
        try {
          const mini = await requestJson(`/v1/verify/mini?url=${encodeURIComponent(job.url)}`, { method: 'GET' });
          miniCache.set(job.url, mini);
          backoffMs = 1000;
          nextMiniAt = Date.now() + 1000;
          miniPending.delete(job.url);
          job.resolve(mini);
        } catch (error) {
          if (error && error.status === 429 && job.attempts < 5) {
            job.attempts += 1;
            const retryHeader = Number(error.retryAfter);
            const waitMs = Number.isFinite(retryHeader) && retryHeader > 0
              ? retryHeader * 1000
              : backoffMs;
            backoffMs = Math.min(Math.max(backoffMs * 2, waitMs), 60_000);
            nextMiniAt = Date.now() + waitMs;
            miniQueue.unshift(job);
            continue;
          }
          miniPending.delete(job.url);
          job.reject(error);
        }
      }
    } finally {
      queueRunning = false;
      if (miniQueue.length) drainMiniQueue();
    }
  }

  async function mini(imgOrUrl) {
    const url = await canonicalUrl(imgOrUrl);
    return enqueueMini(url);
  }

  async function verify(imgOrUrl) {
    const url = await canonicalUrl(imgOrUrl);
    if (fullCache.has(url)) return fullCache.get(url);
    if (fullPending.has(url)) return fullPending.get(url);
    const promise = requestJson('/v1/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    }).then((result) => {
      fullCache.set(url, result);
      fullPending.delete(url);
      return result;
    }, (error) => {
      fullPending.delete(url);
      throw error;
    });
    fullPending.set(url, promise);
    return promise;
  }

  function text(tag, value, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = value == null || value === '' ? 'Not available' : String(value);
    return node;
  }

  function installStyles() {
    if (document.getElementById('c2pa-embed-styles')) return;
    const style = document.createElement('style');
    style.id = 'c2pa-embed-styles';
    style.textContent = `
      .c2pa-embed-badge{position:fixed;z-index:2147483000;display:inline-flex;align-items:center;gap:.35rem;padding:.38rem .62rem;border:1px solid #344054;border-radius:3px;background:#fff;color:#101828;font:600 12px/1.2 system-ui,sans-serif;box-shadow:0 2px 8px #0003;cursor:pointer}
      .c2pa-embed-badge:focus-visible,.c2pa-embed-close:focus-visible,.c2pa-embed-link:focus-visible{outline:3px solid var(--c2pa-accent,#155eef);outline-offset:2px}
      .c2pa-embed-badge[data-state="trusted"]{border-color:#067647;color:#05603a}
      .c2pa-embed-badge[data-state="valid_untrusted"]{border-color:#b54708;color:#93370d}
      .c2pa-embed-badge[data-state="invalid"]{border-color:#b42318;color:#912018}
      .c2pa-embed-backdrop{position:fixed;inset:0;z-index:2147483001;display:grid;place-items:center;padding:1rem;background:#101828b8;color:#101828;font:16px/1.5 system-ui,sans-serif}
      .c2pa-embed-backdrop[hidden]{display:none}
      .c2pa-embed-dialog{position:relative;width:min(44rem,100%);max-height:min(88vh,52rem);overflow:auto;padding:1.5rem;background:#fff;border:1px solid #d0d5dd;border-radius:4px;box-shadow:0 18px 48px #0005}
      .c2pa-embed-close{position:absolute;top:.7rem;right:.7rem;padding:.4rem .65rem;border:1px solid #667085;border-radius:3px;background:#fff;color:#101828;font:inherit;cursor:pointer}
      .c2pa-embed-title{margin:0 3rem .3rem 0;font-size:1.55rem;line-height:1.2}
      .c2pa-embed-state{display:inline-block;margin:.35rem 0 1.25rem;padding:.22rem .55rem;border:1px solid #667085;border-radius:2px;font-size:.88rem;font-weight:700}
      .c2pa-embed-state[data-state="trusted"]{color:#05603a;border-color:#067647;background:#ecfdf3}
      .c2pa-embed-state[data-state="valid_untrusted"]{color:#93370d;border-color:#b54708;background:#fffaeb}
      .c2pa-embed-state[data-state="invalid"]{color:#912018;border-color:#b42318;background:#fef3f2}
      .c2pa-embed-section{margin:1rem 0;padding-top:.85rem;border-top:1px solid #d0d5dd}
      .c2pa-embed-section h3{margin:0 0 .55rem;font-size:1.05rem}
      .c2pa-embed-rows{display:grid;grid-template-columns:minmax(8rem,35%) 1fr;gap:.35rem .8rem;margin:0}
      .c2pa-embed-rows dt{font-weight:650;color:#344054;overflow-wrap:anywhere}
      .c2pa-embed-rows dd{margin:0;overflow-wrap:anywhere}
      .c2pa-embed-list{padding-left:1.2rem}
      .c2pa-embed-preview{display:block;max-width:100%;max-height:20rem;margin:.65rem 0;object-fit:contain;border:1px solid #d0d5dd}
      .c2pa-embed-link{display:inline-block;margin-top:1rem;color:var(--c2pa-accent,#1849a9);text-underline-offset:.15em}
      .c2pa-embed-muted{color:#475467}
      @media(max-width:520px){.c2pa-embed-dialog{padding:1.15rem}.c2pa-embed-rows{grid-template-columns:1fr;gap:.15rem}.c2pa-embed-rows dd{margin-bottom:.45rem}}
      @media(prefers-reduced-motion:reduce){.c2pa-embed-backdrop,.c2pa-embed-dialog{scroll-behavior:auto}}
    `;
    document.head.appendChild(style);
  }

  function applyTheme(node) {
    const accent = config.theme && config.theme.accent;
    if (typeof accent === 'string' && CSS.supports('color', accent)) {
      node.style.setProperty('--c2pa-accent', accent);
    }
  }

  function createOverlay() {
    if (overlay) return;
    installStyles();
    overlay = document.createElement('div');
    overlay.className = 'c2pa-embed-backdrop';
    overlay.hidden = true;
    applyTheme(overlay);
    dialog = document.createElement('section');
    dialog.className = 'c2pa-embed-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'c2pa-embed-title');
    closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'c2pa-embed-close';
    closeButton.textContent = 'Close';
    closeButton.setAttribute('aria-label', 'Close Content Credentials details');
    closeButton.addEventListener('click', closeOverlay);
    const title = document.createElement('h2');
    title.id = 'c2pa-embed-title';
    title.className = 'c2pa-embed-title';
    title.textContent = 'Content Credentials';
    statusHeading = document.createElement('p');
    statusHeading.className = 'c2pa-embed-state';
    statusHeading.setAttribute('role', 'status');
    content = document.createElement('div');
    dialog.append(closeButton, title, statusHeading, content);
    overlay.appendChild(dialog);
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) closeOverlay();
    });
    overlay.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeOverlay();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = [...dialog.querySelectorAll('button:not([disabled]),a[href],input:not([disabled]),[tabindex]:not([tabindex="-1"])')]
        .filter((item) => !item.hidden);
      if (!focusable.length) {
        event.preventDefault();
        dialog.focus();
      } else if (event.shiftKey && document.activeElement === focusable[0]) {
        event.preventDefault();
        focusable[focusable.length - 1].focus();
      } else if (!event.shiftKey && document.activeElement === focusable[focusable.length - 1]) {
        event.preventDefault();
        focusable[0].focus();
      }
    });
    document.body.appendChild(overlay);
  }

  function closeOverlay() {
    if (!overlay) return;
    overlay.hidden = true;
    if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus();
    lastFocus = null;
  }

  function openOverlay() {
    createOverlay();
    lastFocus = document.activeElement;
    overlay.hidden = false;
    closeButton.focus();
  }

  function addSection(heading, parent = content) {
    const section = document.createElement('section');
    section.className = 'c2pa-embed-section';
    section.appendChild(text('h3', heading));
    parent.appendChild(section);
    return section;
  }

  function addRows(section, entries) {
    const dl = document.createElement('dl');
    dl.className = 'c2pa-embed-rows';
    for (const [label, value] of entries) {
      if (value === undefined || value === null || value === '') continue;
      dl.append(text('dt', label), text('dd', value));
    }
    section.appendChild(dl);
  }

  function allowedLink(value) {
    try {
      const url = new URL(String(value));
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
    } catch { return null; }
  }

  function addImagePreview(section, item, alt) {
    if (!item || !SAFE_IMAGE_MIMES.has(item.mime) || typeof item.data_base64 !== 'string'
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(item.data_base64)) return;
    const image = document.createElement('img');
    image.className = 'c2pa-embed-preview';
    image.alt = alt;
    image.src = `data:${item.mime};base64,${item.data_base64}`;
    section.appendChild(image);
  }

  function renderResult(result, sourceUrl) {
    const state = ['trusted', 'valid_untrusted', 'invalid', 'no_manifest'].includes(result && result.status)
      ? result.status : 'no_manifest';
    const labels = {
      trusted: 'Trusted credentials',
      valid_untrusted: 'Valid signature; signer not trusted',
      invalid: 'Invalid credentials',
      no_manifest: 'No C2PA manifest found',
    };
    statusHeading.dataset.state = state;
    statusHeading.textContent = labels[state];
    content.replaceChildren();

    const manifest = result.active_manifest || {};
    const signer = manifest.signer || {};
    const author = manifest.author || {};
    const authorList = Array.isArray(author.author) ? author.author : [];
    const creator = authorList.map((person) => person && person.name).filter(Boolean).join(', ');
    const overview = addSection('Credential details');
    addRows(overview, [
      ['Creator', creator || null],
      ['Signer', signer.common_name || signer.issuer],
      ['Issuer', signer.issuer],
      ['Signed at', signer.signed_at],
      ['Claim generator', manifest.claim_generator],
      ['Digital source', manifest.digital_source_type && manifest.digital_source_type.label],
    ]);

    const provenance = Array.isArray(result.provenance) ? result.provenance : [];
    if (provenance.length) {
      const section = addSection('Actions and provenance');
      const list = document.createElement('ul');
      list.className = 'c2pa-embed-list';
      for (const row of provenance) {
        const label = row && row.name ? `${row.name}: ` : '';
        const value = row && (row.action || row.issuer || row.generator || row.date || row.verification || row.trust || row.title || row.data);
        if (value == null || value === '') continue;
        list.appendChild(text('li', `${label}${typeof value === 'object' ? JSON.stringify(value) : value}`));
      }
      section.appendChild(list);
    }

    const thumbnails = result.thumbnails || {};
    const ingredientThumbs = Array.isArray(thumbnails.ingredient_thumbnails) ? thumbnails.ingredient_thumbnails : [];
    if (ingredientThumbs.length || thumbnails.claim_thumbnail) {
      const section = addSection('Manifest previews');
      if (ingredientThumbs.length) addImagePreview(section, ingredientThumbs[0], 'Source-image preview embedded in the C2PA manifest');
      for (const [index, item] of ingredientThumbs.entries()) {
        const label = item && item.title ? `Ingredient ${index + 1}: ${item.title}` : `Ingredient ${index + 1} preview`;
        if (index > 0) addImagePreview(section, item, label);
      }
      if (thumbnails.claim_thumbnail) addImagePreview(section, thumbnails.claim_thumbnail, 'Claim thumbnail embedded in the C2PA manifest');
    }

    const ingredients = Array.isArray(manifest.ingredients) ? manifest.ingredients : [];
    if (ingredients.length) {
      const section = addSection('Ingredients');
      const list = document.createElement('ul');
      list.className = 'c2pa-embed-list';
      for (const ingredient of ingredients) {
        const parts = [ingredient && ingredient.title, ingredient && ingredient.relationship, ingredient && ingredient.format].filter(Boolean);
        if (parts.length) list.appendChild(text('li', parts.join(' · ')));
      }
      section.appendChild(list);
    }

    const metadata = result.metadata || {};
    const photography = metadata.photography || {};
    const dimensions = metadata.dimensions || {};
    const details = [];
    for (const [key, value] of Object.entries(photography)) {
      if (value !== null && value !== undefined && value !== '') details.push([key.replaceAll('_', ' '), typeof value === 'object' ? JSON.stringify(value) : value]);
    }
    if (dimensions.width || dimensions.height) details.push(['Dimensions', `${dimensions.width || '?'} × ${dimensions.height || '?'}`]);
    if (result.asset && result.asset.mime) details.push(['MIME type', result.asset.mime]);
    const iptc = metadata.iptc || {};
    if (iptc.title) details.push(['IPTC title', iptc.title]);
    if (iptc.caption) details.push(['IPTC caption', iptc.caption]);
    if (details.length && config.metadata !== false) {
      const section = addSection('Image details');
      addRows(section, details);
    }

    const fullUrl = `${API_BASE}/app/?uri=${encodeURIComponent(sourceUrl)}`;
    const safeFullUrl = allowedLink(fullUrl);
    if (safeFullUrl) {
      const link = document.createElement('a');
      link.className = 'c2pa-embed-link';
      link.href = safeFullUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Open full verifier in a new tab';
      content.appendChild(link);
    }
  }

  async function open(imgOrUrl) {
    let url;
    try { url = await canonicalUrl(imgOrUrl); }
    catch (error) {
      openOverlay();
      statusHeading.dataset.state = 'invalid';
      statusHeading.textContent = 'Unable to verify this image';
      content.replaceChildren(text('p', error.message, 'c2pa-embed-muted'));
      return null;
    }
    openOverlay();
    statusHeading.removeAttribute('data-state');
    statusHeading.textContent = 'Loading verification details…';
    content.replaceChildren(text('p', 'The full result is fetched only when you open this panel.', 'c2pa-embed-muted'));
    try {
      const result = await verify(url);
      renderResult(result, url);
      return result;
    } catch (error) {
      statusHeading.dataset.state = 'invalid';
      statusHeading.textContent = error.status === 402 ? 'Wallet credit is required' : 'Verification request failed';
      content.replaceChildren(text('p', error.message || 'The verification service could not complete this request.', 'c2pa-embed-muted'));
      return null;
    }
  }

  function badgeLabel(state) {
    const defaults = {
      trusted: 'Trusted credentials',
      valid_untrusted: 'Valid signature',
      invalid: 'Invalid credentials',
      no_manifest: 'No credentials',
    };
    const labels = config.badge && config.badge.labels;
    return (labels && typeof labels[state] === 'string' ? labels[state] : defaults[state]) || 'Content Credentials';
  }

  function repositionBadges() {
    for (const button of positionedBadges) {
      const img = button.__c2paImage;
      if (!img || !img.isConnected) {
        button.remove();
        positionedBadges.delete(button);
        continue;
      }
      const rect = img.getBoundingClientRect();
      const style = getComputedStyle(img);
      const visible = rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
        && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
      button.hidden = !visible;
      if (!visible) continue;
      const position = config.badge && config.badge.position;
      const left = position === 'top-left' || position === 'bottom-left'
        ? rect.left + 6 : rect.right - button.offsetWidth - 6;
      const top = position === 'bottom-left' || position === 'bottom-right'
        ? rect.bottom - button.offsetHeight - 6 : rect.top + 6;
      button.style.top = `${Math.max(4, Math.min(innerHeight - button.offsetHeight - 4, top))}px`;
      button.style.left = `${Math.max(4, Math.min(innerWidth - button.offsetWidth - 4, left))}px`;
    }
  }

  function attachBadge(img, miniResult, url) {
    const state = miniResult && miniResult.verification_status;
    const showUnverified = Boolean(config.showUnverified || (config.badge && config.badge.showUnverified));
    if (config.badge === false) return;
    if (!['trusted', 'valid_untrusted', 'invalid'].includes(state) && !(showUnverified && state === 'no_manifest')) return;
    if (imageState.get(img) && imageState.get(img).button) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'c2pa-embed-badge';
    button.dataset.state = state || 'no_manifest';
    button.textContent = badgeLabel(state);
    button.setAttribute('aria-label', `${badgeLabel(state)}. Open Content Credentials details.`);
    button.__c2paImage = img;
    button.__c2paUrl = url;
    applyTheme(button);
    button.addEventListener('click', () => open(img));
    document.body.appendChild(button);
    positionedBadges.add(button);
    imageState.set(img, { button, state, url });
    repositionBadges();
  }

  function processImage(img) {
    if (!img || imageState.has(img)) return;
    imageState.set(img, { pending: true });
    mini(img).then((result) => canonicalUrl(img).then((url) => attachBadge(img, result, url)))
      .catch((error) => {
        imageState.set(img, { error: error && error.message ? error.message : 'Verification failed.' });
      });
  }

  function scan(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    if (config.badge === false) return;
    let images = [];
    const selector = config.selector || 'img[data-c2pa]';
    try {
      images = [...root.querySelectorAll(selector)];
      if (root.nodeType === 1 && root.matches(selector)) images.unshift(root);
    }
    catch (error) { console.error('C2PAEmbed selector is invalid:', error); return; }
    for (const img of images) observer ? observer.observe(img) : processImage(img);
  }

  function init(nextConfig) {
    config = { ...config, ...(nextConfig || {}) };
    try { selectedKey(); }
    catch (error) {
      console.error(error.message);
      return api;
    }
    installStyles();
    if (!initialized) {
      initialized = true;
      if ('IntersectionObserver' in window) {
        observer = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              observer.unobserve(entry.target);
              processImage(entry.target);
            }
          }
        }, { rootMargin: '180px 0px' });
      }
      scan(document);
      if ('MutationObserver' in window && document.body) {
        mutations = new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node.nodeType === 1) scan(node);
            }
          }
        });
        mutations.observe(document.body, { childList: true, subtree: true });
      }
      window.addEventListener('scroll', repositionBadges, { passive: true });
      window.addEventListener('resize', repositionBadges, { passive: true });
      if ('ResizeObserver' in window) {
        const resize = new ResizeObserver(repositionBadges);
        for (const img of document.querySelectorAll('img')) resize.observe(img);
      }
    } else {
      scan(document);
    }
    return api;
  }

  const api = { open, verify, mini, init };
  window.C2PAEmbed = api;
  const autoConfig = window.C2PAEmbedConfig || {};
  if (scriptKey || autoConfig.key) init({ ...autoConfig, key: autoConfig.key || scriptKey });
}());
