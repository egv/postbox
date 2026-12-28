import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/config';
import type { CrossCrewSummary } from '../src/contracts/mission-control';
import { newId } from '../src/domain/ids';
import { httpStatusForCode, PostboxError } from '../src/domain/errors';
import { registerMissionControlWebRoutes } from '../src/http/routes/mission-control-web';
import type { PortalSessionGuard } from '../src/http/routes/factory-portal';
import { makeHarness, type TestHarness } from './helpers';
import { envelope, hash, sharedHarness, tenant, tokens } from './helpers/shared-026';
import { coordinationHarness, renewal, type Assignment } from './helpers/shared-026.coordination';
import { githubHarness } from './helpers/shared-026.github';

let h: TestHarness | undefined;
afterEach(async () => {
  await h?.app.close();
  h = undefined;
});

class ElementFixture {
  readonly dataset: Record<string, string> = {};
  readonly children: Array<ElementFixture | string> = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Array<() => void>>();
  className = '';
  hidden = false;
  private parent?: ElementFixture;
  private offset = 0;
  textContent: string | number = '';
  constructor(private readonly attachedRoot = false) {}
  get childNodes() {
    return this.children;
  }
  get elements(): ElementFixture[] {
    return this.children.filter((child) => child instanceof ElementFixture);
  }
  // Model attachment, hiding and scroll clamping; this is not browser layout/touch evidence.
  get hasLayout(): boolean {
    return !this.hidden && (this.parent ? this.parent.hasLayout : this.attachedRoot);
  }
  get clientWidth() {
    return this.hasLayout ? 320 : 0;
  }
  get scrollWidth() {
    if (!this.hasLayout) return 0;
    return this.className === 'stages'
      ? Math.max(this.clientWidth, this.elements.length * 200)
      : this.clientWidth;
  }
  get scrollLeft() {
    return this.hasLayout ? this.offset : 0;
  }
  set scrollLeft(value: number) {
    this.offset = Math.max(0, Math.min(value, this.scrollWidth - this.clientWidth));
  }
  get childElementCount() {
    return this.children.length;
  }
  get text(): string {
    return (
      String(this.textContent) +
      this.children.map((child) => (typeof child === 'string' ? child : child.text)).join(' ')
    );
  }
  append(...children: Array<ElementFixture | string>) {
    for (const child of children) if (child instanceof ElementFixture) child.parent = this;
    this.children.push(...children);
  }
  replaceChildren(...children: Array<ElementFixture | string>) {
    for (const child of this.elements) child.parent = undefined;
    this.children.splice(0);
    this.append(...children);
  }
  addEventListener(event: string, listener: () => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  fire(event: string) {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
}

const stageKeys = ['clarifying', 'queued', 'in_dev', 'in_review', 'in_qa', 'delivered'];
const stageLabels = ['Clarifying', 'Queued', 'In Dev', 'Code Review', 'QA', 'Delivered'];
const descendants = (node: ElementFixture, className: string): ElementFixture[] =>
  node.elements.flatMap((child) => [
    ...(child.className.split(' ').includes(className) ? [child] : []),
    ...descendants(child, className),
  ]);

function mixedWaveBoard(runId: string) {
  const task = (waveIndex: number, stage: string, index = 0) => ({
    taskId: `${runId}:${waveIndex}:${stage}:${index}`,
    title: `Synthetic Wave ${waveIndex} ${stage} card ${index}: ${'long readable task text '.repeat(8)}`,
    description: 'Synthetic task inspection details with additional context.',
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
    assignee: {
      actorId: 'synthetic-contributor-with-a-long-display-name',
      provider: 'synthetic-provider',
      host: 'synthetic-host-with-a-long-display-name',
    },
    waitDiagnostic:
      stage === 'queued'
        ? { detail: 'SyntheticPendingDependency'.repeat(12), dependencyIds: [] }
        : null,
  });
  const tasks = [
    ...[0, 1, 2].map((index) => task(5, 'delivered', index)),
    ...[6, 7].flatMap((wave) => stageKeys.map((stage) => task(wave, stage))),
  ];
  return {
    runId,
    title: `Synthetic mixed waves ${runId}`,
    state: 'executing',
    bucket: 'active',
    currentWave: 6,
    totalWaves: 7,
    horizon: { calibrating: true, stageTelemetry: [] },
    counts: { shippedTasks: 5, totalTasks: tasks.length },
    tasks,
  };
}

async function syntheticDashboard(page: string) {
  const boards = [mixedWaveBoard('synthetic-run-a'), mixedWaveBoard('synthetic-run-b')];
  const nodes = new Map<string, ElementFixture>();
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, new ElementFixture(true));
    return nodes.get(id)!;
  };
  node('view-kanban').append(node('board'));
  const root = new ElementFixture();
  root.dataset.portal = 'true';
  let poll: () => Promise<void>;
  let onRefresh = () => {};
  const refreshing = (action: () => void) =>
    new Promise<void>((done) => {
      onRefresh = done;
      action();
    });
  await refreshing(() =>
    runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)![1]!, {
      URLSearchParams,
      window: {},
      location: { pathname: '/mission-control', search: '?run=synthetic-run-a' },
      document: {
        documentElement: root,
        getElementById: node,
        createElement: () => new ElementFixture(),
      },
      clearTimeout: () => undefined,
      setTimeout: (callback: () => Promise<void>, delay: number) => {
        expect(delay).toBe(3000);
        poll = callback;
        onRefresh();
      },
      fetch: async (url: string) => {
        expect(url).toBe('/mission-control/data');
        return {
          ok: true,
          status: 200,
          json: () => ({
            generatedAt: '2026-01-01T00:00:00.000Z',
            buckets: {
              needsAttention: [],
              active: structuredClone(boards),
              recentCompleted: [],
              historyCount: 0,
            },
            history: [],
            attentionCounts: {},
            contributorPool: [],
          }),
        };
      },
    }),
  );
  const wave = (index: number) => {
    const section = descendants(node('board'), 'wave').find((item) =>
      descendants(item, 'wave-head')[0]!.text.startsWith(`Wave ${index} of 7`),
    );
    expect(section, `Wave ${index} is visible`).toBeDefined();
    return descendants(section!, 'stages')[0]!;
  };
  return {
    boards,
    node,
    wave,
    poll: () => refreshing(() => void poll()),
    refresh: () => refreshing(() => node('btn-refresh').fire('click')),
    selectRun: (id: string) =>
      refreshing(() => {
        const button = descendants(node('running'), 'run').find(
          (item) => item.dataset.runId === id,
        );
        expect(button).toBeDefined();
        button!.fire('click');
      }),
    filter: (label: string) => {
      const tab = descendants(node('board'), 'wave-tab').find((item) =>
        item.text.startsWith(label),
      );
      expect(tab).toBeDefined();
      tab!.fire('click');
    },
  };
}

it('declares a single horizontally scrollable stage row without suppressing vertical gestures', async () => {
  h = await makeHarness();
  const page = await h.app.inject('/mission-control');
  const css = page.body.match(/<style>([\s\S]*?)<\/style>/)![1]!;
  const stages = css.match(/\.stages\s*\{([^}]+)\}/)![1]!;
  // CSS declarations guard the layout contract; browser QA must verify actual geometry/touch.
  expect(stages).toMatch(/grid-auto-flow:\s*column/);
  expect(stages).toMatch(/grid-auto-columns:\s*minmax\(154px,\s*1fr\)/);
  expect(stages).toMatch(/overflow-x:\s*auto/);
  expect(stages).toMatch(/overscroll-behavior-x:\s*contain/);
  expect(stages).not.toMatch(/grid-template-columns:.*auto-fit/);
  expect(css).not.toMatch(/touch-action:\s*(?:none|pan-x)\s*;/);
});

it('keeps mixed waves ordered, optional stages visible, completed cards compact and filters inspectable', async () => {
  h = await makeHarness();
  const dashboard = await syntheticDashboard((await h.app.inject('/mission-control')).body);
  const heads = (wave: number) =>
    descendants(dashboard.wave(wave), 'stage-head').map((head) => head.elements[0]!.text);
  expect(heads(5)).toEqual(['Delivered']);
  expect(descendants(dashboard.wave(5), 'stage-done-grid')).toHaveLength(1);
  expect(descendants(dashboard.wave(5), 'card')).toHaveLength(3);
  expect(dashboard.wave(5).scrollLeft).toBe(0);
  expect(heads(6)).toEqual(stageLabels);
  expect(heads(7)).toEqual(stageLabels);
  expect(descendants(dashboard.node('board'), 'wave-head').map((head) => head.text)).toEqual([
    'Wave 5 of 7 3/3 delivered',
    'Wave 6 of 7 1/6 delivered',
    'Wave 7 of 7 1/6 delivered',
  ]);
  dashboard.filter('Wave 7 (');
  expect(descendants(dashboard.node('board'), 'wave')).toHaveLength(1);
  expect(heads(7)).toEqual(stageLabels);
  const cards = descendants(dashboard.wave(7), 'card');
  cards.at(-1)!.fire('click');
  expect(dashboard.node('inspector').text).toContain('Synthetic Wave 7 delivered card 0');
  expect(dashboard.node('inspector').text).toContain('Synthetic task inspection details');
  expect(descendants(dashboard.wave(7), 'card').at(-1)!.getAttribute('aria-selected')).toBe('true');
  dashboard.filter('All Waves');
  expect(heads(5)).toEqual(['Delivered']);
  expect(descendants(dashboard.wave(5), 'stage-done-grid')).toHaveLength(1);
});

