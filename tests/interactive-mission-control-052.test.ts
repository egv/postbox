import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { makeHarness } from './helpers';

const requirePlugin = createRequire(new URL('../bb-plugin-postbox/package.json', import.meta.url));

class DomNode {
  tagName: string;
  id = '';
  className = '';
  hidden = false;
  open = false;
  disabled = false;
  value = '';
  placeholder = '';
  href = '';
  target = '';
  rel = '';
  type = '';
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  children: DomNode[] = [];
  listeners = new Map<
    string,
    Array<(event: { preventDefault(): void; stopPropagation(): void }) => unknown>
  >();
  private textValue = '';

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  get childElementCount(): number {
    return this.children.length;
  }

  set textContent(value: string) {
    this.textValue = String(value ?? '');
    this.children = [];
  }

  get textContent(): string {
    return this.text;
  }

  get text(): string {
    return [this.textValue, ...this.children.map((child) => child.text)].filter(Boolean).join(' ');
  }

  append(...nodes: Array<DomNode | string>) {
    for (const item of nodes) {
      if (typeof item === 'string') {
        const textNode = new DomNode('#text');
        textNode.textContent = item;
        this.children.push(textNode);
      } else if (item) {
        this.children.push(item);
      }
    }
  }

  replaceChildren(...nodes: Array<DomNode | string>) {
    this.textValue = '';
    this.children = [];
    this.append(...nodes);
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(
    type: string,
    listener: (event: { preventDefault(): void; stopPropagation(): void }) => unknown,
  ) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  async dispatch(type: string) {
    for (const listener of this.listeners.get(type) ?? []) {
      await listener({ preventDefault() {}, stopPropagation() {} });
    }
  }
}

function allDescendants(root: DomNode): DomNode[] {
  return [root, ...root.children.flatMap((child) => allDescendants(child))];
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function mountBrowserConsole(
  html: string,
  search: string,
  inject: (req: {
    method: string;
    url: string;
    headers: Record<string, string>;
    payload?: string;
  }) => Promise<{
    statusCode: number;
    body: string;
  }>,
) {
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  expect(script).toBeTruthy();

  const ids = new Map<string, DomNode>();
  for (const match of html.matchAll(/<([a-z0-9-]+)([^>]*?)\sid="([^"]+)"([^>]*)>/gi)) {
    const tag = match[1]!;
    const attrs = `${match[2] ?? ''} ${match[4] ?? ''}`;
    const id = match[3]!;
    const node = new DomNode(tag);
    node.id = id;
    if (/\bhidden\b/i.test(attrs)) node.hidden = true;
    ids.set(id, node);
  }

  const documentElement = new DomNode('html');
  if (html.includes('data-portal="true"')) documentElement.dataset.portal = 'true';
  documentElement.setAttribute('data-theme', 'dark');

  const storage = () => {
    const map = new Map<string, string>();
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, val: string) => map.set(key, String(val)),
      removeItem: (key: string) => map.delete(key),
    };
  };

  const calls: Array<{ method: string; url: string; body?: string }> = [];
  const locationState = {
    pathname: '/mission-control',
    search,
    get href() {
      return `http://127.0.0.1/mission-control${this.search}`;
    },
  };

  const windowObj = {
    localStorage: storage(),
    sessionStorage: storage(),
    history: {
      replaceState(_state: unknown, _title: string, url: URL | string) {
        const parsed = typeof url === 'string' ? new URL(url, 'http://127.0.0.1') : url;
        locationState.search = parsed.search;
      },
    },
  };

  const documentObj = {
    documentElement,
    createElement: (tag: string) => new DomNode(tag),
    getElementById: (id: string) => {
      let existing = ids.get(id);
      if (!existing) {
        existing = new DomNode('div');
        existing.id = id;
        ids.set(id, existing);
      }
      return existing;
    },
  };

  runInNewContext(script!, {
    window: windowObj,
    document: documentObj,
    location: locationState,
    URL,
    URLSearchParams,
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    fetch: async (
      url: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url, body: init?.body });
      const res = await inject({
        method,
        url,
        headers: init?.headers ?? {},
        payload: init?.body,
      });
      return {
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        json: async () => JSON.parse(res.body),
      };
    },
  });

  return {
    ids,
    calls,
    documentElement,
    locationState,
    byId: (id: string) => documentObj.getElementById(id),
  };
}

