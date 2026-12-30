/** Factory fragments are inert: the owning shell supplies layout, routing and bootstrap.
 * All Factory nodes/classes are namespaced so they can coexist with Mission Control. */

import type { PortalViewFragment } from './portal-shell';
import {
  FACTORY_ADMINISTRATION_CSS,
  FACTORY_ADMINISTRATION_HTML,
  FACTORY_ADMINISTRATION_SCRIPT,
} from './factory-portal-administration';

export const FACTORY_PORTAL_CSS = `.factory-identity { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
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
.factory-resources { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
.factory-resources li { display: grid; gap: 4px; padding: 12px; background: var(--surface); border: 1px solid var(--border); border-radius: 7px; overflow-wrap: anywhere; }

.factory-enroll-command { width: 100%; padding: 8px; color: var(--text); background: var(--console); border: 1px solid var(--border-strong); border-radius: 6px; }
.factory-body[hidden], .factory-body [hidden], .factory-identity [hidden] { display: none !important; }
.factory-body, .factory-identity, .factory-views { box-sizing: border-box; }
.factory-body h2, .factory-body h3, .factory-body p, .factory-identity p { margin: 0; }
.factory-body a:not(.factory-btn) { color: var(--blue); text-decoration: none; }
.factory-views a { text-decoration: none; }
.factory-body a:not(.factory-btn):hover { text-decoration: underline; }
.factory-body button { cursor: pointer; }
.factory-body :focus-visible, .factory-views :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
${FACTORY_ADMINISTRATION_CSS}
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

const FACTORY_SESSION_HTML = `    <section id="factory-panel-signin" class="factory-panel">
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
`;

const FACTORY_KEYS_HTML = `    <section id="factory-panel-keys" class="factory-panel" hidden>
      <h2>My Keys &amp; Accounts</h2>
      <p>View API key and subscription account metadata for your portal session.</p>
      <h3>API keys</h3>
      <p id="factory-keys-status" class="factory-status" role="status">Sign in to view API keys.</p>
      <ul id="factory-keys-list" class="factory-resources"></ul>
      <h3>Subscription accounts</h3>
      <p id="factory-accounts-status" class="factory-status" role="status">Sign in to view subscription accounts.</p>
      <ul id="factory-accounts-list" class="factory-resources"></ul>
    </section>
`;

const FACTORY_HOSTS_HTML = `    <section id="factory-panel-hosts" class="factory-panel" hidden>
      <h2>Specialist Hosts</h2>
      <p id="factory-hosts-status" class="factory-status" role="status">Sign in to view specialist hosts.</p>
      <ul id="factory-hosts-list" class="factory-resources"></ul>
      <h3>Enroll a host</h3>
      <p>Run postbox enroll on the host you want to contribute, then follow the sign-in and setup instructions in your terminal.</p>
      <p><button id="factory-btn-copy-enroll" type="button" class="factory-btn">Copy postbox enroll</button></p>
      <label for="factory-enroll-command">Enrollment command</label>
      <input id="factory-enroll-command" class="factory-enroll-command factory-mono" type="text" value="postbox enroll" readonly="readonly" spellcheck="false">
      <p id="factory-enroll-status" class="factory-status" role="status" aria-live="polite"></p>
    </section>
