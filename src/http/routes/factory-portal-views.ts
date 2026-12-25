/** Factory fragments are inert: the owning shell supplies layout, routing and bootstrap.
 * All Factory nodes/classes are namespaced so they can coexist with Mission Control. */

/** Base theme/reset for the standalone /factory page only; shared shells supply their own. */
export const FACTORY_PORTAL_SHELL_CSS = `
:root {
  color-scheme: dark;
  --mono: ui-monospace, 'JetBrains Mono', SFMono-Regular, Menlo, Consolas, monospace;
  --sans: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  --bg: #0b0f15; --console: #0d1117; --chrome: #151b23; --surface: #141b25; --card: #171f2c;
  --border: #232c3b; --border-strong: #324056; --text: #e6edf3; --text-2: #c6d1df; --muted: #8b96a8;
  --accent: #1f5eff; --accent-soft: rgba(31, 94, 255, 0.18); --accent-line: rgba(88, 138, 255, 0.52);
  --blue: #8cb8ff; --green: #4ade80; --green-soft: rgba(34, 197, 94, 0.15); --green-line: rgba(34, 197, 94, 0.4);
  --red: #f87171; --red-soft: rgba(239, 68, 68, 0.14);
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; font: 14px/1.45 var(--sans); background: var(--bg); color: var(--text); min-height: 100vh; }
h1, h2, h3, p { margin: 0; }
a { color: var(--blue); text-decoration: none; }
a:hover { text-decoration: underline; }
button { font: inherit; color: inherit; cursor: pointer; }
a:focus-visible, button:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
`;

export const FACTORY_PORTAL_CSS = `.factory-chrome {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 14px;
  padding: 10px 16px; background: var(--chrome); border-bottom: 1px solid var(--border);
}
.factory-brand, .factory-identity { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.factory-dots { display: inline-flex; gap: 6px; align-items: center; }
.factory-dots i { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
.factory-dots i:nth-child(1) { background: #ef4444; }
.factory-dots i:nth-child(2) { background: #f59e0b; }
.factory-dots i:nth-child(3) { background: #22c55e; }
.factory-brand h1 { font-size: 15px; font-weight: 700; letter-spacing: -0.01em; }
.factory-badge {
  font: 600 10.5px var(--mono); letter-spacing: 0.06em; text-transform: uppercase; padding: 3px 9px;
  border-radius: 999px; background: var(--accent-soft); border: 1px solid var(--accent-line); color: var(--blue);
}
.factory-badge-operator { background: var(--green-soft); border-color: var(--green-line); color: var(--green); }
.factory-login { font: 600 11.5px var(--mono); color: var(--text-2); }
.factory-status { font: 500 11.5px var(--mono); color: var(--muted); }
.factory-status-error { color: var(--red); }
.factory-views { display: inline-flex; border: 1px solid var(--border-strong); border-radius: 8px; overflow: hidden; background: var(--console); }
.factory-tab { padding: 6px 12px; font: 500 11.5px var(--mono); color: var(--muted); border-right: 1px solid var(--border); }
.factory-tab:last-child { border-right: 0; }
.factory-tab[aria-selected='true'] { background: var(--accent-soft); color: var(--blue); }
.factory-tab:hover { text-decoration: none; color: var(--text); }
.factory-tab-external { border-left: 1px solid var(--border-strong); }
.factory-body { max-width: 880px; margin: 0 auto; padding: 28px 20px 48px; display: grid; gap: 18px; }
.factory-panel { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 20px 22px; display: grid; gap: 12px; }
.factory-panel h2 { font-size: 16px; }
.factory-panel h3 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
.factory-panel p { color: var(--text-2); }
.factory-btn {
  display: inline-block; border: 1px solid var(--border-strong); background: var(--surface); color: var(--text);
  border-radius: 7px; padding: 6px 12px; font: 500 11.5px var(--mono);
}
.factory-btn:hover { text-decoration: none; }
.factory-btn-accent { background: var(--accent); border-color: var(--accent); color: #ffffff; }
.factory-btn-danger { background: var(--red-soft); border-color: var(--red); color: var(--red); }
.factory-device { border: 1px dashed var(--border-strong); border-radius: 8px; padding: 10px 14px; }
.factory-device summary { cursor: pointer; color: var(--muted); font: 500 11.5px var(--mono); }
.factory-device > div { display: grid; gap: 8px; margin-top: 10px; }
.factory-mono { font: 500 12.5px var(--mono); }
code.factory-mono { background: var(--console); border: 1px solid var(--border); border-radius: 6px; padding: 3px 8px; letter-spacing: 0.12em; }
.factory-scopes { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.factory-scopes li { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 10px; background: var(--surface); border: 1px solid var(--border); border-radius: 7px; }
.factory-perm { font: 600 10.5px var(--mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--blue); }
.factory-actions { display: flex; gap: 10px; align-items: center; }

.factory-enroll-command { width: 100%; padding: 8px; color: var(--text); background: var(--console); border: 1px solid var(--border-strong); border-radius: 6px; }
.factory-body[hidden], .factory-body [hidden], .factory-identity [hidden] { display: none !important; }
.factory-body, .factory-identity, .factory-views { box-sizing: border-box; }
.factory-body h2, .factory-body h3, .factory-body p, .factory-identity p { margin: 0; }
.factory-body a:not(.factory-btn) { color: var(--blue); text-decoration: none; }
.factory-views a { text-decoration: none; }
.factory-body a:not(.factory-btn):hover { text-decoration: underline; }
.factory-body button { cursor: pointer; }
.factory-body :focus-visible, .factory-views :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
`;

