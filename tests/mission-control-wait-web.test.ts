import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/config';
import {
  VerificationWaitDiagnosticSchema,
  isSafeVerificationCapabilityDisplay,
  isValidVerificationWaitDiagnostic,
  type CrossCrewSummary,
  type CrewBoardResponse,
  type VerificationWaitDiagnostic,
  type WaitDiagnostic,
} from '../src/contracts/mission-control';
import { PostboxError, httpStatusForCode } from '../src/domain/errors';
import type { EffectiveVerificationPolicy, VerificationStage } from '../src/domain/placement-rules';
import type {
  SharedCoordinationState,
  SharedVerificationJobRecord,
  VerificationQaIdentity,
  VerificationRequiredCheck,
} from '../src/domain/shared';
import {
  GENERIC_VERIFICATION_CAPABILITY,
  MAX_WAIT_AGE_SECONDS,
  MAX_WAIT_REPLACEMENTS,
  VERIFICATION_WAIT_ATTENTION_LABELS,
  VERIFICATION_WAIT_ESCALATION_LABELS,
  VERIFICATION_WAIT_NEXT_ACTION_LABELS,
  VERIFICATION_WAIT_REASON_LABELS,
  VERIFICATION_WAIT_STAGE_LABELS,
  formatVerificationWaitAge,
  formatVerificationWaitSummary,
  resolveSafeVerificationCapability,
} from '../src/domain/verification-wait';
import { PORTAL_SESSION_COOKIE, createPortalSessionGuard } from '../src/http/routes/factory-portal';
import {
  registerMissionControlWebRoutes,
  sanitizePublicWaitDiagnostic,
} from '../src/http/routes/mission-control-web';
import { PortalAuthService } from '../src/services/portal-auth';
import { canonicalCrewPayload } from '../src/store/store';
import { makeHarness, type TestHarness } from './helpers';
import { envelope, tenant, tokens } from './helpers/shared-026';
import { githubHarness } from './helpers/shared-026.github';

let h: TestHarness | undefined;
afterEach(async () => {
  await h?.app.close();
  h = undefined;
});

class ElementFixture {
  readonly tagName: string;
  readonly dataset: Record<string, string> = {};
  readonly attrs: Record<string, string> = {};
  readonly children: Array<ElementFixture | string> = [];
  readonly listeners = new Map<string, Array<(ev?: unknown) => void>>();
  className = '';
  textContent: string | number = '';
  value = '';
  hidden = false;
  open = false;
  disabled = false;
  title = '';
  type = '';

  constructor(tagName = 'div') {
    this.tagName = tagName;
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

  set innerHTML(_value: string) {
    throw new Error('innerHTML must never be used for verification wait rendering');
  }

  append(...children: Array<ElementFixture | string>) {
    this.children.push(...children);
  }

  replaceChildren(...children: Array<ElementFixture | string>) {
    this.children.splice(0, this.children.length, ...children);
  }

  addEventListener(name: string, fn: (ev?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }

  setAttribute(name: string, val: string) {
    this.attrs[name] = val;
  }

  getAttribute(name: string): string | null {
    return Object.hasOwn(this.attrs, name) ? this.attrs[name]! : null;
  }

  allDescendants(): ElementFixture[] {
    const out: ElementFixture[] = [];
    for (const child of this.children) {
      if (typeof child === 'string') continue;
      out.push(child, ...child.allDescendants());
    }
    return out;
  }
}

const RUN_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

function makeBoard(overrides: Partial<CrewBoardResponse> = {}): CrewBoardResponse {
  return {
    runId: RUN_ID,
    sourceKind: 'local_crew',
    title: 'Synthetic Wait Run',
    brief: '',
    state: 'executing',
    bucket: 'active',
    stage: 'in_qa',
    ownerNeeded: false,
    waitReason: 'waiting_on_qa_slot',
    currentWave: 1,
    totalWaves: 1,
    horizon: {
      calibrating: true,
      estimatedRemainingSeconds: null,
      stageTelemetry: [],
    },
    counts: {
      totalTasks: 1,
      shippedTasks: 0,
      blockedTasks: 0,
      activeTasks: 1,
      needsAuthorTasks: 0,
      needsTriageTasks: 0,
    },
    github: null,
    tasks: [
      {
        taskId: 'task-1',
        title: 'Task 1',
        description: '',
        stage: 'in_qa',
        state: 'blocked',
        waveIndex: 1,
        dependsOn: [],
        role: 'qa',
        attempt: 0,
        maxAttempts: 3,
        ownerNeeded: false,
        waitReason: 'waiting_on_qa_slot',
        assignee: null,
        findingsSummary: { p1: 0, p2: 0, p3: 0 },
        decisionsCount: 0,
        reviewedSha: null,
        integratedSha: null,
        updatedAt: '2026-12-22T12:00:00.000Z',
      },
    ],
    activeMembersCount: 0,
    historicalMembersCount: 0,
    charterSha256: null,
    createdAt: '2026-12-22T11:00:00.000Z',
    updatedAt: '2026-12-22T12:00:00.000Z',
    ...overrides,
  };
}

function makeSnapshot(board: CrewBoardResponse, portalAccess?: 'observer' | 'signed-out') {
  return {
    ...(portalAccess ? { portalAccess } : {}),
    generatedAt: '2026-12-22T12:00:00.000Z',
    attentionCounts: {
      needsAuthor: 0,
      needsSupervisor: 0,
      deferred: 0,
      overdue: 0,
      needsTriage: 0,
      silentSlots: 0,
      hibernatingSlots: 0,
    },
    buckets: {
      needsAttention: board.bucket === 'needs_attention' ? [board] : [],
      active: board.bucket === 'active' ? [board] : [],
      recentCompleted: board.bucket === 'recent_completed' ? [board] : [],
      historyCount: 0,
    },
    contributorPool: [
      {
        nodeId: 'node-1',
        userId: 'runner-1',
        githubLogin: null,
        hostLabel: 'Host A',
        providers: ['bb'],
        roles: ['qa'],
        busySlots: 0,
        maxSlots: 1,
        ramAvailableMb: null,
        state: 'online',
        quotaStates: [],
        activeAssignments: [],
        lastHeartbeatAt: '2026-12-22T12:00:00.000Z',
      },
    ],
    history: [],
  };
}

async function renderHeaderless(
  snapshot: unknown,
  search = `?run=${RUN_ID}`,
  options?: { operatorDetail: unknown },
): Promise<{
  pageBody: string;
  csp: string;
  nodes: Map<string, ElementFixture>;
  node: (id: string) => ElementFixture;
  fetched: Array<{ url: string; method: string }>;
  poll: (snapshot: unknown) => Promise<void>;
}> {
  if (!h) h = await makeHarness();
  const page = await h.app.inject('/mission-control');
  expect(page.statusCode).toBe(200);
  const csp = String(page.headers['content-security-policy'] ?? '');
  const scriptSource = page.body.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  expect(scriptSource).toBeTruthy();
  const styleSource = page.body.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  expect(styleSource).toBeTruthy();
  expect(csp).toContain(
    `script-src 'sha256-${createHash('sha256').update(scriptSource!).digest('base64')}'`,
  );
  expect(csp).toContain(
    `style-src 'sha256-${createHash('sha256').update(styleSource!).digest('base64')}'`,
  );

  const nodes = new Map<string, ElementFixture>();
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, new ElementFixture('div'));
    return nodes.get(id)!;
  };
  const fetched: Array<{ url: string; method: string }> = [];
  let currentSnapshot = snapshot;
  let scheduledPoll: (() => Promise<void>) | undefined;

  await new Promise<number>((done) => {
    runInNewContext(scriptSource!, {
      URLSearchParams,
      ...(options
        ? {
            window: {
              sessionStorage: { getItem: () => null },
              localStorage: { getItem: () => null, setItem: () => undefined },
              history: { replaceState: () => undefined },
            },
          }
        : {}),
      location: {
        pathname: '/mission-control',
        search,
        href: `http://localhost/mission-control${search}`,
      },
      document: {
        documentElement: { getAttribute: () => null, setAttribute: () => undefined },
        getElementById: node,
        createElement: (tagName: string) => new ElementFixture(tagName),
      },
      clearTimeout: () => undefined,
      setTimeout: (poll: () => Promise<void>, interval: number) => {
        scheduledPoll = poll;
        expect(interval).toBe(3000);
        done(interval);
      },
      fetch: async (url: string, init?: { method?: string }) => {
        fetched.push({ url, method: init?.method ?? 'GET' });
        return {
          ok: true,
          status: 200,
          json: () =>
            options && url.startsWith('/v1/crew/runs/') ? options.operatorDetail : currentSnapshot,
        };
      },
    });
  });

  return {
    pageBody: page.body,
    csp,
    nodes,
    node,
    fetched,
    poll: async (nextSnapshot) => {
      currentSnapshot = nextSnapshot;
      expect(scheduledPoll).toBeTypeOf('function');
      await scheduledPoll!();
    },
  };
}

