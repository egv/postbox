import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  CrewBoardResponse,
  VerificationWaitDiagnostic,
  WaitDiagnostic,
} from '../src/contracts/mission-control';
import { sanitizePublicWaitDiagnostic } from '../src/http/routes/mission-control-web';
import { makeHarness, type TestHarness } from './helpers';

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
): Promise<{
  pageBody: string;
  csp: string;
  nodes: Map<string, ElementFixture>;
  node: (id: string) => ElementFixture;
  fetched: Array<{ url: string; method: string }>;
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

  await new Promise<number>((done) => {
    runInNewContext(scriptSource!, {
      URLSearchParams,
      location: { pathname: '/mission-control', search },
      document: {
        getElementById: node,
        createElement: (tagName: string) => new ElementFixture(tagName),
      },
      clearTimeout: () => undefined,
      setTimeout: (_poll: unknown, interval: number) => done(interval),
      fetch: async (url: string, init?: { method?: string }) => {
        fetched.push({ url, method: init?.method ?? 'GET' });
        return {
          ok: true,
          status: 200,
          json: () => snapshot,
        };
      },
    });
  });

  return { pageBody: page.body, csp, nodes, node, fetched };
}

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
});