export const FACTORY_PORTAL_IDENTITY_HTML = `<div class="factory-identity">
      <span id="factory-badge-role" class="factory-badge" hidden>—</span>
      <span id="factory-badge-login" class="factory-login" hidden></span>
      <p id="factory-status" class="factory-status" role="status">Connecting…</p>
</div>`;

export const FACTORY_PORTAL_NAVIGATION_HTML = `    <nav class="factory-views" aria-label="Factory views">
      <a id="factory-tab-factory" class="factory-tab" href="/factory" aria-selected="true">Factory</a>
      <a id="factory-tab-keys" class="factory-tab" href="/factory#keys">My Keys & Accounts</a>
      <a id="factory-tab-hosts" class="factory-tab" href="/factory#hosts">Specialist Hosts</a>
      <a class="factory-tab factory-tab-external" href="/mission-control">Mission Control</a>
    </nav>`;

export const FACTORY_PORTAL_VIEWS_HTML = `  <div id="factory-views" class="factory-body">
    <section id="factory-panel-signin" class="factory-panel">
      <h2>Sign in to the Software Factory</h2>
      <p>Sign in with your GitHub account. Access is limited to collaborators of the enabled factory scopes; access is re-verified periodically.</p>
      <p class="factory-actions"><a class="factory-btn factory-btn-accent" href="/v1/portal/auth/start">Sign in with GitHub</a></p>
      <details class="factory-device">
        <summary>Use a device code instead</summary>
        <div>
          <p><button id="factory-btn-device" type="button" class="factory-btn">Start device sign-in</button></p>
          <div id="factory-device-panel" hidden>
            <p>Enter this code at GitHub: <code id="factory-device-code" class="factory-mono"></code></p>
            <p><a id="factory-device-link" href="#" rel="noopener noreferrer" target="_blank">Open GitHub device page</a></p>
          </div>
        </div>
      </details>
    </section>
    <section id="factory-panel-session" class="factory-panel" hidden>
      <h2>Signed in</h2>
      <p id="factory-session-meta" class="factory-status"></p>
      <h3>Authorized scopes</h3>
      <ul id="factory-scopes" class="factory-scopes"></ul>
      <form id="factory-logout-form" class="factory-actions" method="post" action="/v1/portal/auth/logout">
        <button id="factory-btn-signout" type="submit" class="factory-btn factory-btn-danger">Sign Out</button>
      </form>
    </section>
    <section id="factory-panel-keys" class="factory-panel" hidden>
      <h2>My Keys &amp; Accounts</h2>
      <p>API keys and subscription accounts are managed here (Spec 055). A signed-in portal session is required.</p>
    </section>
    <section id="factory-panel-hosts" class="factory-panel" hidden>
      <h2>Specialist Hosts</h2>
      <p>Specialist hosts join the factory here (Spec 056).</p>
      <p><button id="factory-btn-copy-enroll" type="button" class="factory-btn">Copy postbox enroll</button></p>
      <label for="factory-enroll-command">Enrollment command</label>
      <input id="factory-enroll-command" class="factory-enroll-command factory-mono" type="text" value="postbox enroll" readonly="readonly" spellcheck="false">
      <p id="factory-enroll-status" class="factory-status" role="status" aria-live="polite"></p>
    </section>
  </div>`;

