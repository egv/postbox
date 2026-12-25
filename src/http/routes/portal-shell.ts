import { createHash } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import { applyPrivateNoStoreHeaders } from './portal-http';

export type PortalViewId = 'kanban' | 'pool' | 'decisions' | 'factory' | 'keys' | 'hosts';

export interface PortalViewFragment {
  id: PortalViewId;
  /** Optional classes on the stable view container. */
  className?: string;
  /** Trusted application markup, without style/script tags or inline styles/handlers. */
  html: string;
  css?: string;
  /** Runs in its own closure after window.postboxPortalShell is initialized. */
  script?: string;
}

export interface PortalDocumentOptions {
  title?: string;
  heading?: string;
  /** Trusted application markup added to the shared brand, actions, and toolbar. */
  brandHtml?: string;
  actionsHtml?: string;
  commonHtml?: string;
  /** Availability of Factory, keys and hosts; independent of authentication mode. */
  portalEnabled?: boolean;
  /** Preserve Mission Control's existing data-portal authentication-mode marker. */
  portalAuthentication?: boolean;
  /** Portal-only fragments are omitted when portalEnabled is false. */
  views: readonly PortalViewFragment[];
}

export interface PortalDocument {
  html: string;
  csp: string;
}

/** Browser API exposed as window.postboxPortalShell before fragment scripts execute. */
export interface PortalShellNavigation {
  readonly currentView: PortalViewId;
  /** Returns false for a view not supplied/enabled in this document. */
  navigate(view: PortalViewId): boolean;
  /** Calls back immediately, then once per view change; returns an unsubscribe function. */
  onNavigate(callback: (view: PortalViewId) => void): () => void;
  /** Runs before hiding the previous view, while its scroll layout is still available. */
  onBeforeNavigate(callback: (view: PortalViewId) => void): () => void;
}

export const PORTAL_NAVIGATION = [
  { id: 'kanban', label: 'Kanban & Step X-Ray', href: '/mission-control', portal: false },
  { id: 'pool', label: 'Live Contributor Pool', href: '/mission-control#pool', portal: false },
  {
    id: 'decisions',
    label: 'Decisions & Roster',
    href: '/mission-control#decisions',
    portal: false,
  },
  { id: 'factory', label: 'Factory', href: '/factory', portal: true },
  { id: 'keys', label: 'My Keys & Accounts', href: '/factory#keys', portal: true },
  { id: 'hosts', label: 'Specialist Hosts', href: '/factory#hosts', portal: true },
] as const;

export const PORTAL_TOKENS_CSS = `
:root {
  color-scheme: dark;
  --mono: ui-monospace, 'JetBrains Mono', SFMono-Regular, Menlo, Consolas, monospace;
  --sans: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  --bg: #0b0f15;
  --console: #0d1117;
  --chrome: #151b23;
  --rail: #10151d;
  --surface: #141b25;
  --card: #171f2c;
  --card-sel: #1c273a;
  --border: #232c3b;
  --border-strong: #324056;
  --text: #e6edf3;
  --text-2: #c6d1df;
  --muted: #8b96a8;
  --accent: #1f5eff;
  --accent-soft: rgba(31, 94, 255, 0.18);
  --accent-line: rgba(88, 138, 255, 0.52);
  --blue: #8cb8ff;
  --amber: #fbbf24;
  --amber-soft: rgba(245, 158, 11, 0.14);
  --amber-line: rgba(245, 158, 11, 0.45);
  --green: #4ade80;
  --green-soft: rgba(34, 197, 94, 0.15);
  --green-line: rgba(34, 197, 94, 0.4);
  --red: #f87171;
  --red-soft: rgba(239, 68, 68, 0.14);
}
:root[data-theme='light'] {
  color-scheme: light;
  --bg: #f4f6fa;
  --console: #ffffff;
  --chrome: #f8f9fc;
  --rail: #fbfcfe;
  --surface: #f4f6fa;
  --card: #ffffff;
  --card-sel: #eef3ff;
  --border: #e3e7ef;
  --border-strong: #cbd3e1;
  --text: #111827;
  --text-2: #374151;
  --muted: #6b7280;
  --accent: #1f5eff;
  --accent-soft: #eef3ff;
  --accent-line: #b8cbff;
  --blue: #1f5eff;
  --amber: #b45309;
  --amber-soft: #fffbeb;
  --amber-line: #fcd34d;
  --green: #15803d;
  --green-soft: #e6f7ed;
  --green-line: #86efac;
  --red: #b91c1c;
  --red-soft: #fef2f2;
}
`;