const crossCrew = (): CrossCrewSummary => ({
  pacts: [
    {
      pactId: 'pact-1',
      kind: 'sequence',
      state: 'proposed',
      round: 1,
      peerRunId: 'peer-1',
      expiresAt: '2026-12-22T13:00:00.000Z',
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
      state: 'satisfied',
    },
  ],
  conflictWarnings: [
    {
      peerRunId: 'peer-1',
      paths: ['src/shared.ts'],
      reportedAt: '2026-12-22T12:00:00.000Z',
    },
  ],
});

const withClass = (node: ElementFixture, className: string) =>
  node.allDescendants().filter((child) => child.className.split(' ').includes(className));

describe('mission control terminal display DOM', () => {
  const stoppedAt = '2026-12-22T11:45:00.000Z';
  const staleWait: WaitDiagnostic = {
    code: 'waiting_on_operator_triage',
    detail: 'Waiting for triage from a previous attempt',
    verificationWait: {
      stage: 'qa',
      capability: 'macos-arm64',
      ageSeconds: 240,
      reason: 'replacement_exhausted',
      attention: 'exhausted',
      needsTriage: true,
      escalation: 'manual_triage',
      nextAction: 'inspect_exhausted_verification',
    },
  };
  const unfinished = [
    ['ready', 'queued'],
    ['blocked', 'queued'],
    ['failed', 'queued'],
    ['needs_human', 'queued'],
    ['in_progress', 'in_dev'],
    ['completed', 'in_review'],
    ['completed', 'in_qa'],
  ] as const;

  function stoppedBoard(kind: 'cancelled' | 'stopped' = 'cancelled') {
    const task = makeBoard().tasks[0]!;
    return makeBoard({
      state: 'stopped',
      bucket: 'recent_completed',
      stage: 'queued',
      terminal: {
        kind,
        reason: kind === 'cancelled' ? 'cancelled' : 'step_limit_reached',
        at: stoppedAt,
        timestampSource: kind === 'cancelled' ? 'cancellation_activity' : 'run_updated_at',
      },
      // Old clients/records may still contain live-looking diagnostics.
      ownerNeeded: true,
      attention: [{ kind: 'needsAuthor', reason: 'approval' }],
      waitReason: 'waiting_on_operator_triage',
      waitDiagnostic: staleWait,
      horizon: {
        calibrating: false,
        estimatedRemainingSeconds: 600,
        stageTelemetry: [{ stage: 'queued', sampleCount: 4, medianSeconds: 90, p90Seconds: 120 }],
      },
      counts: { ...makeBoard().counts, totalTasks: 8, shippedTasks: 1 },
      tasks: [
        ...unfinished.map(([state, stage], index) => ({
          ...task,
          taskId: `task-${index + 1}`,
          title: `Retained ${state} ${stage}`,
          state,
          stage,
          displayState: kind,
          ownerNeeded: true,
          attention: [{ kind: 'needsAuthor' as const, reason: 'approval' as const }],
          dependsOn: ['unfinished-dependency'],
          waitReason: 'waiting_on_operator_triage' as const,
          waitDiagnostic: staleWait,
          reviewedSha: state === 'completed' ? 'a'.repeat(40) : null,
        })),
        {
          ...task,
          taskId: 'delivered',
          title: 'Delivered result',
          state: 'completed',
          stage: 'delivered',
          waitReason: 'none',
          reviewedSha: 'b'.repeat(40),
          integratedSha: 'c'.repeat(40),
        },
      ],
    });
  }

  it.each(['cancelled', 'stopped'] as const)(
    'renders %s across unfinished cards, columns and inspector while retaining delivery',
    async (kind) => {
      const board = stoppedBoard(kind);
      const before = JSON.stringify(board);
      const rendered = await renderHeaderless(makeSnapshot(board));
      const label = kind === 'cancelled' ? 'Cancelled' : 'Stopped';
      const boardText = rendered.node('board').text;
      expect(rendered.node('finished').text).toContain(label);
      expect(boardText).toContain(stoppedAt);
      expect(boardText).toContain(board.terminal!.reason);
      expect(boardText).toMatch(/next action:/i);
      expect(boardText).toMatch(/start a new run/i);
      expect(withClass(rendered.node('board'), 'stage-head').map((node) => node.text)).toEqual([
        `${label} 7`,
        'Delivered 1',
      ]);
      const cards = withClass(rendered.node('board'), 'card');
      expect(cards).toHaveLength(8);
      for (const card of cards.slice(0, -1)) {
        expect(card.text).toContain(label);
        expect(card.attrs['data-attention']).toBeUndefined();
      }
      expect(cards.at(-1)!.text).toContain('SHIP');
      expect(cards.at(-1)!.text).not.toContain(label);
      for (let index = 0; index < unfinished.length; index += 1) {
        cards[index]!.listeners.get('click')![0]!();
        expect(rendered.node('inspector').text).toContain(label);
        expect(rendered.node('inspector').text).not.toContain('Waiting for an active worker');
        expect(rendered.node('inspector').text).not.toContain('Verification Wait Diagnostic');
      }
      for (const text of [boardText, rendered.node('inspector').text]) {
        for (const forbidden of [
          'Needs Author',
          'Needs Triage',
          'Waiting for',
          'Queue age',
          'calibrating',
          'min remaining',
          'macos-arm64',
          '2m',
        ])
          expect(text).not.toContain(forbidden);
      }
      cards.at(-1)!.listeners.get('click')![0]!();
      expect(rendered.node('inspector').text).toContain('Delivered');
      expect(rendered.node('inspector').text).toContain('shipped and verified');
      expect(rendered.node('inspector').text).toContain('SHA bbbbbbb');
      expect(rendered.node('inspector').text).not.toContain(label);
      expect(JSON.stringify(board)).toBe(before);
    },
  );

  it.each(['legacy', 'cancelled', 'stopped'] as const)(
    'renders %s empty-plan runs with a terminal timestamp and no planning wait',
    async (kind) => {
      const board = stoppedBoard(kind === 'cancelled' ? 'cancelled' : 'stopped');
      board.tasks = [];
      board.totalWaves = 0;
      board.currentWave = 0;
      if (kind === 'legacy') delete board.terminal;
      const { node } = await renderHeaderless(makeSnapshot(board));
      const label = kind === 'cancelled' ? 'Cancelled' : 'Stopped';
      expect(node('board').text).toContain(label);
      expect(node('board').text).toContain(kind === 'legacy' ? board.updatedAt : stoppedAt);
      expect(node('board').text).toMatch(/start a new run/i);
      if (kind === 'legacy') {
        expect(node('board').text).toContain('Reason not recorded');
        expect(node('board').text).not.toContain('Cancelled');
      }
      for (const text of [node('board').text, node('inspector').text]) {
        expect(text).not.toMatch(/awaiting plan|waiting for|planning is blocked|live hook steps/i);
      }
    },
  );

  it('uses Stopped for legacy task boards with no terminal reason and keeps delivery distinct', async () => {
    const board = stoppedBoard();
    delete board.terminal;
    for (const task of board.tasks) delete task.displayState;
    const { node } = await renderHeaderless(makeSnapshot(board));
    expect(node('board').text).toContain('Reason not recorded');
    expect(node('board').text).toContain(board.updatedAt);
    expect(node('board').text).not.toContain('Cancelled');
    expect(withClass(node('board'), 'stage-head').map((item) => item.text)).toEqual([
      'Stopped 7',
      'Delivered 1',
    ]);
    expect(node('inspector').text).toContain('Stopped');
  });

  it('retains recorded steps without live progress timers after stopping', async () => {
    const board = stoppedBoard();
    board.tasks[0]!.assignee = {
      actorId: 'worker',
      githubLogin: null,
      provider: 'bb',
      memberState: 'active',
      pulse: {
        phase: 'editing',
        summary: 'Editing source files',
        lastProgressAt: stoppedAt,
        silentSeconds: 240,
        isSilent: true,
        waitReason: 'none',
        recentSteps: [
          {
            index: 1,
            category: 'editing',
            label: 'Editing files',
            startedAt: stoppedAt,
            durationMs: null,
          },
        ],
      },
    };
    const { node } = await renderHeaderless(makeSnapshot(board));
    expect(node('inspector').text).toContain('Editing files');
    expect(node('inspector').text).toContain('Duration not recorded');
    for (const text of [node('board').text, node('inspector').text]) {
      expect(text).not.toContain('In progress');
      expect(text).not.toContain('Editing source files');
      expect(text).not.toMatch(/silent/i);
    }
  });

  it.each(['cancelled', 'step_limit_reached', undefined])(
    'passes terminal metadata through public route serialization with safe reason disclosure: %s',
    async (reason) => {
      h = await makeHarness();
      const operator = { tenantId: 'default', actorId: 'operator' };
      const run = await h.services.crew.start(operator, {
        brief: 'Terminal route projection',
        workingContext: { repoPath: '/tmp/project' },
      });
      const planner = h.services.store
        .listCrewMembers(run.id)
        .find(({ role }) => role === 'planner')!;
      await h.services.crew.submitPlan({ ...operator, actorId: planner.id }, run.id, [
        { id: 'ready', description: 'Unfinished work' },
      ]);
      const current = h.services.store.getCrewRun('default', run.id)!;
      h.services.store.updateCrewRun({
        ...current,
        state: 'stopped',
        summary: reason ? { reason } : null,
      });
      const boardResponse = await h.app.inject(`/mission-control/runs/${run.id}/board`);
      expect(boardResponse.statusCode).toBe(200);
      const board = boardResponse.json<CrewBoardResponse>();
      expect(board.terminal).toEqual({
        kind: reason === 'cancelled' ? 'cancelled' : 'stopped',
        reason: reason === 'cancelled' ? reason : reason ? 'Stop reason withheld' : null,
        at: current.updatedAt,
        timestampSource: 'run_updated_at',
      });
      expect(board.tasks[0]).toMatchObject({
        state: 'ready',
        stage: 'queued',
        displayState: reason === 'cancelled' ? 'cancelled' : 'stopped',
        waitReason: 'none',
      });
      const response = await h.app.inject('/mission-control/data');
      expect(response.statusCode).toBe(200);
      expect(response.json().buckets.recentCompleted[0].terminal).toEqual(board.terminal);
      const rendered = await renderHeaderless(response.json(), `?run=${run.id}`);
      expect(rendered.node('board').text).toContain(
        reason === 'cancelled' ? 'Cancelled' : 'Stopped',
      );
      expect(rendered.node('board').text).toContain(current.updatedAt);
      expect(rendered.node('board').text).toMatch(/last (?:run )?update/i);
      expect(rendered.node('board').text).not.toContain('Queued');
    },
  );

  it.each(['failed', 'needs_human', 'request'] as const)(
    'hides stale %s task controls for operators after stopping, retaining active-run actions',
    async (state) => {
      const board = stoppedBoard();
      const task = board.tasks[0]!;
      task.state = state === 'request' ? 'ready' : state;
      const detail = {
        revision: 3,
        tasks: [{ id: task.taskId }],
        requests:
          state === 'request'
            ? [
                {
                  key: 'change',
                  result: { status: 'needs_decision' },
                  payload: { reason: 'Scope changed' },
                },
              ]
            : [],
      };
      const rendered = await renderHeaderless(makeSnapshot(board), `?run=${RUN_ID}`, {
        operatorDetail: detail,
      });
      expect(rendered.node('mode-badge').text).toContain('Live Operator');
      expect(
        rendered
          .node('inspector')
          .allDescendants()
          .filter((node) => ['button', 'input'].includes(node.tagName)),
      ).toEqual([]);
      expect(rendered.node('inspector').text).not.toContain('Operator Recovery');

      const active = { ...board, state: 'executing' as const, bucket: 'active' as const };
      delete active.terminal;
      active.tasks = active.tasks.map(({ displayState: _displayState, ...card }) => card);
      await rendered.poll(makeSnapshot(active));
      expect(rendered.node('inspector').text).toContain(
        state === 'request' ? 'Approve' : 'Retry Task & Resume',
      );
      expect(rendered.node('board').text).toContain('min remaining');
      expect(rendered.node('board').text).toContain('Waiting for');
      expect(rendered.fetched.every(({ method }) => method === 'GET')).toBe(true);
    },
  );

  it('repaints an active legacy snapshot when stopped metadata arrives and clears calibration', async () => {
    const active = makeBoard();
    const rendered = await renderHeaderless(makeSnapshot(active));
    expect(rendered.node('board').text).toContain('calibrating');
    expect(rendered.node('inspector').text).toContain('Waiting for an active worker assignment');
    const stopped = {
      ...active,
      state: 'stopped' as const,
      bucket: 'recent_completed' as const,
      terminal: stoppedBoard().terminal,
    };
    await rendered.poll(makeSnapshot(stopped));
    expect(rendered.node('board').text).toContain('Cancelled');
    expect(rendered.node('board').text).not.toContain('calibrating');
    expect(rendered.node('inspector').text).not.toContain('Waiting for');
  });
});