it('retains independent wave offsets across repeated polling, manual refresh and task selection', async () => {
  h = await makeHarness();
  const dashboard = await syntheticDashboard((await h.app.inject('/mission-control')).body);
  dashboard.wave(6).scrollLeft = 260;
  dashboard.wave(7).scrollLeft = 530;
  const previous = dashboard.wave(6);
  await dashboard.poll();
  expect(dashboard.wave(6)).toBe(previous);
  expect(dashboard.wave(6).scrollLeft).toBe(260);
  expect(dashboard.wave(7).scrollLeft).toBe(530);
  dashboard.boards[0]!.counts.shippedTasks += 1;
  await dashboard.poll();
  expect(dashboard.wave(6)).not.toBe(previous);
  expect(previous.clientWidth).toBe(0);
  expect(previous.scrollLeft).toBe(0);
  expect(dashboard.wave(6).scrollLeft).toBe(260);
  expect(dashboard.wave(7).scrollLeft).toBe(530);
  dashboard.wave(6).scrollLeft = 190;
  dashboard.wave(7).scrollLeft = 470;
  await dashboard.refresh();
  for (let repeat = 0; repeat < 3; repeat++) {
    descendants(dashboard.wave(7), 'card').at(-1)!.fire('click');
    expect(dashboard.node('inspector').text).toContain('Synthetic Wave 7 delivered card 0');
    expect(dashboard.wave(6).scrollLeft).toBe(190);
    expect(dashboard.wave(7).scrollLeft).toBe(470);
    await dashboard.poll();
    expect(dashboard.wave(6).scrollLeft).toBe(190);
    expect(dashboard.wave(7).scrollLeft).toBe(470);
  }
});

it('preserves exact .stages DOM element identity across unchanged live polls while repainting on board, wave or task changes', async () => {
  h = await makeHarness();
  const dashboard = await syntheticDashboard((await h.app.inject('/mission-control')).body);
  const initialWave6 = dashboard.wave(6);
  const initialWave7 = dashboard.wave(7);
  initialWave6.scrollLeft = 240;
  initialWave7.scrollLeft = 480;

  // Unchanged live poll and manual refresh preserve exact .stages DOM node identity.
  await dashboard.poll();
  await dashboard.refresh();
  expect(dashboard.wave(6)).toBe(initialWave6);
  expect(dashboard.wave(7)).toBe(initialWave7);
  expect(initialWave6.scrollLeft).toBe(240);
  expect(initialWave7.scrollLeft).toBe(480);

  // Changing selectedTaskId immediately repaints and restores scroll positions.
  descendants(dashboard.wave(7), 'card').at(-1)!.fire('click');
  const afterTaskSelect6 = dashboard.wave(6);
  const afterTaskSelect7 = dashboard.wave(7);
  expect(afterTaskSelect6).not.toBe(initialWave6);
  expect(afterTaskSelect7).not.toBe(initialWave7);
  expect(descendants(afterTaskSelect7, 'card').at(-1)!.getAttribute('aria-selected')).toBe('true');
  expect(afterTaskSelect6.scrollLeft).toBe(240);
  expect(afterTaskSelect7.scrollLeft).toBe(480);

  // Subsequent unchanged poll preserves the newly painted .stages DOM elements.
  await dashboard.poll();
  expect(dashboard.wave(6)).toBe(afterTaskSelect6);
  expect(dashboard.wave(7)).toBe(afterTaskSelect7);

  // Changing selectedWave immediately repaints and restores the visible wave scroll offset.
  dashboard.filter('Wave 6 (');
  const filteredWave6 = dashboard.wave(6);
  expect(filteredWave6).not.toBe(afterTaskSelect6);
  expect(filteredWave6.scrollLeft).toBe(240);
  await dashboard.poll();
  expect(dashboard.wave(6)).toBe(filteredWave6);

  dashboard.filter('All Waves');
  const unfilteredWave6 = dashboard.wave(6);
  expect(unfilteredWave6).not.toBe(filteredWave6);
  expect(unfilteredWave6.scrollLeft).toBe(240);
  expect(dashboard.wave(7).scrollLeft).toBe(480);

  // Mutating board state repaints on the next poll and preserves subsequent unchanged polls.
  const queuedTask = dashboard.boards[0]!.tasks.find(
    (task) => task.waveIndex === 6 && task.stage === 'queued',
  )!;
  queuedTask.stage = 'in_dev';
  await dashboard.poll();
  const afterBoardChange6 = dashboard.wave(6);
  expect(afterBoardChange6).not.toBe(unfilteredWave6);
  expect(afterBoardChange6.scrollLeft).toBe(240);
  await dashboard.poll();
  expect(dashboard.wave(6)).toBe(afterBoardChange6);

  // Emptying #board resets the paint signature so fresh mounts always paint.
  dashboard.node('board').replaceChildren();
  await dashboard.poll();
  expect(dashboard.wave(6)).not.toBe(afterBoardChange6);
  expect(dashboard.wave(6).scrollLeft).toBe(240);
});

it('retains the last visible offsets while polling in another view and restores them on return', async () => {
  h = await makeHarness();
  const dashboard = await syntheticDashboard((await h.app.inject('/mission-control')).body);
  dashboard.wave(6).scrollLeft = 180;
  dashboard.wave(7).scrollLeft = 540;
  for (const otherView of ['tab-pool', 'tab-decisions']) {
    dashboard.node(otherView).fire('click');
    expect(dashboard.wave(6).clientWidth).toBe(0);
    await dashboard.poll();
    await dashboard.refresh();
    expect(dashboard.wave(6).scrollLeft).toBe(0);
    expect(dashboard.wave(7).scrollLeft).toBe(0);
    dashboard.node('tab-kanban').fire('click');
    expect(dashboard.wave(6).scrollLeft).toBe(180);
    expect(dashboard.wave(7).scrollLeft).toBe(540);
  }
});

it('isolates retained offsets by run, including waves with the same indexes', async () => {
  h = await makeHarness();
  const dashboard = await syntheticDashboard((await h.app.inject('/mission-control')).body);
  dashboard.wave(6).scrollLeft = 300;
  dashboard.wave(7).scrollLeft = 600;
  await dashboard.selectRun('synthetic-run-b');
  expect(dashboard.wave(6).scrollLeft).toBe(0);
  expect(dashboard.wave(7).scrollLeft).toBe(0);
  dashboard.wave(6).scrollLeft = 510;
  dashboard.wave(7).scrollLeft = 210;
  await dashboard.selectRun('synthetic-run-a');
  expect(dashboard.wave(6).scrollLeft).toBe(300);
  expect(dashboard.wave(7).scrollLeft).toBe(600);
  await dashboard.selectRun('synthetic-run-b');
  expect(dashboard.wave(6).scrollLeft).toBe(510);
  expect(dashboard.wave(7).scrollLeft).toBe(210);
});

it('retains filtered wave offsets and accepts clamped bounds as optional stages disappear or waves finish', async () => {
  h = await makeHarness();
  const dashboard = await syntheticDashboard((await h.app.inject('/mission-control')).body);
  dashboard.wave(6).scrollLeft = 150;
  dashboard.wave(7).scrollLeft = 800;
  dashboard.filter('Wave 6 (');
  dashboard.wave(6).scrollLeft = 220;
  await dashboard.refresh();
  expect(dashboard.wave(6).scrollLeft).toBe(220);
  dashboard.filter('All Waves');
  expect(dashboard.wave(6).scrollLeft).toBe(220);
  expect(dashboard.wave(7).scrollLeft).toBe(800);
  const board = dashboard.boards[0]!;
  const optional = board.tasks.filter(
    (task) => task.waveIndex === 7 && ['clarifying', 'in_qa'].includes(task.stage),
  );
  board.tasks = board.tasks.filter((task) => !optional.includes(task));
  await dashboard.poll();
  expect(
    descendants(dashboard.wave(7), 'stage-head').map((head) => head.elements[0]!.text),
  ).toEqual(['Queued', 'In Dev', 'Code Review', 'Delivered']);
  const clamped = dashboard.wave(7).scrollWidth - dashboard.wave(7).clientWidth;
  expect(clamped).toBeLessThan(800);
  expect(dashboard.wave(7).scrollLeft).toBe(clamped);
  board.tasks.push(...optional);
  await dashboard.refresh();
  expect(dashboard.wave(7).scrollLeft).toBe(clamped);
  for (const task of board.tasks.filter((task) => task.waveIndex === 7)) task.stage = 'delivered';
  await dashboard.poll();
  expect(descendants(dashboard.wave(7), 'stage')).toHaveLength(1);
  expect(descendants(dashboard.wave(7), 'stage-done-grid')).toHaveLength(1);
  expect(dashboard.wave(7).scrollLeft).toBe(0);
  expect(dashboard.wave(6).scrollLeft).toBe(220);
});