`;

export const FACTORY_PORTAL_VIEWS_HTML = `  <div id="factory-views" class="factory-body">
${FACTORY_SESSION_HTML}${FACTORY_ADMINISTRATION_HTML}${FACTORY_KEYS_HTML}${FACTORY_HOSTS_HTML}  </div>`;

export interface FactoryPortalController {
  /** Unknown views hide the Factory panels, leaving other shell views in control. */
  selectView(view: string): void;
  /** Resource projection only: never establishes a portal session or operator authority. */
  updateSnapshot(snapshot: unknown): void;
  /** Refresh identity exclusively from the cookie-authenticated /v1/portal/me endpoint. */
  loadMe(options?: { background?: boolean }): Promise<void>;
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
  // Identity checks coalesce; resource reads survive checks that retain authorization.
  var identityVersion = 0;
  var inFlightIdentity = null;
  var inFlightIdentityOptions = null;
  var sessionVersion = 0;
  var authenticating = false;
  var signingOut = false;
  var resources = {};
  function el(id) { return document.getElementById(id); }
  function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function text(value) { return typeof value === 'string' && value ? value : '—'; }
  function number(value) { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? String(value) : '—'; }
  function words(value) { return Array.isArray(value) ? value.filter(function (entry) { return typeof entry === 'string'; }).join(', ') || '—' : '—'; }
${FACTORY_ADMINISTRATION_SCRIPT}
  // Only these metadata fields cross into resource state/DOM. Never stringify API objects.
  function keyMetadata(key) {
    return [text(key.label), 'Provider: ' + text(key.provider), 'Owner: ' + text(key.ownerGithubLogin),
      'Fingerprint: ' + text(key.fingerprint), 'Status: ' + text(key.status),
      'Spent today (USD): ' + number(key.spentTodayUsd),
      'Daily budget (USD): ' + (key.dailyBudgetUsd === null ? 'Uncapped' : number(key.dailyBudgetUsd)),
      'RPM cap: ' + (key.rpmCap === null ? 'Uncapped' : number(key.rpmCap)),
      'Cooldown until: ' + text(key.cooldownUntil)];
  }
  function accountMetadata(account) {
    return [text(account.profileId), 'Harness: ' + text(account.harness),
      'Owner: ' + text(account.ownerGithubLogin), 'Host: ' + text(account.hostId),
      'Status: ' + (account.enabled === true ? 'Enabled' : account.enabled === false ? 'Disabled' : '—'),
      'Quota: ' + text(account.quotaState), 'Resets at: ' + text(account.resetsAt)];
  }
  function hostMetadata(host) {
    return [text(host.hostLabel), 'Roles: ' + words(host.roles), 'Providers: ' + words(host.providers),
      'Capacity: ' + number(host.busySlots) + ' / ' + number(host.maxSlots) + ' slots busy',
      'Status: ' + text(host.state)];
  }
  function renderList(name, message, rows) {
    el('factory-' + name + '-status').textContent = message;
    var list = el('factory-' + name + '-list');
    list.textContent = '';
    (rows || []).forEach(function (fields) {
      var item = document.createElement('li');
      fields.forEach(function (value, index) {
        var field = document.createElement(index === 0 ? 'strong' : 'span');
        field.textContent = value;
        item.appendChild(field);
      });
      list.appendChild(item);
    });
  }
  function renderResources() {
    ['keys', 'accounts'].forEach(function (name) {
      var label = name === 'keys' ? 'API keys' : 'subscription accounts';
      var resource = resources[name];
      renderList(name, !state.session ? 'Sign in to view ' + label + '.'
        : resource ? resource.message : 'Open My Keys & Accounts to load ' + label + '.',
        state.session && resource ? resource.rows : []);
    });
    if (!state.session) { renderList('hosts', 'Sign in to view specialist hosts.'); return; }
    var pool = state.snapshot && state.snapshot.contributorPool;
    if (!Array.isArray(pool) || !pool.every(record)) {
      renderList('hosts', 'Specialist hosts are unavailable. Waiting for a contributor pool snapshot.');
      return;
    }
    renderList('hosts', pool.length ? 'Hosts in the current contributor pool.' : 'No specialist hosts in the current contributor pool.', pool.map(hostMetadata));
  }
  async function loadResource(name, path, label, project) {
    var version = sessionVersion;
    var resource = { message: 'Loading ' + label + '…', rows: [] };
    resources[name] = resource;
    function current() { return version === sessionVersion && state.session && !authenticating; }
    try {
      var res = await fetch(path, { cache: 'no-store', credentials: 'same-origin' });
      if (!current()) return;
      if (res.status === 401 || res.status === 403) {
        clearSession(); note('Session expired or access was revoked. Sign in again.', false); render(); return;
      }
      if (!res.ok) {
        resource.message = [404, 405, 422, 501].indexOf(res.status) >= 0
          ? label + ' are unavailable on this coordinator (HTTP ' + res.status + ').'
          : 'Cannot load ' + label + ' (HTTP ' + res.status + ').';
      } else {
        var body;
        try { body = await res.json(); } catch (e) { body = null; }
        if (!current()) return;
        if (!record(body) || !Array.isArray(body[name]) || !body[name].every(record)) {
          resource.message = label + ' are unavailable: unsupported response.';
        } else {
          resource.rows = body[name].map(project);
          resource.message = resource.rows.length ? '' : 'No ' + label + ' available for this session.';
        }
      }
    } catch (e) {
      if (!current()) return;
      resource.message = 'Cannot reach the ' + label + ' service.';
    }
    if (current()) renderResources();
  }
  function render() {
    renderAdministration();
    if (state.view === 'keys' && state.session && !authenticating) {
      if (!resources.keys) loadResource('keys', '/v1/portal/keys', 'API keys', keyMetadata);
      if (!resources.accounts) loadResource('accounts', '/v1/portal/oauth-accounts', 'subscription accounts', accountMetadata);
    }
    renderResources();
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
    identityVersion++;
    inFlightIdentity = null;
    sessionVersion++;
    authenticating = false;
    signingOut = false;
    resources = {};
    state.session = null;
    state.snapshot = null;
    clearAdministration();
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
  function authorization(me) {
    // Compare only identity and permissions. Refresh timestamps and ordering confer no access.
    var scopes = (me.scopes || []).map(function (scope) {
      return JSON.stringify([scope.scopeId, scope.owner, scope.repository, scope.permission]);
    }).sort();
    return JSON.stringify([me.githubUserId, me.githubLogin, me.role,
      (me.authorizedScopeIds || []).slice().sort(), scopes]);
  }
  function retainsAdministration(me) {
    var previous = state.session;
    if (!previous || previous.role !== 'operator' || me.role !== 'operator' ||
        previous.githubUserId !== me.githubUserId || previous.githubLogin !== me.githubLogin) return false;
    // Onboarding expands standing. Keep the editor (and in-flight invite) only if every
    // previous grant survives with the same repository identity and at least its permission.
    var permissions = ['read', 'triage', 'push', 'maintain', 'admin'];
    return (previous.authorizedScopeIds || []).every(function (id) {
      return (me.authorizedScopeIds || []).indexOf(id) >= 0;
    }) && (previous.scopes || []).every(function (scope) {
      return (me.scopes || []).some(function (next) {
        var permission = permissions.indexOf(scope.permission);
        return scope.scopeId === next.scopeId && scope.owner === next.owner && scope.repository === next.repository &&
          (scope.permission === next.permission || (permission >= 0 && permissions.indexOf(next.permission) >= permission));
      });
    });
  }
  function loadMe(loadOptions) {
    if (signingOut) return Promise.resolve();
    // A denial requires a read started after that denial. Starting a fresh read advances
    // identityVersion so an older fetch or JSON response cannot restore stale authority.
    // Ordinary shell refreshes still coalesce with the latest read.
    var preserveOnUnavailable = Boolean(loadOptions && loadOptions.preserveOnUnavailable);
    if (inFlightIdentity && !(loadOptions && loadOptions.fresh)) {
      if (preserveOnUnavailable) inFlightIdentityOptions.preserveOnUnavailable = true;
      return inFlightIdentity;
    }
    var identityOptions = { preserveOnUnavailable: preserveOnUnavailable };
    inFlightIdentityOptions = identityOptions;
    var background = Boolean(loadOptions && loadOptions.background);
    var version = ++identityVersion;
    var hadSession = Boolean(state.session);
    authenticating = !hadSession;
    render();
    function unavailable(message) {
      if (!identityOptions.preserveOnUnavailable || !state.session) clearSession();
      note(message, true); render();
    }
    var request = (async function () {
      try {
        var res = await fetch('/v1/portal/me', { cache: 'no-store', credentials: 'same-origin' });
        if (version !== identityVersion) return;
        if (res.status === 422) { unavailable('Factory Portal is not configured on this coordinator.'); return; }
        if (res.status === 401 || res.status === 403) {
          if (hadSession) { clearSession(); note('Not signed in.', false); }
          else {
            authenticating = false;
            if (!background) { clearSession(); note('Not signed in.', false); }
          }
          render(); return;
        }
        if (!res.ok) { unavailable('Cannot read the session (HTTP ' + res.status + ').'); return; }
        var me = await res.json();
        if (version !== identityVersion) return;
        if (!record(me) || typeof me.githubLogin !== 'string' || ['contributor', 'operator'].indexOf(me.role) < 0) {
          unavailable('Cannot read the session: unsupported response.'); return;
        }
        var changed = !state.session || authorization(state.session) !== authorization(me);
        if (changed) {
          sessionVersion++;
          resources = {};
          if (!retainsAdministration(me)) clearAdministration();
          if (state.session) state.snapshot = null;
        }
        authenticating = false;
        renderSession(me);
        if (changed || !background) note('Signed in as ' + el('factory-badge-login').textContent + '.', false);
        render();
      } catch (e) {
        if (version !== identityVersion) return;
        unavailable('Cannot reach the coordinator.');
      }
    })().finally(function () {
      if (inFlightIdentity === request) inFlightIdentity = null;
    });
    inFlightIdentity = request;
    return request;
  }
  async function signOut(event) {
    event.preventDefault();
    if (!state.session || !state.session.csrfToken || signingOut) return;
    var version = sessionVersion;
    signingOut = true;
    identityVersion++;
    inFlightIdentity = null;
    clearAdministration();
    try {
      var res = await fetch('/v1/portal/auth/logout', {
        method: 'POST',
        headers: { 'x-csrf-token': state.session.csrfToken },
        credentials: 'same-origin'
      });
      if (version !== sessionVersion) return;
      if (res.ok) { clearSession(); render(); location.reload(); return; }
      if (res.status === 401) { clearSession(); note('Not signed in.', false); render(); return; }
      note('Sign out failed (HTTP ' + res.status + ').', true);
    } catch (e) {
      if (version === sessionVersion) note('Cannot reach the coordinator.', true);
    } finally {
      if (version === sessionVersion) { signingOut = false; renderAdministration(); }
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
      if (poll.status === 'authorized') {
        state.device = null;
        clearTimeout(state.timer);
        state.timer = null;
        el('factory-device-panel').hidden = true;
        // A pre-approval identity check may still be returning the signed-out session.
        identityVersion++;
        inFlightIdentity = null;
        await loadMe();
        return;
      }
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
  initializeAdministration();
  render();
  return { selectView: selectView, updateSnapshot: updateSnapshot, loadMe: loadMe };
};
`;

/** Each view is mounted once; the shared shell owns navigation and the one snapshot loop. */
export function factoryPortalViewFragments(): PortalViewFragment[] {
  return [
    {
      id: 'factory',
      html: `${FACTORY_PORTAL_NAVIGATION_HTML}<div id="factory-views" class="factory-body">${FACTORY_SESSION_HTML}${FACTORY_ADMINISTRATION_HTML}</div>`,
      css: FACTORY_PORTAL_CSS,
      script: `
if (typeof window !== 'undefined') {
${FACTORY_PORTAL_CONTROLLER_SCRIPT}
  if (document.documentElement?.getAttribute('data-portal-enabled') === 'true') {
    const factory = window.createFactoryPortalController();
    window.postboxFactoryPortal = factory;
    void factory.loadMe();
    window.postboxPortalShell.onNavigate(view => {
      factory.selectView(view);
      void window.postboxFactoryPortal?.loadMe({ background: true });
    });
  }
}
`,
    },
    { id: 'keys', html: `<div class="factory-body">${FACTORY_KEYS_HTML}</div>` },
    { id: 'hosts', html: `<div class="factory-body">${FACTORY_HOSTS_HTML}</div>` },
  ];
}
