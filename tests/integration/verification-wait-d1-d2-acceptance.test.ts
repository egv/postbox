import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { runInNewContext } from 'node:vm';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
  VerificationWaitDiagnosticSchema,
  isValidVerificationWaitDiagnostic,
  type CrewBoardResponse,
  type VerificationWaitDiagnostic,
} from '../../src/contracts/mission-control';
import { PostboxError, httpStatusForCode } from '../../src/domain/errors';
import { VERIFICATION_STAGES, type VerificationStage } from '../../src/domain/placement-rules';
import {
  buildVerificationWaitDisplay,
  formatVerificationWaitSummary,
  type VerificationWaitDisplayInput,
} from '../../src/domain/verification-wait';
import {
  PORTAL_SESSION_COOKIE,
  createPortalSessionGuard,
} from '../../src/http/routes/factory-portal';
import { registerMissionControlRoutes } from '../../src/http/routes/mission-control';
import {
  registerMissionControlWebRoutes,
  sanitizePublicWaitDiagnostic,
} from '../../src/http/routes/mission-control-web';
import { PortalAuthService } from '../../src/services/portal-auth';
import {
  renderVerificationWaitNotices,
  verificationWaitNoticeKey,
} from '../../src/services/shared-github';
import { makeHarness, type TestHarness } from '../helpers';
import { envelope, tenant, tokens } from '../helpers/shared-026';
import { githubHarness } from '../helpers/shared-026.github';

const NOW = '2026-12-22T12:00:00.000Z';
const RUN_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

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
    throw new Error('innerHTML is forbidden in verification wait rendering');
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

function makeBoard(verificationWait?: VerificationWaitDiagnostic): CrewBoardResponse {
  const waitDiagnostic = verificationWait
    ? {
        code: 'waiting_on_qa_slot' as const,
        detail: 'Waiting for checks',
        verificationWait,
      }
    : undefined;
  return {
    runId: RUN_ID,
    sourceKind: 'local_crew',
    title: 'Acceptance Synthetic Run',
    brief: '',
    state: 'executing',
    bucket: verificationWait?.needsTriage ? 'needs_attention' : 'active',
    stage: 'in_qa',
    ownerNeeded: Boolean(verificationWait?.needsTriage),
    waitReason: 'waiting_on_qa_slot',
    ...(waitDiagnostic ? { waitDiagnostic } : {}),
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
      activeTasks: 1,
      blockedTasks: 0,
      needsAuthorTasks: 0,
      needsTriageTasks: verificationWait?.needsTriage ? 1 : 0,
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
        maxAttempts: 2,
        ownerNeeded: Boolean(verificationWait?.needsTriage),
        waitReason: 'waiting_on_qa_slot',
        ...(waitDiagnostic ? { waitDiagnostic } : {}),
        assignee: null,
        findingsSummary: { p1: 0, p2: 0, p3: 0 },
        decisionsCount: 0,
        reviewedSha: null,
        integratedSha: null,
        updatedAt: NOW,
      },
    ],
    activeMembersCount: 0,
    historicalMembersCount: 0,
    charterSha256: null,
    createdAt: '2026-12-22T11:00:00.000Z',
    updatedAt: NOW,
  };
}

function makeSnapshot(board: CrewBoardResponse, portalAccess?: 'observer' | 'signed-out') {
  return {
    ...(portalAccess ? { portalAccess } : {}),
    generatedAt: NOW,
    attentionCounts: {
      needsAuthor: 0,
      needsSupervisor: 0,
      deferred: 0,
      overdue: 0,
      needsTriage: board.counts.needsTriageTasks,
      silentSlots: 0,
      hibernatingSlots: 0,
    },
    buckets: {
      needsAttention: board.bucket === 'needs_attention' ? [board] : [],
      active: board.bucket === 'active' ? [board] : [],
      recentCompleted: board.bucket === 'recent_completed' ? [board] : [],
      historyCount: 0,
    },
    contributorPool: [],
    history: [],
  };
}

