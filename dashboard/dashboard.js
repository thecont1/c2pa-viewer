// API Dashboard — key-authenticated self-service for the c2pa-verify API.
// No account layer: the legacy c2pa_ API key IS the credential, stored in
// localStorage. New API access uses one creds.im account across every
// service — billing, usage and key management for creds_live_ keys live at
// https://billing.creds.im.

const API = 'https://c2pa.creds.im';
const BILLING = 'https://billing.creds.im';

const app = document.getElementById('app');
const navSignout = document.getElementById('nav-signout');

function getKey() { return localStorage.getItem('c2pa_api_key') || null; }
function setKey(k) { k ? localStorage.setItem('c2pa_api_key', k) : localStorage.removeItem('c2pa_api_key'); }

async function api(path, { method = 'GET', key, body } = {}) {
    const headers = {};
    if (key) headers.authorization = `Bearer ${key}`;
    if (body) headers['content-type'] = 'application/json';
    let resp;
    try {
        resp = await fetch(`${API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch {
        // Transport failure (offline, DNS, CORS preflight blocked) — distinct
        // result so callers recover instead of dying on an unhandled rejection.
        return { status: 0, json: null, transportError: true };
    }
    let json = null;
    try { json = await resp.json(); } catch { }
    return { status: resp.status, json };
}

function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtBytes(n) {
    if (n == null) return '—';
    if (n < 1024) return `${n} B`;
    if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KiB`;
    if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
    return `${(n / 1024 ** 3).toFixed(2)} GiB`;
}

function fmtInt(n) { return n == null ? '—' : Number(n).toLocaleString('en-US'); }

function render(html) { app.innerHTML = html; }

// Session generation: sign-out and key invalidation bump it; async flows
// capture it before awaiting and abandon their completion when it moved —
// otherwise a slow response can re-render the dashboard after sign-out.
let sessionGen = 0;

function errorBox(msg) { return `<div class="dash-error">${esc(msg)}</div>`; }

// ---------------------------------------------------------- welcome ----

function welcomeView() {
    navSignout.hidden = true;
    render(`
    <div class="dash-card">
      <h2>API access</h2>
      <p class="dash-muted">API access now uses one <strong>creds.im</strong> account across every service — $1 free credit monthly, prepaid packs. Create your account and manage billing, usage and keys there.</p>
      <div class="dash-row">
        <a class="btn" href="${BILLING}" target="_blank" rel="noopener">Open billing.creds.im</a>
        <span class="dash-muted">Works on c2pa and FlatWrite.</span>
      </div>
      <h3>C2PA rate card</h3>
      <table class="kv-table">
        <thead><tr><th>Operation</th><th>Price</th></tr></thead>
        <tbody>
        <tr><td>Sync verify — <span class="mono">POST /v1/verify</span>, <span class="mono">GET /v1/verify/mini</span></td><td>$0.0004 per image</td></tr>
        <tr><td>Async verify — <span class="mono">POST /v1/jobs</span></td><td>$0.002 per image</td></tr>
        </tbody>
      </table>
      <p class="dash-muted">Authenticate with <span class="mono">Authorization: Bearer creds_live_…</span>. Sync verifications over 20&nbsp;MiB and slow fetches use async jobs (up to the per-key cap).</p>
    </div>
    <div class="dash-card">
      <h2>Legacy c2pa_ key</h2>
      <p class="dash-muted">Existing <span class="mono">c2pa_live_…</span> keys keep working on their original monthly quota — no migration needed. This dashboard manages those keys only; creds.im account keys are managed at <a href="${BILLING}">billing.creds.im</a>.</p>
      <label class="dash-label" for="key-input">Paste your c2pa_ API key</label>
      <input id="key-input" class="dash-input mono" type="password" placeholder="c2pa_live_…" autocomplete="off">
      <div class="dash-row" style="margin-top: var(--space-4)">
        <button class="btn" id="key-submit">Open dashboard</button>
        <span class="dash-muted">The key is stored only in this browser's localStorage.</span>
      </div>
      <div id="key-error"></div>
    </div>`);

    document.getElementById('key-submit').onclick = async () => {
        const k = document.getElementById('key-input').value.trim();
        if (!k) return;
        const r = await api('/v1/key', { key: k });
        if (r.status === 200) { setKey(k); dashboardView(); }
        else document.getElementById('key-error').innerHTML = errorBox((r.json && r.json.detail) || 'This key is not valid.');
    };
}

// ------------------------------------------------------ key reveal ----

function keyRevealView(data) {
    render(`
    <div class="dash-card">
      <h2>Your API key</h2>
      <div class="key-reveal-box">
        <div class="mono">${esc(data.key)}</div>
        <div class="key-reveal-warn">Shown exactly once — copy it now and store it somewhere safe. It cannot be recovered.</div>
      </div>
      <div class="dash-row">
        <button class="btn" id="reveal-copy">Copy key</button>
        <button class="btn btn-quiet" id="reveal-open">Open dashboard</button>
      </div>
    </div>`);
    document.getElementById('reveal-copy').onclick = async (e) => {
        await navigator.clipboard.writeText(data.key);
        e.target.textContent = 'Copied';
    };
    document.getElementById('reveal-open').onclick = () => { setKey(data.key); dashboardView(); };
}

// -------------------------------------------------------- dashboard ----

async function dashboardView() {
    const key = getKey();
    if (!key) { welcomeView(); return; }
    navSignout.hidden = false;
    render('<div class="dash-loading">Loading your dashboard…</div>');

    const gen = sessionGen;
    const [keyInfo, usage, jobs] = await Promise.all([
        api('/v1/key', { key }),
        api('/v1/usage', { key }),
        api('/v1/jobs?limit=20', { key }),
    ]);
    // Stale-completion guard: the generation catches sign-out, but a credential
    // CHANGE (rotation in another tab, re-signin) keeps the generation — the
    // captured key itself must still be the active one, or this response
    // belongs to a key the user no longer holds.
    if (gen !== sessionGen || getKey() !== key) return;
    if (keyInfo.status !== 200) {
        // Only auth rejections invalidate the credential — transient 5xx or
        // network failures must not sign the user out.
        if (keyInfo.status === 401 || keyInfo.status === 403) {
            setKey(null);
            welcomeView();
        } else {
            render(errorBox('The API is temporarily unavailable — your key is still saved. Retry in a moment.') +
                '<button class="btn" id="dash-retry-btn">Retry</button>');
            document.getElementById('dash-retry-btn').onclick = () => location.reload();
        }
        return;
    }
    const k = keyInfo.json;
    const u = k.usage || { verify_count: 0, bytes_total: 0 };
    const pct = k.quota_monthly ? Math.min(100, (u.verify_count / k.quota_monthly) * 100) : 0;
    const meterClass = pct >= 95 ? 'usage-crit' : pct >= 80 ? 'usage-warn' : '';
    const months = (usage.json && usage.json.months) || [];
    const jobRows = (jobs.json && jobs.json.jobs) || [];

    render(`
    <div class="dash-card">
      <div class="dash-row">
        <h2 style="margin:0">Usage</h2>
        <span class="badge badge-${esc(k.tier)}">${esc(k.tier)}</span>
        <div class="dash-spacer"></div>
        <span class="mono dash-muted">${esc(k.display_prefix)}…</span>
      </div>
      <div class="usage-meter"><div class="usage-meter-fill ${meterClass}" style="--usage:${(pct / 100).toFixed(3)}"></div></div>
      <div class="usage-figures">
        <span><strong>${fmtInt(u.verify_count)}</strong> of ${k.quota_monthly ? fmtInt(k.quota_monthly) : 'unlimited'} verifications this month</span>
        <span>${fmtBytes(u.bytes_total)} processed</span>
      </div>
      ${k.quota_monthly && u.verify_count >= k.quota_monthly ? errorBox('Monthly quota exhausted — it resets on the UTC month boundary.') : ''}
    </div>

    <div class="dash-card">
      <h2>Monthly history</h2>
      ${months.length ? `<table class="kv-table">
        <thead><tr><th>Month</th><th>Verifications</th><th>Bytes processed</th></tr></thead>
        <tbody>
        ${months.map((m) => `<tr><td class="mono">${esc(m.month)}</td><td>${fmtInt(m.verify_count)}</td><td>${fmtBytes(m.bytes_total)}</td></tr>`).join('')}
        </tbody>
      </table>` : '<p class="dash-muted">No usage yet.</p>'}
    </div>

    <div class="dash-card">
      <h2>Recent jobs</h2>
      ${jobRows.length ? `<table class="kv-table">
        <thead><tr><th>Job</th><th>File</th><th>Status</th><th>Created</th></tr></thead>
        <tbody>
        ${jobRows.map((j) => `<tr>
          <td class="mono">${esc(j.job_id.slice(0, 16))}…</td>
          <td>${esc(j.filename || '—')}</td>
          <td><span class="badge badge-${esc(j.status)}">${esc(j.status)}</span></td>
          <td class="dash-muted">${esc((j.created_at || '').slice(0, 16).replace('T', ' '))}</td>
        </tr>`).join('')}
        </tbody>
      </table>` : '<p class="dash-muted">No async jobs yet — use POST /v1/jobs for large files.</p>'}
    </div>

    <div class="dash-card">
      <h2>Key management</h2>
      <div class="dash-row">
        <button class="btn btn-quiet" id="rotate-btn">Rotate key</button>
        <button class="btn btn-danger" id="revoke-btn">Revoke key</button>
        <div class="dash-spacer"></div>
        <span class="dash-muted">Rotation revokes this key immediately and issues its successor.</span>
      </div>
      <div id="keyman-status"></div>
    </div>`);

    document.getElementById('rotate-btn').onclick = () => rotateFlow(key);
    document.getElementById('revoke-btn').onclick = () => revokeFlow(key);
}

function rotateFlow(key) {
    const zone = document.getElementById('keyman-status');
    if (!confirm('Rotate this key? The current key stops working immediately.')) return;
    const gen = sessionGen;
    (async () => {
        const r = await api('/v1/key/rotate', { method: 'POST', key });
        // Same ownership discipline as revokeFlow: a sign-out or credential
        // change in between means this completion belongs to a session that
        // no longer exists — revealing its key would hand a live secret to a
        // dead session's view.
        if (gen !== sessionGen || getKey() !== key) return;
        if (r.status === 200 && r.json && r.json.key) keyRevealView(r.json);
        else zone.innerHTML = errorBox((r.json && r.json.detail) || 'Rotation failed.');
    })();
}

function revokeFlow(key) {
    if (!confirm('Revoke this key permanently? This cannot be undone.')) return;
    const gen = sessionGen;
    (async () => {
        const r = await api('/v1/key/revoke', { method: 'POST', key });
        // Only the session that initiated the revocation may mutate local
        // state — a sign-out or credential change in between means this
        // completion belongs to a session that no longer exists.
        if (gen !== sessionGen || getKey() !== key) return;
        // Clearing the local copy while the server-side key is still live
        // strands it — active but unrecoverable. Only drop it once the
        // revocation is confirmed (or the key was already invalid).
        if (r.status === 200 || r.status === 401 || r.status === 403) {
            sessionGen++;
            setKey(null);
            welcomeView();
        } else {
            alert('Revocation failed — the key is still active. Retry or revoke it with keyctl.');
        }
    })();
}

// ------------------------------------------------------------- boot ----

navSignout.onclick = () => { sessionGen++; setKey(null); welcomeView(); };

(function boot() {
    if (getKey()) dashboardView();
    else welcomeView();
})();