describe('mission control web cross-crew summary DOM', () => {
  it('renders concise run badges and selected-board rows with fixed peers and safe text nodes', async () => {
    const summary = crossCrew();
    const hostileLabel = '<img src=x onerror=alert(1)> private peer prose';
    const invalidPaths = [
      '../private-note.txt',
      '/tmp/private-note.txt',
      'C:\\private-note.txt',
      'src//private-note.txt',
      'src/./private-note.txt',
      '%2e%2e/private-note.txt',
      'src/<img src=x onerror=alert(1)>',
    ];
    summary.pacts[0]!.peerRunId = 'private-peer-run-alpha';
    summary.dependencies[0]!.peerRunId = 'private-peer-run-alpha';
    summary.dependencies[1]!.peerRunId = 'private-peer-run-beta';
    summary.conflictWarnings[0]!.peerRunId = 'private-peer-run-alpha';
    summary.conflictWarnings[0]!.paths.push(...invalidPaths);
    const board = makeBoard({
      crossCrew: {
        ...summary,
        pacts: summary.pacts.map((pact) => ({
          ...pact,
          peerLabel: hostileLabel,
          peerTitle: hostileLabel,
          terms: { privateNote: 'Do not disclose peer-authored terms' },
        })),
      },
    });
    const rendered = await renderHeaderless(makeSnapshot(board, 'observer'));

    expect(withClass(rendered.node('running'), 'cross-crew-badges')).toHaveLength(1);
    for (const badge of [
      'Pact: proposed',
      'Upstream Peer 1 waiting · Wait only · Dependent task count unavailable',
      'Downstream Peer 2 satisfied · Rebase onto peer · Dependent task count unavailable',
      '1 conflict warning',
    ]) {
      expect(rendered.node('running').text).toContain(badge);
    }
    expect(rendered.node('running').text).not.toContain('src/shared.ts');
    expect(withClass(rendered.node('board'), 'cross-crew-details')).toHaveLength(1);
    expect(withClass(rendered.node('board'), 'cross-crew-row')).toHaveLength(4);
    for (const detail of [
      'Cross-crew',
      'Peer 1',
      'Peer 2',
      'Sequence',
      'proposed',
      'Upstream',
      'Downstream',
      'Wait only',
      'Rebase onto peer',
      'src/shared.ts',
    ]) {
      expect(rendered.node('board').text).toContain(detail);
    }
    for (const root of [rendered.node('running'), rendered.node('board')]) {
      expect(root.text).not.toContain(hostileLabel);
      expect(root.text).not.toContain('Do not disclose peer-authored terms');
      expect(root.text).not.toContain('private-peer-run-alpha');
      expect(root.text).not.toContain('private-peer-run-beta');
      for (const path of invalidPaths) expect(root.text).not.toContain(path);
      expect(root.allDescendants().some((child) => child.tagName === 'img')).toBe(false);
      expect(root.allDescendants().some((child) => Object.hasOwn(child.attrs, 'style'))).toBe(
        false,
      );
    }
    expect(rendered.pageBody).not.toMatch(/\.innerHTML\b|\sstyle\s*=/i);
  });

  it('renders every pact state and marks rejected, escalated and failed dependency rows as warnings', async () => {
    const cases = [
      ['sequence', 'Sequence', 'proposed'],
      ['deduplicate', 'Deduplicate', 'countered'],
      ['partition', 'Partition', 'accepted'],
      ['shared_contract', 'Shared contract', 'rejected'],
      ['escalate', 'Escalate', 'escalated'],
      ['sequence', 'Sequence', 'superseded'],
    ] as const;
    const summary = crossCrew();
    summary.pacts = cases.map(([kind, , state], index) => ({
      ...summary.pacts[0]!,
      pactId: `pact-${index + 1}`,
      kind,
      state,
      round: 2,
    }));
    summary.dependencies = summary.dependencies.map((dependency) => ({
      ...dependency,
      state: 'upstream_failed',
    }));
    summary.conflictWarnings = [];
    const rendered = await renderHeaderless(makeSnapshot(makeBoard({ crossCrew: summary })));
    for (const [, kind, state] of cases) {
      expect(rendered.node('running').text).toContain(`Pact: ${state}`);
      expect(rendered.node('board').text).toContain(`${kind} pact: ${state} · Round 2`);
    }
    for (const dependency of [
      'Upstream Peer 1 blocked (prerequisite failed or stopped) · Wait only · Dependent task count unavailable',
      'Downstream Peer 2 blocked (this prerequisite failed or stopped) · Rebase onto peer · Dependent task count unavailable',
    ]) {
      expect(rendered.node('running').text).toContain(dependency);
      expect(rendered.node('board').text).toContain(dependency);
    }
    const rows = withClass(rendered.node('board'), 'cross-crew-row');
    expect(rows).toHaveLength(8);
    const warnings = rows.filter((row) => row.className.split(' ').includes('amber'));
    expect(warnings).toHaveLength(4);
    expect(warnings.map((row) => row.text).join(' ')).toContain('rejected');
    expect(warnings.map((row) => row.text).join(' ')).toContain('escalated');
    expect(warnings.map((row) => row.text).join(' ')).toContain('failed or stopped');
  });

  it('keeps conflict warnings visible when an Observer receives no paths', async () => {
    const summary = crossCrew();
    summary.pacts = [];
    summary.dependencies = [];
    summary.conflictWarnings[0]!.paths = [];
    const rendered = await renderHeaderless(makeSnapshot(makeBoard({ crossCrew: summary })));
    expect(rendered.node('running').text).toContain('1 conflict warning');
    expect(withClass(rendered.node('board'), 'cross-crew-row')).toHaveLength(1);
    expect(rendered.node('board').text).toContain('Peer 1');
    expect(rendered.node('board').text).toContain('paths withheld');
    expect(rendered.node('board').text).not.toContain('src/shared.ts');
  });

  it('creates no cross-crew UI when the summary is absent or empty', async () => {
    for (const summary of [undefined, { pacts: [], dependencies: [], conflictWarnings: [] }]) {
      const rendered = await renderHeaderless(makeSnapshot(makeBoard({ crossCrew: summary })));
      expect(withClass(rendered.node('running'), 'cross-crew-badges')).toHaveLength(0);
      expect(withClass(rendered.node('board'), 'cross-crew-details')).toHaveLength(0);
      expect(withClass(rendered.node('board'), 'cross-crew-row')).toHaveLength(0);
      expect(rendered.node('board').text).not.toContain('Cross-crew');
    }
  });

  it('replaces summary-only changes and removes stale badges and rows on the next poll', async () => {
    const board = makeBoard({ crossCrew: crossCrew() });
    const rendered = await renderHeaderless(makeSnapshot(board, 'observer'));
    expect(rendered.node('running').text).toContain('Pact: proposed');
    const updated = crossCrew();
    updated.pacts[0]!.state = 'accepted';
    updated.dependencies[0]!.state = 'satisfied';
    updated.conflictWarnings = [];
    await rendered.poll(makeSnapshot({ ...board, crossCrew: updated }, 'observer'));
    expect(rendered.node('running').text).toContain('Pact: accepted');
    expect(rendered.node('running').text).toContain('Upstream Peer 1 satisfied');
    expect(rendered.node('running').text).not.toContain('Pact: proposed');
    expect(rendered.node('running').text).not.toContain('conflict warning');
    expect(rendered.node('board').text).toContain('accepted');
    expect(rendered.node('board').text).not.toContain('src/shared.ts');
    expect(withClass(rendered.node('board'), 'cross-crew-row')).toHaveLength(3);

    await rendered.poll(makeSnapshot({ ...board, crossCrew: undefined }, 'observer'));
    expect(withClass(rendered.node('running'), 'cross-crew-badges')).toHaveLength(0);
    expect(withClass(rendered.node('board'), 'cross-crew-details')).toHaveLength(0);
    expect(rendered.node('board').text).not.toContain('Cross-crew');
    expect(rendered.node('running').text).toContain('Synthetic Wait Run');
    expect(rendered.node('board').text).toContain('Task 1');
    expect(rendered.fetched).toEqual([
      { url: '/mission-control/data', method: 'GET' },
      { url: '/mission-control/data', method: 'GET' },
      { url: '/mission-control/data', method: 'GET' },
    ]);
  });

  it('updates prerequisite wording when only the visible peer state changes during polling', async () => {
    const peerRunId = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
    const board = makeBoard({
      crossCrew: {
        pacts: [],
        dependencies: [],
        dependencyGroups: [
          {
            peerRunId: 'peer-1',
            peerDisplay: { runId: peerRunId, issueNumber: 219 },
            direction: 'upstream',
            gitMode: 'wait_only',
            state: 'upstream_failed',
            dependentTaskCount: 2,
            runWideDependencyCount: 0,
          },
        ],
        conflictWarnings: [],
      },
    });
    const snapshot = (state?: 'stopped' | 'failed') => {
      const value = makeSnapshot(board, 'observer');
      value.buckets.recentCompleted = state
        ? [makeBoard({ runId: peerRunId, state, bucket: 'recent_completed' })]
        : [];
      return value;
    };
    const rendered = await renderHeaderless(snapshot('stopped'));
    const text = () => withClass(rendered.node('board'), 'dependency-group')[0]!.text;
    expect(text()).toContain('Upstream #219 blocked (prerequisite stopped)');
    await rendered.poll(snapshot('failed'));
    expect(text()).toContain('Upstream #219 blocked (prerequisite failed)');
    expect(text()).not.toContain('prerequisite stopped');
    await rendered.poll(snapshot());
    expect(text()).toContain('Upstream #219 blocked (prerequisite failed or stopped)');
  });

  it.each([
    ['waiting_on_peer_pact', 'Waiting for a peer pact'],
    ['waiting_on_peer_run', 'Waiting for a peer run'],
  ] as const)(
    'preserves %s labels and verification diagnostics beside the summary',
    async (code, detail) => {
      const waitDiagnostic: WaitDiagnostic = {
        code,
        detail,
        verificationWait: {
          stage: 'qa',
          capability: 'macos-arm64',
          ageSeconds: 90,
          replacementsUsed: 0,
          maxReplacements: 1,
          reason: 'runtime_unavailable',
          attention: 'waiting',
          needsTriage: false,
          escalation: 'none',
          nextAction: 'wait_for_capable_runner',
        },
      };
      const board = makeBoard({
        crossCrew: crossCrew(),
        waitReason: code,
        waitDiagnostic,
        tasks: [{ ...makeBoard().tasks[0]!, waitReason: code, waitDiagnostic }],
      });
      const rendered = await renderHeaderless(makeSnapshot(board, 'observer'));
      expect(rendered.node('board').text).toContain('Cross-crew');
      expect(rendered.node('board').text).toContain(detail);
      expect(rendered.node('board').text).toContain('Waiting (non-triage)');
      expect(rendered.node('board').text).toContain('macos-arm64');
      expect(rendered.node('inspector').text).toContain('Verification Wait Diagnostic');
      expect(rendered.node('inspector').text).toContain('Replacements: 0/1');
      expect(rendered.node('inspector').text).toContain('Wait for a capable verification runner');
    },
  );
});