export const PORTAL_CHROME_CSS = `
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; font: 14px/1.45 var(--sans); background: var(--bg); color: var(--text); min-height: 100vh; }
h1, h2, h3, h4, p { margin: 0; }
a { color: var(--blue); text-decoration: none; }
a:hover { text-decoration: underline; }
button, summary, input, textarea, select { font: inherit; color: inherit; }
button, summary { cursor: pointer; }
button:focus-visible, a:focus-visible, summary:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible {
  outline: 2px solid var(--accent); outline-offset: 2px;
}
.shell { max-width: 1760px; margin: 0 auto; min-height: 100vh; display: flex; flex-direction: column; background: var(--console); border-inline: 1px solid var(--border); }
.mc-chrome { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 14px; padding: 10px 16px; background: var(--chrome); border-bottom: 1px solid var(--border); }
.chrome-brand, .chrome-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.chrome-brand h1 { font-size: 15px; font-weight: 700; letter-spacing: -0.01em; }
.mc-dots { display: inline-flex; gap: 6px; align-items: center; }
.mc-dots i { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
.mc-dots i:nth-child(1) { background: #ef4444; }
.mc-dots i:nth-child(2) { background: #f59e0b; }
.mc-dots i:nth-child(3) { background: #22c55e; }
.portal-nav { display: flex; flex-wrap: wrap; border: 1px solid var(--border-strong); border-radius: 8px; overflow: hidden; background: var(--console); }
.portal-nav a { padding: 6px 12px; font: 500 11.5px var(--mono); color: var(--muted); }
.portal-nav a:hover { color: var(--text); background: var(--surface); text-decoration: none; }
.portal-nav a[aria-current='page'] { background: var(--accent); color: #ffffff; }
.btn { display: inline-block; border: 1px solid var(--border-strong); background: var(--surface); color: var(--text); border-radius: 7px; padding: 5px 10px; font: 500 11.5px var(--mono); }
.btn:hover:not(:disabled) { border-color: var(--accent); }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-accent { background: var(--accent); border-color: var(--accent); color: #ffffff; }
.btn-danger { background: var(--red-soft); border-color: var(--red); color: var(--red); }
.status { font: 500 11.5px var(--mono); color: var(--muted); }
`;

