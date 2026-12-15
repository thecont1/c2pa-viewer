(() => {
  'use strict';
  const API = '/v1/site-keys';
  const keyInput = document.getElementById('creds-key');
  const originsInput = document.getElementById('origins');
  const capInput = document.getElementById('monthly-cap');
  const cost = document.getElementById('cap-cost');
  const status = document.getElementById('wizard-status');
  const setupButton = document.getElementById('setup-key');
  const rotateButton = document.getElementById('rotate-key');
  const output = document.getElementById('key-output');
  const publicKeyInput = document.getElementById('publishable-key');
  const keyNotice = document.getElementById('key-notice');
  const snippetNode = document.getElementById('snippet');
  const cspNode = document.getElementById('csp');
  const promptInput = document.getElementById('agent-prompt');
  const SITE_KEY_RE = /^c2pa_pub_[0-9A-Za-z]{32}$/;
  const LIVE_KEY_RE = /^creds_live_[0-9A-Za-z]{32}$/;
  let activeMetadata = null;
  let renderedKey = '';

  function setStatus(message, kind = '') {
    status.textContent = message;
    if (kind) status.dataset.state = kind;
    else status.removeAttribute('data-state');
  }

  function parseOrigins() {
    const values = originsInput.value.split(/[\n,]/).map((value) => value.trim()).filter(Boolean);
    if (!values.length) throw new Error('Enter at least one exact origin.');
    const normalized = [];
    for (const value of values) {
      let url;
      try { url = new URL(value); } catch { throw new Error(`This origin is not a valid URL: ${value}`); }
      if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.origin !== value) {
        throw new Error(`Use only the exact origin (scheme, host, optional port), without a path or trailing slash: ${value}`);
      }
      if (url.protocol === 'https:') normalized.push(url.origin);
      else if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase())) normalized.push(url.origin);
      else throw new Error(`Production origins must use HTTPS; HTTP is allowed only for loopback development: ${value}`);
    }
    return [...new Set(normalized)];
  }

  function parseCap() {
    const value = Number(capInput.value);
    if (!Number.isSafeInteger(value) || value < 1 || value > 1000000) throw new Error('Monthly cap must be a whole number between 1 and 1,000,000.');
    return value;
  }

  function updateCost() {
    const value = Number(capInput.value);
    cost.textContent = Number.isSafeInteger(value) && value > 0
      ? `Up to about $${(value * 0.0004).toFixed(2)} at $0.0004 per image`
      : 'Enter a positive whole-number cap';
  }

  async function request(path, method, body, secret) {
    const headers = { Authorization: `Bearer ${secret}` };
    const options = { method, headers, cache: 'no-store', credentials: 'same-origin' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    const response = await fetch(path, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.detail || `Request failed with HTTP ${response.status}.`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function agentPrompt(key, origins) {
    return `Integrate the C2PA Verify browser embed into this site.\n\nPublishable browser key: ${key}\nAllowed exact origins: ${origins.join(', ')}\n\nRequirements:\n- Use only the c2pa_pub_ publishable key in browser code. Never place, commit, or bundle a creds_live_ secret; keep server keys in environment variables or secret managers.\n- Load https://c2pa.creds.im/embed/v1.js once and mark only intended content images with data-c2pa.\n- If the site uses image transformations/CDN URLs, map each image to its canonical original using resolveImageUrl before verification.\n- Add https://c2pa.creds.im to script-src and connect-src in the site CSP. Keep script-src-attr 'none'; do not add wasm-unsafe-eval.\n- Preserve keyboard access, visible focus, accessible labels, Escape/backdrop close, and mobile layout.\n- Keep the secret creds_live_ key on the server/build side only. Check the production client bundle and generated HTML for creds_live_ before delivery.\n- Explain that every lazily checked image can consume one mini verification and each opened details panel can consume one full verification; the monthly cap and wallet metering apply.\n\nImplement and test the integration without replacing the site's existing image presentation or accessibility semantics.`;
  }

  async function copyText(value, button, success) {
    try {
      await navigator.clipboard.writeText(value);
      const previous = button.textContent;
      button.textContent = success;
      window.setTimeout(() => { button.textContent = previous; }, 1600);
    } catch {
      setStatus('Clipboard access was blocked. Select and copy the text manually.', 'error');
    }
  }

  function renderOutput(key, metadata, isNew) {
    if (key && !SITE_KEY_RE.test(key)) throw new Error('The API returned a key in an unexpected format; do not use it.');
    renderedKey = key || '';
    activeMetadata = metadata || null;
    output.hidden = false;
    publicKeyInput.value = renderedKey || '(The active key cannot be retrieved. Rotate it below to reveal a new key once.)';
    keyNotice.textContent = isNew
      ? 'Your new publishable key is shown now. Copy it and store it with your site configuration; it cannot be retrieved later.'
      : 'An active site key already exists. Its plaintext is not recoverable. The origin and cap settings were updated; rotate only if you need a fresh key for the site.';
    const safeKey = renderedKey || 'PASTE_YOUR_C2PA_PUB_KEY_HERE';
    snippetNode.textContent = `<script src="https://c2pa.creds.im/embed/v1.js" data-key="${safeKey}" defer><\/script>\n<img src="/path/to/photo.jpg" data-c2pa alt="Description of the photograph">`;
    cspNode.textContent = "script-src 'self' https://c2pa.creds.im; connect-src 'self' https://c2pa.creds.im";
    promptInput.value = agentPrompt(safeKey, parseOrigins());
    rotateButton.hidden = !metadata;
    if (renderedKey) setStatus('Site key is ready. Copy the key and integration snippets now.', 'success');
  }

  function secretFromField() {
    const value = keyInput.value.trim();
    if (!LIVE_KEY_RE.test(value)) throw new Error('Enter a valid creds_live_ secret key. It is used only for this management request.');
    return value;
  }

  setupButton.addEventListener('click', async () => {
    setupButton.disabled = true;
    rotateButton.disabled = true;
    let issuedKey = '';
    let issuedMetadata = null;
    let issuedNew = false;
    try {
      const secret = secretFromField();
      const origins = parseOrigins();
      const monthly_cap = parseCap();
      setStatus('Checking your account and site-key status…');
      let current = await request(API, 'GET', undefined, secret);
      if (!current.site_key) {
        setStatus('Creating your publishable site key…');
        current = await request(API, 'POST', {}, secret);
        issuedKey = current.key || '';
        issuedMetadata = current.site_key || null;
        issuedNew = Boolean(issuedKey);
        if (issuedKey) renderOutput(issuedKey, issuedMetadata, true);
      }
      setStatus('Saving the allowed origins and monthly cap…');
      const updated = await request(`${API}/update`, 'POST', { origins, monthly_cap }, secret);
      renderOutput(issuedKey, updated.site_key || issuedMetadata || current.site_key, issuedNew);
      if (!issuedKey) rotateButton.hidden = false;
      if (!issuedKey) setStatus('Settings saved. The active key is hidden; rotate it if you need new browser key material.', 'success');
    } catch (error) {
      if (issuedKey) renderOutput(issuedKey, issuedMetadata, true);
      setStatus(error.message || 'Setup failed. Check the key and try again.', 'error');
    } finally {
      keyInput.value = '';
      setupButton.disabled = false;
      rotateButton.disabled = false;
    }
  });

  rotateButton.addEventListener('click', async () => {
    if (!activeMetadata) return;
    if (!window.confirm('Rotating takes effect immediately and disables the previous publishable key. Continue only when you are ready to replace it on your site.')) return;
    rotateButton.disabled = true;
    let rotatedKey = '';
    let rotatedMetadata = null;
    try {
      const secret = secretFromField();
      const origins = parseOrigins();
      const monthly_cap = parseCap();
      setStatus('Rotating the publishable site key…');
      const result = await request(`${API}/rotate`, 'POST', {}, secret);
      rotatedKey = result.key;
      rotatedMetadata = result.site_key || activeMetadata;
      renderOutput(rotatedKey, rotatedMetadata, true);
      const updated = await request(`${API}/update`, 'POST', { origins, monthly_cap }, secret);
      rotatedMetadata = updated.site_key || rotatedMetadata;
      renderOutput(rotatedKey, rotatedMetadata, true);
      setStatus('Key rotated. The former key is disabled; update the browser snippet now.', 'success');
    } catch (error) {
      if (rotatedKey) renderOutput(rotatedKey, rotatedMetadata, true);
      setStatus(error.message || 'Rotation failed. Try again.', 'error');
    } finally {
      keyInput.value = '';
      rotateButton.disabled = false;
    }
  });

  capInput.addEventListener('input', updateCost);
  document.getElementById('copy-key').addEventListener('click', (event) => copyText(publicKeyInput.value, event.currentTarget, 'Copied'));
  document.getElementById('copy-snippet').addEventListener('click', (event) => copyText(snippetNode.textContent, event.currentTarget, 'Copied'));
  document.getElementById('copy-csp').addEventListener('click', (event) => copyText(cspNode.textContent, event.currentTarget, 'Copied'));
  document.getElementById('copy-prompt').addEventListener('click', (event) => copyText(promptInput.value, event.currentTarget, 'Copied'));
  updateCost();
})();