it('serves a self-contained dashboard and a deep-linked board with waves and live silence', async () => {
  h = await makeHarness();
  const crew = h.services.crew;
  const operator = { tenantId: 'default', actorId: 'operator' };
  const run = await crew.start(operator, {
    brief: 'Build /home/private/repo with Bearer abc-secret and unlabelled-secret <img src=x>',
    workingContext: { repoPath: '/tmp/web-project' },
  });
  const store = h.services.store;
  const callerFor = (role: string) => ({
    ...operator,
    actorId: store.listCrewMembers(run.id).find((member) => member.role === role)!.id,
  });
  await crew.submitPlan(callerFor('planner'), run.id, [
    { id: 'abc-secret', description: 'Edit /home/private/work.ts' },
    { id: 'next', description: 'API_TOKEN=environment-secret', dependsOn: ['abc-secret'] },
  ]);
  const worker = callerFor('worker');
  const claimed = crew.claimTask(worker, run.id)!;
  const until = h.clock.now().getTime() + 3600000;
  store.saveInput({
    tenantId: 'default',
    runId: run.id,
    kind: 'question',
    key: 'private-item',
    value: {
      threadId: 'private-origin',
      memberAlias: 'private-alias',
      duties: {},
      question: {
        kind: 'question',
        runId: run.id,
        itemId: 'private-item',
        version: 2,
        scope: { phase: 'worker', taskId: claimed.id, attempt: claimed.attempt },
        category: 'technical',
        askerActorId: worker.actorId,
        roleKey: 'worker',
        state: 'waiting_owner',
        holdActive: true,
        recipient: 'current',
        question: 'private-body',
        references: ['private-ref'],
        createdAt: run.createdAt,
        updatedAt: run.createdAt,
        deferredUntil: new Date(until).toISOString(),
      },
    },
  });
  h.services.presence.heartbeat(worker, undefined, { phase: 'testing', summary: 'tok_private' });
  h.clock.advanceMs(360_000);
  h.services.presence.heartbeat(worker);
  const paused = await crew.start(operator, {
    brief: 'Needs approval',
    workingContext: run.workingContext,
  });
  store.updateCrewRun({ ...paused, state: 'paused', summary: { ownerNeeded: true } });
  const historical = newId();
  store.insertCrewRun({
    ...paused,
    id: historical,
    state: 'done',
    updatedAt: '2025-12-30T00:00:00.000Z',
  });

  const page = await h.app.inject(`/mission-control?run=${run.id}&projectPath=/tmp/web-project`);
  expect(page.statusCode).toBe(200);
  expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
  const csp = page.headers['content-security-policy'];
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("connect-src 'self'");
  expect(csp).not.toContain('unsafe-inline');
  for (const tag of ['script', 'style']) {
    const contents = page.body.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1];
    expect(contents).toBeTruthy();
    expect(csp).toContain(
      `${tag}-src 'sha256-${createHash('sha256').update(contents!).digest('base64')}'`,
    );
  }
  for (const text of [
    'Now Pulse',
    'Needs Author',
    'Needs Supervisor',
    'Deferred',
    'Overdue',
    'Recently Finished (24h)',
    'History',
    'Live Contributor Pool',
    'Code Review',
    'Silent ',
    "get('run')",
    '3000',
    'textContent',
  ])
    expect(page.body).toContain(text);

  const data = await h.app.inject(
    '/mission-control/data?projectPath=/tmp/web-project&history=true',
  );
  const board = await h.app.inject(
    `/mission-control/runs/${run.id}/board?projectPath=/tmp/web-project`,
  );
  expect(data.statusCode).toBe(200);
  expect(board.statusCode).toBe(200);
  expect(data.headers['cache-control']).toBe('no-store');
  const snapshot = data.json();
  expect(snapshot.buckets.needsAttention).toMatchObject([{ runId: paused.id, ownerNeeded: true }]);
  expect(snapshot.buckets.historyCount).toBe(1);
  expect(snapshot.history).toMatchObject([{ runId: historical }]);
  expect(snapshot.attentionCounts).toMatchObject({ silentSlots: 1, needsAuthor: 1, deferred: 1 });
  expect(board.json().tasks[0]).toMatchObject({
    ownerNeeded: false,
    attention: [
      { kind: 'deferred', reason: 'technical', deferredUntil: new Date(until).toISOString() },
    ],
  });
  expect(snapshot.contributorPool).toContainEqual(
    expect.objectContaining({
      providers: ['bb'],
      busySlots: 1,
      maxSlots: 1,
      activeAssignments: [
        expect.objectContaining({
          pulse: expect.objectContaining({
            phase: 'testing',
            summary: 'Running tests',
            silentSeconds: 360,
            isSilent: true,
          }),
        }),
      ],
    }),
  );
  expect(board.json()).toMatchObject({
    runId: run.id,
    currentWave: 1,
    totalWaves: 2,
    horizon: { calibrating: true, estimatedRemainingSeconds: null },
    tasks: [
      { taskId: 'task-1', title: 'Task 1', stage: 'in_dev', attempt: 0 },
      {
        taskId: 'task-2',
        title: 'Task 2',
        waveIndex: 2,
        dependsOn: ['task-1'],
        findingsSummary: { p1: 0, p2: 0, p3: 0 },
      },
    ],
  });
  expect(
    (await h.app.inject(`/mission-control/runs/${run.id}/board?projectPath=/other`)).statusCode,
  ).toBe(404);
  for (const response of [page, data, board]) {
    for (const value of [
      'abc-secret',
      'unlabelled-secret',
      'environment-secret',
      'tok_private',
      'private-item',
      'private-body',
      'private-ref',
      'private-origin',
      'private-alias',
      '/home/private',
      '/tmp/web-project',
      '<img src=x>',
    ])
      expect(response.body).not.toContain(value);
  }

  const nodes = new Map<string, ElementFixture>();
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, new ElementFixture());
    return nodes.get(id)!;
  };
  const fetched: string[] = [];
  const app = h.app;
  const delay = await new Promise<number>((done) => {
    runInNewContext(page.body.match(/<script>([\s\S]*?)<\/script>/)![1]!, {
      URLSearchParams,
      location: {
        pathname: '/mission-control',
        search: `?run=${run.id}&projectPath=%2Ftmp%2Fweb-project`,
      },
      document: { getElementById: node, createElement: () => new ElementFixture() },
      clearTimeout: () => undefined,
      setTimeout: (_poll: unknown, interval: number) => done(interval),
      fetch: async (url: string) => {
        fetched.push(url);
        const response = await app.inject(url);
        return {
          ok: response.statusCode === 200,
          status: response.statusCode,
          json: () => response.json(),
        };
      },
    });
  });
  expect(delay).toBe(3000);
  expect(fetched).toEqual(['/mission-control/data?projectPath=%2Ftmp%2Fweb-project']);
  expect(node('board').text).toContain('Wave 1 of 2 (calibrating)');
  expect(node('board').text).toContain('Waiting for Task 1');
  expect(node('running').text).toContain('Deferred');
  expect(node('board').text).toContain('Deferred');
  expect(node('inspector').text).toContain(
    'Technical coordination until ' +
      new Date(until).toISOString().replace('T', ' ').slice(0, 16) +
      ' UTC',
  );
  expect(node('pool').text).toContain('Running tests');
  expect(node('pool').text).toContain('Silent 6m');
});

it('keeps anonymous multi-auth viewers in the default tenant and requires credentials for mutations', async () => {
  h = await makeHarness({ authMode: 'multi' });
  const publicActor = h.services.credentials.provision('default', 'Operator', 'human');
  const otherActor = h.services.credentials.provision('other', 'Other', 'human');
  const start = (caller: typeof publicActor) =>
    h!.services.crew.start(caller, {
      brief: `Leaked value ${caller.token}`,
      workingContext: { repoPath: '/home/private/tenant-repo' },
    });
  const publicRun = await start(publicActor);
  const other = await start(otherActor);
  expect((await h.app.inject('/v1/crew/now')).statusCode).toBe(401);
  const view = await h.app.inject('/mission-control/data');
  expect(view.statusCode).toBe(200);
  expect(view.json().buckets.active).toMatchObject([{ runId: publicRun.id }]);
  expect(view.body).not.toContain(other.id);
  expect(view.body).not.toContain(publicActor.token);
  expect(view.body).not.toContain(createHash('sha256').update(publicActor.token).digest('hex'));
  expect((await h.app.inject(`/mission-control/runs/${other.id}/board`)).statusCode).toBe(404);
  const authenticated = await h.app.inject({
    url: '/mission-control/data',
    headers: { authorization: `Bearer ${otherActor.token}` },
  });
  expect(authenticated.json().buckets.active).toMatchObject([{ runId: other.id }]);
  expect(authenticated.body).not.toContain(publicRun.id);
  expect(authenticated.body).not.toContain(otherActor.token);
  expect(
    (await h.app.inject({ method: 'POST', url: `/v1/crew/runs/${publicRun.id}/pause` })).statusCode,
  ).toBe(401);
  expect((await h.app.inject({ method: 'POST', url: '/mission-control/data' })).statusCode).toBe(
    404,
  );
});