describe('mission control web verification wait diagnostics (D2 web)', () => {
  it('sanitizes public wait diagnostics by allowlisting D1 fields and withholding invalid or extra data', () => {
    const legacy: WaitDiagnostic = {
      code: 'waiting_on_qa_slot',
      detail: 'raw untrusted detail',
      remainingSeconds: 120,
    };
    const sanitizedLegacy = sanitizePublicWaitDiagnostic(legacy);
    expect(sanitizedLegacy).toEqual({
      code: 'waiting_on_qa_slot',
      detail: 'Waiting for checks',
      remainingSeconds: 120,
    });
    expect(sanitizedLegacy).not.toHaveProperty('verificationWait');

    const valid: VerificationWaitDiagnostic = {
      stage: 'qa',
      capability: 'macos-arm64',
      ageSeconds: 90,
      replacementsUsed: 0,
      maxReplacements: 1,
      reason: 'runtime_unavailable',
      attention: 'waiting',
      needsTriage: false,
      escalation: 'none',
      nextAction: 'wait_for_capable_runner',
    };
    expect(
      sanitizePublicWaitDiagnostic({
        code: 'waiting_on_qa_slot',
        detail: 'ignored',
        verificationWait: valid,
      }),
    ).toEqual({
      code: 'waiting_on_qa_slot',
      detail: 'Waiting for checks',
      verificationWait: valid,
    });

    const withExtra = {
      code: 'waiting_on_qa_slot',
      detail: 'ignored',
      verificationWait: {
        ...valid,
        rawReason: 'secret stderr dump',
        provider: 'internal-provider',
      },
    } as WaitDiagnostic;
    const sanitizedExtra = sanitizePublicWaitDiagnostic(withExtra);
    expect(sanitizedExtra).not.toHaveProperty('verificationWait');

    const contradictory = {
      code: 'waiting_on_qa_slot',
      detail: 'ignored',
      verificationWait: {
        ...valid,
        attention: 'waiting',
        needsTriage: true,
      },
    } as WaitDiagnostic;
    expect(sanitizePublicWaitDiagnostic(contradictory)).not.toHaveProperty('verificationWait');

    const unsafeCap = {
      code: 'waiting_on_qa_slot',
      detail: 'ignored',
      verificationWait: {
        ...valid,
        capability: 'https://secret.example.test/tok_abcdef',
      },
    } as WaitDiagnostic;
    expect(sanitizePublicWaitDiagnostic(unsafeCap)).not.toHaveProperty('verificationWait');
  });

  it('renders all 5 attention states read-only with omitted optional fields and zero mutation controls', async () => {
    const cases: Array<{
      vw: VerificationWaitDiagnostic;
      expectTexts: string[];
      forbidTexts: string[];
    }> = [
      {
        vw: {
          stage: 'qa',
          capability: 'macos-arm64',
          reason: 'awaiting_verification',
          attention: 'waiting',
          needsTriage: false,
          escalation: 'none',
          nextAction: 'wait_for_capable_runner',
        },
        expectTexts: [
          'QA',
          'Waiting (non-triage)',
          'macos-arm64',
          'Awaiting verification',
          'Wait for a capable verification runner',
        ],
        forbidTexts: ['Wait age:', 'Replacements:', 'Timed wait escalation'],
      },
      {
        vw: {
          stage: 'review',
          capability: 'linux-x64',
          ageSeconds: 1800,
          reason: 'dependency_unavailable',
          attention: 'timed_escalation',
          needsTriage: true,
          escalation: 'timed_wait',
          nextAction: 'inspect_timed_wait',
        },
        expectTexts: [
          'Review',
          'Timed escalation',
          'Timed wait escalation',
          'linux-x64',
          'Verification dependency unavailable',
          '30m',
          'Inspect timed verification wait',
        ],
        forbidTexts: ['Replacements:'],
      },
      {
        vw: {
          stage: 'qa',
          capability: 'required verification capability',
          ageSeconds: 240,
          replacementsUsed: 1,
          maxReplacements: 1,
          reason: 'replacement_exhausted',
          attention: 'exhausted',
          needsTriage: true,
          escalation: 'replacement_exhausted',
          nextAction: 'inspect_exhausted_verification',
        },
        expectTexts: [
          'QA',
          'Verification exhausted',
          'Replacement budget exhausted',
          'required verification capability',
          '4m',
          '1/1',
          'Inspect exhausted verification',
        ],
        forbidTexts: [],
      },
      {
        vw: {
          stage: 'work',
          capability: 'linux:x64',
          reason: 'suspect_lease',
          attention: 'suspect_ownership',
          needsTriage: true,
          escalation: 'none',
          nextAction: 'inspect_suspect_ownership',
        },
        expectTexts: [
          'Work',
          'Suspect ownership',
          'Suspect verification lease',
          'linux:x64',
          'Inspect suspect lease ownership',
        ],
        forbidTexts: ['Wait age:', 'Replacements:'],
      },
      {
        vw: {
          stage: 'qa',
          capability: 'macos-arm64',
          replacementsUsed: 0,
          reason: 'contract_or_output_mismatch',
          attention: 'assertion_failed',
          needsTriage: true,
          escalation: 'none',
          nextAction: 'review_assertion_failure',
        },
        expectTexts: [
          'QA',
          'Assertion failed',
          'Contract or output mismatch',
          'macos-arm64',
          'Replacements used: 0',
          'Review verification assertion failure',
        ],
        forbidTexts: ['Wait age:'],
      },
    ];

    for (const entry of cases) {
      const board = makeBoard({
        tasks: [
          {
            ...makeBoard().tasks[0]!,
            waitDiagnostic: {
              code: 'waiting_on_qa_slot',
              detail: 'Waiting for checks',
              verificationWait: entry.vw,
            },
          },
        ],
      });
      const { node, fetched } = await renderHeaderless(makeSnapshot(board, 'observer'));
      const boardText = node('board').text;
      const inspText = node('inspector').text;

      for (const expected of entry.expectTexts) {
        expect(boardText, `board missing ${expected}`).toContain(expected);
        expect(inspText, `inspector missing ${expected}`).toContain(expected);
      }
      for (const forbidden of entry.forbidTexts) {
        expect(inspText, `inspector unexpectedly contained ${forbidden}`).not.toContain(forbidden);
      }

      const controls = [
        ...node('board').allDescendants(),
        ...node('inspector').allDescendants(),
      ].filter((el) => ['button', 'input', 'form', 'select', 'textarea'].includes(el.tagName));
      expect(controls).toHaveLength(0);
      expect(fetched.every((req) => req.method === 'GET')).toBe(true);
    }
  });

  it('renders run-level awaiting-plan verification wait and withholds unsafe or raw extra properties', async () => {
    const board = makeBoard({
      tasks: [],
      totalWaves: 0,
      waitDiagnostic: {
        code: 'waiting_on_qa_slot',
        detail: 'Waiting for checks',
        verificationWait: {
          stage: 'qa',
          capability: 'macos-arm64',
          reason: 'contradictory_observation',
          attention: 'exhausted',
          needsTriage: true,
          escalation: 'manual_triage',
          nextAction: 'inspect_exhausted_verification',
          extraRaw: 'leak-raw-detail',
          provider: 'private-provider-xyz',
        } as unknown as VerificationWaitDiagnostic,
      },
    });
    const { node } = await renderHeaderless(makeSnapshot(board));
    expect(node('board').text).toContain('Waiting for the task plan.');
    expect(node('board').text).toContain('Verification exhausted');
    expect(node('board').text).toContain('Manual triage required');
    expect(node('board').text).not.toContain('leak-raw-detail');
    expect(node('board').text).not.toContain('private-provider-xyz');

    const xssBoard = makeBoard({
      tasks: [
        {
          ...makeBoard().tasks[0]!,
          waitDiagnostic: {
            code: 'waiting_on_qa_slot',
            detail: 'Waiting for checks',
            verificationWait: {
              stage: 'qa',
              capability: '<script>alert(1)</script>',
              reason: 'awaiting_verification',
              attention: 'waiting',
              needsTriage: false,
              escalation: 'none',
              nextAction: 'wait_for_capable_runner',
            },
          },
        },
      ],
    });
    const xssRender = await renderHeaderless(makeSnapshot(xssBoard));
    expect(xssRender.node('board').text).not.toContain('<script>');
    expect(xssRender.node('inspector').text).not.toContain('<script>');
  });

  it('preserves legacy snapshots without verificationWait and headerless filter behavior', async () => {
    const legacyBoard = makeBoard({
      tasks: [
        {
          ...makeBoard().tasks[0]!,
          waitDiagnostic: {
            code: 'waiting_on_qa_slot',
            detail: 'Waiting for checks',
          },
        },
      ],
    });
    const { node, fetched } = await renderHeaderless(makeSnapshot(legacyBoard));
    expect(fetched).toEqual([{ url: '/mission-control/data', method: 'GET' }]);
    expect(node('board').text).toContain('Waiting for checks');
    expect(node('board').text).not.toContain('Verification Wait Diagnostic');
    expect(node('inspector').text).not.toContain('Verification Wait Diagnostic');
    expect(node('pool').text).toContain('Host A');

    const deliveredBoard = makeBoard({
      tasks: [
        {
          ...makeBoard().tasks[0]!,
          stage: 'delivered',
          waitDiagnostic: {
            code: 'waiting_on_qa_slot',
            detail: 'Waiting for checks',
            verificationWait: {
              stage: 'qa',
              capability: 'macos-arm64',
              reason: 'awaiting_verification',
              attention: 'waiting',
              needsTriage: false,
              escalation: 'none',
              nextAction: 'wait_for_capable_runner',
            },
          },
        },
      ],
    });
    const deliveredRender = await renderHeaderless(makeSnapshot(deliveredBoard));
    expect(deliveredRender.node('board').text).not.toContain('Waiting (non-triage)');
    expect(deliveredRender.node('inspector').text).not.toContain('Verification Wait Diagnostic');
  });

  it('keeps run-filter, pool filter, and wave tabs intact in window mode', async () => {
    const board = makeBoard({
      totalWaves: 2,
      tasks: [
        {
          ...makeBoard().tasks[0]!,
          taskId: 'task-1',
          title: 'Wave One Task',
          waveIndex: 1,
          waitDiagnostic: {
            code: 'waiting_on_qa_slot',
            detail: 'Waiting for checks',
            verificationWait: {
              stage: 'qa',
              capability: 'macos-arm64',
              reason: 'awaiting_verification',
              attention: 'waiting',
              needsTriage: false,
              escalation: 'none',
              nextAction: 'wait_for_capable_runner',
            },
          },
        },
        {
          ...makeBoard().tasks[0]!,
          taskId: 'task-2',
          title: 'Wave Two Task',
          waveIndex: 2,
        },
      ],
    });

    if (!h) h = await makeHarness();
    const page = await h.app.inject('/mission-control');
    const scriptSource = page.body.match(/<script>([\s\S]*?)<\/script>/)![1]!;
    const nodes = new Map<string, ElementFixture>();
    const node = (id: string) => {
      if (!nodes.has(id)) nodes.set(id, new ElementFixture('div'));
      return nodes.get(id)!;
    };
    const snapshot = makeSnapshot(board, 'observer');

    await new Promise<number>((done) => {
      runInNewContext(scriptSource, {
        URLSearchParams,
        window: {
          sessionStorage: {
            getItem: () => null,
            setItem: () => undefined,
            removeItem: () => undefined,
          },
          localStorage: { getItem: () => null, setItem: () => undefined },
          history: { replaceState: () => undefined },
        },
        location: {
          pathname: '/mission-control',
          search: `?run=${RUN_ID}`,
          href: `http://localhost/mission-control?run=${RUN_ID}`,
        },
        document: {
          documentElement: {
            getAttribute: () => null,
            setAttribute: () => undefined,
            dataset: { portal: 'true' },
          },
          getElementById: node,
          createElement: (tagName: string) => new ElementFixture(tagName),
        },
        clearTimeout: () => undefined,
        setTimeout: (_poll: unknown, interval: number) => done(interval),
        fetch: async (url: string) => ({
          ok: true,
          status: 200,
          json: () => (url.startsWith('/mission-control/data') ? snapshot : board),
        }),
      });
    });

    expect(node('running').text).toContain('Synthetic Wait Run');
    const filterListeners = node('run-filter').listeners.get('input') ?? [];
    expect(filterListeners.length).toBeGreaterThan(0);
    filterListeners[0]!({ target: { value: 'nomatch' } });
    expect(node('running').text).not.toContain('Synthetic Wait Run');

    const poolListeners = node('btn-pool-filter').listeners.get('click') ?? [];
    expect(poolListeners.length).toBeGreaterThan(0);
    poolListeners[0]!();
    expect(node('btn-pool-filter').textContent).toContain('Showing: All Nodes');

    const waveButtons = node('board')
      .allDescendants()
      .filter((el) => el.tagName === 'button' && String(el.textContent).startsWith('Wave 2'));
    expect(waveButtons.length).toBe(1);
    waveButtons[0]!.listeners.get('click')![0]!();
    expect(node('board').text).toContain('Wave Two Task');
    expect(node('board').text).not.toContain('Wave One Task');
  });

  it('renders board-level verificationWait when waves exist (QA-stage and escalated) and hides it once delivered', async () => {
    const qaBoard = makeBoard({
      tasks: [
        {
          ...makeBoard().tasks[0]!,
          taskId: 'task-1',
          title: 'Active Wave Task',
          waveIndex: 1,
          stage: 'in_qa',
        },
      ],
      totalWaves: 1,
      waitDiagnostic: {
        code: 'waiting_on_qa_slot',
        detail: 'Waiting for checks',
        verificationWait: {
          stage: 'qa',
          capability: 'macos-arm64',
          ageSeconds: 185,
          replacementsUsed: 0,
          maxReplacements: 2,
          reason: 'runtime_unavailable',
          attention: 'waiting',
          needsTriage: false,
          escalation: 'none',
          nextAction: 'wait_for_capable_runner',
        },
      },
    });
    const qaRender = await renderHeaderless(makeSnapshot(qaBoard, 'observer'));
    expect(qaRender.node('board').text).toContain('Active Wave Task');
    expect(qaRender.node('board').text).toContain('Waiting (non-triage)');
    expect(qaRender.node('board').text).toContain('macos-arm64');
    expect(qaRender.node('board').text).toContain('3m 5s');
    expect(qaRender.node('board').text).toContain('Replacements: 0/2');
    expect(qaRender.node('board').text).toContain('Wait for a capable verification runner');

    const escalatedBoard = makeBoard({
      bucket: 'needs_attention',
      waitDiagnostic: {
        code: 'waiting_on_qa_slot',
        detail: 'Waiting for checks',
        verificationWait: {
          stage: 'qa',
          capability: 'linux-x64',
          reason: 'replacement_exhausted',
          attention: 'exhausted',
          needsTriage: true,
          escalation: 'replacement_exhausted',
          nextAction: 'inspect_exhausted_verification',
          replacementsUsed: 1,
          maxReplacements: 1,
        },
      },
    });
    const escRender = await renderHeaderless(makeSnapshot(escalatedBoard));
    expect(escRender.node('board').text).toContain('Verification exhausted');
    expect(escRender.node('board').text).toContain('Replacement budget exhausted');
    expect(escRender.node('board').text).toContain('linux-x64');
    const controls = escRender
      .node('board')
      .allDescendants()
      .filter((el) => ['button', 'input', 'form', 'select', 'textarea'].includes(el.tagName));
    expect(controls).toHaveLength(0);

    const deliveredBoard = makeBoard({
      stage: 'delivered',
      state: 'done',
      bucket: 'recent_completed',
      waitDiagnostic: qaBoard.waitDiagnostic,
    });
    const deliveredRender = await renderHeaderless(makeSnapshot(deliveredBoard));
    expect(deliveredRender.node('board').text).not.toContain('Waiting (non-triage)');
  });

  it('enforces whole-map vocabulary, label, age, replacement, validator, and capability-rule parity across layers', async () => {
    if (!h) h = await makeHarness();
    const page = await h.app.inject('/mission-control');
    expect(page.statusCode).toBe(200);
    const scriptSource = page.body.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(scriptSource).toBeTruthy();

    // Extract the browser script's pure verification-wait declarations without running DOM boot.
    const startIdx = scriptSource!.indexOf('const vwGenericCapability =');
    const endIdx = scriptSource!.indexOf('const silence =');
    expect(startIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(startIdx);
    const vwSnippet = scriptSource!.slice(startIdx, endIdx);

    const browser = runInNewContext(
      `${vwSnippet}; ({
        vwGenericCapability,
        vwMaxAgeSeconds,
        vwMaxReplacements,
        vwStageLabels,
        vwAttentionLabels,
        vwEscalationLabels,
        vwReasonLabels,
        vwNextActionLabels,
        isSafeVwCapability,
        safeVerificationWait,
        formatVwAge,
        formatVwReplacements,
        formatVerificationWaitLine,
      });`,
      {},
    ) as {
      vwGenericCapability: string;
      vwMaxAgeSeconds: number;
      vwMaxReplacements: number;
      vwStageLabels: Record<string, string>;
      vwAttentionLabels: Record<string, string>;
      vwEscalationLabels: Record<string, string>;
      vwReasonLabels: Record<string, string>;
      vwNextActionLabels: Record<string, string>;
      isSafeVwCapability: (v: unknown) => boolean;
      safeVerificationWait: (v: unknown) => VerificationWaitDiagnostic | null;
      formatVwAge: (s: number) => string;
      formatVwReplacements: (v: {
        replacementsUsed?: number;
        maxReplacements?: number;
      }) => string | null;
      formatVerificationWaitLine: (v: VerificationWaitDiagnostic) => string;
    };

    expect(browser.vwGenericCapability).toBe(GENERIC_VERIFICATION_CAPABILITY);
    expect(browser.vwMaxAgeSeconds).toBe(MAX_WAIT_AGE_SECONDS);
    expect(browser.vwMaxReplacements).toBe(MAX_WAIT_REPLACEMENTS);

    const schemaEnumKeys = (prop: { anyOf?: Array<{ const?: string }> }): string[] =>
      (prop.anyOf ?? []).map((entry) => String(entry.const)).sort();

    const props = VerificationWaitDiagnosticSchema.properties;
    const maps: Array<{
      name: string;
      schemaKeys: string[];
      browserMap: Record<string, string>;
      domainMap: Readonly<Record<string, string>>;
      overrides?: Record<string, string>;
    }> = [
      {
        name: 'stage',
        schemaKeys: schemaEnumKeys(props.stage as { anyOf?: Array<{ const?: string }> }),
        browserMap: browser.vwStageLabels,
        domainMap: VERIFICATION_WAIT_STAGE_LABELS,
      },
      {
        name: 'attention',
        schemaKeys: schemaEnumKeys(props.attention as { anyOf?: Array<{ const?: string }> }),
        browserMap: browser.vwAttentionLabels,
        domainMap: VERIFICATION_WAIT_ATTENTION_LABELS,
        overrides: { waiting: 'Waiting (non-triage)' },
      },
      {
        name: 'escalation',
        schemaKeys: schemaEnumKeys(props.escalation as { anyOf?: Array<{ const?: string }> }),
        browserMap: browser.vwEscalationLabels,
        domainMap: VERIFICATION_WAIT_ESCALATION_LABELS,
      },
      {
        name: 'reason',
        schemaKeys: schemaEnumKeys(props.reason as { anyOf?: Array<{ const?: string }> }),
        browserMap: browser.vwReasonLabels,
        domainMap: VERIFICATION_WAIT_REASON_LABELS,
      },
      {
        name: 'nextAction',
        schemaKeys: schemaEnumKeys(props.nextAction as { anyOf?: Array<{ const?: string }> }),
        browserMap: browser.vwNextActionLabels,
        domainMap: VERIFICATION_WAIT_NEXT_ACTION_LABELS,
      },
    ];

    for (const m of maps) {
      expect(Object.keys(m.browserMap).sort(), `${m.name} browser keys`).toEqual(m.schemaKeys);
      expect(Object.keys(m.domainMap).sort(), `${m.name} domain keys`).toEqual(m.schemaKeys);
      for (const key of m.schemaKeys) {
        const label = m.browserMap[key];
        expect(typeof label, `${m.name}.${key} type`).toBe('string');
        expect(label!.trim().length, `${m.name}.${key} non-empty`).toBeGreaterThan(0);
        expect(label, `${m.name}.${key} no html`).not.toMatch(/[<>]/);
        expect(label, `${m.name}.${key} exact label`).toBe(m.overrides?.[key] ?? m.domainMap[key]!);
      }
    }

    // Capability validation parity across domain, contract, and browser script.
    const ghpCanary = ['ghp', 'syntheticCanary12345'].join('_');
    const skCanary = ['prefix:sk', '12345678'].join('-');
    const tokCanary = ['tok', 'abcdef12'].join('_');
    const capabilities: unknown[] = [
      GENERIC_VERIFICATION_CAPABILITY,
      'macos-arm64',
      'linux:x64',
      'go_1.23',
      'a'.repeat(23),
      'a'.repeat(24),
      'a.b.'.repeat(16).slice(0, 64),
      'a.b.'.repeat(17).slice(0, 65),
      'qa',
      'QA',
      '',
      ' macos-arm64',
      'macos arm64',
      'foo\nbar',
      '/tmp/private/path',
      'foo..bar',
      'https://example.test/cap',
      '<script>alert(1)</script>',
      'bearer-token',
      'my-secret',
      'password-cap',
      'credential-x',
      tokCanary,
      ghpCanary,
      skCanary,
      'AKIAIOSFODNN7EXAMPLE',
      123,
      null,
      undefined,
    ];
    for (const cap of capabilities) {
      const contractOk = isSafeVerificationCapabilityDisplay(cap);
      const browserOk = browser.isSafeVwCapability(cap);
      const domainSafe =
        cap === GENERIC_VERIFICATION_CAPABILITY ||
        (resolveSafeVerificationCapability(cap) === cap &&
          resolveSafeVerificationCapability(cap) !== GENERIC_VERIFICATION_CAPABILITY);
      expect(browserOk, `browser vs contract for ${String(cap)}`).toBe(contractOk);
      expect(domainSafe, `domain vs contract for ${String(cap)}`).toBe(contractOk);
    }

    // Age & replacement formatting parity with domain helpers.
    for (const seconds of [
      0,
      1,
      59,
      60,
      61,
      185,
      3599,
      3600,
      3660,
      86399,
      86400,
      90000,
      MAX_WAIT_AGE_SECONDS,
    ]) {
      expect(browser.formatVwAge(seconds), `age ${seconds}`).toBe(
        formatVerificationWaitAge(seconds),
      );
    }
    const sampleDisplay: VerificationWaitDiagnostic = {
      stage: 'qa',
      capability: 'macos-arm64',
      ageSeconds: 125,
      replacementsUsed: 1,
      maxReplacements: 2,
      reason: 'runtime_unavailable',
      attention: 'timed_escalation',
      needsTriage: true,
      escalation: 'timed_wait',
      nextAction: 'inspect_timed_wait',
    };
    expect(formatVerificationWaitSummary(sampleDisplay)).toContain('age: 2m 5s');
    expect(formatVerificationWaitSummary(sampleDisplay)).toContain('replacements: 1/2');
    expect(browser.formatVerificationWaitLine(sampleDisplay)).toContain('2m 5s');
    expect(browser.formatVerificationWaitLine(sampleDisplay)).toContain('Replacements: 1/2');
    expect(browser.formatVwReplacements({ replacementsUsed: 1 })).toBe('Replacements used: 1');
    expect(browser.formatVwReplacements({ maxReplacements: 3 })).toBe('Max replacements: 3');
    expect(browser.formatVwReplacements({})).toBeNull();

    // Validator parity across valid & contradictory states.
    const validatorCases: unknown[] = [
      sampleDisplay,
      {
        ...sampleDisplay,
        attention: 'waiting',
        needsTriage: false,
        escalation: 'none',
        nextAction: 'wait_for_capable_runner',
      },
      {
        ...sampleDisplay,
        attention: 'waiting',
        needsTriage: true,
        escalation: 'none',
        nextAction: 'wait_for_capable_runner',
      },
      { ...sampleDisplay, replacementsUsed: 3, maxReplacements: 2 },
      { ...sampleDisplay, ageSeconds: MAX_WAIT_AGE_SECONDS + 1 },
      { ...sampleDisplay, stage: 'unknown_stage' },
      { ...sampleDisplay, reason: 'assertion_failed' },
      {
        stage: 'qa',
        capability: 'macos-arm64',
        reason: 'replacement_exhausted',
        attention: 'exhausted',
        needsTriage: true,
        escalation: 'replacement_exhausted',
        nextAction: 'inspect_exhausted_verification',
        replacementsUsed: 0,
        maxReplacements: 1,
      },
    ];
    for (const candidate of validatorCases) {
      expect(browser.safeVerificationWait(candidate) !== null).toBe(
        isValidVerificationWaitDiagnostic(candidate),
      );
    }
  });

  it('rejects hostile verificationWait field injections and runs legacy payloads with zero console errors', async () => {
    const hostileVariants: Array<Record<string, unknown>> = [
      { stage: '<img src=x onerror=alert(1)>' },
      { attention: '<script>x</script>' },
      { escalation: 'javascript:alert(1)' },
      { reason: '__proto__' },
      { nextAction: 'constructor' },
      { capability: '<img src=x onerror=alert(1)>' },
      { capability: '/etc/passwd' },
      { capability: ['ghp', 'secretCanary987654321'].join('_') },
      { ageSeconds: '100' },
      { replacementsUsed: -1 },
      { maxReplacements: 101 },
    ];
    const baseValid: VerificationWaitDiagnostic = {
      stage: 'qa',
      capability: 'macos-arm64',
      reason: 'runtime_unavailable',
      attention: 'waiting',
      needsTriage: false,
      escalation: 'none',
      nextAction: 'wait_for_capable_runner',
    };
    for (const patch of hostileVariants) {
      const sanitized = sanitizePublicWaitDiagnostic({
        code: 'waiting_on_qa_slot',
        detail: '<script>bad</script>',
        verificationWait: { ...baseValid, ...patch } as unknown as VerificationWaitDiagnostic,
      });
      expect(sanitized).not.toHaveProperty('verificationWait');
      expect(sanitized.detail).toBe('Waiting for checks');
    }

    if (!h) h = await makeHarness();
    const page = await h.app.inject('/mission-control');
    const scriptSource = page.body.match(/<script>([\s\S]*?)<\/script>/)![1]!;
    const nodes = new Map<string, ElementFixture>();
    const node = (id: string) => {
      if (!nodes.has(id)) nodes.set(id, new ElementFixture('div'));
      return nodes.get(id)!;
    };
    const consoleErrors: unknown[] = [];
    const legacyBoard = makeBoard({
      waitDiagnostic: undefined,
      tasks: [{ ...makeBoard().tasks[0]!, waitDiagnostic: undefined }],
    });
    await new Promise<number>((done) => {
      runInNewContext(scriptSource, {
        URLSearchParams,
        console: {
          error: (...args: unknown[]) => consoleErrors.push(args),
          warn: (...args: unknown[]) => consoleErrors.push(args),
        },
        location: { pathname: '/mission-control', search: `?run=${RUN_ID}` },
        document: {
          getElementById: node,
          createElement: (tagName: string) => new ElementFixture(tagName),
        },
        clearTimeout: () => undefined,
        setTimeout: (_poll: unknown, interval: number) => done(interval),
        fetch: async () => ({ ok: true, status: 200, json: () => makeSnapshot(legacyBoard) }),
      });
    });
    expect(consoleErrors).toHaveLength(0);
    expect(node('board').text).not.toContain('Verification Wait Diagnostic');
  });

  it('flows live D1 SharedRunRecord verification waits through web routes with portal observer and scope isolation', async () => {
    const shared = await githubHarness();
    const portalApp = Fastify({ logger: false });
    portalApp.setErrorHandler((error, _request, reply) => {
      if (error instanceof PostboxError) {
        void reply.status(httpStatusForCode[error.code]).send({
          code: error.code,
          message: error.message,
        });
        return;
      }
      void reply.status(500).send({ code: 'INTERNAL', message: 'unexpected error' });
    });
    try {
      await shared.bootstrap();
      const sha = (v: string) => createHash('sha256').update(v).digest('hex');
      const rawCheckId = 'SECRET_CHECK:/tmp/private/provider-d2a';
      const ghpCanary = ['ghp', 'd2aCanaryToken123456'].join('_');
      const profileDigest = sha('d2a-profile');
      const inputsDigest = sha('d2a-inputs');
      const policyDigest = sha('d2a-policy');
      const intSha = 'd'.repeat(40);
      const intTreeSha = 'e'.repeat(40);
      const nowIso = shared.clock.now().toISOString();
      const policy: EffectiveVerificationPolicy = {
        policyVersion: '1',
        policyDigest,
        checks: {
          [rawCheckId]: {
            profileVersion: 'v1',
            profileDigest,
            inputsDigest,
            requiredCapabilities: ['macos-d2a', ghpCanary],
          },
        },
        stageChecks: { work: [], review: [], qa: [rawCheckId] },
        rules: [],
      };
      const reqEntries: VerificationRequiredCheck[] = [
        {
          checkId: rawCheckId,
          stage: 'qa' as VerificationStage,
          profileVersion: 'v1',
          profileDigest,
        },
      ];
      const requiredChecksDigest = sha(canonicalCrewPayload(reqEntries));

      const { runId: allowedRunId } = (await shared.services.shared!.execute(
        'admit',
        tokens.operator,
        {
          ...envelope('d2a-allowed'),
          scopeId: 'scope',
          parentIssueId: '30',
          parentIssueNumber: 1,
        },
      )) as { runId: string };
      const scope = shared.store.getSharedScope(tenant, 'scope')!;
      shared.store.putSharedScope({ ...scope, scopeId: 'private-scope' });

      const seedQaRun = (runId: string, scopeId: string) => {
        const run = shared.store.getCrewRun(tenant, runId)!;
        shared.store.updateCrewRun({ ...run, state: 'executing', updatedAt: nowIso });
        shared.store.insertTask({
          id: `${runId}:t1`,
          tenantId: tenant,
          crewRunId: runId,
          description: 'Private raw task description',
          role: 'worker',
          state: 'completed',
          dependsOn: [],
          attempt: 1,
          claimedBy: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        shared.store.insertReview({
          id: `${runId}:rev1`,
          tenantId: tenant,
          crewRunId: runId,
          taskId: `${runId}:t1`,
          attempt: 1,
          decision: 'SHIP',
          feedback: 'ok',
          createdAt: nowIso,
        });
        const meta = shared.store.getSharedRun(tenant, runId)!;
        const qaTarget: VerificationQaIdentity = {
          kind: 'integrated_qa',
          scopeId,
          runId,
          qaAttempt: 1,
          integratedCommitSha: intSha,
          integratedTreeSha: intTreeSha,
        };
        const qaJob: SharedVerificationJobRecord = {
          jobId: `${runId}:qa-job`,
          scopeId,
          runId,
          stage: 'qa',
          target: qaTarget,
          checkId: rawCheckId,
          profileVersion: 'v1',
          profileDigest,
          policyDigest,
          inputsDigest,
          inputDigest: sha(`input-${runId}`),
          requiredChecksDigest,
          eligibilityGeneration: 1,
          transferKey: 'tk-private',
          state: 'waiting_unavailable',
          latestGeneration: 0,
          generations: [],
          recovery: {
            waitingSince: new Date(shared.clock.now().getTime() - 120_000).toISOString(),
            replacementsUsed: 0,
            maxReplacements: 1,
            failedEnvironments: [],
            lastOutcome: 'unavailable',
            lastReason: 'runtime_unavailable',
          },
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const coordination: SharedCoordinationState = {
          ...(meta.coordination ?? {
            coordinatorActorId: 'coord-d2a',
            invitations: [],
            assignments: [],
            outcomes: [],
            reviewBindings: [],
            quarantines: [],
            recoveries: [],
            invitationGeneration: 0,
            events: [],
          }),
          invitations: [],
          verificationJobs: [qaJob],
        };
        shared.store.putSharedRun({
          ...meta,
          scopeId,
          effectiveVerificationPolicy: policy,
          qaState: 'in_qa',
          qaAttempt: 1,
          reviewedIntegrationSha: intSha,
          reviewedIntegrationTreeSha: intTreeSha,
          qaChecks: [rawCheckId],
          coordination,
        });
      };

      seedQaRun(allowedRunId, 'scope');
      const hiddenRunId = '01ARZ3NDEKTSV4RRFFQ69G5FBV';
      const baseRun = shared.store.getCrewRun(tenant, allowedRunId)!;
      const baseMeta = shared.store.getSharedRun(tenant, allowedRunId)!;
      shared.store.insertCrewRun({ ...baseRun, id: hiddenRunId });
      shared.store.putSharedRun({ ...baseMeta, runId: hiddenRunId, scopeId: 'private-scope' });
      seedQaRun(hiddenRunId, 'private-scope');

      shared.services.config.missionControlPublicScopes = loadConfig({
        POSTBOX_MISSION_CONTROL_PUBLIC_SCOPES: 'scope',
      }).missionControlPublicScopes;

      // 1. Public web dashboard routes expose only allowed scope with sanitized D1 wait and zero canaries.
      const dataRes = await shared.app.inject('/mission-control/data?projectPath=owner/repo');
      expect(dataRes.statusCode, dataRes.body).toBe(200);
      expect(dataRes.body).not.toContain(hiddenRunId);
      expect(dataRes.body).not.toContain(rawCheckId);
      expect(dataRes.body).not.toContain(ghpCanary);
      expect(dataRes.body).not.toContain('/tmp/private');
      expect(dataRes.body).not.toContain('tk-private');
      expect(dataRes.body).not.toContain('Private raw task description');

      const dataJson = dataRes.json();
      expect(dataJson.buckets.active).toHaveLength(1);
      expect(dataJson.buckets.active[0].waitDiagnostic?.verificationWait).toMatchObject({
        stage: 'qa',
        capability: 'macos-d2a',
        reason: 'runtime_unavailable',
        attention: 'waiting',
        needsTriage: false,
        escalation: 'none',
        nextAction: 'wait_for_capable_runner',
      });

      const allowedBoardRes = await shared.app.inject(
        `/mission-control/runs/${allowedRunId}/board`,
      );
      expect(allowedBoardRes.statusCode).toBe(200);
      expect(
        (await shared.app.inject(`/mission-control/runs/${hiddenRunId}/board`)).statusCode,
      ).toBe(404);

      // 2. Render live D1 board payload in browser script (with tasks/waves present!).
      const liveRender = await renderHeaderless(dataJson, `?run=${allowedRunId}`);
      expect(liveRender.node('board').text).toContain('Waiting (non-triage)');
      expect(liveRender.node('board').text).toContain('macos-d2a');
      expect(liveRender.node('board').text).not.toContain(rawCheckId);
      expect(liveRender.node('board').text).not.toContain(ghpCanary);

      // 3. Portal observer session sees only authorized scope and zero private data.
      const portalAuth = new PortalAuthService({
        store: shared.store,
        shared: shared.services.config.shared!,
        coordinatorUrl: 'https://coord.example',
        clock: shared.clock,
        portal: {
          githubClientId: 'synthetic-client',
          sessionSigningKey: new Uint8Array(32),
        },
      });
      const authSpy = vi.spyOn(portalAuth, 'authenticateSession');
      authSpy.mockResolvedValue({
        session: {
          sessionId: 'sess-d2a-observer',
          githubUserId: '2',
          githubLogin: 'observer',
          role: 'operator',
          authorizedScopeIds: ['scope'],
          createdAt: nowIso,
          expiresAt: new Date(shared.clock.now().getTime() + 3600_000).toISOString(),
          verifiedAt: nowIso,
        },
        csrfToken: 'csrf-d2a',
        scopes: [],
      });
      registerMissionControlWebRoutes(
        portalApp,
        shared.services,
        createPortalSessionGuard(portalAuth),
      );
      const cookie = `${PORTAL_SESSION_COOKIE}=synthetic-d2a-token`;
      const portalRes = await portalApp.inject({
        url: '/mission-control/data',
        headers: { cookie },
      });
      expect(portalRes.statusCode).toBe(200);
      expect(portalRes.json().portalAccess).toBe('observer');
      expect(portalRes.body).not.toContain(hiddenRunId);
      expect(portalRes.body).not.toContain(rawCheckId);
      expect(portalRes.body).not.toContain(ghpCanary);
      expect(portalRes.json().buckets.active[0].waitDiagnostic?.verificationWait).toMatchObject({
        stage: 'qa',
        capability: 'macos-d2a',
        attention: 'waiting',
        needsTriage: false,
      });
      expect(
        (
          await portalApp.inject({
            url: `/mission-control/runs/${hiddenRunId}/board`,
            headers: { cookie },
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await portalApp.close();
      await shared.close();
    }
  });
});
