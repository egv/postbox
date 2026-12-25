import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PortalShellNavigation } from '../src/http/routes/portal-shell';
import { makeHarness, type TestHarness } from './helpers';

const views = ['kanban', 'pool', 'decisions', 'factory', 'keys', 'hosts'] as const;
const fixtures: TestHarness[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.app.close()));
});
async function fixture(shared = true) {
  const h = await makeHarness(
    shared
      ? {
          listenerProfile: 'shared',
          shared: {
            collaborationId: 'unified-shell',
            keyId: 'fixture',
            replayKey: Buffer.alloc(32, 7),
            verifyRepository: async (identity) => identity,
            credentials: [
              {
                id: 'operator',
                audience: 'shared-v1',
                tokenHash: createHash('sha256').update('fixture-operator').digest('hex'),
                userId: 'operator',
                poolId: null,
                scopeIds: ['scope'],
                permissions: ['operator', 'audit'],
                repositories: [{ installationId: '10', repositoryId: '20' }],
                roles: ['planner'],
                capabilities: [],
                workspaces: [],
                maxConcurrent: 1,
                expiresAt: '2099-01-01T00:00:00.000Z',
                revokedAt: null,
              },
            ],
          },
        }
      : {},
  );
  fixtures.push(h);
  return h;
}
const blocks = (html: string, tag: string) =>
  [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map((match) => match[1]!);
const digest = (source: string) => createHash('sha256').update(source).digest('base64');

describe('unified portal routes', () => {
  it('serves the same navigable views on both shared URLs without requiring sign-in configuration', async () => {
    const h = await fixture();
    const pages = await Promise.all(
      ['/mission-control', '/factory'].map((url) => h.app.inject(url)),
    );
    for (const page of pages) {
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('data-portal-enabled="true"');
      expect(page.body).not.toContain('data-portal="true"');
      for (const view of views) {
        expect(page.body).toContain(`data-portal-view="${view}"`);
        expect(page.body).toContain(`data-portal-nav="${view}"`);
      }
      for (const id of [
        'factory-link',
        'factory-views',
        'board',
        'inspector',
        'pool',
        'run-filter',
      ])
        expect(page.body).toContain(`id="${id}"`);
      expect(page.body).toContain('portalLink.hidden = !snapshot.portalAccess');
      expect(page.body).toContain(
        "snapshot.portalAccess === 'signed-out' ? 'Sign in via Factory' : 'Factory Portal'",
      );
    }
    expect(pages[0]!.body).toBe(pages[1]!.body);
    expect((await h.app.inject('/v1/portal/me')).statusCode).toBe(422);
  });

  it.each(['/mission-control', '/factory'])(
    'secures %s with exact single-block CSP and private headers',
    async (url) => {
      const page = await (await fixture()).app.inject(url);
      const scripts = blocks(page.body, 'script');
      const styles = blocks(page.body, 'style');
      expect(scripts).toHaveLength(1);
      expect(styles).toHaveLength(1);
      expect(page.headers['content-security-policy']).toBe(
        `default-src 'none'; script-src 'sha256-${digest(scripts[0]!)}'; style-src 'sha256-${digest(styles[0]!)}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
      );
      expect(page.headers['cache-control']).toBe('no-store');
      expect(page.headers['referrer-policy']).toBe('no-referrer');
      expect(page.headers['x-content-type-options']).toBe('nosniff');
      expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
      const markup = page.body.replace(/<(style|script)>[\s\S]*?<\/\1>/g, '');
      expect(markup).not.toMatch(/\s(?:style|on[\w:-]+)\s*=/i);
      const ids = [...markup.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
      expect(new Set(ids).size).toBe(ids.length);
      expect(styles[0]!.match(/--bg:\s*#0b0f15/g)).toHaveLength(1);
      expect(styles[0]!.match(/:root\[data-theme='light'\]/g)).toHaveLength(1);
    },
  );

  it('keeps Factory and portal APIs absent on the legacy listener', async () => {
    const h = await fixture(false);
    for (const url of ['/factory', '/v1/portal/me', '/v1/portal/auth/start', '/v1/portal/keys']) {
      expect((await h.app.inject(url)).statusCode).toBe(404);
    }
    const page = await h.app.inject('/mission-control');
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('data-portal-enabled="false"');
    expect(page.body).not.toContain('data-portal-view="factory"');
    expect(page.body).not.toContain('data-portal-nav="factory"');
    expect(page.body).not.toContain("fetch('/v1/portal/");
  });
});

type BrowserEvent = {
  target: BrowserNode;
  button: number;
  defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
};

// A socket-free DOM fixture executes the delivered script, including event bubbling,
// history and hidden-panel scroll bounds. It does not claim browser layout coverage.
class BrowserNode {
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly listeners = new Map<string, Array<(event: BrowserEvent) => unknown>>();
  children: BrowserNode[] = [];
  parentElement: BrowserNode | null = null;
  hidden = false;
  open = false;
  disabled = false;
  value = '';
  className = '';
  id = '';
  href = '';
  type = '';
  target = '';
  rel = '';
  scrollTop = 0;
  private content = '';
  private offset = 0;
  constructor(readonly tagName = 'div') {}
  get textContent(): string {
    return this.content + this.children.map((child) => child.textContent).join(' ');
  }
  set textContent(value: string) {
    this.content = String(value ?? '');
    this.children = [];
  }
  get childNodes() {
    return this.children;
  }
  get childElementCount() {
    return this.children.length;
  }
  get hasLayout(): boolean {
    return !this.hidden && (!this.parentElement || this.parentElement.hasLayout);
  }
  get clientWidth() {
    return this.hasLayout ? 320 : 0;
  }
  get scrollWidth() {
    return this.hasLayout && this.className === 'stages'
      ? Math.max(this.clientWidth, this.children.length * 200)
      : this.clientWidth;
  }
  get scrollLeft() {
    return this.hasLayout ? this.offset : 0;
  }
  set scrollLeft(value: number) {
    this.offset = Math.max(0, Math.min(value, this.scrollWidth - this.clientWidth));
  }
  append(...children: Array<BrowserNode | string>) {
    for (const value of children) {
      const child = typeof value === 'string' ? new BrowserNode('#text') : value;
      if (typeof value === 'string') child.textContent = value;
      if (child.parentElement)
        child.parentElement.children = child.parentElement.children.filter(
          (node) => node !== child,
        );
      child.parentElement = this;
      this.children.push(child);
    }
  }
  appendChild(child: BrowserNode) {
    this.append(child);
    return child;
  }
  replaceChildren(...children: Array<BrowserNode | string>) {
    for (const child of this.children) child.parentElement = null;
    this.content = '';
    this.children = [];
    this.append(...children);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = value;
    if (name === 'class') this.className = value;
    if (name === 'href') this.href = value;
    if (name === 'value') this.value = value;
    if (name.startsWith('data-'))
      this.dataset[
        name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
      ] = value;
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  closest(selector: string): BrowserNode | null {
    if (selector === 'a[href]' && this.tagName === 'a' && this.hasAttribute('href')) return this;
    return this.parentElement?.closest(selector) ?? null;
  }
  addEventListener(event: string, callback: (event: BrowserEvent) => unknown) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), callback]);
  }
  dispatch(event: string, details: BrowserEvent) {
    for (const callback of this.listeners.get(event) ?? []) callback(details);
  }
}
const walk = (root: BrowserNode): BrowserNode[] => [root, ...root.children.flatMap(walk)];
const withClass = (root: BrowserNode, className: string) =>
  walk(root).filter((node) => node.className.split(' ').includes(className));
async function settle() {
  for (let round = 0; round < 8; round++) await new Promise((resolve) => setImmediate(resolve));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}
function response(body: unknown, status = 200) {
  return { ok: status === 200, status, json: async (): Promise<unknown> => structuredClone(body) };
}

const runId = '01J00000000000000000000000';
const stages = ['clarifying', 'queued', 'in_dev', 'in_review', 'in_qa', 'delivered'];
function snapshot() {
  const board = {
    runId,
    title: 'Release dashboard',
    state: 'executing',
    bucket: 'active',
    currentWave: 1,
    totalWaves: 2,
    horizon: { calibrating: true, stageTelemetry: [] },
    counts: { shippedTasks: 2, totalTasks: 12 },
    tasks: [1, 2].flatMap((waveIndex) =>
      stages.map((stage, index) => ({
        taskId: `${runId}:${waveIndex}:${index}`,
        title: `Wave ${waveIndex} ${stage}`,
        description: `Inspect wave ${waveIndex} ${stage}`,
        waveIndex,
        stage,
        state: stage === 'delivered' ? 'done' : 'pending',
        role: 'worker',
        attempt: 0,
        maxAttempts: 3,
        dependsOn: [],
        attention: [],
        findingsSummary: { p1: 0, p2: 0, p3: 0 },
        decisionsCount: 0,
      })),
    ),
  };
  return {
    generatedAt: '2026-01-01T00:00:00.000Z',
    portalAccess: 'observer' as string | undefined,
    buckets: { needsAttention: [], active: [board], recentCompleted: [], historyCount: 0 },
    history: [],
    attentionCounts: {},
    contributorPool: [
      {
        nodeId: 'host-a',
        userId: 'contributor-a',
        hostLabel: 'Shared test host',
        roles: ['worker'],
        providers: ['test-provider'],
        busySlots: 0,
        maxSlots: 2,
        state: 'online',
        activeAssignments: [],
      },
    ],
  };
}

async function browser(
  html: string,
  path: string,
  signedIn = true,
  replies = new Map<string, () => Promise<ReturnType<typeof response>>>(),
) {
  const root = new BrowserNode('document');
  const stack = [root];
  const nodes = new Map<string, BrowserNode>();
  const markup = html.replace(/<(style|script)>[\s\S]*?<\/\1>/g, '');
  for (const match of markup.matchAll(/<\/?([\w-]+)\b([^>]*)>/g)) {
    const tag = match[1]!;
    if (match[0].startsWith('</')) {
      while (stack.length > 1 && stack.pop()!.tagName !== tag) {
        /* close ancestors */
      }
      continue;
    }
    const node = new BrowserNode(tag);
    for (const attribute of match[2]!.matchAll(/([\w-]+)="([^"]*)"/g))
      node.setAttribute(attribute[1]!, attribute[2]!.replaceAll('&amp;', '&'));
    node.hidden = /\bhidden\b/.test(match[2]!);
    stack.at(-1)!.append(node);
    if (node.id) nodes.set(node.id, node);
    if (!['meta', 'input', 'link', 'br', 'hr'].includes(tag)) stack.push(node);
  }
  const documentElement = walk(root).find((node) => node.tagName === 'html')!;
  const body = walk(root).find((node) => node.tagName === 'body')!;
  const document = {
    documentElement,
    body,
    createElement: (tag: string) => new BrowserNode(tag),
    getElementById: (id: string) => nodes.get(id) ?? null,
    querySelectorAll: (selector: string) => {
      const name = selector.match(/^\[([\w-]+)\]$/)?.[1];
      if (!name) throw new Error(`Unsupported selector ${selector}`);
      return walk(root).filter((node) => node.hasAttribute(name));
    },
    addEventListener: root.addEventListener.bind(root),
  };
  let location = new URL(path, 'https://postbox.test');
  const reload = vi.fn();
  const entries = [location.href];
  let position = 0;
  const events = new Map<string, Array<() => void>>();
  const emit = (event: string) => {
    for (const callback of events.get(event) ?? []) callback();
  };
  const history = {
    state: null as unknown,
    pushState: vi.fn((state: unknown, _title: string, url: string | URL) => {
      history.state = state;
      location = new URL(String(url), location);
      entries.splice(++position, entries.length, location.href);
    }),
    replaceState: vi.fn((state: unknown, _title: string, url: string | URL) => {
      history.state = state;
      location = new URL(String(url), location);
      entries[position] = location.href;
    }),
  };
  const storage = new Map([['postbox_mc_theme', 'light']]);
  const window = {
    document,
    history,
    get location() {
      return Object.assign(location, { reload });
    },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    sessionStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
    addEventListener(event: string, callback: () => void) {
      events.set(event, [...(events.get(event) ?? []), callback]);
    },
    postboxPortalShell: undefined as PortalShellNavigation | undefined,
  };
  let timerId = 0;
  const timers = new Map<number, { callback: () => unknown; delay: number }>();
  const calls: string[] = [];
  const data = snapshot();
  const unexpected: string[] = [];
  const context = {
    window,
    document,
    URL,
    URLSearchParams,
    get location() {
      return window.location;
    },
    navigator: { clipboard: { writeText: vi.fn() } },
    setTimeout(callback: () => unknown, delay: number) {
      timers.set(++timerId, { callback, delay });
      return timerId;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
    fetch: async (url: string) => {
      calls.push(url);
      let status = 200;
      let body: unknown;
      const pathname = new URL(url, location).pathname;
      const reply = replies.get(pathname);
      if (reply) return reply();
      if (pathname === '/mission-control/data') body = data;
      else if (/^\/mission-control\/runs\/[^/]+\/board$/.test(pathname))
        body = data.buckets.active[0];
      else if (pathname === '/v1/crew/now') {
        status = 401;
        body = {};
      } else if (pathname === '/v1/portal/me') {
        status = signedIn ? 200 : 401;
        body = signedIn
          ? {
              githubLogin: 'fixture-user',
              githubUserId: '42',
              role: 'operator',
              csrfToken: 'fixture-csrf',
              scopes: [],
              authorizedScopeIds: ['scope'],
              verifiedAt: data.generatedAt,
              expiresAt: '2099-01-01T00:00:00.000Z',
            }
          : {};
      } else if (pathname === '/v1/portal/keys') body = { keys: [] };
      else if (pathname === '/v1/portal/oauth-accounts') body = { accounts: [] };
      else {
        unexpected.push(url);
        status = 404;
        body = {};
      }
      return response(body, status);
    },
  };
  runInNewContext(blocks(html, 'script')[0]!, context);
  await settle();
  function dispatch(node: BrowserNode, type = 'click') {
    const event: BrowserEvent = {
      target: node,
      button: 0,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    let target: BrowserNode | null = node;
    while (target) {
      target.dispatch(type, event);
      target = target.parentElement;
    }
    return event;
  }
  return {
    nodes,
    window,
    events,
    documentElement,
    history,
    timers,
    calls,
    data,
    reload,
    unexpected,
    storage,
    replies,
    setSignedIn(value: boolean) {
      signedIn = value;
    },
    node(id: string) {
      const node = nodes.get(id);
      expect(node, `DOM contract ${id}`).toBeDefined();
      return node!;
    },
    dispatch,
    get shell() {
      return window.postboxPortalShell!;
    },
    get location() {
      return location;
    },
    travel(delta: number) {
      position += delta;
      location = new URL(entries[position]!);
      emit('popstate');
      emit('hashchange');
    },
    changeHash(hash: string) {
      location.hash = hash;
      emit('hashchange');
    },
    async poll() {
      expect(timers.size).toBe(1);
      const [id, timer] = [...timers][0]!;
      timers.delete(id);
      await timer.callback();
      await settle();
    },
  };
}

function selectedView(b: Awaited<ReturnType<typeof browser>>, view: string) {
  expect(b.shell.currentView).toBe(view);
  for (const id of views) {
    expect(b.node(`view-${id}`).hidden, `${id} visibility`).toBe(id !== view);
    expect(b.node(`tab-${id}`).getAttribute('aria-current')).toBe(id === view ? 'page' : null);
  }
}

describe('unified emitted browser script', () => {
  it.each([
    ['/mission-control', 'kanban'],
    ['/mission-control#pool', 'pool'],
    ['/mission-control#decisions', 'decisions'],
    ['/factory', 'factory'],
    ['/factory#keys', 'keys'],
    ['/factory#hosts', 'hosts'],
  ])('opens %s directly as %s with one canonical data poll', async (path, view) => {
    const h = await fixture();
    const b = await browser((await h.app.inject(path.split('#')[0]!)).body, path);
    selectedView(b, view);
    expect(b.calls.filter((url) => url === '/mission-control/data')).toHaveLength(1);
    expect(b.calls.filter((url) => url === '/v1/portal/me')).toHaveLength(1);
    expect(b.calls.some((url) => url.startsWith('/factory/'))).toBe(false);
    expect(b.unexpected).toEqual([]);
    expect([...b.timers.values()].map(({ delay }) => delay)).toEqual([3000]);
    expect(b.events.get('hashchange')).toHaveLength(1);
    expect(b.events.get('popstate')).toHaveLength(1);
    expect(b.reload).not.toHaveBeenCalled();
  });

  it('switches every view without reloading or bootstrapping twice and follows browser history', async () => {
    const b = await browser((await (await fixture()).app.inject('/factory')).body, '/factory#keys');
    const initialDataCalls = b.calls.filter((url) => url.startsWith('/mission-control/')).length;
    const notifications: string[] = [];
    b.shell.onNavigate((view) => notifications.push(view));
    for (const view of ['kanban', 'pool', 'decisions', 'factory', 'hosts'] as const) {
      expect(b.dispatch(b.node(`tab-${view}`)).defaultPrevented).toBe(true);
      selectedView(b, view);
    }
    expect(notifications).toEqual(['keys', 'kanban', 'pool', 'decisions', 'factory', 'hosts']);
    b.travel(-1);
    selectedView(b, 'factory');
    b.travel(-1);
    selectedView(b, 'decisions');
    b.travel(1);
    selectedView(b, 'factory');
    b.changeHash('#keys');
    selectedView(b, 'keys');
    await settle();
    expect(b.calls.filter((url) => url.startsWith('/mission-control/'))).toHaveLength(
      initialDataCalls,
    );
    expect(b.calls.filter((url) => url === '/v1/portal/me')).toHaveLength(10);
    expect(b.calls.filter((url) => url === '/v1/portal/keys')).toHaveLength(1);
    expect(b.calls.filter((url) => url === '/v1/portal/oauth-accounts')).toHaveLength(1);
    expect(b.history.pushState).toHaveBeenCalledTimes(5);
    expect(b.timers.size).toBe(1);
    expect(b.reload).not.toHaveBeenCalled();
  });

  it('preserves selected run/task, wave and pool filters, scroll positions and theme across Factory and polls', async () => {
    const task = `${runId}:1:1`;
    const b = await browser(
      (await (await fixture()).app.inject('/mission-control')).body,
      `/mission-control?run=${runId}&task=${encodeURIComponent(task)}&projectPath=owner%2Frepo`,
    );
    expect(b.node('inspector').textContent).toContain('Inspect wave 1 queued');
    const waveTab = withClass(b.node('board'), 'wave-tab').find((node) =>
      node.textContent.startsWith('Wave 1 ('),
    )!;
    expect(waveTab).toBeDefined();
    b.dispatch(waveTab);
    const row = () => withClass(b.node('board'), 'stages')[0]!;
    row().scrollLeft = 430;
    b.dispatch(row(), 'scroll');
    b.node('run-filter').value = 'Release';
    b.dispatch(b.node('run-filter'), 'input');
    b.dispatch(b.node('btn-pool-filter'));
    const filterLabel = b.node('btn-pool-filter').textContent;
    b.node('inspector').scrollTop = 180;
    expect(b.documentElement.getAttribute('data-theme')).toBe('light');
    b.dispatch(b.node('btn-theme'));
    expect(b.documentElement.getAttribute('data-theme')).toBe('dark');
    b.dispatch(b.node('tab-factory'));
    await b.poll();
    b.dispatch(b.node('tab-kanban'));
    selectedView(b, 'kanban');
    expect(b.location.searchParams.get('run')).toBe(runId);
    expect(b.location.searchParams.get('task')).toBe(task);
    expect(b.location.searchParams.get('projectPath')).toBe('owner/repo');
    expect(b.node('inspector').textContent).toContain('Inspect wave 1 queued');
    expect(b.node('inspector').scrollTop).toBe(180);
    expect(withClass(b.node('board'), 'stages')).toHaveLength(1);
    expect(row().scrollLeft).toBe(430);
    expect(b.node('run-filter').value).toBe('Release');
    expect(b.node('btn-pool-filter').textContent).toBe(filterLabel);
    expect(b.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(b.storage.get('postbox_mc_theme')).toBe('dark');
    expect(b.calls.every((url) => !url.startsWith('/factory/'))).toBe(true);
    expect(b.calls.filter((url) => url.startsWith('/mission-control/data'))).toEqual([
      '/mission-control/data?projectPath=owner%2Frepo',
      '/mission-control/data?projectPath=owner%2Frepo',
    ]);
    expect(b.timers.size).toBe(1);
    expect(b.reload).not.toHaveBeenCalled();
  });

  it('feeds the hosts panel from the existing snapshot loop and retains Factory link labels', async () => {
    const b = await browser(
      (await (await fixture()).app.inject('/factory')).body,
      '/factory#hosts',
    );
    expect(b.node('factory-hosts-list').textContent).toContain('Shared test host');
    expect(b.node('factory-hosts-list').textContent).toContain('Capacity: 0 / 2 slots busy');
    expect(b.node('factory-link').hidden).toBe(false);
    expect(b.node('factory-link').textContent).toBe('Factory Portal');
    b.data.contributorPool[0]!.hostLabel = 'Updated shared host';
    b.data.contributorPool[0]!.busySlots = 1;
    b.data.portalAccess = 'signed-out';
    await b.poll();
    expect(b.node('factory-hosts-list').textContent).toContain('Updated shared host');
    expect(b.node('factory-hosts-list').textContent).toContain('Capacity: 1 / 2 slots busy');
    expect(b.node('factory-link').textContent).toBe('Sign in via Factory');
    b.data.portalAccess = undefined;
    await b.poll();
    expect(b.node('factory-link').hidden).toBe(true);
    expect(b.calls.filter((url) => url.startsWith('/mission-control/data'))).toHaveLength(3);
    expect(b.calls.filter((url) => url === '/v1/portal/me')).toHaveLength(3);
    expect(b.timers.size).toBe(1);
  });

  it.each(['response', 'JSON'] as const)(
    'preserves slow resource %s reads across unchanged polls, navigation and manual refresh',
    async (phase) => {
      const keyBody = { keys: [{ label: 'Retained key' }] };
      const accountBody = { accounts: [{ profileId: 'Retained account' }] };
      const pendingKeys = deferred<ReturnType<typeof response>>();
      const pendingAccounts = deferred<ReturnType<typeof response>>();
      const keysJson = deferred<unknown>();
      const accountsJson = deferred<unknown>();
      const replies = new Map<string, () => Promise<ReturnType<typeof response>>>([
        [
          '/v1/portal/keys',
          () =>
            phase === 'response'
              ? pendingKeys.promise
              : Promise.resolve({ ...response({}), json: () => keysJson.promise }),
        ],
        [
          '/v1/portal/oauth-accounts',
          () =>
            phase === 'response'
              ? pendingAccounts.promise
              : Promise.resolve({ ...response({}), json: () => accountsJson.promise }),
        ],
      ]);
      const b = await browser(
        (await (await fixture()).app.inject('/factory')).body,
        '/factory#keys',
        true,
        replies,
      );
      for (let cycle = 0; cycle < 3; cycle++) await b.poll();
      b.dispatch(b.node('tab-hosts'));
      await settle();
      b.dispatch(b.node('tab-keys'));
      await settle();
      b.dispatch(b.node('btn-refresh'));
      await settle();
      expect(b.calls.filter((url) => url === '/v1/portal/me')).toHaveLength(7);
      for (const name of ['keys', 'accounts'])
        expect(b.node(`factory-${name}-status`).textContent).toMatch(/loading/i);
      expect(b.node('factory-hosts-list').textContent).toContain('Shared test host');

      pendingKeys.resolve(response(keyBody));
      pendingAccounts.resolve(response(accountBody));
      keysJson.resolve(keyBody);
      accountsJson.resolve(accountBody);
      await settle();
      expect(b.node('factory-keys-list').textContent).toContain('Retained key');
      expect(b.node('factory-accounts-list').textContent).toContain('Retained account');
      for (const name of ['keys', 'accounts'])
        expect(b.node(`factory-${name}-status`).textContent).not.toMatch(/loading/i);

      // Completed resources are also reused by every shared refresh/navigation entry point.
      await b.poll();
      b.dispatch(b.node('tab-factory'));
      await settle();
      b.dispatch(b.node('tab-keys'));
      b.dispatch(b.node('btn-refresh'));
      await settle();
      expect(b.node('factory-keys-list').textContent).toContain('Retained key');
      expect(b.node('factory-accounts-list').textContent).toContain('Retained account');
      expect(b.calls.filter((url) => url === '/v1/portal/keys')).toHaveLength(1);
      expect(b.calls.filter((url) => url === '/v1/portal/oauth-accounts')).toHaveLength(1);
      expect(b.timers.size).toBe(1);
      expect(b.reload).not.toHaveBeenCalled();
    },
  );

  it.each(['navigation', 'poll', 'refresh'] as const)(
    'revalidates session loss during %s, exposes sign-in and clears caches before re-login',
    async (trigger) => {
      const b = await browser(
        (await (await fixture()).app.inject('/factory')).body,
        '/factory#keys',
        true,
        new Map([
          ['/v1/portal/keys', async () => response({ keys: [{ label: 'Old key' }] })],
          [
            '/v1/portal/oauth-accounts',
            async () => response({ accounts: [{ profileId: 'Old account' }] }),
          ],
        ]),
      );
      expect(b.node('factory-keys-list').textContent).toContain('Old key');
      expect(b.node('factory-accounts-list').textContent).toContain('Old account');
      expect(b.node('factory-hosts-list').textContent).toContain('Shared test host');
      b.setSignedIn(false);
      b.data.portalAccess = 'signed-out';
      const identityCalls = b.calls.filter((url) => url === '/v1/portal/me').length;
      if (trigger === 'navigation') b.dispatch(b.node('factory-link'));
      else if (trigger === 'poll') await b.poll();
      else b.dispatch(b.node('btn-refresh'));
      await settle();
      expect(b.calls.filter((url) => url === '/v1/portal/me')).toHaveLength(identityCalls + 1);
      for (const name of ['keys', 'accounts', 'hosts']) {
        expect(b.node(`factory-${name}-list`).childElementCount).toBe(0);
        expect(b.node(`factory-${name}-status`).textContent).toMatch(/sign in/i);
      }
      expect(b.node('factory-badge-login').textContent).toBe('');
      b.dispatch(b.node('factory-link'));
      await settle();
      selectedView(b, 'factory');
      expect(b.node('factory-panel-signin').hidden).toBe(false);
      expect(b.node('factory-panel-session').hidden).toBe(true);

      b.setSignedIn(true);
      b.replies.set('/v1/portal/keys', async () => response({ keys: [{ label: 'New key' }] }));
      b.replies.set('/v1/portal/oauth-accounts', async () =>
        response({ accounts: [{ profileId: 'New account' }] }),
      );
      b.dispatch(b.node('tab-keys'));
      await settle();
      expect(b.node('factory-badge-login').textContent).toBe('fixture-user');
      expect(b.node('factory-keys-list').textContent).toContain('New key');
      expect(b.node('factory-keys-list').textContent).not.toContain('Old key');
      expect(b.node('factory-accounts-list').textContent).toContain('New account');
      expect(b.node('factory-accounts-list').textContent).not.toContain('Old account');
      expect(b.calls.filter((url) => url === '/v1/portal/keys')).toHaveLength(2);
      expect(b.calls.filter((url) => url === '/v1/portal/oauth-accounts')).toHaveLength(2);
      b.dispatch(b.node('tab-hosts'));
      await settle();
      expect(b.node('factory-hosts-list').childElementCount).toBe(0);
      expect(b.node('factory-hosts-status').textContent).toMatch(/unavailable/i);
      b.data.portalAccess = 'observer';
      b.data.contributorPool[0]!.hostLabel = 'New authorized host';
      await b.poll();
      expect(b.node('factory-hosts-list').textContent).toContain('New authorized host');
      expect(b.timers.size).toBe(1);
      expect(b.reload).not.toHaveBeenCalled();
    },
  );

  it('discards pre-expiry resource responses and JSON after navigation signs the same user in again', async () => {
    const pendingKeys = deferred<ReturnType<typeof response>>();
    const pendingAccountsJson = deferred<unknown>();
    const b = await browser(
      (await (await fixture()).app.inject('/factory')).body,
      '/factory#keys',
      true,
      new Map([
        ['/v1/portal/keys', () => pendingKeys.promise],
        [
          '/v1/portal/oauth-accounts',
          async () => ({ ...response({}), json: () => pendingAccountsJson.promise }),
        ],
      ]),
    );
    b.setSignedIn(false);
    await b.poll();
    b.dispatch(b.node('factory-link'));
    await settle();
    expect(b.node('factory-panel-signin').hidden).toBe(false);
    b.setSignedIn(true);
    b.replies.set('/v1/portal/keys', async () => response({ keys: [{ label: 'Current key' }] }));
    b.replies.set('/v1/portal/oauth-accounts', async () =>
      response({ accounts: [{ profileId: 'Current account' }] }),
    );
    b.dispatch(b.node('tab-keys'));
    await settle();
    pendingKeys.resolve(response({ keys: [{ label: 'Stale key' }] }));
    pendingAccountsJson.resolve({ accounts: [{ profileId: 'Stale account' }] });
    await settle();
    expect(b.node('factory-keys-list').textContent).toContain('Current key');
    expect(b.node('factory-keys-list').textContent).not.toContain('Stale key');
    expect(b.node('factory-accounts-list').textContent).toContain('Current account');
    expect(b.node('factory-accounts-list').textContent).not.toContain('Stale account');
    expect(b.node('factory-hosts-list').childElementCount).toBe(0);
    expect(b.calls.filter((url) => url === '/v1/portal/keys')).toHaveLength(2);
    expect(b.calls.filter((url) => url === '/v1/portal/oauth-accounts')).toHaveLength(2);
    expect(b.timers.size).toBe(1);
  });

  it('loads a deep-linked board from the canonical base while the URL remains Factory', async () => {
    const archivedRun = '01J00000000000000000000001';
    const b = await browser(
      (await (await fixture()).app.inject('/factory')).body,
      `/factory?run=${archivedRun}&projectPath=owner%2Frepo#hosts`,
    );
    expect(b.calls).toContain('/mission-control/data?projectPath=owner%2Frepo');
    expect(b.calls).toContain(
      `/mission-control/runs/${archivedRun}/board?projectPath=owner%2Frepo`,
    );
    expect(b.location.pathname).toBe('/factory');
    expect(b.location.hash).toBe('#hosts');
    expect(b.unexpected).toEqual([]);
    expect(b.timers.size).toBe(1);
  });

  it.each(['/mission-control#kanban', '/mission-control/#kanban'])(
    'replaces the same-view alias %s so Back cannot restore a stale task selection',
    async (alias) => {
      const b = await browser(
        (await (await fixture()).app.inject('/mission-control')).body,
        `/mission-control?run=${runId}&task=${encodeURIComponent(`${runId}:1:1`)}#pool`,
      );
      const notifications: string[] = [];
      b.shell.onNavigate((view) => notifications.push(view));
      const kanban = b.node('tab-kanban');
      // Enter through a supported alias, leaving a previous view for the Back button.
      kanban.setAttribute('href', alias);
      b.dispatch(kanban);
      expect(b.location.hash).toBe('#kanban');
      kanban.setAttribute('href', '/mission-control');
      b.dispatch(kanban);
      expect(b.location.pathname + b.location.hash).toBe('/mission-control');

      const task = b.data.buckets.active[0]!.tasks[2]!;
      b.dispatch(
        withClass(b.node('board'), 'card').find((node) => node.textContent.includes(task.title))!,
      );
      expect(b.node('inspector').textContent).toContain(task.description);
      expect(b.location.searchParams.get('task')).toBe(task.taskId);

      b.travel(-1);
      expect(b.location.searchParams.get('task')).toBe(task.taskId);
      selectedView(b, 'pool');
      b.travel(1);
      selectedView(b, 'kanban');
      expect(b.location.searchParams.get('run')).toBe(runId);
      expect(b.location.searchParams.get('task')).toBe(task.taskId);
      expect(b.node('inspector').textContent).toContain(task.description);
      expect(b.history.pushState).toHaveBeenCalledTimes(1);
      expect(notifications).toEqual(['pool', 'kanban', 'pool', 'kanban']);
      expect(b.events.get('popstate')).toHaveLength(1);
      expect(b.events.get('hashchange')).toHaveLength(1);
      expect(b.calls.filter((url) => url === '/mission-control/data')).toHaveLength(1);
      expect(b.timers.size).toBe(1);
      expect(b.reload).not.toHaveBeenCalled();
    },
  );

  it('keeps a changed run and task selected when Back and Forward cross earlier view entries', async () => {
    const b = await browser(
      (await (await fixture()).app.inject('/mission-control')).body,
      `/mission-control?run=${runId}&task=${encodeURIComponent(`${runId}:1:1`)}`,
    );
    const secondRun = '01J00000000000000000000002';
    const secondBoard = structuredClone(b.data.buckets.active[0]!);
    secondBoard.runId = secondRun;
    secondBoard.title = 'Second release';
    for (const task of secondBoard.tasks) {
      task.taskId = task.taskId.replace(runId, secondRun);
      task.description = `Second ${task.description}`;
    }
    b.data.buckets.active.push(secondBoard);
    await b.poll();
    b.dispatch(b.node('tab-factory'));
    b.dispatch(b.node('tab-kanban'));
    b.dispatch(
      withClass(b.node('running'), 'run').find((node) => node.dataset.runId === secondRun)!,
    );
    await settle();
    const task = secondBoard.tasks[1]!;
    b.dispatch(
      withClass(b.node('board'), 'card').find((node) => node.textContent.includes(task.title))!,
    );
    expect(b.location.searchParams.get('run')).toBe(secondRun);
    expect(b.location.searchParams.get('task')).toBe(task.taskId);
    b.travel(-1);
    selectedView(b, 'factory');
    b.travel(-1);
    selectedView(b, 'kanban');
    expect(b.location.searchParams.get('run')).toBe(secondRun);
    expect(b.location.searchParams.get('task')).toBe(task.taskId);
    expect(b.node('inspector').textContent).toContain(task.description);
    b.travel(1);
    selectedView(b, 'factory');
    b.travel(1);
    selectedView(b, 'kanban');
    expect(b.location.searchParams.get('run')).toBe(secondRun);
    expect(b.location.searchParams.get('task')).toBe(task.taskId);
    expect(b.timers.size).toBe(1);
    expect(b.reload).not.toHaveBeenCalled();
  });

  it('never sends portal requests on a legacy document, even while switching Mission Control views', async () => {
    const b = await browser(
      (await (await fixture(false)).app.inject('/mission-control')).body,
      '/mission-control',
    );
    for (const view of ['pool', 'decisions', 'kanban'] as const) b.dispatch(b.node(`tab-${view}`));
    await b.poll();
    expect(b.calls.some((url) => url.startsWith('/v1/portal/'))).toBe(false);
    expect(b.shell.navigate('factory')).toBe(false);
    expect(b.timers.size).toBe(1);
    expect(b.unexpected).toEqual([]);
  });
});