it('publishes only explicitly selected shared scopes across the sidebar, archive and board', async () => {
  const shared = await githubHarness();
  try {
    await shared.bootstrap();
    const { runId } = (await shared.services.shared!.execute('admit', tokens.operator, {
      ...envelope('web-view'),
      scopeId: 'scope',
      parentIssueId: '30',
      parentIssueNumber: 1,
    })) as { runId: string };
    const scope = shared.store.getSharedScope(tenant, 'scope')!;
    shared.store.putSharedScope({ ...scope, scopeId: 'private-scope' });
    const run = shared.store.getCrewRun(tenant, runId)!;
    const metadata = shared.store.getSharedRun(tenant, runId)!;
    const hidden = newId();
    const archived = newId();
    const hiddenArchived = newId();
    shared.store.insertCrewRun({ ...run, id: hidden });
    shared.store.putSharedRun({
      ...metadata,
      runId: hidden,
      scopeId: 'private-scope',
      projection: { ...metadata.projection!, parentIssueNumber: 456 },
    });
    for (const [id, scopeId] of [
      [archived, 'scope'],
      [hiddenArchived, 'private-scope'],
    ] as const) {
      shared.store.insertCrewRun({
        ...run,
        id,
        state: 'done',
        updatedAt: '2025-12-30T00:00:00.000Z',
      });
      shared.store.putSharedRun({ ...metadata, runId: id, scopeId });
    }
    expect((await shared.app.inject('/v1/crew/now')).statusCode).toBe(401);
    expect((await shared.app.inject('/mission-control')).statusCode).toBe(200);
    const unlisted = await shared.app.inject('/mission-control/data?history=true');
    expect(unlisted.json()).toMatchObject({
      buckets: { active: [], historyCount: 0 },
      history: [],
    });
    shared.services.config.missionControlPublicScopes = loadConfig({
      POSTBOX_MISSION_CONTROL_PUBLIC_SCOPES: ' scope, scope ',
    }).missionControlPublicScopes;
    const view = await shared.app.inject(
      '/mission-control/data?projectPath=owner/repo&history=true',
    );
    expect(view.statusCode).toBe(200);
    const snapshot = view.json();
    expect(snapshot.buckets.active).toMatchObject([
      {
        runId,
        sourceKind: 'shared_github',
        github: { issueUrl: 'https://github.com/owner/repo/issues/1' },
      },
    ]);
    expect(snapshot.buckets.historyCount).toBe(1);
    expect(snapshot.history).toMatchObject([{ runId: archived }]);
    expect(view.body).not.toContain('/issues/456');
    expect(view.body).not.toContain(hidden);
    expect(view.body).not.toContain(hiddenArchived);
    expect((await shared.app.inject(`/mission-control/runs/${archived}/board`)).statusCode).toBe(
      200,
    );
    expect((await shared.app.inject(`/mission-control/runs/${hidden}/board`)).statusCode).toBe(404);
    expect(
      (await shared.app.inject(`/mission-control/runs/${hiddenArchived}/board`)).statusCode,
    ).toBe(404);
    const watcher = shared.shared.credentials.find(({ id }) => id === 'contributor')!;
    watcher.scopeIds = ['private-scope'];
    const headers = { authorization: `Bearer ${tokens.contributor}` };
    const scoped = await shared.app.inject({ url: '/mission-control/data?history=true', headers });
    expect(scoped.json()).toMatchObject({
      buckets: { active: [{ runId: hidden }], historyCount: 1 },
      history: [{ runId: hiddenArchived }],
    });
    expect(
      (await shared.app.inject({ url: `/mission-control/runs/${runId}/board`, headers }))
        .statusCode,
    ).toBe(404);
    for (const token of Object.values(tokens)) {
      expect(view.body).not.toContain(token);
      expect(view.body).not.toContain(createHash('sha256').update(token).digest('hex'));
    }
  } finally {
    await shared.close();
  }
});

it('shows scoped contributor and task labels and distinguishes two testing activities safely', async () => {
  const shared = await coordinationHarness('memory');
  try {
    const next = shared.publishFixtureWork('parallel');
    const invitations = await shared.inbox('a', 'worker');
    for (const [taskId, summary] of [
      [shared.ids.a, 'Running unit tests'],
      [next, 'Running integration tests'],
    ] as const) {
      const claimed = await shared.claim(
        'a',
        invitations.find((invite) => invite.taskId === taskId)!,
        'claim-' + taskId,
      );
      expect(claimed.status).toBe(200);
      const assignment = claimed.body as unknown as Assignment;
      expect(
        (
          await shared.request(
            'lease_renew',
            {
              ...renewal(assignment, 'progress-' + taskId),
              progressSequence: 1,
              progressDigest: hash(summary),
              phase: 'testing',
              summary,
            },
            tokens.contributor,
          )
        ).status,
      ).toBe(200);
    }
    const run = shared.store.getCrewRun(tenant, shared.runId)!;
    shared.store.updateCrewRun({ ...run, brief: 'Release the dashboard' });
    const metadata = shared.store.getSharedRun(tenant, run.id)!;
    metadata.taskLabels[shared.ids.a]!.title = 'Render the dashboard';
    metadata.taskLabels[next]!.title = 'Verify the repository view';
    metadata.taskLabels[shared.ids.b]!.title = 'Edit /home/private/file.ts with unlabelled-secret';
    metadata.taskLabels[shared.ids.integration]!.title = 'Audit ' + hash(tokens.operator);
    shared.store.putSharedRun(metadata);

    const headers = { authorization: `Bearer ${tokens.operator}` };
    const scoped = await shared.app.inject({ url: '/mission-control/data', headers });
    const activities = ['Running unit tests', 'Running integration tests'].map((summary) =>
      expect.objectContaining({ pulse: expect.objectContaining({ phase: 'testing', summary }) }),
    );
    expect(scoped.json().contributorPool).toContainEqual(
      expect.objectContaining({
        userId: 'user-a',
        hostLabel: 'host-a',
        activeAssignments: expect.arrayContaining(activities),
      }),
    );
    const board = await shared.app.inject({
      url: `/mission-control/runs/${run.id}/board`,
      headers,
    });
    expect(board.json()).toMatchObject({ title: 'Release the dashboard' });
    expect(board.json().tasks.map(({ title }: { title: string }) => title)).toEqual(
      expect.arrayContaining(['Render the dashboard', 'Verify the repository view']),
    );
    for (const result of [scoped, board])
      for (const canary of ['/home/private', 'unlabelled-secret', hash(tokens.operator)])
        expect(result.body).not.toContain(canary);
    metadata.taskLabels[shared.ids.integration]!.title = 'Audit ' + tokens.operator;
    shared.store.putSharedRun(metadata);
    const withShortToken = await shared.app.inject({ url: '/mission-control/data', headers });
    expect(withShortToken.body).not.toContain(tokens.operator);
    shared.services.config.missionControlPublicScopes = ['scope'];
    const published = await shared.app.inject('/mission-control/data');
    expect(published.json().contributorPool).toContainEqual(
      expect.objectContaining({
        activeAssignments: expect.arrayContaining(activities),
      }),
    );
  } finally {
    await shared.close();
  }
});

