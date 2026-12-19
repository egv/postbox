import { createHash } from 'node:crypto';
import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PostboxError } from '../../domain/errors';
import {
  PORTAL_CSRF_HEADER,
  PORTAL_OAUTH_STATE_COOKIE,
  PORTAL_SESSION_COOKIE,
  portalClearOAuthStateCookie,
  portalClearSessionCookie,
  requirePortalMutationSession,
  requirePortalSession,
  validatePortalOriginAndCsrf,
  type PortalAuthenticatedSession,
  type PortalAuthService,
  type PortalDeviceFlowPoll,
} from '../../services/portal-auth';

export {
  requirePortalMutationSession,
  requirePortalSession,
  PORTAL_CSRF_HEADER,
  PORTAL_OAUTH_STATE_COOKIE,
  PORTAL_SESSION_COOKIE,
};

/** Landing view of the Web Portal; OAuth callbacks redirect here (relative, so same-origin). */
export const FACTORY_PORTAL_PATH = '/factory';
export const PORTAL_AUTH_START_PATH = '/v1/portal/auth/start';
export const PORTAL_AUTH_CALLBACK_PATH = '/v1/portal/auth/callback';
export const PORTAL_AUTH_DEVICE_PATH = '/v1/portal/auth/device';
export const PORTAL_AUTH_LOGOUT_PATH = '/v1/portal/auth/logout';
export const PORTAL_ME_PATH = '/v1/portal/me';

/** Mutating portal bodies are tiny JSON documents; keep the parse ceiling equally small. */
const PORTAL_BODY_LIMIT = 4 * 1024;

export interface FactoryPortalRouteOptions {
  /** Absent when the private configuration has no `portal` block: auth routes then answer
   * `UNSUPPORTED_CAPABILITY` while `/factory` still serves its static shell. */
  portalAuth?: PortalAuthService;
  /** Public coordinator origin; overrides the service's origin for browser `Origin` checks. */
  coordinatorUrl?: string;
}

const forbidden = (message: string) => new PostboxError('FORBIDDEN', message);
const badRequest = (message: string) => new PostboxError('BAD_REQUEST', message);
const unauthenticated = (message: string) => new PostboxError('UNAUTHENTICATED', message);
const unconfigured = () =>
  new PostboxError('UNSUPPORTED_CAPABILITY', 'factory portal is not configured');

