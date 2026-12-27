import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerFactoryPortalRoutes } from '../../src/http/routes/factory-portal';
import {
  FACTORY_PORTAL_CONTROLLER_SCRIPT,
  FACTORY_PORTAL_CSS,
  FACTORY_PORTAL_IDENTITY_HTML,
  FACTORY_PORTAL_NAVIGATION_HTML,
  FACTORY_PORTAL_VIEWS_HTML,
  factoryPortalViewFragments,
  type FactoryPortalController,
  type FactoryPortalControllerOptions,
} from '../../src/http/routes/factory-portal-views';
import { registerMissionControlWebRoutes } from '../../src/http/routes/mission-control-web';
import type { Services } from '../../src/services/container';

const fragments =
  FACTORY_PORTAL_IDENTITY_HTML + FACTORY_PORTAL_NAVIGATION_HTML + FACTORY_PORTAL_VIEWS_HTML;
const identity = {
  githubLogin: 'octocat',
  role: 'contributor',
  csrfToken: 'session-csrf',
  scopes: [{ owner: 'owner', repository: 'repo', permission: 'write' }],
  verifiedAt: '2026-12-25T10:00:00Z',
  expiresAt: '2026-12-26T10:00:00Z',
};

class Element {
  hidden = false;
  className = '';
  value = '';
  href = '';
  attributes = new Map<string, string>();
  children: Element[] = [];
  listeners = new Map<string, Array<(event: { preventDefault(): void }) => unknown>>();
  focus = vi.fn();
  select = vi.fn();
  private text = '';

  constructor(readonly tag: string) {}

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  appendChild(child: Element) {
    this.children.push(child);
  }

  addEventListener(type: string, listener: (event: { preventDefault(): void }) => unknown) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  async dispatch(type: string) {
    const event = { preventDefault: vi.fn() };
    for (const listener of this.listeners.get(type) ?? []) await listener(event);
    return event;
  }
}

function response(status: number, body: unknown = {}) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

function browser(
  options: {
    clipboard?: { writeText(text: string): Promise<void> };
    script?: string;
    html?: string;
    controllerOptions?: FactoryPortalControllerOptions;
    sharedShell?: boolean;
  } = {},
) {
  const elements = new Map<string, Element>();
  const html = options.html ?? fragments;
  for (const match of html.matchAll(/<([a-z0-9-]+)\b([^>]*\bid="([^"]+)"[^>]*)>/gi)) {
    const node = new Element(match[1]!);
    for (const attr of match[2]!.matchAll(/([\w-]+)="([^"]*)"/g))
      node.setAttribute(attr[1]!, attr[2]!);
    node.hidden = /\bhidden\b/.test(match[2]!);
    node.value = node.getAttribute('value') ?? '';
    node.className = node.getAttribute('class') ?? '';
    expect(elements.has(match[3]!)).toBe(false);
    elements.set(match[3]!, node);
  }
  // These belong to the shared shell and must never be touched by the Factory controller.
  for (const id of ['status', 'mode-badge']) {
    const node = new Element('span');
    node.textContent = 'operator shell';
    elements.set(id, node);
  }
  const fetch = vi.fn(async (_url: string, _init?: Record<string, unknown>) => response(401));
  const timers = new Map<number, () => Promise<void>>();
  const setTimeout = vi.fn((callback: () => Promise<void>, _delay: number) => {
    const id = setTimeout.mock.calls.length;
    timers.set(id, callback);
    return id;
  });
  const clearTimeout = vi.fn((id: number) => timers.delete(id));
  const location = { hash: '', reload: vi.fn() };
  const documentElement = new Element('html');
  if (options.sharedShell) documentElement.setAttribute('data-portal-enabled', 'true');
  const window = {
    addEventListener: vi.fn(),
    sessionStorage: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
    createFactoryPortalController: undefined as unknown as (
      options?: FactoryPortalControllerOptions,
    ) => FactoryPortalController,
    postboxPortalShell: {
      onNavigate: vi.fn((callback: (view: string) => void) => callback('factory')),
    },
  };
  const node = (id: string) => {
    const element = elements.get(id);
    if (!element) throw new Error('Missing element: ' + id);
    return element;
  };
  runInNewContext(options.script ?? FACTORY_PORTAL_CONTROLLER_SCRIPT, {
    window,
    location,
    navigator: { clipboard: options.clipboard },
    URL,
    document: {
      documentElement,
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: (tag: string) => new Element(tag),
    },
    fetch,
    setTimeout,
    clearTimeout,
  });
  return {
    controller: options.script
      ? undefined
      : window.createFactoryPortalController(options.controllerOptions),
    node,
    fetch,
    location,
    window,
    timers,
    setTimeout,
    clearTimeout,
  };
}

