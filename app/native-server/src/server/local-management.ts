import { randomBytes } from 'node:crypto';
import type { LocalManagementBoundaryView } from 'chrome-mcp-shared';

export interface LocalManagementPageOptions {
  port: number;
  version: string;
  boundary: LocalManagementBoundaryView;
}

export interface LocalManagementPageResponse {
  html: string;
  headers: Record<string, string>;
  nonce: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildLocalManagementCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join('; ');
}

export function renderLocalManagementPage(
  options: LocalManagementPageOptions,
): LocalManagementPageResponse {
  const nonce = randomBytes(16).toString('base64');
  const safePort = Number.isInteger(options.port) && options.port > 0 ? options.port : 0;
  const safeVersion = escapeHtml(options.version);
  const safeHost = escapeHtml(options.boundary.listenHost);
  const safeTransport = escapeHtml(
    options.boundary.remoteTransportEnabled
      ? 'enabled'
      : `disabled (${options.boundary.remoteTransportInterface})`,
  );

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>BrowserPaw Local Management</title>
  <style nonce="${nonce}">
    :root {
      color-scheme: light dark;
      --bg: #f6f7fb;
      --surface: #ffffff;
      --surface-subtle: #eef1f6;
      --ink: #121722;
      --ink-muted: #526075;
      --line: rgba(18, 23, 34, 0.12);
      --accent: #2563eb;
      --accent-soft: rgba(37, 99, 235, 0.12);
      --ok: #15803d;
      --ok-soft: rgba(21, 128, 61, 0.12);
      --warn: #b45309;
      --warn-soft: rgba(180, 83, 9, 0.12);
      --danger: #b91c1c;
      --danger-soft: rgba(185, 28, 28, 0.12);
      --radius: 14px;
      --radius-sm: 9px;
      --shadow: 0 8px 24px rgba(15, 23, 42, 0.06);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f131b;
        --surface: #171d29;
        --surface-subtle: #1f2737;
        --ink: #eef2ff;
        --ink-muted: #9aa7bd;
        --line: rgba(238, 242, 255, 0.12);
        --accent: #60a5fa;
        --accent-soft: rgba(96, 165, 250, 0.18);
        --ok: #4ade80;
        --ok-soft: rgba(74, 222, 128, 0.15);
        --warn: #fbbf24;
        --warn-soft: rgba(251, 191, 36, 0.16);
        --danger: #f87171;
        --danger-soft: rgba(248, 113, 113, 0.16);
        --shadow: 0 12px 30px rgba(0, 0, 0, 0.35);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font: 14px/1.5 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: var(--ink);
      background: var(--bg);
    }
    .shell {
      max-width: 1080px;
      margin: 0 auto;
      padding: 24px 18px 48px;
      display: grid;
      gap: 16px;
    }
    header.top {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 16px 20px;
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: var(--radius);
      box-shadow: var(--shadow);
    }
    .brand { display: grid; gap: 2px; }
    .brand h1 { margin: 0; font-size: 18px; letter-spacing: -0.02em; }
    .muted { color: var(--ink-muted); font-size: 12.5px; margin: 0; }
    .badges { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--surface-subtle);
      color: var(--ink-muted);
      font-size: 12px;
      font-weight: 600;
    }
    .badge.ok { background: var(--ok-soft); color: var(--ok); }
    .badge.warn { background: var(--warn-soft); color: var(--warn); }
    .badge.danger { background: var(--danger-soft); color: var(--danger); }
    .badge.accent { background: var(--accent-soft); color: var(--accent); }
    section.card {
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: var(--radius);
      padding: 18px 20px;
      box-shadow: var(--shadow);
      display: grid;
      gap: 14px;
    }
    .card-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .card-head h2 { margin: 0; font-size: 15.5px; }
    .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
    label.field { display: grid; gap: 5px; font-size: 12.5px; font-weight: 600; flex: 1 1 180px; }
    label.field-sm { flex: 0 1 150px; }
    label.field-md { flex: 0 1 180px; }
    .mt-10 { margin-top: 10px; }
    input[type="text"], input[type="password"], input[type="number"], select {
      width: 100%;
      min-height: 36px;
      padding: 6px 11px;
      border: 1px solid var(--line);
      border-radius: var(--radius-sm);
      background: var(--surface-subtle);
      color: var(--ink);
      font: inherit;
    }
    input:focus-visible, select:focus-visible, button:focus-visible, summary:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    button {
      min-height: 36px;
      padding: 0 14px;
      border: 1px solid var(--line);
      border-radius: var(--radius-sm);
      background: var(--surface-subtle);
      color: var(--ink);
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 150ms ease, border-color 150ms ease;
    }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.danger { background: var(--danger-soft); border-color: transparent; color: var(--danger); }
    button.small { min-height: 30px; padding: 0 10px; font-size: 12px; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .checkbox-row {
      display: flex;
      align-items: flex-start;
      gap: 9px;
      padding: 10px 12px;
      border-radius: var(--radius-sm);
      background: var(--surface-subtle);
      cursor: pointer;
    }
    .checkbox-row input { margin-top: 3px; }
    details.panel {
      border: 1px solid var(--line);
      border-radius: var(--radius-sm);
      padding: 10px 12px;
      background: var(--surface-subtle);
    }
    details.panel > summary {
      cursor: pointer;
      font-weight: 600;
      list-style: none;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 8px;
      align-items: center;
    }
    details.panel[open] > summary { margin-bottom: 10px; }
    .result-list { display: grid; gap: 10px; min-height: 44px; }
    .result-item {
      padding: 12px;
      border: 1px solid var(--line);
      border-radius: var(--radius-sm);
      background: var(--surface-subtle);
      display: grid;
      gap: 6px;
    }
    .result-item a { color: var(--accent); font-weight: 600; text-decoration: none; }
    .result-item a:hover { text-decoration: underline; }
    .key-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 10px;
      border-radius: var(--radius-sm);
      background: var(--surface);
      border: 1px solid var(--line);
    }
    .status-line {
      padding: 8px 12px;
      border-radius: var(--radius-sm);
      background: var(--surface-subtle);
      font-size: 13px;
    }
    .status-line.error { background: var(--danger-soft); color: var(--danger); }
    .status-line.warn { background: var(--warn-soft); color: var(--warn); }
    .hidden { display: none !important; }
    .qr-handoff-box {
      display: grid;
      gap: 10px;
      padding: 12px;
      border: 1px solid var(--line);
      border-radius: var(--radius-sm);
      background: var(--surface-subtle);
    }
    .qr-preview {
      width: 196px;
      height: 196px;
      object-fit: contain;
      border-radius: var(--radius-sm);
      border: 1px solid var(--line);
      background: #ffffff;
      padding: 8px;
    }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      padding: 1px 6px;
      border-radius: 6px;
      background: var(--surface-subtle);
    }
    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; animation: none !important; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="top">
      <div class="brand">
        <h1>BrowserPaw Local Management</h1>
        <p class="muted">Loopback Search Core &amp; Webfetch control plane · Secrets stay in OS credential storage</p>
      </div>
      <div class="badges">
        <span class="badge accent">v${safeVersion}</span>
        <span class="badge">${safeHost}:${safePort}</span>
        <span class="badge">Remote transport: ${safeTransport}</span>
        <span id="session-badge" class="badge warn" role="status">Locked</span>
        <button id="lock-btn" type="button" class="small hidden">Lock session</button>
      </div>
    </header>

    <section id="auth-card" class="card" aria-labelledby="auth-heading">
      <div class="card-head">
        <h2 id="auth-heading">Connect with Local Bridge Token</h2>
      </div>
      <p class="muted">Enter the local token from <code>~/.browserpaw/token</code>. Tokens are kept only in this tab session and never placed in the URL.</p>
      <form id="auth-form" class="row">
        <label class="field" for="bridge-token">
          <span>Bridge Token</span>
          <input id="bridge-token" type="password" autocomplete="off" spellcheck="false" placeholder="64-char local bridge token" required />
        </label>
        <button id="connect-btn" type="submit" class="primary">Unlock</button>
      </form>
      <div id="auth-status" class="status-line hidden" role="alert"></div>
    </section>

    <main id="workspace" class="hidden" aria-live="polite">
      <section class="card" aria-labelledby="search-heading">
        <div class="card-head">
          <div>
            <h2 id="search-heading">Combined Search &amp; Webfetch</h2>
            <p id="mode-summary" class="muted">Intent-routed across keyless sources, optional API providers, and opted-in site plugins.</p>
          </div>
          <button id="refresh-config-btn" type="button" class="small">Refresh config</button>
        </div>
        <form id="search-form" class="row">
          <label class="field" for="search-query">
            <span>Query or URL</span>
            <input id="search-query" type="text" placeholder="Search the web or enter a URL / site query..." required />
          </label>
          <label class="field field-sm" for="search-intent">
            <span>Intent</span>
            <select id="search-intent">
              <option value="auto">Auto</option>
              <option value="research">Research</option>
              <option value="site">Site plugin</option>
              <option value="url">Direct URL</option>
            </select>
          </label>
          <label class="field field-md" for="search-site">
            <span>Optional site</span>
            <input id="search-site" type="text" placeholder="e.g. x.com" />
          </label>
          <button id="run-search-btn" type="submit" class="primary">Run</button>
          <button id="cancel-search-btn" type="button" class="hidden">Cancel</button>
        </form>
        <div id="search-meta" class="badges"></div>
        <div id="search-status" class="status-line hidden" role="status"></div>
        <div id="search-results" class="result-list"></div>
      </section>

      <section class="card" aria-labelledby="sources-heading">
        <div class="card-head">
          <div>
            <h2 id="sources-heading">Search Core Sources &amp; API Key Profiles</h2>
            <p class="muted">Keyless sources work immediately. Stored API keys show labels and health only—raw secrets are never returned.</p>
          </div>
        </div>
        <div id="keyless-list" class="grid-2"></div>
        <div id="api-providers" class="result-list"></div>
      </section>

      <section class="card" aria-labelledby="research-heading">
        <div class="card-head">
          <div>
            <h2 id="research-heading">Research Plugin Candidates</h2>
            <p class="muted">Select installed site plugins allowed to participate in combined search.</p>
          </div>
        </div>
        <label class="checkbox-row" for="auto-add-research">
          <input id="auto-add-research" type="checkbox" />
          <span><strong>Auto-add newly installed compatible plugins to research candidates</strong><br /><span class="muted">Off by default. Only applies to future compatible installs when explicitly enabled.</span></span>
        </label>
        <div id="research-candidates" class="grid-2"></div>
      </section>

      <section id="xhs-handoff-card" class="card" aria-labelledby="xhs-heading">
        <div class="card-head">
          <div>
            <h2 id="xhs-heading">Xiaohongshu Chrome Profile &amp; Private Login Handoff</h2>
            <p class="muted">Select an explicit local Chrome Profile. Cropped login QR codes render only on this local surface and are never sent to Agents or written to logs.</p>
          </div>
          <button id="refresh-xhs-btn" type="button" class="small">Refresh handoff</button>
        </div>
        <div class="row">
          <label class="field" for="xhs-profile-select">
            <span>Selected Chrome Profile</span>
            <select id="xhs-profile-select">
              <option value="">Not configured</option>
            </select>
          </label>
          <button id="save-xhs-profile-btn" type="button" class="primary">Save profile</button>
          <button id="clear-xhs-profile-btn" type="button" class="small">Clear</button>
        </div>
        <div id="xhs-status" class="status-line hidden" role="status"></div>
        <div id="xhs-qr-box" class="qr-handoff-box hidden"></div>
      </section>
    </main>
  </div>

  <script nonce="${nonce}">
    (function () {
      const SESSION_KEY = 'browserpaw.manage.token';
      let bridgeToken = '';
      let currentConfig = null;
      let currentPlugins = [];
      let currentProfiles = [];
      let currentSelectedXhsProfile = null;
      let currentXhsHandoff = null;
      let activeSearchController = null;

      const authCard = document.getElementById('auth-card');
      const authForm = document.getElementById('auth-form');
      const tokenInput = document.getElementById('bridge-token');
      const authStatus = document.getElementById('auth-status');
      const workspace = document.getElementById('workspace');
      const sessionBadge = document.getElementById('session-badge');
      const lockBtn = document.getElementById('lock-btn');
      const searchForm = document.getElementById('search-form');
      const searchQuery = document.getElementById('search-query');
      const searchIntent = document.getElementById('search-intent');
      const searchSite = document.getElementById('search-site');
      const runSearchBtn = document.getElementById('run-search-btn');
      const cancelSearchBtn = document.getElementById('cancel-search-btn');
      const searchMeta = document.getElementById('search-meta');
      const searchStatus = document.getElementById('search-status');
      const searchResults = document.getElementById('search-results');
      const keylessList = document.getElementById('keyless-list');
      const apiProviders = document.getElementById('api-providers');
      const autoAddCheckbox = document.getElementById('auto-add-research');
      const researchCandidates = document.getElementById('research-candidates');
      const refreshConfigBtn = document.getElementById('refresh-config-btn');
      const xhsProfileSelect = document.getElementById('xhs-profile-select');
      const saveXhsProfileBtn = document.getElementById('save-xhs-profile-btn');
      const clearXhsProfileBtn = document.getElementById('clear-xhs-profile-btn');
      const refreshXhsBtn = document.getElementById('refresh-xhs-btn');
      const xhsStatus = document.getElementById('xhs-status');
      const xhsQrBox = document.getElementById('xhs-qr-box');

      function clearChildren(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
      }

      function safeHttpHref(raw) {
        if (typeof raw !== 'string') return '';
        try {
          const parsed = new URL(raw);
          return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
        } catch {
          return '';
        }
      }

      function el(tag, props, text) {
        const node = document.createElement(tag);
        if (props) {
          for (const [key, value] of Object.entries(props)) {
            if (key === 'className') node.className = value;
            else if (value !== undefined && value !== null) node.setAttribute(key, String(value));
          }
        }
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function showStatus(target, message, tone) {
        if (!message) {
          target.className = 'status-line hidden';
          target.textContent = '';
          return;
        }
        target.className = 'status-line' + (tone ? ' ' + tone : '');
        target.textContent = message;
      }

      async function apiPost(path, body, signal) {
        const response = await fetch(path, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-browserpaw-token': bridgeToken,
          },
          body: JSON.stringify(body),
          signal,
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(data.message || data.error || ('HTTP ' + response.status));
        }
        return data;
      }

      async function manage(action, params) {
        const envelope = await apiPost('/v1/management', { action, params });
        if (!envelope.ok) {
          throw new Error(envelope.error || 'Management action failed');
        }
        return envelope.data;
      }

      function setUnlocked(unlocked) {
        authCard.classList.toggle('hidden', unlocked);
        workspace.classList.toggle('hidden', !unlocked);
        lockBtn.classList.toggle('hidden', !unlocked);
        sessionBadge.textContent = unlocked ? 'Connected (loopback)' : 'Locked';
        sessionBadge.className = 'badge ' + (unlocked ? 'ok' : 'warn');
      }

      function renderSources() {
        if (!currentConfig) return;
        clearChildren(keylessList);
        clearChildren(apiProviders);
        autoAddCheckbox.checked = Boolean(currentConfig.autoAddResearchPlugins);

        for (const provider of currentConfig.providers) {
          if (provider.kind === 'keyless') {
            const row = el('label', { className: 'checkbox-row' });
            const checkbox = el('input', { type: 'checkbox' });
            checkbox.checked = Boolean(provider.enabled);
            checkbox.addEventListener('change', async () => {
              try {
                currentConfig = await manage('search_provider_set', {
                  provider: provider.provider,
                  enabled: checkbox.checked,
                });
                renderSources();
              } catch (err) {
                checkbox.checked = !checkbox.checked;
                showStatus(searchStatus, err.message, 'error');
              }
            });
            const copy = el('span');
            copy.appendChild(el('strong', null, provider.provider));
            copy.appendChild(el('span', { className: 'muted' }, ' · keyless · circuit: ' + provider.circuitState));
            row.appendChild(checkbox);
            row.appendChild(copy);
            keylessList.appendChild(row);
            continue;
          }

          const details = el('details', { className: 'panel' });
          const summary = el('summary');
          const title = el('span', null, (provider.displayName || provider.provider.toUpperCase()) + ' API Provider');
          const meta = el('span', { className: 'badges' });
          meta.appendChild(el('span', { className: 'badge ' + (provider.enabled ? 'ok' : '') }, provider.enabled ? 'Enabled' : 'Disabled'));
          if (provider.verificationStatus === 'verified') {
            meta.appendChild(el('span', { className: 'badge ok' }, 'Verified'));
          } else if (provider.verificationStatus === 'failed') {
            meta.appendChild(el('span', { className: 'badge err' }, 'Verify failed'));
          }
          meta.appendChild(el('span', { className: 'badge' }, provider.keys.length + ' key(s)'));
          if (provider.hasEnvFallback && provider.envVar) {
            meta.appendChild(el('span', { className: 'badge accent' }, 'Env: ' + provider.envVar));
          }
          summary.appendChild(title);
          summary.appendChild(meta);
          details.appendChild(summary);

          const providerMsg = el('div', { className: 'status hidden' });
          const controls = el('div', { className: 'row' });
          const toggleBtn = el('button', { type: 'button', className: 'small' }, provider.enabled ? 'Disable provider' : 'Enable provider');
          if (!provider.enabled && provider.canEnable === false) {
            toggleBtn.disabled = true;
            toggleBtn.title = 'Verify connection with a real search result before enabling.';
          }
          toggleBtn.addEventListener('click', async () => {
            try {
              currentConfig = await manage('search_provider_set', {
                provider: provider.provider,
                enabled: !provider.enabled,
              });
              renderSources();
            } catch (err) {
              showStatus(providerMsg, err.message, 'error');
            }
          });
          controls.appendChild(toggleBtn);

          const verifyBtn = el('button', { type: 'button', className: 'small' }, 'Verify connection');
          verifyBtn.addEventListener('click', async () => {
            verifyBtn.disabled = true;
            try {
              const res = await manage('search_provider_verify', { provider: provider.provider });
              currentConfig = res.config;
              if (res.verified) {
                renderSources();
              } else {
                showStatus(providerMsg, res.error || 'Verification failed', 'error');
              }
            } catch (err) {
              showStatus(providerMsg, err.message, 'error');
            } finally {
              verifyBtn.disabled = false;
            }
          });
          controls.appendChild(verifyBtn);

          if (provider.keys.some((k) => k.storage === 'os_credential_store')) {
            const resetBtn = el('button', { type: 'button', className: 'small danger' }, 'Reset stored keys');
            resetBtn.addEventListener('click', async () => {
              if (resetBtn.dataset.armed !== '1') {
                resetBtn.dataset.armed = '1';
                resetBtn.textContent = 'Confirm remove all keys';
                return;
              }
              try {
                const res = await manage('search_provider_reset', {
                  provider: provider.provider,
                  confirm: true,
                });
                currentConfig = res.config;
                renderSources();
              } catch (err) {
                showStatus(searchStatus, err.message, 'error');
              }
            });
            controls.appendChild(resetBtn);
          }
          details.appendChild(controls);
          details.appendChild(providerMsg);

          const keysWrap = el('div', { className: 'result-list mt-10' });
          for (const key of provider.keys) {
            const row = el('div', { className: 'key-row' });
            const left = el('div');
            left.appendChild(el('strong', null, key.label + ' '));
            left.appendChild(el('code', null, key.maskedHint || '••••'));
            left.appendChild(el('span', { className: 'muted' }, ' · ' + key.storage + ' · ' + key.health));
            row.appendChild(left);

            if (key.storage === 'os_credential_store') {
              const actions = el('div', { className: 'row' });
              const keyToggle = el('button', { type: 'button', className: 'small' }, key.enabled ? 'Disable' : 'Enable');
              keyToggle.addEventListener('click', async () => {
                const res = await manage('search_key_toggle', {
                  provider: provider.provider,
                  id: key.id,
                  enabled: !key.enabled,
                });
                currentConfig = res.config;
                renderSources();
              });
              const keyRemove = el('button', { type: 'button', className: 'small danger' }, 'Remove');
              keyRemove.addEventListener('click', async () => {
                const res = await manage('search_key_remove', {
                  provider: provider.provider,
                  id: key.id,
                });
                currentConfig = res.config;
                renderSources();
              });
              actions.appendChild(keyToggle);
              actions.appendChild(keyRemove);
              row.appendChild(actions);
            }
            keysWrap.appendChild(row);
          }
          details.appendChild(keysWrap);

          const addForm = el('form', { className: 'row mt-10' });
          const labelInput = el('input', { type: 'text', placeholder: 'Key label (e.g. Primary)', required: 'true' });
          const secretInput = el('input', { type: 'password', autocomplete: 'new-password', placeholder: 'API key (stored in OS vault)', required: 'true' });
          const addBtn = el('button', { type: 'submit', className: 'small primary' }, 'Add key');
          addForm.appendChild(labelInput);
          addForm.appendChild(secretInput);
          addForm.appendChild(addBtn);
          addForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            const secret = secretInput.value.trim();
            const label = labelInput.value.trim() || 'Key';
            if (!secret) return;
            secretInput.value = '';
            try {
              const res = await manage('search_key_add', {
                provider: provider.provider,
                label,
                secret,
              });
              currentConfig = res.config;
              labelInput.value = '';
              renderSources();
            } catch (err) {
              showStatus(searchStatus, err.message, 'error');
            }
          });
          details.appendChild(addForm);
          apiProviders.appendChild(details);
        }
      }

      function renderResearchCandidates() {
        clearChildren(researchCandidates);
        const enabledSet = new Set((currentConfig && currentConfig.researchPluginIds) || []);
        const eligible = currentPlugins.filter((plugin) => plugin.installed && plugin.researchCapable !== false);
        if (!eligible.length) {
          researchCandidates.appendChild(el('p', { className: 'muted' }, 'No installed site plugins yet. Install compatible plugins in Options Marketplace.'));
          return;
        }
        for (const plugin of eligible) {
          const row = el('label', { className: 'checkbox-row' });
          const box = el('input', { type: 'checkbox' });
          box.checked = enabledSet.has(plugin.id);
          box.addEventListener('change', async () => {
            try {
              currentConfig = await manage('search_config_set', {
                togglePluginId: plugin.id,
                togglePluginEnabled: box.checked,
              });
              renderResearchCandidates();
            } catch (err) {
              box.checked = !box.checked;
              showStatus(searchStatus, err.message, 'error');
            }
          });
          const copy = el('span');
          copy.appendChild(el('strong', null, plugin.name || plugin.id));
          copy.appendChild(el('span', { className: 'muted' }, ' · ' + (plugin.sourceLabel || 'official') + ' · ' + (plugin.domains || []).slice(0, 2).join(', ')));
          row.appendChild(box);
          row.appendChild(copy);
          researchCandidates.appendChild(row);
        }
      }

      function readHashHandoffId() {
        const rawHash = String(window.location.hash || '').replace(/^#/, '');
        const prefix = 'xhs-handoff=';
        if (!rawHash.startsWith(prefix)) return undefined;
        const value = decodeURIComponent(rawHash.slice(prefix.length)).trim();
        return value || undefined;
      }

      function renderXiaohongshuHandoff() {
        clearChildren(xhsProfileSelect);
        xhsProfileSelect.appendChild(el('option', { value: '' }, 'Not configured'));
        for (const profile of currentProfiles) {
          if (!profile || !profile.exists) continue;
          const hint = profile.emailHint ? ' · ' + profile.emailHint : '';
          const label = profile.displayName + ' (' + profile.directory + ')' + hint;
          xhsProfileSelect.appendChild(el('option', { value: profile.directory }, label));
        }
        const selectedDir =
          currentSelectedXhsProfile && currentSelectedXhsProfile.profileDirectory
            ? currentSelectedXhsProfile.profileDirectory
            : '';
        xhsProfileSelect.value = selectedDir;

        clearChildren(xhsQrBox);
        if (!currentXhsHandoff) {
          xhsQrBox.classList.add('hidden');
          return;
        }
        xhsQrBox.classList.remove('hidden');
        const meta = el('div', { className: 'badges' });
        meta.appendChild(el('span', { className: 'badge accent' }, 'State: ' + currentXhsHandoff.state));
        meta.appendChild(
          el(
            'span',
            { className: 'badge' },
            'Profile: ' + currentXhsHandoff.profileName + ' (' + currentXhsHandoff.profileDirectory + ')',
          ),
        );
        if (currentXhsHandoff.expiresAt) {
          meta.appendChild(el('span', { className: 'badge warn' }, 'Expires: ' + currentXhsHandoff.expiresAt));
        }
        xhsQrBox.appendChild(meta);
        if (currentXhsHandoff.recoveryMessage) {
          xhsQrBox.appendChild(el('p', { className: 'muted' }, currentXhsHandoff.recoveryMessage));
        }
        if (currentXhsHandoff.qrImageDataUrl && currentXhsHandoff.qrImageDataUrl.startsWith('data:image/')) {
          xhsQrBox.appendChild(
            el('img', {
              className: 'qr-preview',
              src: currentXhsHandoff.qrImageDataUrl,
              alt: 'Xiaohongshu login QR crop',
            }),
          );
        }
        const actions = el('div', { className: 'row' });
        const dismissBtn = el('button', { type: 'button', className: 'small danger' }, 'Dismiss handoff');
        dismissBtn.addEventListener('click', async () => {
          try {
            await manage('xhs_qr_handoff_dismiss', { handoffId: currentXhsHandoff.handoffId });
            currentXhsHandoff = null;
            renderXiaohongshuHandoff();
            showStatus(xhsStatus, 'Transient QR handoff cleared from memory.', '');
          } catch (err) {
            showStatus(xhsStatus, err.message, 'error');
          }
        });
        actions.appendChild(dismissBtn);
        xhsQrBox.appendChild(actions);
      }

      async function loadState() {
        const hashHandoffId = readHashHandoffId();
        const [config, market, profileData, handoffData] = await Promise.all([
          manage('search_config_get'),
          manage('marketplace_list').catch(() => ({ plugins: [] })),
          manage('profiles_list').catch(() => ({ profiles: [], selectedProfiles: {} })),
          manage(
            'xhs_qr_handoff_get',
            hashHandoffId ? { handoffId: hashHandoffId } : {},
          ).catch(() => ({ handoff: null })),
        ]);
        currentConfig = config;
        currentPlugins = (market && Array.isArray(market.plugins)) ? market.plugins : [];
        currentProfiles =
          profileData && Array.isArray(profileData.profiles) ? profileData.profiles : [];
        currentSelectedXhsProfile =
          profileData && profileData.selectedProfiles ? profileData.selectedProfiles.xiaohongshu || null : null;
        currentXhsHandoff = handoffData && handoffData.handoff ? handoffData.handoff : null;
        renderSources();
        renderResearchCandidates();
        renderXiaohongshuHandoff();
      }

      async function unlock(token) {
        bridgeToken = token.trim();
        showStatus(authStatus, '', '');
        try {
          await manage('local_management_status');
          sessionStorage.setItem(SESSION_KEY, bridgeToken);
          tokenInput.value = '';
          setUnlocked(true);
          await loadState();
        } catch (err) {
          bridgeToken = '';
          sessionStorage.removeItem(SESSION_KEY);
          setUnlocked(false);
          showStatus(authStatus, err.message || 'Authentication failed.', 'error');
        }
      }

      authForm.addEventListener('submit', (event) => {
        event.preventDefault();
        if (tokenInput.value.trim()) void unlock(tokenInput.value);
      });

      lockBtn.addEventListener('click', () => {
        bridgeToken = '';
        sessionStorage.removeItem(SESSION_KEY);
        setUnlocked(false);
      });

      refreshConfigBtn.addEventListener('click', () => {
        void loadState().catch((err) => showStatus(searchStatus, err.message, 'error'));
      });

      refreshXhsBtn.addEventListener('click', () => {
        void loadState()
          .then(() => showStatus(xhsStatus, 'Profile list and login handoff refreshed.', ''))
          .catch((err) => showStatus(xhsStatus, err.message, 'error'));
      });

      saveXhsProfileBtn.addEventListener('click', async () => {
        const selected = xhsProfileSelect.value || null;
        try {
          const res = await manage('plugin_profile_set', {
            site: 'xiaohongshu',
            profileDirectory: selected,
          });
          currentSelectedXhsProfile = res && res.selection ? res.selection : null;
          if (res && res.state && Array.isArray(res.state.plugins)) {
            currentPlugins = res.state.plugins;
            renderResearchCandidates();
          }
          renderXiaohongshuHandoff();
          showStatus(
            xhsStatus,
            currentSelectedXhsProfile
              ? 'Saved Chrome Profile: ' +
                  currentSelectedXhsProfile.profileName +
                  ' (' +
                  currentSelectedXhsProfile.profileDirectory +
                  ').'
              : 'Cleared Xiaohongshu Chrome Profile selection.',
            '',
          );
        } catch (err) {
          showStatus(xhsStatus, err.message, 'error');
        }
      });

      clearXhsProfileBtn.addEventListener('click', async () => {
        try {
          const res = await manage('plugin_profile_set', {
            site: 'xiaohongshu',
            profileDirectory: null,
          });
          currentSelectedXhsProfile = null;
          if (res && res.state && Array.isArray(res.state.plugins)) {
            currentPlugins = res.state.plugins;
            renderResearchCandidates();
          }
          renderXiaohongshuHandoff();
          showStatus(xhsStatus, 'Cleared Xiaohongshu Chrome Profile selection.', '');
        } catch (err) {
          showStatus(xhsStatus, err.message, 'error');
        }
      });

      autoAddCheckbox.addEventListener('change', async () => {
        try {
          currentConfig = await manage('search_config_set', {
            autoAddResearchPlugins: autoAddCheckbox.checked,
          });
          renderSources();
        } catch (err) {
          autoAddCheckbox.checked = !autoAddCheckbox.checked;
          showStatus(searchStatus, err.message, 'error');
        }
      });

      cancelSearchBtn.addEventListener('click', () => {
        if (activeSearchController) {
          activeSearchController.abort();
          activeSearchController = null;
        }
      });

      searchForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const query = searchQuery.value.trim();
        if (!query) return;
        if (activeSearchController) activeSearchController.abort();
        activeSearchController = new AbortController();
        runSearchBtn.disabled = true;
        cancelSearchBtn.classList.remove('hidden');
        clearChildren(searchMeta);
        clearChildren(searchResults);
        showStatus(searchStatus, 'Running combined search...', '');

        const intent = searchIntent.value;
        const site = searchSite.value.trim() || undefined;
        const isUrlLike = new RegExp('^https?://', 'i').test(query);
        const useWebfetch = intent === 'url' || intent === 'site' || isUrlLike;
        try {
          const data = useWebfetch
            ? await apiPost('/v1/webfetch', {
                ...(isUrlLike ? { url: query } : { input: query }),
                intent,
                site,
                allowSearch: true,
              }, activeSearchController.signal)
            : await apiPost('/v1/search', { query, intent, site, limit: 8 }, activeSearchController.signal);

          showStatus(searchStatus, '', '');
          if (data.selectedPath) {
            searchMeta.appendChild(el('span', { className: 'badge accent' }, 'Path: ' + data.selectedPath));
          }
          if (typeof data.durationMs === 'number') {
            searchMeta.appendChild(el('span', { className: 'badge' }, data.durationMs + ' ms'));
          }
          if (data.partial) {
            searchMeta.appendChild(el('span', { className: 'badge warn' }, 'Partial results'));
          }
          if (data.cached) {
            searchMeta.appendChild(el('span', { className: 'badge ok' }, 'Cached'));
          }
          if (data.escalation && data.escalation.recommended) {
            showStatus(
              searchStatus,
              (data.escalation.reason || 'Browser escalation recommended.') +
                (data.escalation.suggestedCommand ? ' Suggested: ' + data.escalation.suggestedCommand : ''),
              'warn',
            );
          }

          const items = Array.isArray(data.results)
            ? data.results
            : (data.searchResult && Array.isArray(data.searchResult.results) ? data.searchResult.results : []);

          if (items.length) {
            for (const item of items) {
              const card = el('article', { className: 'result-item' });
              const safeHref = safeHttpHref(item.url);
              const link = safeHref
                ? el('a', { href: safeHref, target: '_blank', rel: 'noopener noreferrer' }, item.title || safeHref)
                : el('strong', null, item.title || item.url || '');
              card.appendChild(link);
              if (item.snippet) card.appendChild(el('p', { className: 'muted' }, item.snippet));
              const pills = el('div', { className: 'badges' });
              if (item.domain) pills.appendChild(el('span', { className: 'badge' }, item.domain));
              if (item.coverage) pills.appendChild(el('span', { className: 'badge' }, item.coverage));
              for (const src of (item.sources || [])) {
                pills.appendChild(el('span', { className: 'badge accent' }, src.label || src.id));
              }
              card.appendChild(pills);
              searchResults.appendChild(card);
            }
          } else if (data.content || data.title) {
            const card = el('article', { className: 'result-item' });
            card.appendChild(el('strong', null, data.title || data.url || query));
            card.appendChild(el('p', { className: 'muted' }, String(data.content || '').slice(0, 600)));
            searchResults.appendChild(card);
          } else if (!data.escalation) {
            showStatus(searchStatus, data.error || 'No results returned.', data.ok === false ? 'error' : '');
          }
        } catch (err) {
          if (err && err.name === 'AbortError') {
            showStatus(searchStatus, 'Search cancelled.', 'warn');
          } else {
            showStatus(searchStatus, (err && err.message) || 'Request failed.', 'error');
          }
        } finally {
          activeSearchController = null;
          runSearchBtn.disabled = false;
          cancelSearchBtn.classList.add('hidden');
        }
      });

      const saved = sessionStorage.getItem(SESSION_KEY);
      if (saved) {
        void unlock(saved);
      }
    })();
  </script>
</body>
</html>`;

  return {
    html,
    nonce,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      pragma: 'no-cache',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'content-security-policy': buildLocalManagementCsp(nonce),
    },
  };
}