const shellScript = `
(() => {
  'use strict';
  if (typeof window === 'undefined') return;
  const root = document.documentElement;
  const portalEnabled = root?.getAttribute('data-portal-enabled') === 'true';
  const routes = ${JSON.stringify(PORTAL_NAVIGATION)};
  const browserNavigation = Boolean(window.location && document.querySelectorAll);
  const fallbackNodes = (prefix, attribute) => routes.filter(route => !route.portal || portalEnabled).flatMap(route => {
    const node = document.getElementById(prefix + route.id);
    if (!node) return [];
    node.setAttribute(attribute, route.id);
    return [node];
  });
  const panels = browserNavigation ? Array.from(document.querySelectorAll('[data-portal-view]')) : fallbackNodes('view-', 'data-portal-view');
  const links = browserNavigation ? Array.from(document.querySelectorAll('[data-portal-nav]')) : fallbackNodes('tab-', 'data-portal-nav');
  const available = new Set(panels.map(panel => panel.getAttribute('data-portal-view')));
  const callbacks = new Set();
  const beforeCallbacks = new Set();
  const scrollPositions = new Map();
  let currentView = null;
  if (window.history && 'scrollRestoration' in window.history) window.history.scrollRestoration = 'manual';

  let theme = 'dark';
  try {
    const saved = window.localStorage.getItem('postbox_mc_theme');
    if (saved === 'dark' || saved === 'light') theme = saved;
  } catch {}
  root?.setAttribute('data-theme', theme);
  document.getElementById('btn-theme')?.addEventListener('click', () => {
    const next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    root.setAttribute('data-theme', next);
    try { window.localStorage.setItem('postbox_mc_theme', next); } catch {}
  });

  function enabled(route) {
    return route && (!route.portal || portalEnabled) && available.has(route.id);
  }
  function routeAt(url, strict = false) {
    const path = url.pathname.replace(/\\/$/, '');
    const family = routes.filter(route => route.href.split('#')[0] === path);
    const match = family.find(route => url.hash === (route.href.includes('#') ? '#' + route.href.split('#')[1] : '#' + route.id));
    return match || ((!strict || !url.hash) ? family[0] : undefined);
  }
  function select(view) {
    if (currentView === view) return;
    for (const callback of beforeCallbacks) callback(view);
    const previous = panels.find(panel => panel.getAttribute('data-portal-view') === currentView);
    if (previous) {
      const nodes = [previous, ...Array.from(previous.querySelectorAll?.('*') || [])];
      scrollPositions.set(currentView, {
        left: window.scrollX || 0,
        top: window.scrollY || 0,
        nodes: nodes.map(node => [node, node.scrollLeft || 0, node.scrollTop || 0])
      });
    }
    currentView = view;
    for (const panel of panels) panel.hidden = panel.getAttribute('data-portal-view') !== view;
    for (const link of links) {
      link.setAttribute('aria-selected', link.getAttribute('data-portal-nav') === view ? 'true' : 'false');
      if (link.getAttribute('data-portal-nav') === view) link.setAttribute('aria-current', 'page');
      else link.removeAttribute?.('aria-current');
    }
    for (const callback of callbacks) callback(view);
    const position = scrollPositions.get(view);
    if (position) {
      for (const [node, left, top] of position.nodes) {
        node.scrollLeft = left;
        node.scrollTop = top;
      }
    }
    if (previous && window.scrollTo) window.scrollTo(position?.left || 0, position?.top || 0);
  }
  function fromLocation() {
    const route = routeAt(new URL(window.location.href));
    const family = route?.href.split('#')[0];
    const fallback = routes.find(candidate => enabled(candidate) && candidate.href.split('#')[0] === family)
      || routes.find(candidate => enabled(candidate));
    select(enabled(route) ? route.id : fallback.id);
  }
  function activate(route, url) {
    if (!enabled(route)) return false;
    if (url.href !== window.location.href) {
      // Canonicalizing the active view must not leave a stale selection in history.
      const method = route.id === currentView ? 'replaceState' : 'pushState';
      window.history[method](window.history.state, '', url.pathname + url.search + url.hash);
    }
    select(route.id);
    return true;
  }
  function destination(href) {
    const url = new URL(href, window.location.href);
    // Both route families share the same live Mission Control selection and filters.
    if (!url.search && routeAt(url) && routeAt(new URL(window.location.href))) {
      url.search = window.location.search;
    }
    return url;
  }

  window.postboxPortalShell = Object.freeze({
    get currentView() { return currentView; },
    navigate(view) {
      const route = routes.find(candidate => candidate.id === view);
      if (!browserNavigation) {
        if (!enabled(route)) return false;
        select(view);
        return true;
      }
      return enabled(route) ? activate(route, destination(route.href)) : false;
    },
    onNavigate(callback) {
      callbacks.add(callback);
      callback(currentView);
      return () => callbacks.delete(callback);
    },
    onBeforeNavigate(callback) {
      beforeCallbacks.add(callback);
      return () => beforeCallbacks.delete(callback);
    }
  });
  if (!browserNavigation) {
    for (const link of links) link.addEventListener('click', () => window.postboxPortalShell.navigate(link.getAttribute('data-portal-nav')));
    select(routes.find(route => enabled(route)).id);
    return;
  }
  document.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target?.closest?.('a[href]');
    if (!link || link.hasAttribute('download')) return;
    const target = link.getAttribute('target');
    if (target && target.toLowerCase() !== '_self') return;
    const href = link.getAttribute('href');
    let url;
    try {
      url = new URL(href, window.location.href);
      // Data-selection links must still load their new query through the owning view.
      if (href.includes('?') && url.search !== window.location.search) return;
      url = destination(href);
    } catch { return; }
    if (url.origin !== window.location.origin) return;
    const route = routeAt(url, true);
    if (!enabled(route)) return;
    event.preventDefault();
    activate(route, url);
  });
  window.addEventListener('hashchange', fromLocation);
  window.addEventListener('popstate', fromLocation);
  fromLocation();
})();
`;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return entities[character]!;
  });
}