async function renderWeb(
  board: CrewBoardResponse,
  options: { withWindow: boolean; portalAccess?: 'observer' | 'signed-out' },
) {
  if (!h) h = await makeHarness();
  const page = await h.app.inject('/mission-control');
  expect(page.statusCode).toBe(200);
  const csp = String(page.headers['content-security-policy'] ?? '');
  const scriptSource = page.body.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  const styleSource = page.body.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  expect(scriptSource).toBeTruthy();
  expect(styleSource).toBeTruthy();
  expect(csp).toContain(
    `script-src 'sha256-${createHash('sha256').update(scriptSource!).digest('base64')}'`,
  );
  expect(csp).toContain(
    `style-src 'sha256-${createHash('sha256').update(styleSource!).digest('base64')}'`,
  );

  const sanitizedBoard: CrewBoardResponse = {
    ...board,
    ...(board.waitDiagnostic
      ? { waitDiagnostic: sanitizePublicWaitDiagnostic(board.waitDiagnostic) }
      : {}),
    tasks: board.tasks.map((task) => ({
      ...task,
      ...(task.waitDiagnostic
        ? { waitDiagnostic: sanitizePublicWaitDiagnostic(task.waitDiagnostic) }
        : {}),
    })),
  };
  const snapshot = makeSnapshot(sanitizedBoard, options.portalAccess);
  expect(Value.Check(RunBoardProjectionSchema, sanitizedBoard)).toBe(true);
  expect(Value.Check(MissionControlSnapshotSchema, snapshot)).toBe(true);

  const nodes = new Map<string, ElementFixture>();
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, new ElementFixture('div'));
    return nodes.get(id)!;
  };
  const fetched: Array<{ url: string; method: string }> = [];

  await new Promise<number>((done) => {
    runInNewContext(scriptSource!, {
      URLSearchParams,
      ...(options.withWindow
        ? {
            window: {
              sessionStorage: {
                getItem: () => null,
                setItem: () => undefined,
                removeItem: () => undefined,
              },
              localStorage: { getItem: () => null, setItem: () => undefined },
              history: { replaceState: () => undefined },
            },
          }
        : {}),
      location: {
        pathname: '/mission-control',
        search: `?run=${RUN_ID}`,
        href: `http://localhost/mission-control?run=${RUN_ID}`,
      },
      document: {
        ...(options.withWindow
          ? {
              documentElement: {
                getAttribute: () => null,
                setAttribute: () => undefined,
                dataset: { portal: 'true' },
              },
            }
          : {}),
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
          json: () => (url.startsWith('/mission-control/data') ? snapshot : sanitizedBoard),
        };
      },
    });
  });

  return { node, fetched, sanitizedBoard, snapshot };
}