async function crossCrewProjectionFixture(mockSummary = true) {
  const shared = await sharedHarness('memory', { inProcess: true });
  const portalApp = Fastify();
  portalApp.setErrorHandler((error, _request, reply) => {
    reply.code(error instanceof PostboxError ? httpStatusForCode[error.code] : 500).send({
      error: error instanceof Error ? error.message : 'Unexpected error',
    });
  });
  const now = shared.clock.now().toISOString();
  shared.store.putSharedScope({
    tenantId: tenant,
    scopeId: 'scope',
    revision: 1,
    integrationId: 'integration',
    installationId: '10',
    repositoryId: '20',
    owner: 'owner',
    repository: 'repo',
    eligibleLabel: 'crew',
    allowedPoolIds: ['pool-a'],
    plannerPoolIds: ['pool-a'],
    requiredChecks: ['test'],
    maxConcurrent: 3,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    createdAt: now,
    updatedAt: now,
  });
  const seed = (scopeId: string) => {
    const runId = newId();
    shared.store.insertCrewRun({
      id: runId,
      tenantId: tenant,
      brief: 'Visible coordination run',
      workingContext: { repoPath: '/private/worktree', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
      state: 'executing',
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    shared.store.putSharedRun({
      tenantId: tenant,
      scopeId,
      runId,
      parentIssueId: '30',
      planningAttempt: 0,
      planningState: 'planned',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
    });
    return runId;
  };
  const runId = seed('scope');
  shared.store.putSharedScope({
    ...shared.store.getSharedScope(tenant, 'scope')!,
    scopeId: 'private-scope',
  });
  const hiddenRunId = seed('private-scope');
  const privatePeer = 'private-peer-run-id';
  const peerProse = 'Peer supplied prose <img src=x onerror=alert(1)>';
  const unsafePaths = [
    '/private/absolute.ts',
    '../outside.ts',
    'src/../outside.ts',
    'src/./relative.ts',
    'src//empty.ts',
    'C:\\private\\file.ts',
    'https://private.example/file.ts',
    'src/%2e%2e/file.ts',
    'src/<img>.ts',
    'src/line\nbreak.ts',
    '.env',
    '.ssh/id_rsa',
    '.aws/config',
    '.git/config',
    'cert.pem',
    'src/access_token.ts',
    'src/credential.ts',
    `src/${tokens.operator}.ts`,
    'x'.repeat(241),
  ];
  const rawSummary = {
    pacts: [
      {
        pactId: 'private-pact-id',
        kind: 'sequence' as const,
        state: 'proposed' as const,
        round: 1 as const,
        peerRunId: privatePeer,
        expiresAt: now,
        peerLabel: peerProse,
        terms: { reason: 'PRIVATE_PACT_TERMS' },
        tenantId: 'PRIVATE_TENANT',
      },
    ],
    dependencies: [
      {
        depId: 'private-dependency-id',
        direction: 'upstream' as const,
        peerRunId: privatePeer,
        gitMode: 'wait_only' as const,
        state: 'waiting' as const,
        peerLabel: peerProse,
        satisfiedBranch: 'PRIVATE_BRANCH',
        satisfiedSha: 'PRIVATE_COMMIT',
      },
      {
        depId: 'private-downstream-id',
        direction: 'downstream' as const,
        peerRunId: 'another-private-peer',
        gitMode: 'rebase_onto_peer' as const,
        state: 'upstream_failed' as const,
      },
    ],
    conflictWarnings: [
      {
        peerRunId: privatePeer,
        paths: ['src/safe.ts', ...unsafePaths, 'docs/guide.md', 'src/safe.ts'],
        reportedAt: now,
        peerLabel: peerProse,
        reason: 'PRIVATE_CONFLICT_REASON',
      },
      {
        peerRunId: 'another-private-peer',
        paths: ['../outside.ts', '.env'],
        reportedAt: now,
      },
    ],
    reason: 'PRIVATE_SUMMARY_REASON',
  };
  let summary: CrossCrewSummary | undefined = rawSummary;
  const originalNow = shared.services.missionControl.getNow.bind(shared.services.missionControl);
  const originalBoard = shared.services.missionControl.getBoard.bind(
    shared.services.missionControl,
  );
  const getNow =
    mockSummary &&
    vi.spyOn(shared.services.missionControl, 'getNow').mockImplementation((...args) => {
      const snapshot = originalNow(...args);
      for (const board of [
        ...snapshot.buckets.needsAttention,
        ...snapshot.buckets.active,
        ...snapshot.buckets.recentCompleted,
      ])
        if (summary) board.crossCrew = summary;
      return snapshot;
    });
  const getBoard =
    mockSummary &&
    vi.spyOn(shared.services.missionControl, 'getBoard').mockImplementation((...args) => ({
      ...originalBoard(...args),
      ...(summary ? { crossCrew: summary } : {}),
    }));
  const requireSession: PortalSessionGuard['requireSession'] = vi.fn(async () => ({
    session: {
      sessionId: 'private-session-id',
      githubUserId: '2',
      githubLogin: 'portal-viewer',
      role: 'operator' as const,
      authorizedScopeIds: ['scope'],
      createdAt: now,
      expiresAt: '2099-01-01T00:00:00.000Z',
      verifiedAt: now,
    },
    csrfToken: 'private-csrf-token',
    scopes: [],
  }));
  registerMissionControlWebRoutes(portalApp, shared.services, {
    requireSession,
    requireMutation: requireSession,
  });
  return {
    shared,
    portalApp,
    runId,
    hiddenRunId,
    seed,
    now,
    unsafePaths,
    peerProse,
    setSummary(value: unknown) {
      summary = value as CrossCrewSummary | undefined;
    },
    omitSummary() {
      summary = undefined;
    },
    async close() {
      if (getNow) getNow.mockRestore();
      if (getBoard) getBoard.mockRestore();
      await portalApp.close();
      await shared.close();
    },
  };
}

it.each(['anonymous Observer', 'cookie-only portal viewer', 'scoped bearer viewer'])(
  'publicly projects cross-crew coordination for %s through both JSON routes',
  async (viewer) => {
    const fixture = await crossCrewProjectionFixture();
    try {
      const { shared, portalApp, runId, hiddenRunId, now, unsafePaths, peerProse } = fixture;
      const anonymous = viewer === 'anonymous Observer';
      const cookieOnly = viewer === 'cookie-only portal viewer';
      // Cookie-only access must work without making its scope public or granting /v1 access.
      shared.services.config.missionControlPublicScopes = anonymous ? ['scope'] : [];
      const app = cookieOnly ? portalApp : shared.app;
      const headers = cookieOnly
        ? { cookie: 'postbox_portal_session=synthetic-cookie' }
        : anonymous
          ? {}
          : { authorization: `Bearer ${tokens.operator}` };
      const snapshot = await app.inject({ url: '/mission-control/data', headers });
      const board = await app.inject({ url: `/mission-control/runs/${runId}/board`, headers });
      expect(snapshot.statusCode, snapshot.body).toBe(200);
      expect(board.statusCode, board.body).toBe(200);
      if (cookieOnly) {
        expect(snapshot.json().portalAccess).toBe('observer');
        expect((await shared.app.inject({ url: '/v1/crew/now', headers })).statusCode).toBe(401);
      }
      expect(snapshot.json().buckets.active).toHaveLength(1);
      const projected = snapshot.json().buckets.active[0].crossCrew;
      expect(projected).toEqual({
        pacts: [
          {
            pactId: 'pact-1',
            kind: 'sequence',
            state: 'proposed',
            round: 1,
            peerRunId: 'peer-1',
            expiresAt: now,
          },
        ],
        dependencies: [
          {
            depId: 'dependency-1',
            direction: 'upstream',
            peerRunId: 'peer-1',
            gitMode: 'wait_only',
            state: 'waiting',
          },
          {
            depId: 'dependency-2',
            direction: 'downstream',
            peerRunId: 'peer-2',
            gitMode: 'rebase_onto_peer',
            state: 'upstream_failed',
          },
        ],
        conflictWarnings: [
          {
            peerRunId: 'peer-1',
            paths: anonymous ? [] : ['docs/guide.md', 'src/safe.ts'],
            reportedAt: now,
          },
          { peerRunId: 'peer-2', paths: [], reportedAt: now },
        ],
      });
      expect(board.json().crossCrew).toEqual(projected);
      expect(snapshot.json().buckets.active[0]).not.toHaveProperty('crossCrewSummary');
      expect(board.json()).not.toHaveProperty('crossCrewSummary');
      for (const response of [snapshot, board]) {
        expect(response.headers['cache-control']).toBe('no-store');
        for (const canary of [
          hiddenRunId,
          'private-peer-run-id',
          'another-private-peer',
          'private-pact-id',
          'private-dependency-id',
          'private-downstream-id',
          peerProse,
          'PRIVATE_',
          ...unsafePaths,
        ])
          expect(response.body).not.toContain(canary);
      }
      expect(
        (await app.inject({ url: `/mission-control/runs/${hiddenRunId}/board`, headers }))
          .statusCode,
      ).toBe(404);
    } finally {
      await fixture.close();
    }
  },
);

it.each(['anonymous Observer', 'cookie-only portal viewer'])(
  'projects persisted cross-crew conflict-only warnings with withheld paths for %s',
  async (viewer) => {
    const fixture = await crossCrewProjectionFixture(false);
    try {
      const { shared, portalApp, runId, hiddenRunId, seed, now } = fixture;
      const peerRunId = seed('scope');
      const peer = shared.store.getCrewRun(tenant, peerRunId)!;
      shared.store.updateCrewRun({
        ...peer,
        state: 'done',
        updatedAt: new Date(Date.parse(now) - 48 * 3_600_000).toISOString(),
      });
      const paths = ['.env', '.ssh/id_rsa', 'src/access_token.ts'];
      const persisted = {
        ...shared.store.getSharedRun(tenant, runId)!,
        crossCrewConflictWarnings: [
          {
            peerRunId,
            paths,
            reportedAt: now,
            peerLabel: '<img src=x onerror=alert(1)>',
            reason: 'PRIVATE_CONFLICT_PROSE',
          },
          { peerRunId: hiddenRunId, paths: ['src/foreign.ts'], reportedAt: now },
        ],
      };
      shared.store.putSharedRun(persisted);
      const cookieOnly = viewer === 'cookie-only portal viewer';
      shared.services.config.missionControlPublicScopes = cookieOnly ? [] : ['scope'];
      const app = cookieOnly ? portalApp : shared.app;
      const headers = cookieOnly ? { cookie: 'postbox_portal_session=synthetic-cookie' } : {};
      const snapshot = await app.inject({ url: '/mission-control/data', headers });
      const board = await app.inject({ url: `/mission-control/runs/${runId}/board`, headers });
      expect(snapshot.statusCode, snapshot.body).toBe(200);
      expect(board.statusCode, board.body).toBe(200);
      const expected = {
        pacts: [],
        dependencies: [],
        dependencyGroups: [],
        conflictWarnings: [{ peerRunId: 'peer-1', paths: [], reportedAt: now }],
      };
      expect(snapshot.json().buckets.active).toHaveLength(1);
      expect(snapshot.json().buckets.active[0].crossCrew).toEqual(expected);
      expect(board.json().crossCrew).toEqual(expected);
      for (const response of [snapshot, board]) {
        expect(response.body).not.toContain('crossCrewSummary');
        for (const canary of [
          peerRunId,
          hiddenRunId,
          ...paths,
          'src/foreign.ts',
          '<img',
          'PRIVATE_CONFLICT_PROSE',
        ])
          expect(response.body).not.toContain(canary);
      }
      expect(
        (await app.inject({ url: `/mission-control/runs/${hiddenRunId}/board`, headers }))
          .statusCode,
      ).toBe(404);
      if (cookieOnly) {
        expect(snapshot.json().portalAccess).toBe('observer');
        expect((await shared.app.inject({ url: '/v1/crew/now', headers })).statusCode).toBe(401);
      }
      expect(shared.store.getSharedRun(tenant, runId)).toEqual(persisted);
    } finally {
      await fixture.close();
    }
  },
);

it('omits missing cross-crew summaries on both public JSON routes', async () => {
  const fixture = await crossCrewProjectionFixture();
  try {
    fixture.omitSummary();
    fixture.shared.services.config.missionControlPublicScopes = ['scope'];
    const snapshot = await fixture.shared.app.inject('/mission-control/data');
    const board = await fixture.shared.app.inject(`/mission-control/runs/${fixture.runId}/board`);
    expect(snapshot.statusCode).toBe(200);
    expect(board.statusCode).toBe(200);
    expect(snapshot.json().buckets.active[0]).not.toHaveProperty('crossCrew');
    expect(board.json()).not.toHaveProperty('crossCrew');
  } finally {
    await fixture.close();
  }
});

it('public dependency groups retain counts and peer aliases while rejecting malformed groups', async () => {
  const fixture = await crossCrewProjectionFixture();
  try {
    const { shared, runId } = fixture;
    shared.services.config.missionControlPublicScopes = ['scope'];
    const group = {
      peerRunId: 'private-group-peer',
      direction: 'upstream',
      gitMode: 'wait_only',
      state: 'waiting',
      dependentTaskCount: 3,
      runWideDependencyCount: 2,
    };
    fixture.setSummary({
      pacts: [],
      dependencies: [{ ...group, depId: 'private-dependency-id' }],
      dependencyGroups: [
        null,
        { ...group, direction: 'sideways' },
        { ...group, gitMode: 'private-mode' },
        { ...group, state: 'cancelled' },
        { ...group, dependentTaskCount: -1 },
        { ...group, dependentTaskCount: 1.5 },
        { ...group, dependentTaskCount: Number.MAX_SAFE_INTEGER + 1 },
        { ...group, runWideDependencyCount: -1 },
        { ...group, runWideDependencyCount: 1.5 },
        { ...group, runWideDependencyCount: Number.MAX_SAFE_INTEGER + 1 },
        { ...group, runWideDependencyCount: '2' },
        { ...group, peerRunId: {} },
        { ...group, dependentTaskCount: undefined },
        {
          ...group,
          dependentTaskIds: ['PRIVATE_TASK'],
          tenantId: 'PRIVATE_TENANT',
          satisfiedBranch: 'PRIVATE_BRANCH',
        },
        { ...group, direction: 'downstream', gitMode: 'rebase_onto_peer', state: 'satisfied' },
      ],
      conflictWarnings: [],
    });
    for (const url of ['/mission-control/data', `/mission-control/runs/${runId}/board`]) {
      const response = await shared.app.inject(url);
      expect(response.statusCode, response.body).toBe(200);
      const board = url.endsWith('/data') ? response.json().buckets.active[0] : response.json();
      expect(board.crossCrew.dependencyGroups).toEqual([
        { ...group, peerRunId: 'peer-1' },
        {
          ...group,
          peerRunId: 'peer-1',
          direction: 'downstream',
          gitMode: 'rebase_onto_peer',
          state: 'satisfied',
        },
      ]);
      expect(board.crossCrew.dependencies).toEqual([
        {
          depId: 'dependency-1',
          peerRunId: 'peer-1',
          direction: 'upstream',
          gitMode: 'wait_only',
          state: 'waiting',
        },
      ]);
      expect(response.body).not.toContain('private-group-peer');
      expect(response.body).not.toContain('PRIVATE_');
    }
    fixture.setSummary({
      pacts: [],
      dependencies: [],
      dependencyGroups: Array.from({ length: 51 }, (_, index) => ({
        ...group,
        peerRunId: `private-group-peer-${index}`,
        dependentTaskCount: 0,
        runWideDependencyCount: 1,
      })),
      conflictWarnings: [],
    });
    for (const url of ['/mission-control/data', `/mission-control/runs/${runId}/board`]) {
      const response = await shared.app.inject(url);
      expect(response.statusCode, response.body).toBe(200);
      const board = url.endsWith('/data') ? response.json().buckets.active[0] : response.json();
      expect(board.crossCrew.dependencyGroups).toHaveLength(50);
      expect(board.crossCrew.dependencyGroups[49]).toEqual({
        ...group,
        peerRunId: 'peer-50',
        dependentTaskCount: 0,
        runWideDependencyCount: 1,
      });
      expect(board.crossCrew.dependencies).toEqual([]);
    }
  } finally {
    await fixture.close();
  }
});

it.each(['anonymous Observer', 'cookie-only portal viewer', 'scoped bearer viewer'])(
  'public dependency groups disclose only permitted peer metadata for %s',
  async (viewer) => {
    const fixture = await crossCrewProjectionFixture();
    try {
      const { shared, portalApp, runId, hiddenRunId, seed, now } = fixture;
      const visiblePeer = seed('scope');
      shared.store.putSharedRun({
        ...shared.store.getSharedRun(tenant, visiblePeer)!,
        projection: { parentIssueNumber: 42, tasks: {}, intents: [] },
      });
      const foreignTenantPeer = newId();
      shared.store.insertTenant({ id: 'shared:other', name: 'Other', createdAt: now });
      shared.store.insertCrewRun({
        ...shared.store.getCrewRun(tenant, visiblePeer)!,
        tenantId: 'shared:other',
        id: foreignTenantPeer,
      });
      shared.store.putSharedRun({
        ...shared.store.getSharedRun(tenant, visiblePeer)!,
        tenantId: 'shared:other',
        runId: foreignTenantPeer,
      });
      const peerDisplay = {
        runId: hiddenRunId,
        repo: 'owner/repo',
        issueNumber: 42,
        issueUrl: 'https://github.com/owner/repo/issues/42',
        issueMetadata: { ...previewMetadata(42, now), nextRefreshAt: 'PRIVATE_REFRESH' },
      };
      fixture.setSummary({
        pacts: [],
        dependencies: [],
        dependencyGroups: [visiblePeer, hiddenRunId, foreignTenantPeer].map((peerRunId) => ({
          peerRunId,
          direction: 'upstream',
          gitMode: 'wait_only',
          state: 'waiting',
          dependentTaskCount: 2,
          runWideDependencyCount: 1,
          peerDisplay,
        })),
        conflictWarnings: [],
      });
      const cookieOnly = viewer === 'cookie-only portal viewer';
      const anonymous = viewer === 'anonymous Observer';
      shared.services.config.missionControlPublicScopes = anonymous ? ['scope'] : [];
      const app = cookieOnly ? portalApp : shared.app;
      const headers = cookieOnly
        ? { cookie: 'postbox_portal_session=synthetic-cookie' }
        : anonymous
          ? {}
          : { authorization: `Bearer ${tokens.operator}` };
      for (const url of ['/mission-control/data', `/mission-control/runs/${runId}/board`]) {
        const response = await app.inject({ url, headers });
        expect(response.statusCode, response.body).toBe(200);
        const board = url.endsWith('/data')
          ? response.json().buckets.active.find((entry: { runId: string }) => entry.runId === runId)
          : response.json();
        const groups = board.crossCrew.dependencyGroups;
        expect(groups.map((entry: { peerRunId: string }) => entry.peerRunId)).toEqual([
          'peer-1',
          'peer-2',
          'peer-3',
        ]);
        expect(groups[0].peerDisplay).toEqual({
          ...peerDisplay,
          runId: visiblePeer,
          issueMetadata: previewMetadata(42, now),
        });
        expect(groups[1]).not.toHaveProperty('peerDisplay');
        expect(groups[2]).not.toHaveProperty('peerDisplay');
        for (const canary of [hiddenRunId, foreignTenantPeer, 'PRIVATE_REFRESH', 'nextRefreshAt'])
          expect(response.body).not.toContain(canary);
      }
    } finally {
      await fixture.close();
    }
  },
);

it('withholds malformed cross-crew entries and normalizes untrusted peer labels on both public routes', async () => {
  const fixture = await crossCrewProjectionFixture();
  try {
    const { shared, runId, now, peerProse } = fixture;
    const headers = { authorization: `Bearer ${tokens.operator}` };
    const read = async () => {
      const responses = await Promise.all([
        shared.app.inject({ url: '/mission-control/data', headers }),
        shared.app.inject({ url: `/mission-control/runs/${runId}/board`, headers }),
      ]);
      for (const response of responses) expect(response.statusCode, response.body).toBe(200);
      return [responses[0]!.json().buckets.active[0], responses[1]!.json()];
    };
    for (const malformed of [null, [], 'PRIVATE_SUMMARY', {}, { pacts: 'PRIVATE_PACT' }]) {
      fixture.setSummary(malformed);
      for (const board of await read()) expect(board).not.toHaveProperty('crossCrew');
    }
    const pact = {
      pactId: 'private-pact-id',
      kind: 'partition',
      state: 'accepted',
      round: 2,
      peerRunId: peerProse,
      expiresAt: now,
    };
    const dependency = {
      depId: 'private-dependency-id',
      direction: 'downstream',
      peerRunId: peerProse,
      gitMode: 'rebase_onto_peer',
      state: 'satisfied',
    };
    const warning = { peerRunId: peerProse, paths: ['src/safe.ts'], reportedAt: now };
    fixture.setSummary({
      pacts: [
        null,
        'PRIVATE_PACT',
        { ...pact, kind: '__proto__' },
        { ...pact, state: 'PRIVATE_STATE' },
        { ...pact, round: 3 },
        { ...pact, expiresAt: '2026-02-31T00:00:00.000Z' },
        { ...pact, expiresAt: 'PRIVATE_DATE' },
        pact,
      ],
      dependencies: [
        null,
        { ...dependency, direction: '__proto__' },
        { ...dependency, gitMode: 'PRIVATE_GIT_MODE' },
        { ...dependency, state: 'cancelled' },
        { ...dependency, peerRunId: {} },
        dependency,
      ],
      conflictWarnings: [
        null,
        { ...warning, paths: 'PRIVATE_PATH' },
        { ...warning, reportedAt: '2026-02-31T00:00:00.000Z' },
        { ...warning, peerRunId: '' },
        { ...warning, peerRunId: 'x'.repeat(129) },
        warning,
      ],
    });
    const boards = await read();
    for (const board of boards) {
      expect(board.crossCrew).toEqual({
        pacts: [{ ...pact, pactId: 'pact-1', peerRunId: 'peer-1' }],
        dependencies: [{ ...dependency, depId: 'dependency-1', peerRunId: 'peer-1' }],
        conflictWarnings: [{ ...warning, peerRunId: 'peer-1' }],
      });
      expect(JSON.stringify(board)).not.toContain('PRIVATE_');
      expect(JSON.stringify(board)).not.toContain(peerProse);
    }
  } finally {
    await fixture.close();
  }
});

function previewMetadata(issueNumber: number, fetchedAt: string) {
  return {
    issueNumber,
    title: `feat(mission-control): cached GitHub issue titles #${issueNumber}`,
    state: 'open' as const,
    htmlUrl: `https://github.com/owner/repo/issues/${issueNumber}`,
    labels: ['enhancement', 'ui (preview)'],
    bodyExcerpt:
      'A readable cached issue description (with punctuation).\n\nSecond paragraph: use `Preview` & keyboard focus — café ✅.',
    fetchedAt,
  };
}

it.each(
  (['anonymous Observer', 'cookie-only portal viewer', 'scoped bearer viewer'] as const).flatMap(
    (viewer) =>
      (['fresh', 'stale', 'absent'] as const).map((cacheState) => ({ viewer, cacheState })),
  ),
)(
  'serializes cached issue previews for $viewer with $cacheState cache without refresh work',
  async ({ viewer, cacheState }) => {
    const fixture = await crossCrewProjectionFixture(false);
    const { shared, portalApp, runId, seed, now } = fixture;
    const spies: Array<{ mockRestore(): void }> = [];
    try {
      const peerRunId = seed('scope');
      shared.store.updateCrewRun({
        ...shared.store.getCrewRun(tenant, peerRunId)!,
        brief: 'Authored historical peer title',
        state: 'done',
        updatedAt: new Date(Date.parse(now) - 48 * 3_600_000).toISOString(),
      });
      const fetchedAt = cacheState === 'stale' ? '2020-01-01T00:00:00.000Z' : now;
      for (const [id, issueNumber] of [
        [runId, 41],
        [peerRunId, 42],
      ] as const) {
        shared.store.putSharedRun({
          ...shared.store.getSharedRun(tenant, id)!,
          parentIssueId: String(1000 + issueNumber),
          projection: { parentIssueNumber: issueNumber, tasks: {}, intents: [] },
        });
        if (cacheState !== 'absent') {
          shared.store.putIssueMetadata({
            ...previewMetadata(issueNumber, fetchedAt),
            tenantId: tenant,
            integrationId: 'integration',
            installationId: '10',
            repositoryId: '20',
            issueId: String(1000 + issueNumber),
            nextRefreshAt:
              cacheState === 'stale' ? '2020-01-02T00:00:00.000Z' : '2099-01-01T00:00:00.000Z',
          });
        }
      }
      shared.store.putCrossCrewPact({
        tenantId: tenant,
        scopeId: 'scope',
        pactId: 'private-preview-pact',
        proposerRunId: runId,
        targetRunId: peerRunId,
        kind: 'sequence',
        terms: { reason: 'PRIVATE_PREVIEW_PACT_PROSE', dependencies: [] },
        arbiterMode: 'hybrid',
        state: 'accepted',
        round: 1,
        expiresAt: now,
        createdAt: now,
        updatedAt: now,
      });
      shared.store.putCrossCrewDependency({
        tenantId: tenant,
        scopeId: 'scope',
        depId: 'private-preview-dependency',
        dependentRunId: runId,
        upstreamRunId: peerRunId,
        gitMode: 'wait_only',
        state: 'satisfied',
        satisfiedBranch: 'PRIVATE_PREVIEW_BRANCH',
        satisfiedSha: 'PRIVATE_PREVIEW_SHA',
        createdAt: now,
        updatedAt: now,
      });
      shared.store.putSharedRun({
        ...shared.store.getSharedRun(tenant, runId)!,
        crossCrewConflictWarnings: [{ peerRunId, paths: [], reportedAt: now }],
      });
      const githubCall = vi.fn(() => {
        throw new Error('GitHub must not be called by reads');
      });
      shared.services.config.shared!.github = new Proxy(
        {},
        { get: () => githubCall },
      ) as NonNullable<NonNullable<typeof shared.services.config.shared>['github']>;
      const refreshWrite = vi.spyOn(shared.store, 'putIssueMetadata');
      const refreshScan = vi.spyOn(shared.store, 'listDueIssueMetadata');
      const repositoryCall = vi.spyOn(shared.shared, 'verifyRepository');
      spies.push(refreshWrite, refreshScan, repositoryCall);
      const anonymous = viewer === 'anonymous Observer';
      const cookieOnly = viewer === 'cookie-only portal viewer';
      shared.services.config.missionControlPublicScopes = anonymous ? ['scope'] : [];
      const app = cookieOnly ? portalApp : shared.app;
      const headers = cookieOnly
        ? { cookie: 'postbox_portal_session=synthetic-cookie' }
        : anonymous
          ? {}
          : { authorization: `Bearer ${tokens.operator}` };
      for (let repetition = 0; repetition < 3; repetition++) {
        const responses = await Promise.all([
          app.inject({ url: '/mission-control/data', headers }),
          app.inject({ url: `/mission-control/runs/${runId}/board`, headers }),
        ]);
        for (const response of responses) expect(response.statusCode, response.body).toBe(200);
        const snapshot = responses[0]!.json();
        const board = responses[1]!.json();
        expect(snapshot.buckets.active).toHaveLength(1);
        expect(snapshot.buckets.historyCount).toBe(1);
        for (const projection of [snapshot.buckets.active[0], board]) {
          expect(projection.title).toBe(anonymous ? 'Issue #41' : 'Visible coordination run');
          expect(projection.github).toMatchObject({ repo: 'owner/repo', issueNumber: 41 });
          if (cacheState === 'absent')
            expect(projection.github).not.toHaveProperty('issueMetadata');
          else expect(projection.github.issueMetadata).toEqual(previewMetadata(41, fetchedAt));
          for (const entry of [
            ...projection.crossCrew.pacts,
            ...projection.crossCrew.dependencies,
            ...projection.crossCrew.dependencyGroups,
            ...projection.crossCrew.conflictWarnings,
          ]) {
            expect(entry.peerRunId).toBe('peer-1');
            expect(entry.peerDisplay).toMatchObject({
              runId: peerRunId,
              repo: 'owner/repo',
              issueNumber: 42,
              issueUrl: 'https://github.com/owner/repo/issues/42',
            });
            if (cacheState === 'absent')
              expect(entry.peerDisplay).not.toHaveProperty('issueMetadata');
            else expect(entry.peerDisplay.issueMetadata).toEqual(previewMetadata(42, fetchedAt));
          }
        }
        for (const response of responses) {
          expect(response.headers['cache-control']).toBe('no-store');
          for (const canary of [
            'PRIVATE_PREVIEW_',
            'private-preview-pact',
            'private-preview-dependency',
            'Authored historical peer title',
            'nextRefreshAt',
            'issueId',
            'integrationId',
            'installationId',
            'repositoryId',
          ])
            expect(response.body).not.toContain(canary);
        }
      }
      expect(githubCall).not.toHaveBeenCalled();
      expect(repositoryCall).not.toHaveBeenCalled();
      expect(refreshWrite).not.toHaveBeenCalled();
      expect(refreshScan).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
      await fixture.close();
    }
  },
);

it.each(['anonymous Observer', 'cookie-only portal viewer'])(
  'cached issue previews gate forged peer navigation by direct visibility for %s',
  async (viewer) => {
    const fixture = await crossCrewProjectionFixture();
    try {
      const { shared, portalApp, runId, hiddenRunId, seed, now } = fixture;
      const visiblePeer = seed('scope');
      shared.store.updateCrewRun({
        ...shared.store.getCrewRun(tenant, visiblePeer)!,
        state: 'done',
        updatedAt: '2020-01-01T00:00:00.000Z',
      });
      shared.store.putSharedRun({
        ...shared.store.getSharedRun(tenant, visiblePeer)!,
        projection: { parentIssueNumber: 42, tasks: {}, intents: [] },
      });
      const missingPeer = newId();
      fixture.setSummary({
        pacts: [],
        dependencies: [visiblePeer, hiddenRunId, missingPeer].map((peerRunId, index) => ({
          depId: `private-forged-${index}`,
          direction: 'upstream',
          peerRunId,
          gitMode: 'wait_only',
          state: 'waiting',
          peerDisplay: {
            runId: index === 0 ? hiddenRunId : visiblePeer,
            repo: 'owner/repo',
            issueNumber: 42,
            issueUrl: 'https://github.com/owner/repo/issues/42',
            issueMetadata: {
              ...previewMetadata(42, now),
              title: index === 0 ? 'Visible issue title' : 'HIDDEN_PEER_CACHED_TITLE',
              bodyExcerpt: index === 0 ? 'Visible issue description' : 'HIDDEN_PEER_CACHED_BODY',
              nextRefreshAt: 'PRIVATE_REFRESH_DEADLINE',
            },
          },
        })),
        conflictWarnings: [],
      });
      const cookieOnly = viewer === 'cookie-only portal viewer';
      shared.services.config.missionControlPublicScopes = cookieOnly ? [] : ['scope'];
      const app = cookieOnly ? portalApp : shared.app;
      const headers = cookieOnly ? { cookie: 'postbox_portal_session=synthetic-cookie' } : {};
      for (const url of ['/mission-control/data', `/mission-control/runs/${runId}/board`]) {
        const response = await app.inject({ url, headers });
        expect(response.statusCode, response.body).toBe(200);
        const projection = url.endsWith('/data')
          ? response.json().buckets.active.find((board: { runId: string }) => board.runId === runId)
          : response.json();
        const entries = projection.crossCrew.dependencies;
        expect(entries.map((entry: { peerRunId: string }) => entry.peerRunId)).toEqual([
          'peer-1',
          'peer-2',
          'peer-3',
        ]);
        expect(entries[0].peerDisplay?.runId).toBe(visiblePeer);
        expect(entries[1]).not.toHaveProperty('peerDisplay');
        expect(entries[2]).not.toHaveProperty('peerDisplay');
        for (const canary of [
          hiddenRunId,
          missingPeer,
          'HIDDEN_PEER_',
          'PRIVATE_REFRESH_DEADLINE',
          'nextRefreshAt',
        ]) {
          expect(response.body).not.toContain(canary);
        }
      }
    } finally {
      await fixture.close();
    }
  },
);

it.each(['anonymous Observer', 'cookie-only portal viewer'])(
  'cached peer prose keeps sensitive punctuation-wrapped text withheld for %s',
  async (viewer) => {
    const fixture = await crossCrewProjectionFixture();
    try {
      const { shared, portalApp, runId, seed, now } = fixture;
      const peerRunId = seed('scope');
      shared.store.putSharedRun({
        ...shared.store.getSharedRun(tenant, peerRunId)!,
        projection: { parentIssueNumber: 42, tasks: {}, intents: [] },
      });
      const sensitiveProse = [
        'Inspect (/private/worktree/file.ts)',
        'Inspect "/private/worktree/file.ts"',
        'Inspect `/private/worktree/file.ts`',
        'Inspect (C:\\private\\file.ts)',
        'Inspect (../private/file.ts)',
        'Inspect `..\\private\\file.ts`',
        `Issue (${tokens.operator})`,
        `Issue notes:\n\n"${tokens.operator}"`,
        'Use (api_key=PRIVATE_VALUE)',
        'Use `token="PRIVATE_VALUE"`',
        'Use (access_token: PRIVATE_VALUE)',
        hash(tokens.operator),
        '<script>private payload</script>',
      ];
      fixture.setSummary({
        pacts: [],
        dependencies: sensitiveProse.map((text, index) => ({
          depId: `sensitive-prose-${index}`,
          direction: 'upstream',
          peerRunId,
          gitMode: 'wait_only',
          state: 'waiting',
          peerDisplay: {
            runId: peerRunId,
            repo: 'owner/repo',
            issueNumber: 42,
            issueUrl: 'https://github.com/owner/repo/issues/42',
            issueMetadata: {
              ...previewMetadata(42, now),
              title: text,
              labels: ['enhancement', text],
              bodyExcerpt: `Paragraph one.\n\n${text}`,
            },
          },
        })),
        conflictWarnings: [],
      });
      const cookieOnly = viewer === 'cookie-only portal viewer';
      shared.services.config.missionControlPublicScopes = cookieOnly ? [] : ['scope'];
      const app = cookieOnly ? portalApp : shared.app;
      const headers = cookieOnly ? { cookie: 'postbox_portal_session=synthetic-cookie' } : {};
      for (const url of ['/mission-control/data', `/mission-control/runs/${runId}/board`]) {
        const response = await app.inject({ url, headers });
        expect(response.statusCode, response.body).toBe(200);
        const projection = url.endsWith('/data')
          ? response.json().buckets.active.find((board: { runId: string }) => board.runId === runId)
          : response.json();
        expect(projection.crossCrew.dependencies).toHaveLength(sensitiveProse.length);
        for (const [index, entry] of projection.crossCrew.dependencies.entries()) {
          expect(entry.peerDisplay?.issueMetadata, sensitiveProse[index]).toEqual({
            ...previewMetadata(42, now),
            title: 'Issue #42',
            labels: ['enhancement'],
            bodyExcerpt: '',
          });
        }
      }
    } finally {
      await fixture.close();
    }
  },
);

it.each(['anonymous Observer', 'cookie-only portal viewer'])(
  'cached issue previews sanitize cache text and validate repository links for %s',
  async (viewer) => {
    const fixture = await crossCrewProjectionFixture(false);
    try {
      const { shared, portalApp, runId, now } = fixture;
      shared.store.putSharedRun({
        ...shared.store.getSharedRun(tenant, runId)!,
        projection: { parentIssueNumber: 41, tasks: {}, intents: [] },
      });
      const cookieOnly = viewer === 'cookie-only portal viewer';
      shared.services.config.missionControlPublicScopes = cookieOnly ? [] : ['scope'];
      const app = cookieOnly ? portalApp : shared.app;
      const headers = cookieOnly ? { cookie: 'postbox_portal_session=synthetic-cookie' } : {};
      for (const htmlUrl of [
        'https://github.com/owner/repo/issues/41',
        'javascript:alert(1)',
        'https://github.com.evil.example/owner/repo/issues/41',
        'https://github.com/another/repo/issues/41',
        'https://github.com/owner/repo/issues/42',
        'https://github.com/owner/repo/issues/41?credential=PRIVATE_QUERY',
        'https://github.com/owner/repo/issues/41#PRIVATE_FRAGMENT',
      ]) {
        shared.store.putIssueMetadata({
          ...previewMetadata(41, now),
          tenantId: tenant,
          integrationId: 'integration',
          installationId: '10',
          repositoryId: '20',
          issueId: '30',
          title: `Do not disclose ${tokens.operator}`,
          htmlUrl,
          labels: ['enhancement', '<script>PRIVATE_LABEL</script>', tokens.operator],
          bodyExcerpt: 'Inspect /private/worktree/PRIVATE_FILE with Bearer PRIVATE_BODY',
          nextRefreshAt: '2099-01-01T00:00:00.000Z',
        });
        for (const url of ['/mission-control/data', `/mission-control/runs/${runId}/board`]) {
          const response = await app.inject({ url, headers });
          expect(response.statusCode, response.body).toBe(200);
          const projection = url.endsWith('/data')
            ? response.json().buckets.active[0]
            : response.json();
          expect(projection.github.issueUrl).toBe('https://github.com/owner/repo/issues/41');
          if (htmlUrl === 'https://github.com/owner/repo/issues/41') {
            expect(projection.github.issueMetadata).toEqual({
              ...previewMetadata(41, now),
              title: 'Issue #41',
              labels: ['enhancement'],
              bodyExcerpt: '',
            });
          } else {
            expect(projection.github).not.toHaveProperty('issueMetadata');
          }
          for (const canary of [
            tokens.operator,
            'PRIVATE_',
            'javascript:',
            'evil.example',
            'another/repo',
            'issues/42',
            '/private/worktree',
            'nextRefreshAt',
            '<script>',
          ])
            expect(response.body).not.toContain(canary);
        }
      }
    } finally {
      await fixture.close();
    }
  },
);

it('cached issue previews retain shared repository selectors and historical peer navigation', async () => {
  const fixture = await crossCrewProjectionFixture(false);
  try {
    const { shared, portalApp, runId, hiddenRunId, seed, now } = fixture;
    const peerRunId = seed('scope');
    shared.store.updateCrewRun({
      ...shared.store.getCrewRun(tenant, peerRunId)!,
      state: 'done',
      updatedAt: '2020-01-01T00:00:00.000Z',
    });
    for (const [id, issueNumber] of [
      [runId, 41],
      [peerRunId, 42],
    ] as const) {
      shared.store.putSharedRun({
        ...shared.store.getSharedRun(tenant, id)!,
        parentIssueId: String(1000 + issueNumber),
        projection: { parentIssueNumber: issueNumber, tasks: {}, intents: [] },
      });
      shared.store.putIssueMetadata({
        ...previewMetadata(issueNumber, now),
        tenantId: tenant,
        integrationId: 'integration',
        installationId: '10',
        repositoryId: '20',
        issueId: String(1000 + issueNumber),
        nextRefreshAt: '2099-01-01T00:00:00.000Z',
      });
    }
    shared.store.putCrossCrewDependency({
      tenantId: tenant,
      scopeId: 'scope',
      depId: 'private-selector-dependency',
      dependentRunId: runId,
      upstreamRunId: peerRunId,
      gitMode: 'wait_only',
      state: 'satisfied',
      createdAt: now,
      updatedAt: now,
    });
    shared.services.config.missionControlPublicScopes = ['scope'];
    for (const { app, headers } of [
      { app: shared.app, headers: {} },
      { app: portalApp, headers: { cookie: 'postbox_portal_session=synthetic-cookie' } },
    ]) {
      const selector = 'projectPath=shared%3A20';
      const snapshot = await app.inject({
        url: `/mission-control/data?${selector}&history=true`,
        headers,
      });
      const board = await app.inject({
        url: `/mission-control/runs/${runId}/board?${selector}`,
        headers,
      });
      const historical = await app.inject({
        url: `/mission-control/runs/${peerRunId}/board?${selector}`,
        headers,
      });
      for (const response of [snapshot, board, historical]) {
        expect(response.statusCode, response.body).toBe(200);
        expect(response.body).not.toContain(hiddenRunId);
      }
      expect(snapshot.json().buckets.active).toHaveLength(1);
      expect(snapshot.json().history).toEqual([
        expect.objectContaining({ runId: peerRunId, state: 'done' }),
      ]);
      for (const projection of [snapshot.json().buckets.active[0], board.json()]) {
        expect(projection.runId).toBe(runId);
        expect(projection.github.issueMetadata).toEqual(previewMetadata(41, now));
        expect(projection.crossCrew.dependencies[0]).toMatchObject({
          peerRunId: 'peer-1',
          peerDisplay: {
            runId: peerRunId,
            repo: 'owner/repo',
            issueNumber: 42,
            issueMetadata: previewMetadata(42, now),
          },
        });
      }
      expect(historical.json().github.issueMetadata).toEqual(previewMetadata(42, now));
    }
  } finally {
    await fixture.close();
  }
});