function readCookies(request: FastifyRequest): Record<string, string> {
  const header = request.headers.cookie;
  const cookies: Record<string, string> = {};
  if (typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const raw = part.slice(separator + 1).trim();
    try {
      cookies[name] = decodeURIComponent(raw);
    } catch {
      // A malformed pair is ignored; the signed cookie is a strict token anyway.
    }
  }
  return cookies;
}
const headerValue = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/** Every `/v1/portal/*` and `/factory` response, including errors thrown from handlers. */
function privateHeaders(_request: FastifyRequest, reply: FastifyReply, done: () => void): void {
  void reply
    .header('Cache-Control', 'no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .header('Referrer-Policy', 'no-referrer');
  done();
}

const cookieTokenOf = (request: FastifyRequest, name: string): string | undefined => {
  const token = readCookies(request)[name];
  return typeof token === 'string' && token ? token : undefined;
};

/**
 * Pure (store-free) mutation gate shared by logout and the Spec 055 guard: `Origin` first (403),
 * then the signed cookie (401), then the per-session CSRF token (403). Nothing here touches the
 * store or credential services, so a forged mutation is rejected before any of them run.
 */
function mutationGate(
  portalAuth: PortalAuthService,
  expectedOrigin: string,
  request: FastifyRequest,
): void {
  const cookie = portalAuth.verifySessionCookie(cookieTokenOf(request, PORTAL_SESSION_COOKIE));
  validatePortalOriginAndCsrf({
    origin: headerValue(request.headers.origin),
    csrfToken: headerValue(request.headers[PORTAL_CSRF_HEADER]),
    expectedOrigin,
    expectedCsrfToken: portalAuth.csrfTokenFor(cookie),
  });
}

/** Spec 055 guard factory: cookie-session auth for the portal's own follow-on routes. */
export interface PortalSessionGuard {
  /** A valid, unexpired, unrevoked session (401 otherwise; 403 when standing was revoked). */
  requireSession(request: FastifyRequest): Promise<PortalAuthenticatedSession>;
  /** `Origin` + CSRF fail closed (403) before the store is touched, then the session is checked. */
  requireMutation(request: FastifyRequest): Promise<PortalAuthenticatedSession>;
}
export function createPortalSessionGuard(portalAuth: PortalAuthService): PortalSessionGuard {
  return {
    requireSession: (request) =>
      requirePortalSession(portalAuth, cookieTokenOf(request, PORTAL_SESSION_COOKIE)),
    requireMutation: (request) =>
      requirePortalMutationSession(portalAuth, {
        origin: headerValue(request.headers.origin),
        csrfToken: headerValue(request.headers[PORTAL_CSRF_HEADER]),
        cookieToken: cookieTokenOf(request, PORTAL_SESSION_COOKIE),
      }),
  };
}

const StartQuery = Type.Object(
  { format: Type.Optional(Type.Literal('json')) },
  { additionalProperties: false },
);
const CallbackQuery = Type.Object({
  code: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
  state: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  error: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  format: Type.Optional(Type.Literal('json')),
});
/** One object rather than a union: Fastify's Ajv runs with `removeAdditional`, which would strip
 * `deviceCode` while trying the `start` branch. The handler enforces the pairing explicitly. */
const DeviceBody = Type.Object(
  {
    action: Type.Union([Type.Literal('start'), Type.Literal('poll')]),
    deviceCode: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  },
  { additionalProperties: false },
);

/** `coordinatorUrl` is operator configuration; only its origin matters and it must parse. */
const originOf = (url: string): string => new URL(url).origin;

/** Mounts `/v1/portal/*` and `/factory` on the coordinator (shared listener profile only). */
export function registerFactoryPortalRoutes(
  app: FastifyInstance,
  options: FactoryPortalRouteOptions = {},
): void {
  const portalAuth = options.portalAuth;
  const requireConfigured = () => {
    if (!portalAuth) throw unconfigured();
    return portalAuth;
  };
  const expectedOrigin = options.coordinatorUrl
    ? originOf(options.coordinatorUrl)
    : portalAuth?.coordinatorOrigin;
  const onRequest = (request: FastifyRequest, reply: FastifyReply, done: () => void) => {
    privateHeaders(request, reply, done);
  };

  /** `Origin` is checked before the body is parsed, so a cross-site caller never reaches JSON parsing. */
  const originChecked = (
    request: FastifyRequest,
    reply: FastifyReply,
    done: (error?: Error) => void,
  ) => {
    privateHeaders(request, reply, () => undefined);
    try {
      if (!portalAuth || !expectedOrigin) throw unconfigured();
      validatePortalOriginAndCsrf({
        origin: headerValue(request.headers.origin),
        csrfToken: undefined,
        expectedOrigin,
        expectedCsrfToken: undefined,
      });
      done();
    } catch (error) {
      done(error as Error);
    }
  };

  app.get<{ Querystring: Static<typeof StartQuery> }>(
    PORTAL_AUTH_START_PATH,
    { onRequest, schema: { querystring: StartQuery } },
    (request, reply) => {
      const start = requireConfigured().startOAuth();
      void reply.header('Set-Cookie', start.cookie);
      if (request.query.format === 'json')
        return reply.status(200).send({ authorizeUrl: start.authorizeUrl, state: start.state });
      return reply.redirect(start.authorizeUrl, 302);
    },
  );

  app.get<{ Querystring: Static<typeof CallbackQuery> }>(
    PORTAL_AUTH_CALLBACK_PATH,
    { onRequest, schema: { querystring: CallbackQuery } },
    async (request, reply) => {
      const { code, state, error } = request.query;
      // GitHub reports a denied consent screen as `error=access_denied` with no code.
      if (error !== undefined)
        throw error === 'access_denied'
          ? forbidden('GitHub authorization denied')
          : badRequest('GitHub authorization failed');
      if (code === undefined || state === undefined)
        throw badRequest('portal login callback is incomplete');
      const login = await requireConfigured().completeOAuthCallback({
        code,
        state,
        cookieToken: cookieTokenOf(request, PORTAL_OAUTH_STATE_COOKIE),
      });
      const accept = headerValue(request.headers.accept) ?? '';
      const wantsJson = request.query.format === 'json' || accept.includes('application/json');
      const { cookie, ...identity } = login;
      void reply.header('Set-Cookie', [cookie, portalClearOAuthStateCookie()]);
      if (wantsJson) return reply.status(200).send(identity);
      return reply.redirect(FACTORY_PORTAL_PATH, 302);
    },
  );

  app.post<{ Body: Static<typeof DeviceBody> }>(
    PORTAL_AUTH_DEVICE_PATH,
    {
      onRequest: originChecked,
      bodyLimit: PORTAL_BODY_LIMIT,
      schema: { body: DeviceBody },
    },
    async (request, reply) => {
      const auth = requireConfigured();
      if (request.body.action === 'start') {
        const flow = await auth.startDeviceFlow();
        return reply.status(200).send({
          status: 'pending',
          deviceCode: flow.deviceCode,
          userCode: flow.userCode,
          verificationUri: flow.verificationUri,
          ...(flow.verificationUriComplete
            ? { verificationUriComplete: flow.verificationUriComplete }
            : {}),
          expiresIn: flow.expiresIn,
          interval: flow.interval,
          expiresAt: flow.expiresAt,
        });
      }
      if (request.body.deviceCode === undefined)
        throw badRequest('deviceCode is required to poll a device sign-in');
      const poll: PortalDeviceFlowPoll = await auth.pollDeviceFlow(request.body.deviceCode);
      if (poll.status === 'authorized') {
        const { cookie, ...identity } = poll;
        void reply.header('Set-Cookie', cookie);
        return reply.status(200).send(identity);
      }
      return reply.status(200).send({ status: poll.status, interval: poll.interval });
    },
  );

  // Bodyless on purpose: the shell's Sign Out posts with no body, so no body schema is declared
  // (a JSON-object schema would fail validation with 400 before the gate could answer 403). The
  // `Origin` gate runs in `onRequest` before any parsing; CSRF is checked before the store is touched.
  app.post(
    PORTAL_AUTH_LOGOUT_PATH,
    { onRequest: originChecked, bodyLimit: PORTAL_BODY_LIMIT },
    (request, reply) => {
      const auth = requireConfigured();
      const token = cookieTokenOf(request, PORTAL_SESSION_COOKIE);
      if (token === undefined) throw unauthenticated('portal session required');
      mutationGate(auth, expectedOrigin!, request);
      auth.logout(token);
      void reply.header('Set-Cookie', portalClearSessionCookie());
      return reply.status(200).send({ ok: true });
    },
  );

  app.get(PORTAL_ME_PATH, { onRequest }, async (request, reply) =>
    reply
      .status(200)
      .send(await requireConfigured().me(cookieTokenOf(request, PORTAL_SESSION_COOKIE))),
  );

  app.get(FACTORY_PORTAL_PATH, { onRequest }, (_request, reply) =>
    reply
      .header('Content-Security-Policy', FACTORY_PORTAL_CSP)
      .header('Referrer-Policy', 'no-referrer')
      .type('text/html; charset=utf-8')
      .send(FACTORY_PORTAL_HTML),
  );
}

// ===== Web Portal shell (FR-005): static HTML, hashed inline style/script, no inline handlers =====

const FACTORY_PORTAL_CSS = `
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
.chrome {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 14px;
  padding: 10px 16px; background: var(--chrome); border-bottom: 1px solid var(--border);
}
.brand { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dots { display: inline-flex; gap: 6px; align-items: center; }
.dots i { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
.dots i:nth-child(1) { background: #ef4444; }
.dots i:nth-child(2) { background: #f59e0b; }
.dots i:nth-child(3) { background: #22c55e; }
.brand h1 { font-size: 15px; font-weight: 700; letter-spacing: -0.01em; }
.badge {
  font: 600 10.5px var(--mono); letter-spacing: 0.06em; text-transform: uppercase; padding: 3px 9px;
  border-radius: 999px; background: var(--accent-soft); border: 1px solid var(--accent-line); color: var(--blue);
}
.badge-operator { background: var(--green-soft); border-color: var(--green-line); color: var(--green); }
.login { font: 600 11.5px var(--mono); color: var(--text-2); }
.status { font: 500 11.5px var(--mono); color: var(--muted); }
.status-error { color: var(--red); }
.views { display: inline-flex; border: 1px solid var(--border-strong); border-radius: 8px; overflow: hidden; background: var(--console); }
.tab { padding: 6px 12px; font: 500 11.5px var(--mono); color: var(--muted); border-right: 1px solid var(--border); }
.tab:last-child { border-right: 0; }
.tab[aria-selected='true'] { background: var(--accent-soft); color: var(--blue); }
.tab:hover { text-decoration: none; color: var(--text); }
.tab-external { border-left: 1px solid var(--border-strong); }
.body { max-width: 880px; margin: 0 auto; padding: 28px 20px 48px; display: grid; gap: 18px; }
.panel { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 20px 22px; display: grid; gap: 12px; }
.panel h2 { font-size: 16px; }
.panel h3 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
.panel p { color: var(--text-2); }
.btn {
  display: inline-block; border: 1px solid var(--border-strong); background: var(--surface); color: var(--text);
  border-radius: 7px; padding: 6px 12px; font: 500 11.5px var(--mono);
}
.btn:hover { text-decoration: none; }
.btn-accent { background: var(--accent); border-color: var(--accent); color: #ffffff; }
.btn-danger { background: var(--red-soft); border-color: var(--red); color: var(--red); }
.device { border: 1px dashed var(--border-strong); border-radius: 8px; padding: 10px 14px; }
.device summary { cursor: pointer; color: var(--muted); font: 500 11.5px var(--mono); }
.device > div { display: grid; gap: 8px; margin-top: 10px; }
.mono { font: 500 12.5px var(--mono); }
code.mono { background: var(--console); border: 1px solid var(--border); border-radius: 6px; padding: 3px 8px; letter-spacing: 0.12em; }
.scopes { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.scopes li { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 10px; background: var(--surface); border: 1px solid var(--border); border-radius: 7px; }
.perm { font: 600 10.5px var(--mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--blue); }
.actions { display: flex; gap: 10px; align-items: center; }
`;

const FACTORY_PORTAL_SCRIPT = `
(function () {
  'use strict';
  var state = { csrf: null, device: null, timer: null, signedIn: false };
  function el(id) { return document.getElementById(id); }
  function view() {
    var hash = location.hash;
    return hash === '#keys' ? 'keys' : hash === '#hosts' ? 'hosts' : 'factory';
  }
  function select(id) {
    ['tab-factory', 'tab-keys', 'tab-hosts'].forEach(function (tab) {
      el(tab).setAttribute('aria-selected', tab === id ? 'true' : 'false');
    });
  }
  function render() {
    var current = view();
    select(current === 'keys' ? 'tab-keys' : current === 'hosts' ? 'tab-hosts' : 'tab-factory');
    var visible = current === 'keys' ? 'panel-keys' : current === 'hosts' ? 'panel-hosts'
      : state.signedIn ? 'panel-session' : 'panel-signin';
    ['panel-signin', 'panel-session', 'panel-keys', 'panel-hosts'].forEach(function (panel) {
      el(panel).hidden = panel !== visible;
    });
  }
  function note(message, isError) {
    var status = el('status');
    status.textContent = message;
    status.className = isError ? 'status status-error' : 'status';
  }
  function safeLink(url) {
    try {
      var parsed = new URL(url);
      return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].indexOf(parsed.hostname) >= 0) ? parsed.href : null;
    } catch (e) { return null; }
  }
  function renderSession(me) {
    state.csrf = me.csrfToken;
    state.signedIn = true;
    el('badge-login').textContent = me.githubLogin;
    el('badge-role').textContent = me.role;
    el('badge-role').className = 'badge badge-' + me.role;
    var list = el('scopes');
    list.textContent = '';
    (me.scopes || []).forEach(function (scope) {
      var item = document.createElement('li');
      var repository = document.createElement('span');
      repository.className = 'mono';
      repository.textContent = scope.owner + '/' + scope.repository;
      var permission = document.createElement('span');
      permission.className = 'perm';
      permission.textContent = scope.permission;
      item.appendChild(repository);
      item.appendChild(permission);
      list.appendChild(item);
    });
    el('session-meta').textContent = 'Verified ' + new Date(me.verifiedAt).toUTCString() + ' · expires ' + new Date(me.expiresAt).toUTCString();
    el('badge-login').hidden = false;
    el('badge-role').hidden = false;
  }
  async function loadMe() {
    try {
      var res = await fetch('/v1/portal/me', { cache: 'no-store', credentials: 'same-origin' });
      if (res.status === 422) { note('Factory Portal is not configured on this coordinator.', true); state.signedIn = false; render(); return; }
      if (res.status === 401 || res.status === 403) { note('Not signed in.', false); state.signedIn = false; render(); return; }
      if (!res.ok) { note('Cannot read the session (HTTP ' + res.status + ').', true); render(); return; }
      renderSession(await res.json());
      note('Signed in as ' + el('badge-login').textContent + '.', false);
      render();
    } catch (e) {
      note('Cannot reach the coordinator.', true);
    }
  }
  async function signOut() {
    if (!state.csrf) return;
    try {
      var res = await fetch('/v1/portal/auth/logout', {
        method: 'POST',
        headers: { 'x-csrf-token': state.csrf },
        credentials: 'same-origin'
      });
      if (res.ok) { location.reload(); return; }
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
      el('device-code').textContent = flow.userCode;
      var link = el('device-link');
      var target = safeLink(flow.verificationUriComplete || flow.verificationUri);
      link.textContent = flow.verificationUri;
      link.href = target || '#';
      el('device-panel').hidden = false;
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
  el('btn-signout').addEventListener('click', signOut);
  el('btn-device').addEventListener('click', deviceStart);
  window.addEventListener('hashchange', render);
  render();
  loadMe();
})();
`;

/** sha256 over the exact inline text; no `'unsafe-inline'`, so inline event handlers cannot run. */
const cspHash = (source: string) => createHash('sha256').update(source).digest('base64');
const FACTORY_PORTAL_CSP = `default-src 'none'; script-src 'sha256-${cspHash(
  FACTORY_PORTAL_SCRIPT,
)}'; style-src 'sha256-${cspHash(
  FACTORY_PORTAL_CSS,
)}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;

// Navigation labels: the shell spells "My Keys & Accounts" with a bare ampersand (valid HTML5:
// not an ambiguous ampersand) and the panel heading with `&amp;`, so either spelling is findable.
const FACTORY_PORTAL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Postbox Factory</title>
<style>${FACTORY_PORTAL_CSS}</style>
</head>
<body>
<div class="shell">
  <header class="chrome">
    <div class="brand">
      <span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <h1>Factory</h1>
      <span id="badge-role" class="badge" hidden>—</span>
      <span id="badge-login" class="login" hidden></span>
      <p id="status" class="status" role="status">Connecting…</p>
    </div>
    <nav class="views" aria-label="Factory views">
      <a id="tab-factory" class="tab" href="/factory" aria-selected="true">Factory</a>
      <a id="tab-keys" class="tab" href="/factory#keys">My Keys & Accounts</a>
      <a id="tab-hosts" class="tab" href="/factory#hosts">Specialist Hosts</a>
      <a class="tab tab-external" href="/mission-control">Mission Control</a>
    </nav>
  </header>
  <main class="body">
    <section id="panel-signin" class="panel">
      <h2>Sign in to the Software Factory</h2>
      <p>Sign in with your GitHub account. Access is limited to collaborators of the enabled factory scopes; access is re-verified periodically.</p>
      <p class="actions"><a class="btn btn-accent" href="/v1/portal/auth/start">Sign in with GitHub</a></p>
      <details class="device">
        <summary>Use a device code instead</summary>
        <div>
          <p><button id="btn-device" type="button" class="btn">Start device sign-in</button></p>
          <div id="device-panel" hidden>
            <p>Enter this code at GitHub: <code id="device-code" class="mono"></code></p>
            <p><a id="device-link" href="#" rel="noopener noreferrer" target="_blank">Open GitHub device page</a></p>
          </div>
        </div>
      </details>
    </section>
    <section id="panel-session" class="panel" hidden>
      <h2>Signed in</h2>
      <p id="session-meta" class="status"></p>
      <h3>Authorized scopes</h3>
      <ul id="scopes" class="scopes"></ul>
      <p class="actions"><button id="btn-signout" type="button" class="btn btn-danger">Sign Out</button></p>
    </section>
    <section id="panel-keys" class="panel" hidden>
      <h2>My Keys &amp; Accounts</h2>
      <p>API keys and subscription accounts are managed here (Spec 055). A signed-in portal session is required.</p>
    </section>
    <section id="panel-hosts" class="panel" hidden>
      <h2>Specialist Hosts</h2>
      <p>Specialist hosts join the factory here (Spec 056).</p>
    </section>
  </main>
</div>
<script>${FACTORY_PORTAL_SCRIPT}</script>
</body>
</html>`;