export interface FactoryPortalController {
  /** Unknown views hide the Factory panels, leaving other shell views in control. */
  selectView(view: string): void;
  /** Resource projection only: never establishes a portal session or operator authority. */
  updateSnapshot(snapshot: unknown): void;
  /** Refresh identity exclusively from the cookie-authenticated /v1/portal/me endpoint. */
  loadMe(): Promise<void>;
}

export interface FactoryPortalControllerOptions {
  /** Optional resource renderer, called with the selected resource view and latest snapshot. */
  renderResourceView?: (view: 'keys' | 'hosts', snapshot: unknown) => void;
}

/** Defines window.createFactoryPortalController(options), returning FactoryPortalController.
 * Mount fragments first, then create once and call loadMe/selectView from the owning shell.
 * Navigation and network bootstrap are deliberately owned by that shell. Session identity/CSRF
 * stay private to this controller; snapshots and resource callbacks do not confer authority.
 */
export const FACTORY_PORTAL_CONTROLLER_SCRIPT = `
window.createFactoryPortalController = function (options) {
  'use strict';
  options = options || {};
  var state = { session: null, device: null, timer: null, view: 'factory', snapshot: null };
  function el(id) { return document.getElementById(id); }
  function render() {
    var current = state.view;
    ['factory', 'keys', 'hosts'].forEach(function (view) {
      var tab = el('factory-tab-' + view);
      if (tab) tab.setAttribute('aria-selected', view === current ? 'true' : 'false');
    });
    var visible = current === 'keys' ? 'factory-panel-keys' : current === 'hosts' ? 'factory-panel-hosts'
      : current === 'factory' ? (state.session ? 'factory-panel-session' : 'factory-panel-signin') : null;
    el('factory-views').hidden = visible === null;
    ['factory-panel-signin', 'factory-panel-session', 'factory-panel-keys', 'factory-panel-hosts'].forEach(function (panel) {
      el(panel).hidden = panel !== visible;
    });
    if ((current === 'keys' || current === 'hosts') && options.renderResourceView) {
      options.renderResourceView(current, state.snapshot);
    }
  }
  function selectView(view) {
    state.view = view;
    render();
  }
  function updateSnapshot(snapshot) {
    state.snapshot = snapshot;
    render();
  }
  function clearSession() {
    state.session = null;
    ['factory-badge-login', 'factory-badge-role'].forEach(function (id) {
      el(id).textContent = '';
      el(id).hidden = true;
    });
    el('factory-badge-role').className = 'factory-badge';
    el('factory-scopes').textContent = '';
    el('factory-session-meta').textContent = '';
  }
  function note(message, isError) {
    var status = el('factory-status');
    status.textContent = message;
    status.className = isError ? 'factory-status factory-status-error' : 'factory-status';
  }
  function safeLink(url) {
    try {
      var parsed = new URL(url);
      return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].indexOf(parsed.hostname) >= 0) ? parsed.href : null;
    } catch (e) { return null; }
  }
  function renderSession(me) {
    state.session = me;
    el('factory-badge-login').textContent = me.githubLogin;
    el('factory-badge-role').textContent = me.role;
    el('factory-badge-role').className = 'factory-badge factory-badge-' + me.role;
    var list = el('factory-scopes');
    list.textContent = '';
    (me.scopes || []).forEach(function (scope) {
      var item = document.createElement('li');
      var repository = document.createElement('span');
      repository.className = 'factory-mono';
      repository.textContent = scope.owner + '/' + scope.repository;
      var permission = document.createElement('span');
      permission.className = 'factory-perm';
      permission.textContent = scope.permission;
      item.appendChild(repository);
      item.appendChild(permission);
      list.appendChild(item);
    });
    el('factory-session-meta').textContent = 'Verified ' + new Date(me.verifiedAt).toUTCString() + ' · expires ' + new Date(me.expiresAt).toUTCString();
    el('factory-badge-login').hidden = false;
    el('factory-badge-role').hidden = false;
  }
  async function loadMe() {
    try {
      var res = await fetch('/v1/portal/me', { cache: 'no-store', credentials: 'same-origin' });
      if (res.status === 422) { clearSession(); note('Factory Portal is not configured on this coordinator.', true); render(); return; }
      if (res.status === 401 || res.status === 403) { clearSession(); note('Not signed in.', false); render(); return; }
      if (!res.ok) { note('Cannot read the session (HTTP ' + res.status + ').', true); render(); return; }
      renderSession(await res.json());
      note('Signed in as ' + el('factory-badge-login').textContent + '.', false);
      render();
    } catch (e) {
      note('Cannot reach the coordinator.', true);
    }
  }
  async function signOut(event) {
    event.preventDefault();
    if (!state.session || !state.session.csrfToken) return;
    try {
      var res = await fetch('/v1/portal/auth/logout', {
        method: 'POST',
        headers: { 'x-csrf-token': state.session.csrfToken },
        credentials: 'same-origin'
      });
      if (res.ok) { clearSession(); render(); location.reload(); return; }
      note('Sign out failed (HTTP ' + res.status + ').', true);
    } catch (e) {
      note('Cannot reach the coordinator.', true);
    }
  }
  async function deviceStart() {
    try {
      var res = await fetch('/v1/portal/auth/device', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'start' }),
        credentials: 'same-origin'
      });
      if (res.status === 403) { note('This request was refused (origin or access check).', true); return; }
      if (!res.ok) { note('Device sign-in is unavailable (HTTP ' + res.status + ').', true); return; }
      var flow = await res.json();
      state.device = { deviceCode: flow.deviceCode, interval: flow.interval };
      el('factory-device-code').textContent = flow.userCode;
      var link = el('factory-device-link');
      var target = safeLink(flow.verificationUriComplete || flow.verificationUri);
      link.textContent = flow.verificationUri;
      link.href = target || '#';
      el('factory-device-panel').hidden = false;
      note('Waiting for authorization…', false);
      devicePoll();
    } catch (e) {
      note('Cannot reach the coordinator.', true);
    }
  }
  async function devicePoll() {
    if (!state.device) return;
    try {
      var res = await fetch('/v1/portal/auth/device', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'poll', deviceCode: state.device.deviceCode }),
        credentials: 'same-origin'
      });
      if (res.status === 403) { state.device = null; note('This GitHub account has no standing on an enabled factory scope.', true); return; }
      if (!res.ok) { state.device = null; note('Device sign-in failed (HTTP ' + res.status + ').', true); return; }
      var poll = await res.json();
      if (poll.status === 'authorized') { location.reload(); return; }
      note(poll.status === 'slow_down' ? 'Waiting (GitHub asked to slow down)…' : 'Waiting for authorization…', false);
      state.timer = setTimeout(devicePoll, Math.max(1, poll.interval || state.device.interval) * 1000);
    } catch (e) {
      note('Cannot reach the coordinator.', true);
    }
  }
  async function copyEnroll() {
    var command = el('factory-enroll-command');
    var status = el('factory-enroll-status');
    try {
      await navigator.clipboard.writeText(command.value);
      status.textContent = 'Copied postbox enroll.';
    } catch (e) {
      command.focus();
      command.select();
      status.textContent = 'Clipboard unavailable. Select and copy the command above.';
    }
  }
  el('factory-logout-form').addEventListener('submit', signOut);
  el('factory-btn-device').addEventListener('click', deviceStart);
  el('factory-btn-copy-enroll').addEventListener('click', copyEnroll);
  render();
  return { selectView: selectView, updateSnapshot: updateSnapshot, loadMe: loadMe };
};
`;