function validateFragment(view: PortalViewFragment): void {
  if (
    [view.html, view.css ?? '', view.script ?? ''].some((text) =>
      /<\/?(?:style|script)\b/i.test(text),
    )
  ) {
    throw new Error(`View fragment ${view.id} must supply CSS and JavaScript without tags`);
  }
  // Catch accidental inline attributes in trusted markup before returning unusable CSP HTML.
  for (const tag of view.html.matchAll(/<[^>]+>/g)) {
    if (/\s(?:style|on[\w:-]+)\s*=/i.test(tag[0])) {
      throw new Error(`View fragment ${view.id} must not contain inline styles or handlers`);
    }
  }
}

/** Compose only trusted application fragments; this is not an HTML sanitizer. */
export function buildPortalDocument(options: PortalDocumentOptions): PortalDocument {
  const navigation = PORTAL_NAVIGATION.filter((route) => !route.portal || options.portalEnabled);
  const views = options.views.filter((view) => navigation.some((route) => route.id === view.id));
  if (!views.length) throw new Error('A portal document needs at least one enabled view');
  if (new Set(views.map((view) => view.id)).size !== views.length) {
    throw new Error('Portal view IDs must be unique');
  }
  views.forEach(validateFragment);
  for (const html of [options.brandHtml, options.actionsHtml, options.commonHtml]) {
    if (html) validateFragment({ id: 'kanban', html });
  }
  const title = escapeHtml(options.title ?? 'Postbox');
  const heading = escapeHtml(options.heading ?? options.title ?? 'Postbox');
  // Normalize before embedding and hashing: HTML parsers normalize CR/CRLF to LF.
  const css = [PORTAL_TOKENS_CSS, PORTAL_CHROME_CSS, ...views.map((view) => view.css ?? '')]
    .join('\n')
    .replace(/\r\n?/g, '\n');
  const script = [shellScript, ...views.map((view) => `\n;(() => {\n${view.script ?? ''}\n})();\n`)]
    .join('\n')
    .replace(/\r\n?/g, '\n');
  const hash = (source: string) => createHash('sha256').update(source).digest('base64');
  const csp = `default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(css)}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action '${options.portalEnabled ? 'self' : 'none'}'`;
  // Preserve the legacy bare HTML root contract; its disabled navigation marker lives on body.
  const html = `<!doctype html>
<html lang="en"${options.portalEnabled || options.portalAuthentication ? ` data-theme="dark" data-portal-enabled="${Boolean(options.portalEnabled)}"${options.portalAuthentication ? ' data-portal="true"' : ''}` : ''}>
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${css}</style>
</head>
<body${!options.portalEnabled && !options.portalAuthentication ? ' data-portal-enabled="false"' : ''}>
<div class="shell">
  <header class="mc-chrome">
    <div class="chrome-brand">
      <span class="mc-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <h1>${heading}</h1>
      ${options.brandHtml ?? ''}
    </div>
    <nav class="portal-nav" aria-label="Postbox views">
${navigation.map((route) => `      <a id="tab-${route.id}" data-portal-nav="${route.id}" href="${route.href}">${escapeHtml(route.label)}</a>`).join('\n')}
    </nav>
    <div class="chrome-actions">${options.actionsHtml ?? ''}<button id="btn-theme" type="button" class="btn">Light / Dark</button></div>
  </header>
${options.commonHtml ?? ''}
${views.map((view) => `  <section id="view-${view.id}" data-portal-view="${view.id}"${view.className ? ` class="${escapeHtml(view.className)}"` : ''} aria-labelledby="tab-${view.id}" hidden>${view.html}</section>`).join('\n')}
</div>
<script>${script}</script>
</body>
</html>`;
  return { html, csp };
}

/** Apply at the caller's existing response lifecycle point; no routes are registered here. */
export function applyPortalDocumentHeaders(
  reply: FastifyReply,
  document: PortalDocument,
): FastifyReply {
  return applyPrivateNoStoreHeaders(reply, { nosniff: true })
    .header('Content-Security-Policy', document.csp)
    .type('text/html; charset=utf-8');
}