async function flush() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

describe('Factory portal fragments and controller', () => {
  it('lets the shell select views without owning hash routing or starting requests', () => {
    const { controller, node, fetch, window } = browser();
    expect(fetch).not.toHaveBeenCalled();
    expect(window.addEventListener).not.toHaveBeenCalled();
    controller!.selectView('keys');
    expect(node('factory-panel-keys').hidden).toBe(false);
    expect(node('factory-panel-signin').hidden).toBe(true);
    expect(node('factory-tab-keys').getAttribute('aria-selected')).toBe('true');
    controller!.selectView('hosts');
    expect(node('factory-panel-hosts').hidden).toBe(false);
    controller!.selectView('kanban');
    expect(node('factory-views').hidden).toBe(true);
    for (const panel of ['signin', 'session', 'keys', 'hosts'])
      expect(node('factory-panel-' + panel).hidden).toBe(true);
    controller!.selectView('factory');
    expect(node('factory-views').hidden).toBe(false);
    expect(node('factory-panel-signin').hidden).toBe(false);
  });

  it('passes the latest snapshot to resource rendering without changing session identity', () => {
    const renderResourceView = vi.fn();
    const { controller, node, fetch } = browser({ controllerOptions: { renderResourceView } });
    const first = { resources: ['first'], portalAccess: 'observer' };
    controller!.updateSnapshot(first);
    expect(renderResourceView).not.toHaveBeenCalled();
    controller!.selectView('keys');
    expect(renderResourceView).toHaveBeenLastCalledWith('keys', first);
    expect(renderResourceView.mock.calls.at(-1)?.[1]).toBe(first);
    const latest = { resources: ['latest'], role: 'operator' };
    controller!.updateSnapshot(latest);
    expect(renderResourceView).toHaveBeenLastCalledWith('keys', latest);
    controller!.selectView('hosts');
    expect(renderResourceView).toHaveBeenLastCalledWith('hosts', latest);
    expect(renderResourceView.mock.calls.at(-1)?.[1]).toBe(latest);
    renderResourceView.mockClear();
    controller!.selectView('factory');
    expect(node('factory-panel-signin').hidden).toBe(false);
    controller!.selectView('kanban');
    controller!.updateSnapshot(null);
    expect(renderResourceView).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('loads cookie-session identity, scopes and timestamps without altering operator state', async () => {
    const { controller, node, fetch, window } = browser();
    fetch.mockResolvedValueOnce(response(200, identity));
    await controller!.loadMe();
    expect(fetch).toHaveBeenCalledWith('/v1/portal/me', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    expect(node('factory-panel-session').hidden).toBe(false);
    expect(node('factory-badge-login').textContent).toBe('octocat');
    expect(node('factory-badge-role').textContent).toBe('contributor');
    expect(node('factory-scopes').textContent).toBe('owner/repowrite');
    expect(node('factory-session-meta').textContent).toContain('Fri, 25 Dec 2026 10:00:00 GMT');
    expect(node('factory-session-meta').textContent).toContain('Sat, 26 Dec 2026 10:00:00 GMT');
    controller!.updateSnapshot({
      portalAccess: 'signed-out',
      operatorMode: true,
      bearerToken: 'operator-bearer',
    });
    expect(node('factory-panel-session').hidden).toBe(false);
    expect(node('factory-badge-login').textContent).toBe('octocat');
    expect(node('status').textContent).toBe('operator shell');
    expect(node('mode-badge').textContent).toBe('operator shell');
    for (const method of Object.values(window.sessionStorage))
      expect(method).not.toHaveBeenCalled();
  });

  it.each([401, 403, 422])(
    'clears stale identity and CSRF when /me transitions to %s',
    async (status) => {
      const { controller, node, fetch } = browser();
      fetch.mockResolvedValueOnce(response(200, identity));
      await controller!.loadMe();
      fetch.mockResolvedValueOnce(response(status));
      await controller!.loadMe();
      expect(node('factory-panel-session').hidden).toBe(true);
      expect(node('factory-panel-signin').hidden).toBe(false);
      for (const id of ['factory-badge-login', 'factory-badge-role']) {
        expect(node(id).hidden).toBe(true);
        expect(node(id).textContent).toBe('');
      }
      expect(node('factory-scopes').textContent).toBe('');
      expect(node('factory-session-meta').textContent).toBe('');
      expect(node('factory-status').textContent).toContain(
        status === 422 ? 'not configured' : 'Not signed in',
      );
      controller!.updateSnapshot({
        ...identity,
        role: 'operator',
        csrfToken: 'operator-csrf',
        portalAccess: 'observer',
      });
      expect(node('factory-panel-session').hidden).toBe(true);
      const event = await node('factory-logout-form').dispatch('submit');
      expect(event.preventDefault).toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it('supports signed out → signed in and replaces scopes on session refresh while retaining the selected view', async () => {
    const { controller, node, fetch } = browser();
    await controller!.loadMe();
    controller!.selectView('hosts');
    fetch.mockResolvedValueOnce(response(200, identity));
    await controller!.loadMe();
    expect(node('factory-panel-hosts').hidden).toBe(false);
    fetch.mockResolvedValueOnce(
      response(200, { ...identity, githubLogin: '<new-user>', role: 'operator', scopes: [] }),
    );
    await controller!.loadMe();
    controller!.selectView('factory');
    expect(node('factory-badge-login').textContent).toBe('<new-user>');
    expect(node('factory-badge-role').textContent).toBe('operator');
    expect(node('factory-scopes').children).toHaveLength(0);
  });

  it('intercepts a real POST logout form and uses only the portal CSRF token', async () => {
    const { controller, node, fetch, location } = browser();
    const form = node('factory-logout-form');
    expect(form.tag).toBe('form');
    expect(form.getAttribute('method')?.toLowerCase()).toBe('post');
    expect(form.getAttribute('action')).toBe('/v1/portal/auth/logout');
    expect(node('factory-btn-signout').getAttribute('type')).toBe('submit');
    fetch.mockResolvedValueOnce(response(200, identity));
    await controller!.loadMe();
    controller!.updateSnapshot({ csrfToken: 'operator-token', role: 'operator' });
    fetch.mockResolvedValueOnce(response(200));
    const event = await form.dispatch('submit');
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenLastCalledWith('/v1/portal/auth/logout', {
      method: 'POST',
      headers: { 'x-csrf-token': identity.csrfToken },
      credentials: 'same-origin',
    });
    expect(location.reload).toHaveBeenCalledOnce();
  });

  it('reports logout refusal and connection failures without reloading', async () => {
    const { controller, node, fetch, location } = browser();
    fetch.mockResolvedValueOnce(response(200, identity));
    await controller!.loadMe();
    fetch.mockResolvedValueOnce(response(403));
    await node('factory-logout-form').dispatch('submit');
    expect(node('factory-status').textContent).toContain('Sign out failed (HTTP 403)');
    fetch.mockRejectedValueOnce(new Error('offline'));
    await node('factory-logout-form').dispatch('submit');
    expect(node('factory-status').textContent).toContain('Cannot reach');
    expect(location.reload).not.toHaveBeenCalled();
  });

  it('preserves device start and pending/slow-down polling, then refreshes authorized identity in place', async () => {
    const { node, fetch, timers, setTimeout, location } = browser();
    fetch
      .mockResolvedValueOnce(
        response(200, {
          deviceCode: 'private-device-code',
          userCode: 'ABCD-WXYZ',
          verificationUri: 'https://github.com/login/device',
          verificationUriComplete: 'https://github.com/login/device?code=ABCD-WXYZ',
          interval: 5,
        }),
      )
      .mockResolvedValueOnce(response(200, { status: 'pending', interval: 5 }));
    await node('factory-btn-device').dispatch('click');
    await flush();
    expect(fetch).toHaveBeenNthCalledWith(1, '/v1/portal/auth/device', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'start' }),
      credentials: 'same-origin',
    });
    expect(fetch).toHaveBeenNthCalledWith(2, '/v1/portal/auth/device', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'poll', deviceCode: 'private-device-code' }),
      credentials: 'same-origin',
    });
    expect(node('factory-device-code').textContent).toBe('ABCD-WXYZ');
    expect(node('factory-device-panel').hidden).toBe(false);
    expect(node('factory-device-link').href).toBe('https://github.com/login/device?code=ABCD-WXYZ');
    expect(setTimeout.mock.calls.at(-1)?.[1]).toBe(5000);
    fetch.mockResolvedValueOnce(response(200, { status: 'slow_down', interval: 10 }));
    await timers.get(1)!();
    expect(setTimeout.mock.calls.at(-1)?.[1]).toBe(10000);
    expect(node('factory-status').textContent).toContain('slow down');
    fetch
      .mockResolvedValueOnce(response(200, { status: 'authorized' }))
      .mockResolvedValueOnce(response(200, identity));
    await timers.get(2)!();
    await flush();
    expect(fetch).toHaveBeenLastCalledWith('/v1/portal/me', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    expect(node('factory-panel-session').hidden).toBe(false);
    expect(node('factory-badge-login').textContent).toBe(identity.githubLogin);
    expect(node('factory-status').textContent).toBe('Signed in as octocat.');
    expect(node('factory-device-panel').hidden).toBe(true);
    expect(location.reload).not.toHaveBeenCalled();
  });

  it.each([403, 410])(
    'stops device polling on HTTP %s and keeps errors in Factory status',
    async (status) => {
      const { node, fetch, setTimeout, location } = browser();
      fetch
        .mockResolvedValueOnce(
          response(200, {
            deviceCode: 'device',
            userCode: 'CODE',
            verificationUri: 'https://github.com/login/device',
            interval: 5,
          }),
        )
        .mockResolvedValueOnce(response(status));
      await node('factory-btn-device').dispatch('click');
      await flush();
      expect(node('factory-status').textContent).toContain(
        status === 403 ? 'no standing' : 'HTTP 410',
      );
      expect(node('status').textContent).toBe('operator shell');
      expect(setTimeout).not.toHaveBeenCalled();
      expect(location.reload).not.toHaveBeenCalled();
    },
  );

  it('keeps device verification links safe', async () => {
    const { node, fetch } = browser();
    fetch
      .mockResolvedValueOnce(
        response(200, {
          deviceCode: 'device',
          userCode: 'CODE',
          verificationUri: 'javascript:alert(1)',
          interval: 5,
        }),
      )
      .mockResolvedValueOnce(response(200, { status: 'pending' }));
    await node('factory-btn-device').dispatch('click');
    expect(node('factory-device-link').href).toBe('#');
  });

  it('copies the enrollment command with clipboard feedback', async () => {
    const writeText = vi.fn(async () => {});
    const { node } = browser({ clipboard: { writeText } });
    await node('factory-btn-copy-enroll').dispatch('click');
    expect(writeText).toHaveBeenCalledWith('postbox enroll');
    expect(node('factory-enroll-status').textContent).toContain('Copied');
  });

  it.each(['missing', 'denied'])(
    'selects a readable enrollment command when clipboard access is %s',
    async (mode) => {
      const { node } = browser(
        mode === 'missing'
          ? {}
          : {
              clipboard: {
                writeText: async () => {
                  throw new Error('denied');
                },
              },
            },
      );
      await node('factory-btn-copy-enroll').dispatch('click');
      const command = node('factory-enroll-command');
      expect(command.tag).toBe('input');
      expect(command.getAttribute('readonly')).not.toBeNull();
      expect(command.value).toBe('postbox enroll');
      expect(command.hidden).toBe(false);
      expect(command.focus).toHaveBeenCalledOnce();
      expect(command.select).toHaveBeenCalledOnce();
      expect(node('factory-enroll-status').textContent).toContain('copy');
    },
  );

  it('composes the existing /factory renderer with exact CSP hashes and unique Mission Control IDs', async () => {
    const app = Fastify();
    registerFactoryPortalRoutes(app);
    registerMissionControlWebRoutes(app, {} as Services);
    try {
      const page = await app.inject('/factory');
      expect(page.statusCode).toBe(200);
      for (const fragment of [
        FACTORY_PORTAL_IDENTITY_HTML,
        FACTORY_PORTAL_NAVIGATION_HTML,
        ...factoryPortalViewFragments().map((view) => view.html),
      ])
        expect(page.body).toContain(fragment);
      expect(page.body).toContain('href="/v1/portal/auth/start"');
      expect(page.body).toContain('Copy postbox enroll');
      const csp = String(page.headers['content-security-policy']);
      for (const tag of ['script', 'style']) {
        const source = page.body.match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>'))![1]!;
        expect(csp).toContain(
          tag + "-src 'sha256-" + createHash('sha256').update(source).digest('base64') + "'",
        );
      }
      expect(csp).toContain("form-action 'self'");
      expect(csp).not.toContain('unsafe-inline');
      const mission = await app.inject('/mission-control');
      const ids = [...(fragments + mission.body).matchAll(/\bid="([^"]+)"/g)].map(
        (match) => match[1],
      );
      expect(new Set(ids).size).toBe(ids.length);
      expect(FACTORY_PORTAL_CSS).not.toMatch(/(^|\n)(?:body|:root|\*|\.status|\.btn)\s*[{,]/);
      const client = browser({
        html: page.body,
        script: factoryPortalViewFragments()[0]!.script,
        sharedShell: true,
      });
      await flush();
      expect(client.fetch).toHaveBeenCalledOnce();
      expect(client.fetch).toHaveBeenCalledWith('/v1/portal/me', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      expect(client.node('factory-status').textContent).toBe('Not signed in.');
      expect(client.window.postboxPortalShell.onNavigate).toHaveBeenCalledOnce();
      expect(client.window.addEventListener).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