describe('D1 + D2 combined acceptance', () => {
  it('validates all five attention states and all three stages end to end across D1b, D1a, D2 web, and D2 notice', async () => {
    for (const stage of VERIFICATION_STAGES) {
      const display = buildVerificationWaitDisplay({
        stage,
        state: 'waiting_unavailable',
        approvedCapability: 'macos-arm64',
        waitingSince: '2026-12-22T11:00:00.000Z',
        now: NOW,
        lastReason: 'runtime_unavailable',
      });
      expect(display).not.toBeNull();
      expect(Value.Check(VerificationWaitDiagnosticSchema, display)).toBe(true);
      expect(isValidVerificationWaitDiagnostic(display)).toBe(true);
      expect(display!.needsTriage).toBe(false);
    }

    const scenarios: Array<{
      input: VerificationWaitDisplayInput;
      stage: VerificationStage;
      webLabel: string;
      noticeLabel: string;
      reasonLabel: string;
      escalationLabel?: string;
      expectNoAge?: boolean;
      expectNoReplacements?: boolean;
    }> = [
      {
        input: {
          stage: 'qa',
          state: 'waiting_unavailable',
          approvedCapability: 'macos-arm64',
          waitingSince: '2026-12-22T11:00:00.000Z',
          now: NOW,
          lastReason: 'runtime_unavailable',
        },
        stage: 'qa',
        webLabel: 'Waiting (non-triage)',
        noticeLabel: 'Waiting',
        reasonLabel: 'Verification runtime unavailable',
        expectNoReplacements: true,
      },
      {
        input: {
          stage: 'review',
          state: 'waiting_unavailable',
          approvedCapability: 'linux-x64',
          waitingSince: '2026-12-22T11:30:00.000Z',
          now: NOW,
          waitEscalatedAt: NOW,
          lastReason: 'dependency_unavailable',
        },
        stage: 'review',
        webLabel: 'Timed escalation',
        noticeLabel: 'Timed escalation',
        reasonLabel: 'Verification dependency unavailable',
        escalationLabel: 'Timed wait escalation',
        expectNoReplacements: true,
      },
      {
        input: {
          stage: 'qa',
          state: 'escalated',
          approvedCapability: 'linux:x64',
          exhaustedEscalatedAt: NOW,
          replacementsUsed: 1,
          maxReplacements: 1,
        },
        stage: 'qa',
        webLabel: 'Verification exhausted',
        noticeLabel: 'Verification exhausted',
        reasonLabel: 'Verification replacement budget exhausted',
        escalationLabel: 'Replacement budget exhausted',
        expectNoAge: true,
      },
      {
        input: {
          stage: 'work',
          state: 'escalated',
          waitEscalatedAt: 'invalid-iso',
        },
        stage: 'work',
        webLabel: 'Verification exhausted',
        noticeLabel: 'Verification exhausted',
        reasonLabel: 'Unknown verification outcome',
        escalationLabel: 'Manual triage required',
        expectNoAge: true,
        expectNoReplacements: true,
      },
      {
        input: {
          stage: 'review',
          state: 'suspect',
          approvedCapability: 'macos_arm64',
        },
        stage: 'review',
        webLabel: 'Suspect ownership',
        noticeLabel: 'Suspect ownership',
        reasonLabel: 'Suspect verification lease',
        expectNoAge: true,
        expectNoReplacements: true,
      },
      {
        input: {
          stage: 'qa',
          state: 'assertion_failed',
          lastReason: 'contract_or_output_mismatch',
        },
        stage: 'qa',
        webLabel: 'Assertion failed',
        noticeLabel: 'Assertion failed',
        reasonLabel: 'Contract or output mismatch',
        expectNoAge: true,
        expectNoReplacements: true,
      },
    ];

    for (const scenario of scenarios) {
      const display = buildVerificationWaitDisplay(scenario.input);
      expect(display).not.toBeNull();
      expect(Value.Check(VerificationWaitDiagnosticSchema, display)).toBe(true);
      expect(isValidVerificationWaitDiagnostic(display)).toBe(true);
      if (scenario.expectNoAge) expect(display).not.toHaveProperty('ageSeconds');
      if (scenario.expectNoReplacements) {
        expect(display).not.toHaveProperty('replacementsUsed');
        expect(display).not.toHaveProperty('maxReplacements');
      }

      const board = makeBoard(display!);
      for (const withWindow of [false, true]) {
        const rendered = await renderWeb(board, { withWindow, portalAccess: 'observer' });
        const boardText = rendered.node('board').text;
        const inspText = rendered.node('inspector').text;
        expect(boardText).toContain(scenario.webLabel);
        expect(inspText).toContain(scenario.webLabel);
        expect(boardText).toContain(scenario.reasonLabel);
        expect(inspText).toContain(scenario.reasonLabel);
        if (scenario.escalationLabel) {
          expect(boardText).toContain(scenario.escalationLabel);
          expect(inspText).toContain(scenario.escalationLabel);
        }
        if (scenario.expectNoAge) expect(inspText).not.toContain('Wait age:');
        if (scenario.expectNoReplacements) expect(inspText).not.toContain('Replacements:');
        const controls = [
          ...rendered.node('board').allDescendants(),
          ...rendered.node('inspector').allDescendants(),
        ].filter((el) => ['button', 'input', 'form', 'select', 'textarea'].includes(el.tagName));
        expect(controls).toHaveLength(0);
        expect(rendered.fetched.every((req) => req.method === 'GET')).toBe(true);
      }

      const first = { label: `Gate ${scenario.stage}`, eventKey: 'evt-1', diagnostic: display! };
      const duplicate = {
        label: `Gate ${scenario.stage}`,
        eventKey: 'evt-1',
        diagnostic: { ...display!, ageSeconds: (display!.ageSeconds ?? 0) + 45 },
      };
      expect(verificationWaitNoticeKey(first)).toBe(verificationWaitNoticeKey(duplicate));
      const lines = renderVerificationWaitNotices([first, duplicate]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(scenario.noticeLabel);
      expect(lines[0]).toContain(scenario.reasonLabel);
      if (scenario.escalationLabel) expect(lines[0]).toContain(scenario.escalationLabel);
      if (scenario.expectNoAge) expect(lines[0]).not.toContain('age:');
      if (scenario.expectNoReplacements) expect(lines[0]).not.toContain('replacements:');
    }

    for (const suppressed of [
      { stage: 'qa', state: 'passed', waitEscalatedAt: NOW },
      { stage: 'qa', state: 'superseded', exhaustedEscalatedAt: NOW },
      { stage: 'qa', state: 'escalated', waitEscalatedAt: NOW, recovered: true },
      { stage: 'qa', state: 'escalated', exhaustedEscalatedAt: NOW, stale: true },
    ] satisfies VerificationWaitDisplayInput[]) {
      expect(buildVerificationWaitDisplay(suppressed)).toBeNull();
    }
  });

  it('prevents poison strings, credentials, IDs, paths, HTML, and Markdown injections from leaking across every layer', async () => {
    const poisons = [
      'internal-provider-xyz',
      'arbitrary error prose',
      '/home/secret/file.txt',
      'https://evil.example/trace',
      'tok_abcdef123456',
      'sk-secret123456',
      'host-private-99',
      'person-private-42',
      'check-internal-77',
      'raw-evidence-stdout',
      '<img onerror=alert(1)>',
      '@mention',
      '[x](https://evil.example)',
    ];

    const toxicInput = {
      stage: 'qa',
      state: 'waiting_unavailable',
      approvedCapability: 'https://evil.example/tok_abcdef123456',
      waitingSince: '2026-12-22T11:50:00.000Z',
      now: NOW,
      lastReason: 'arbitrary error prose Bearer sk-secret123456 /home/secret/file.txt',
      provider: 'internal-provider-xyz',
      prose: 'arbitrary error prose',
      path: '/home/secret/file.txt',
      url: 'https://evil.example/trace',
      credentials: 'tok_abcdef123456',
      hostId: 'host-private-99',
      personId: 'person-private-42',
      checkId: 'check-internal-77',
      evidence: 'raw-evidence-stdout',
      html: '<img onerror=alert(1)>',
      mention: '@mention',
      markdown: '[x](https://evil.example)',
    } as VerificationWaitDisplayInput;

    const display = buildVerificationWaitDisplay(toxicInput);
    expect(display).not.toBeNull();
    expect(Value.Check(VerificationWaitDiagnosticSchema, display)).toBe(true);
    expect(isValidVerificationWaitDiagnostic(display)).toBe(true);

    const summary = formatVerificationWaitSummary(display!);
    const rendered = await renderWeb(makeBoard(display!), { withWindow: false });
    const notices = renderVerificationWaitNotices([
      {
        label: 'Check <img onerror=alert(1)> @mention [x](https://evil.example)',
        eventKey: 'secret-event-key-99',
        diagnostic: display!,
      },
      {
        label: '/home/secret/file.txt tok_abcdef123456',
        eventKey: 'secret-event-key-100',
        diagnostic: { ...display!, stage: 'review' },
      },
    ]);

    const corpus = [
      JSON.stringify(display),
      summary,
      JSON.stringify(rendered.sanitizedBoard),
      JSON.stringify(rendered.snapshot),
      rendered.node('board').text,
      rendered.node('inspector').text,
      ...notices,
    ].join('\n');

    for (const poison of [...poisons, 'secret-event-key-99', 'secret-event-key-100']) {
      expect(corpus).not.toContain(poison);
    }

    const withExtra = {
      code: 'waiting_on_qa_slot' as const,
      detail: 'raw detail',
      verificationWait: {
        ...display!,
        rawProvider: 'internal-provider-xyz',
      } as unknown as VerificationWaitDiagnostic,
    };
    expect(sanitizePublicWaitDiagnostic(withExtra)).not.toHaveProperty('verificationWait');
  });

  it('preserves legacy operator, multi-auth, shared scoped, and read-only portal endpoints with zero fake waits or access expansion', async () => {
    // 1. Local legacy operator endpoints emit valid schemas and zero fake verificationWait.
    h = await makeHarness();
    const localRun = await h.services.crew.start(
      { tenantId: 'default', actorId: 'operator' },
      { brief: 'Legacy local run', workingContext: { repoPath: '/tmp/legacy-acceptance' } },
    );
    const localNow = await h.app.inject('/v1/crew/now');
    const localBoard = await h.app.inject(`/v1/crew/runs/${localRun.id}/board`);
    const localData = await h.app.inject('/mission-control/data');
    const localWebBoard = await h.app.inject(`/mission-control/runs/${localRun.id}/board`);
    expect(localNow.statusCode).toBe(200);
    expect(localBoard.statusCode).toBe(200);
    expect(localData.statusCode).toBe(200);
    expect(localWebBoard.statusCode).toBe(200);
    expect(Value.Check(MissionControlSnapshotSchema, localNow.json())).toBe(true);
    expect(Value.Check(RunBoardProjectionSchema, localBoard.json())).toBe(true);
    expect(Value.Check(RunBoardProjectionSchema, localWebBoard.json())).toBe(true);
    for (const body of [localNow.body, localBoard.body, localData.body, localWebBoard.body]) {
      expect(body).not.toContain('verificationWait');
    }
    await h.app.close();
    h = undefined;

    // 2. Multi-auth keeps anonymous viewers in default tenant and rejects unauthenticated mutations.
    h = await makeHarness({ authMode: 'multi' });
    const defaultActor = h.services.credentials.provision('default', 'Operator', 'human');
    const otherActor = h.services.credentials.provision('other', 'Other', 'human');
    const defaultRun = await h.services.crew.start(defaultActor, {
      brief: `Default run ${defaultActor.token}`,
      workingContext: { repoPath: '/tmp/multi-default' },
    });
    const otherRun = await h.services.crew.start(otherActor, {
      brief: `Other run ${otherActor.token}`,
      workingContext: { repoPath: '/tmp/multi-other' },
    });
    expect((await h.app.inject('/v1/crew/now')).statusCode).toBe(401);
    const anonMultiData = await h.app.inject('/mission-control/data');
    expect(anonMultiData.statusCode).toBe(200);
    expect(anonMultiData.json().buckets.active).toMatchObject([{ runId: defaultRun.id }]);
    expect(anonMultiData.body).not.toContain(otherRun.id);
    expect(anonMultiData.body).not.toContain(defaultActor.token);
    expect(anonMultiData.body).not.toContain(
      createHash('sha256').update(defaultActor.token).digest('hex'),
    );
    expect(anonMultiData.body).not.toContain('verificationWait');
    expect((await h.app.inject(`/mission-control/runs/${otherRun.id}/board`)).statusCode).toBe(404);
    const otherMultiData = await h.app.inject({
      url: '/mission-control/data',
      headers: { authorization: `Bearer ${otherActor.token}` },
    });
    expect(otherMultiData.statusCode).toBe(200);
    expect(otherMultiData.json().buckets.active).toMatchObject([{ runId: otherRun.id }]);
    expect(otherMultiData.body).not.toContain(defaultRun.id);
    expect(otherMultiData.body).not.toContain(otherActor.token);
    expect(otherMultiData.body).not.toContain('verificationWait');
    expect(
      (await h.app.inject({ method: 'POST', url: `/v1/crew/runs/${defaultRun.id}/pause` }))
        .statusCode,
    ).toBe(401);
    await h.app.close();
    h = undefined;

    // 3. Shared scoped /v1 + read-only portal observer boundaries with zero fake waits or expansion.
    const shared = await githubHarness();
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
    const guard = createPortalSessionGuard(portalAuth);
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof PostboxError) {
        void reply.status(httpStatusForCode[error.code]).send({
          code: error.code,
          message: error.message,
        });
        return;
      }
      void reply.status(500).send({ code: 'INTERNAL', message: 'unexpected error' });
    });
    registerMissionControlRoutes(app, shared.services, '/v1');
    registerMissionControlWebRoutes(app, shared.services, guard);

    try {
      await shared.bootstrap();
      const admission = (await shared.services.shared!.execute('admit', tokens.operator, {
        ...envelope('acceptance-admit'),
        scopeId: 'scope',
        parentIssueId: '30',
        parentIssueNumber: 1,
      })) as { runId: string };
      const runId = admission.runId;
      const scope = shared.store.getSharedScope(tenant, 'scope')!;
      shared.store.putSharedScope({ ...scope, scopeId: 'private-scope' });
      const privateRunId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
      shared.store.insertCrewRun({
        ...shared.store.getCrewRun(tenant, runId)!,
        id: privateRunId,
        brief: 'PRIVATE_ACCEPTANCE_CANARY',
      });
      shared.store.putSharedRun({
        ...shared.store.getSharedRun(tenant, runId)!,
        runId: privateRunId,
        scopeId: 'private-scope',
      });

      expect((await app.inject('/v1/crew/now')).statusCode).toBe(401);
      const scopedNow = await app.inject({
        url: '/v1/crew/now',
        headers: { authorization: `Bearer ${tokens.contributor}` },
      });
      const scopedBoard = await app.inject({
        url: `/v1/crew/runs/${runId}/board`,
        headers: { authorization: `Bearer ${tokens.contributor}` },
      });
      expect(scopedNow.statusCode).toBe(200);
      expect(scopedBoard.statusCode).toBe(200);
      expect(Value.Check(MissionControlSnapshotSchema, scopedNow.json())).toBe(true);
      expect(Value.Check(RunBoardProjectionSchema, scopedBoard.json())).toBe(true);
      expect(scopedNow.body).not.toContain('PRIVATE_ACCEPTANCE_CANARY');
      expect(scopedNow.body).not.toContain('verificationWait');
      expect(scopedBoard.body).not.toContain('verificationWait');
      expect(
        (
          await app.inject({
            url: `/v1/crew/runs/${privateRunId}/board`,
            headers: { authorization: `Bearer ${tokens.contributor}` },
          })
        ).statusCode,
      ).toBe(404);

      const anonData = await app.inject('/mission-control/data');
      expect(anonData.statusCode).toBe(200);
      expect(anonData.json().portalAccess).toBe('signed-out');
      expect(anonData.body).not.toContain(runId);
      expect(anonData.body).not.toContain('PRIVATE_ACCEPTANCE_CANARY');
      expect((await app.inject(`/mission-control/runs/${runId}/board`)).statusCode).toBe(404);

      const authSpy = vi.spyOn(portalAuth, 'authenticateSession');
      const cookie = `${PORTAL_SESSION_COOKIE}=synthetic-acceptance-token`;
      authSpy.mockResolvedValue({
        session: {
          sessionId: 'sess-restricted',
          githubUserId: '1',
          githubLogin: 'contributor',
          role: 'contributor',
          authorizedScopeIds: ['scope'],
          createdAt: NOW,
          expiresAt: '2026-12-23T10:00:00.000Z',
          verifiedAt: NOW,
        },
        csrfToken: 'csrf-restricted',
        scopes: [],
      });
      const restrictedData = await app.inject({
        url: '/mission-control/data',
        headers: { cookie },
      });
      expect(restrictedData.statusCode).toBe(200);
      expect(restrictedData.json().portalAccess).toBe('restricted');
      expect(restrictedData.body).not.toContain(runId);
      expect(
        (await app.inject({ url: `/mission-control/runs/${runId}/board`, headers: { cookie } }))
          .statusCode,
      ).toBe(404);

      authSpy.mockResolvedValue({
        session: {
          sessionId: 'sess-observer',
          githubUserId: '2',
          githubLogin: 'observer',
          role: 'operator',
          authorizedScopeIds: ['scope'],
          createdAt: NOW,
          expiresAt: '2026-12-23T10:00:00.000Z',
          verifiedAt: NOW,
        },
        csrfToken: 'csrf-observer',
        scopes: [],
      });
      const observerData = await app.inject({
        url: '/mission-control/data',
        headers: { cookie },
      });
      const observerBoard = await app.inject({
        url: `/mission-control/runs/${runId}/board`,
        headers: { cookie },
      });
      expect(observerData.statusCode).toBe(200);
      expect(observerBoard.statusCode).toBe(200);
      expect(observerData.json().portalAccess).toBe('observer');
      expect(observerData.body).toContain(runId);
      expect(observerData.body).not.toContain(privateRunId);
      expect(observerData.body).not.toContain('PRIVATE_ACCEPTANCE_CANARY');
      expect(observerData.body).not.toContain('verificationWait');
      expect(Value.Check(RunBoardProjectionSchema, observerBoard.json())).toBe(true);
      expect(observerBoard.body).not.toContain('verificationWait');
      expect(
        (
          await app.inject({
            url: `/mission-control/runs/${privateRunId}/board`,
            headers: { cookie },
          })
        ).statusCode,
      ).toBe(404);

      const portalMutation = await app.inject({
        method: 'POST',
        url: '/mission-control/data',
        headers: { cookie },
      });
      expect([401, 403, 404]).toContain(portalMutation.statusCode);
      const portalApiMutation = await app.inject({
        method: 'POST',
        url: `/v1/crew/runs/${runId}/pause`,
        headers: { cookie },
      });
      expect([401, 403, 404]).toContain(portalApiMutation.statusCode);

      authSpy.mockRejectedValue(new PostboxError('UNAUTHENTICATED', 'expired'));
      const expiredData = await app.inject({
        url: '/mission-control/data',
        headers: { cookie },
      });
      expect(expiredData.statusCode).toBe(200);
      expect(expiredData.json().portalAccess).toBe('signed-out');
      expect(expiredData.body).not.toContain(runId);
    } finally {
      await app.close();
      await shared.close();
    }
  });
});