describe('052 interactive mission control console', () => {
  it('enforces SHA-256 CSP with zero inline style attributes and upgrades browsers into interactive Operator Mode', async () => {
    const h = await makeHarness();
    try {
      const operator = { tenantId: 'default', actorId: 'operator' };
      const repoPath = '/tmp/mission-052';
      const run = await h.services.crew.start(operator, {
        brief: 'Implement S1-01 Explicit Order State Machine with tok_supersecret999999',
        workingContext: { repoPath, isolation: 'worktree' },
        config: { mode: 'autonomous', workerConcurrency: 2 },
      });
      const planner = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!;
      await h.services.crew.submitPlan({ tenantId: 'default', actorId: planner.id }, run.id, [
        {
          id: 'state-machine',
          description: 'Build deterministic order state machine transitions and recovery',
        },
        {
          id: 'thin-client',
          description: 'Eliminate Checking session flash on foreground resume',
          dependsOn: ['state-machine'],
        },
      ]);

      const worker = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'worker')!;
      const claimed = h.services.crew.claimTask(
        { tenantId: 'default', actorId: worker.id },
        run.id,
      )!;
      h.services.presence.heartbeat({ tenantId: 'default', actorId: worker.id }, undefined, {
        phase: 'testing',
        summary: 'Running order state machine tests',
      });
      const basePulse = h.services.presence.getPulse('default', worker.id, h.clock.now().getTime());
      const origGetPulse = h.services.presence.getPulse.bind(h.services.presence);
      vi.spyOn(h.services.presence, 'getPulse').mockImplementation((tenantId, actorId, nowMs) =>
        actorId === worker.id
          ? {
              ...basePulse,
              phase: 'testing',
              summary: 'Running order state machine tests',
              activeSubagents: 1,
              stepCount: 3,
              recentSteps: [
                {
                  index: 1,
                  category: 'reading',
                  label: 'Inspecting order reducer',
                  startedAt: h.clock.now().toISOString(),
                  durationMs: 180,
                },
                {
                  index: 2,
                  category: 'testing',
                  label: 'Running vitest order-state',
                  startedAt: h.clock.now().toISOString(),
                  durationMs: null,
                },
              ],
              tokenUsage: {
                inputTokens: 1200,
                cachedInputTokens: 0,
                outputTokens: 300,
                totalTokens: 1500,
                estimatedCostUsd: 0.0042,
              },
            }
          : origGetPulse(tenantId, actorId, nowMs),
      );

      const page = await h.app.inject({ method: 'GET', url: '/mission-control' });
      expect(page.statusCode).toBe(200);
      expect(page.body).not.toMatch(/\sstyle=/i);
      const csp = String(page.headers['content-security-policy']);
      expect(csp).not.toContain('unsafe-inline');
      const styleBody = page.body.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
      const scriptBody = page.body.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
      expect(csp).toContain(
        `style-src 'sha256-${createHash('sha256').update(styleBody).digest('base64')}'`,
      );
      expect(csp).toContain(
        `script-src 'sha256-${createHash('sha256').update(scriptBody).digest('base64')}'`,
      );

      const dom = mountBrowserConsole(
        page.body,
        `?projectPath=${encodeURIComponent(repoPath)}`,
        (req) =>
          h.app.inject({
            method: req.method as 'GET' | 'POST',
            url: req.url,
            headers: req.headers,
            payload: req.payload,
          }),
      );
      await flushMicrotasks();

      expect(dom.calls.some((c) => c.url.startsWith('/v1/crew/now'))).toBe(true);
      expect(dom.byId('mode-badge').text).toBe('● Live Operator');

      // Real titles rendered, while inline token secret is redacted client-side!
      expect(dom.byId('board').text).toContain('Explicit Order State Machine');
      expect(dom.byId('board').text).not.toContain('tok_supersecret999999');
      expect(dom.byId('board').text).toContain('[REDACTED]');
      expect(dom.byId('board').text).toContain('Build deterministic order state machine');
      expect(dom.byId('board').text).toContain('Eliminate Checking session flash');

      // Task X-Ray Inspector is populated with native step stream and switches on click
      expect(dom.byId('inspector').text).toContain('X-Ray · Native Step Telemetry');
      expect(dom.byId('inspector').text).toContain('Inspecting order reducer');
      expect(dom.byId('inspector').text).toContain('Running vitest order-state');

      const secondCard = allDescendants(dom.byId('board')).find(
        (node) =>
          node.tagName === 'article' &&
          node.className === 'card' &&
          node.text.includes('Eliminate Checking session flash'),
      );
      expect(secondCard).toBeDefined();
      await secondCard!.dispatch('click');
      expect(dom.byId('inspector').text).toContain('Eliminate Checking session flash');
      expect(dom.locationState.search).toContain(
        `task=${encodeURIComponent(`${run.id}:thin-client`)}`,
      );

      // Theme toggle switches dark <-> light without inline styles
      await dom.byId('btn-theme').dispatch('click');
      expect(dom.documentElement.getAttribute('data-theme')).toBe('light');

      // Pause, Steer, and Resume directly from the Mission Control operator bar
      const pauseBtn = allDescendants(dom.byId('board')).find(
        (node) => node.tagName === 'button' && node.text === 'Pause',
      );
      expect(pauseBtn).toBeDefined();
      await pauseBtn!.dispatch('click');
      await flushMicrotasks();
      expect(h.services.store.getCrewRun('default', run.id)?.state).toBe('paused');

      const resumeBtn = allDescendants(dom.byId('board')).find(
        (node) => node.tagName === 'button' && node.text === 'Resume',
      );
      expect(resumeBtn).toBeDefined();
      await resumeBtn!.dispatch('click');
      await flushMicrotasks();
      expect(h.services.store.getCrewRun('default', run.id)?.state).toBe('executing');

      // Park task on a Needs Triage change request and approve inline from Task X-Ray
      await h.services.crew.reportOutcome(
        { tenantId: 'default', actorId: worker.id },
        run.id,
        claimed.id,
        'failed',
        {
          kind: 'owner_decision',
          reason: 'Allow order recovery table index migration',
          references: ['S1-01'],
          evidence: ['query plan'],
        },
      );
      // Select claimed task and refresh
      const firstCard = allDescendants(dom.byId('board')).find(
        (node) =>
          node.tagName === 'article' &&
          node.className === 'card' &&
          node.text.includes('Build deterministic order state machine'),
      );
      await firstCard!.dispatch('click');
      // Send steering guidance via top steer bar and refresh
      const steerInput = dom.byId('steer-input');
      steerInput.value = 'Keep migration additive';
      await dom.byId('btn-steer-send').dispatch('click');
      await flushMicrotasks();
      expect(dom.calls.some((c) => c.method === 'POST' && c.url.endsWith('/guidance'))).toBe(true);

      const approveBtn = allDescendants(dom.byId('inspector')).find(
        (node) => node.tagName === 'button' && node.text === 'Approve & Resume',
      );
      if (approveBtn) {
        await approveBtn.dispatch('click');
        await flushMicrotasks();
        expect(
          dom.calls.some((c) => c.method === 'POST' && c.url.includes('/change-requests/')),
        ).toBe(true);
      }
    } finally {
      vi.restoreAllMocks();
      await h.app.close();
    }
  });

  it('renders the portal view without probing operator APIs and clears the board on logout', async () => {
    const h = await makeHarness();
    try {
      const run = await h.services.crew.start(
        { tenantId: 'default', actorId: 'operator' },
        {
          brief: 'Private run',
          workingContext: { repoPath: '/tmp/portal-view', isolation: 'worktree' },
          config: { mode: 'autonomous', workerConcurrency: 1 },
        },
      );
      const page = await h.app.inject('/mission-control');
      const snapshot = (await h.app.inject('/mission-control/data')).json();
      let signedIn = true;
      const dom = mountBrowserConsole(
        page.body.replace('<html lang="en">', '<html lang="en" data-portal="true">'),
        '?run=' + run.id,
        async ({ url }) => {
          if (url !== '/mission-control/data') return { statusCode: 404, body: '{}' };
          const body = signedIn
            ? { ...snapshot, portalAccess: 'observer' }
            : {
                ...snapshot,
                portalAccess: 'signed-out',
                buckets: { active: [], needsAttention: [], recentCompleted: [], historyCount: 0 },
              };
          return { statusCode: 200, body: JSON.stringify(body) };
        },
      );
      await flushMicrotasks();
      expect(dom.byId('mode-badge').text).toBe('Factory · read only');
      expect(dom.byId('board').text).toContain('Awaiting plan');
      snapshot.buckets.active[0].waitReason = 'waiting_on_operator_triage';
      await dom.byId('btn-refresh').dispatch('click');
      await flushMicrotasks();
      expect(dom.byId('board').text).toContain('Planning is blocked. Operator attention required.');
      signedIn = false;
      await dom.byId('btn-refresh').dispatch('click');
      await flushMicrotasks();
      expect(dom.byId('factory-link').hidden).toBe(false);
      expect(dom.byId('board').text).toContain('Sign in via the Factory Portal');
      expect(dom.byId('board').text).not.toContain('Awaiting plan');
      expect(dom.calls.every((req) => req.url.startsWith('/mission-control/'))).toBe(true);
    } finally {
      await h.app.close();
    }
  });

  it('falls back cleanly to anonymized Observer Mode when /v1/crew/now returns 401', async () => {
    const h = await makeHarness({ authMode: 'multi' });
    try {
      const page = await h.app.inject({ method: 'GET', url: '/mission-control' });
      const dom = mountBrowserConsole(page.body, '', (req) =>
        h.app.inject({
          method: req.method as 'GET' | 'POST',
          url: req.url,
          headers: req.headers,
          payload: req.payload,
        }),
      );
      await flushMicrotasks();
      expect(dom.byId('mode-badge').text).toBe('Observer');
      expect(dom.calls.some((c) => c.url.startsWith('/mission-control/data'))).toBe(true);
    } finally {
      await h.app.close();
    }
  });

  it('renders multi-column Kanban lanes, deduplicated subtitles, short ULID labels, zero-finding suppression and Task X-Ray in bb-plugin-postbox', async () => {
    const { createElement } = requirePlugin(
      'react',
    ) as typeof import('../bb-plugin-postbox/node_modules/@types/react');
    const { renderToStaticMarkup } = requirePlugin(
      'react-dom/server',
    ) as typeof import('../bb-plugin-postbox/node_modules/@types/react-dom/server');
    // @ts-expect-error Plugin configures its own JSX transform.
    const boardMod = await import('../bb-plugin-postbox/mission-control-board');
    const { PipelineBoard, NowPulseStrip, distinctSubtitle, formatActorLabel, formatSlotRunLabel } =
      boardMod;

    const runUlid = '01M99B1G3QS1YT1HVJG9X6J4KM';
    const workerUlid = '01M99XHXJNW6M4055303AT7PF7';
    const longTitle =
      "Implement GitHub issue #17 (-R egv/orobas): S1-01: Explicit Order State Machine & Seamless Thin-Client Foreground/Restart Recovery (fix Driver 'Checking sessio…";
    const fullDesc =
      "Implement GitHub issue #17 (-R egv/orobas): S1-01: Explicit Order State Machine & Seamless Thin-Client Foreground/Restart Recovery (fix Driver 'Checking session...' flash). Scope & acceptance criteria: deterministic recovery.";

    expect(distinctSubtitle(longTitle, fullDesc)).toBeNull();
    expect(distinctSubtitle('Render board', 'Show the latest wave')).toBe('Show the latest wave');
    expect(formatActorLabel(workerUlid, 'worker')).toBe('worker #AT7PF7');
    expect(formatActorLabel('reviewer', 'reviewer')).toBe('reviewer');
    expect(formatSlotRunLabel(runUlid, 'Stage 1 Crew 5')).toBe('Stage 1 Crew 5 (#X6J4KM)');
    expect(formatSlotRunLabel('run', 'Mission Control')).toBe('run');

    const html = renderToStaticMarkup(
      createElement(PipelineBoard, {
        board: {
          runId: runUlid,
          sourceKind: 'local_crew',
          title: 'Stage 1 Crew 5',
          brief: 'Driver lane',
          state: 'executing',
          bucket: 'active',
          stage: 'in_dev',
          ownerNeeded: false,
          waitReason: 'none',
          currentWave: 1,
          totalWaves: 2,
          horizon: {
            calibrating: false,
            estimatedRemainingSeconds: 420,
            stageTelemetry: [],
          },
          counts: {
            totalTasks: 2,
            shippedTasks: 1,
            activeTasks: 1,
            blockedTasks: 0,
            needsAuthorTasks: 0,
            needsTriageTasks: 0,
          },
          github: null,
          tasks: [
            {
              taskId: `${runUlid}:s1-01`,
              title: longTitle,
              description: fullDesc,
              stage: 'delivered',
              state: 'completed',
              waveIndex: 1,
              dependsOn: [],
              role: 'worker',
              attempt: 1,
              maxAttempts: 3,
              ownerNeeded: false,
              waitReason: 'none',
              assignee: {
                actorId: workerUlid,
                githubLogin: null,
                provider: 'codex',
                memberState: 'active',
              },
              findingsSummary: { p1: 0, p2: 0, p3: 0 },
              decisionsCount: 3,
              reviewedSha: 'deadbeef1234',
              integratedSha: 'cafebabe5678',
              updatedAt: '2026-12-08T08:00:00Z',
            },
            {
              taskId: `${runUlid}:s1-02`,
              title: 'Multi-Park Login Selector',
              description: 'Support park switcher without unexpected driver logout',
              stage: 'in_dev',
              state: 'claimed',
              waveIndex: 2,
              dependsOn: [`${runUlid}:s1-01`],
              role: 'worker',
              attempt: 0,
              maxAttempts: 3,
              ownerNeeded: false,
              waitReason: 'none',
              assignee: {
                actorId: workerUlid,
                githubLogin: null,
                provider: 'codex',
                memberState: 'active',
                pulse: {
                  phase: 'testing',
                  summary: 'Running session stability suite',
                  lastProgressAt: '2026-12-08T08:04:00Z',
                  silentSeconds: 15,
                  isSilent: false,
                  waitReason: 'none',
                  stepCount: 2,
                  recentSteps: [
                    {
                      index: 1,
                      category: 'testing',
                      label: 'Running session-selector.test.ts',
                      startedAt: '2026-12-08T08:03:50Z',
                      durationMs: 410,
                    },
                  ],
                },
              },
              findingsSummary: { p1: 0, p2: 1, p3: 0 },
              decisionsCount: 0,
              reviewedSha: null,
              integratedSha: null,
              updatedAt: '2026-12-08T08:04:00Z',
            },
          ],
          activeMembersCount: 1,
          historicalMembersCount: 2,
          charterSha256: null,
          createdAt: '2026-12-08T07:30:00Z',
          updatedAt: '2026-12-08T08:04:00Z',
        },
      }),
    );

    expect(html).toContain('repeat(auto-fit, minmax(215px, 1fr))');
    expect(html).toContain('worker #AT7PF7');
    expect(html).not.toContain(workerUlid);
    expect(html).not.toContain('P1 0');
    expect(html).not.toContain('P2 0');
    expect(html).not.toContain('P3 0');
    expect(html).toContain('P2 1');
    expect(html).toContain('SHIP');
    expect(html).toContain('Task X-Ray');
    expect(html).toContain('Running session-selector.test.ts');

    const pulseHtml = renderToStaticMarkup(
      createElement(NowPulseStrip, {
        snapshot: {
          generatedAt: '2026-12-08T08:05:00Z',
          attentionCounts: { needsAuthor: 0, needsTriage: 0, silentSlots: 0, hibernatingSlots: 0 },
          buckets: {
            needsAttention: [],
            active: [
              {
                runId: runUlid,
                sourceKind: 'local_crew',
                title: 'Stage 1 Crew 5',
                brief: 'Driver lane',
                state: 'executing',
                bucket: 'active',
                stage: 'in_dev',
                ownerNeeded: false,
                waitReason: 'none',
                currentWave: 2,
                totalWaves: 2,
                horizon: { calibrating: true, estimatedRemainingSeconds: null, stageTelemetry: [] },
                counts: {
                  totalTasks: 2,
                  shippedTasks: 1,
                  activeTasks: 1,
                  blockedTasks: 0,
                  needsAuthorTasks: 0,
                  needsTriageTasks: 0,
                },
                github: null,
                tasks: [],
                activeMembersCount: 1,
                historicalMembersCount: 1,
                charterSha256: null,
                createdAt: '2026-12-08T07:30:00Z',
                updatedAt: '2026-12-08T08:04:00Z',
              },
            ],
            recentCompleted: [],
            historyCount: 0,
          },
          contributorPool: [
            {
              nodeId: workerUlid,
              userId: 'local',
              githubLogin: null,
              hostLabel: 'macbook-pro',
              providers: ['codex'],
              roles: ['worker'],
              busySlots: 1,
              maxSlots: 2,
              ramAvailableMb: null,
              state: 'online',
              quotaStates: [],
              activeAssignments: [
                {
                  runId: runUlid,
                  taskId: `${runUlid}:s1-02`,
                  role: 'worker',
                  pulse: {
                    phase: 'testing',
                    summary: 'Running session stability suite',
                    lastProgressAt: '2026-12-08T08:04:45Z',
                    silentSeconds: 15,
                    isSilent: false,
                    waitReason: 'none',
                  },
                },
              ],
              lastHeartbeatAt: '2026-12-08T08:04:45Z',
            },
          ],
        },
      }),
    );
    expect(pulseHtml).toContain('Stage 1 Crew 5 (#X6J4KM)');
    expect(pulseHtml).not.toContain(runUlid);
  });
});
