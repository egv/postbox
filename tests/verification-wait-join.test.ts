import Fastify from 'fastify';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GENERIC_VERIFICATION_CAPABILITY as CONTRACT_GENERIC_CAPABILITY,
  MAX_VERIFICATION_REPLACEMENTS,
  MAX_VERIFICATION_WAIT_AGE_SECONDS,
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
  VERIFICATION_WAIT_ATTENTION,
  VERIFICATION_WAIT_ESCALATIONS as CONTRACT_ESCALATIONS,
  VERIFICATION_WAIT_NEXT_ACTIONS as CONTRACT_NEXT_ACTIONS,
  VERIFICATION_WAIT_REASONS as CONTRACT_REASONS,
  VerificationWaitDiagnosticSchema,
  isValidVerificationWaitDiagnostic,
  type CrewBoardResponse,
  type MissionControlResponse,
  type VerificationWaitDiagnostic,
} from '../src/contracts/mission-control';
import { buildOpenApiDocument } from '../src/contracts/openapi';
import { PostboxError, httpStatusForCode } from '../src/domain/errors';
import { VERIFICATION_STAGES, type VerificationStage } from '../src/domain/placement-rules';
import {
  GENERIC_VERIFICATION_CAPABILITY as HELPER_GENERIC_CAPABILITY,
  MAX_WAIT_AGE_SECONDS,
  MAX_WAIT_REPLACEMENTS,
  VERIFICATION_WAIT_ATTENTIONS,
  VERIFICATION_WAIT_ESCALATIONS as HELPER_ESCALATIONS,
  VERIFICATION_WAIT_NEXT_ACTIONS as HELPER_NEXT_ACTIONS,
  VERIFICATION_WAIT_REASONS as HELPER_REASONS,
  buildVerificationWaitDisplay,
  formatVerificationWaitSummary,
  type VerificationWaitDisplay,
  type VerificationWaitDisplayInput,
} from '../src/domain/verification-wait';
import { PORTAL_SESSION_COOKIE, createPortalSessionGuard } from '../src/http/routes/factory-portal';
import { registerMissionControlRoutes } from '../src/http/routes/mission-control';
import { registerMissionControlWebRoutes } from '../src/http/routes/mission-control-web';
import { PortalAuthService } from '../src/services/portal-auth';
import { makeHarness, type TestHarness } from './helpers';
import { envelope, tenant, tokens } from './helpers/shared-026';
import { githubHarness } from './helpers/shared-026.github';

type AssertAssignable<To, From extends To> = From;
const _displayToContract: AssertAssignable<VerificationWaitDiagnostic, VerificationWaitDisplay> =
  {} as VerificationWaitDisplay;
const _contractToDisplay: AssertAssignable<VerificationWaitDisplay, VerificationWaitDiagnostic> =
  {} as VerificationWaitDiagnostic;
void _displayToContract;
void _contractToDisplay;

const NOW = '2026-12-22T10:00:00.000Z';

function makeSyntheticBoard(
  runId: string,
  verificationWait: VerificationWaitDiagnostic,
): CrewBoardResponse {
  const waitDiagnostic = {
    code: 'waiting_on_qa_slot' as const,
    detail: 'Waiting for verification capability',
    verificationWait,
  };
  return {
    runId,
    sourceKind: 'local_crew',
    title: 'Synthetic wait run',
    brief: 'Synthetic brief',
    state: 'executing',
    bucket: 'active',
    stage: 'in_qa',
    ownerNeeded: verificationWait.needsTriage,
    waitReason: 'waiting_on_qa_slot',
    waitDiagnostic,
    currentWave: 1,
    totalWaves: 1,
    horizon: {
      calibrating: false,
      estimatedRemainingSeconds: 60,
      stageTelemetry: [],
    },
    counts: {
      totalTasks: 1,
      shippedTasks: 0,
      activeTasks: 1,
      blockedTasks: 0,
      needsAuthorTasks: 0,
      needsTriageTasks: verificationWait.needsTriage ? 1 : 0,
    },
    github: null,
    tasks: [
      {
        taskId: 'task-1',
        title: 'Synthetic verification task',
        description: 'Synthetic task',
        stage: 'in_qa',
        state: 'pending',
        waveIndex: 1,
        dependsOn: [],
        role: 'qa',
        attempt: 1,
        maxAttempts: 2,
        ownerNeeded: verificationWait.needsTriage,
        waitReason: 'waiting_on_qa_slot',
        waitDiagnostic,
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
    createdAt: '2026-12-22T09:50:00.000Z',
    updatedAt: NOW,
  };
}

function makeSyntheticSnapshot(
  runId: string,
  verificationWait: VerificationWaitDiagnostic,
): MissionControlResponse {
  return {
    generatedAt: NOW,
    attentionCounts: {
      needsAuthor: 0,
      needsTriage: verificationWait.needsTriage ? 1 : 0,
      silentSlots: 0,
      hibernatingSlots: 0,
    },
    buckets: {
      needsAttention: [],
      active: [makeSyntheticBoard(runId, verificationWait)],
      recentCompleted: [],
      historyCount: 0,
    },
    contributorPool: [],
  };
}

let h: TestHarness | undefined;
afterEach(async () => {
  await h?.app.close();
  h = undefined;
  vi.restoreAllMocks();
});

describe('D1 join: verification wait helper and contract compatibility', () => {
  it('keeps D1a and D1b vocabulary and bounds identical', () => {
    expect(HELPER_GENERIC_CAPABILITY).toBe(CONTRACT_GENERIC_CAPABILITY);
    expect(MAX_WAIT_AGE_SECONDS).toBe(MAX_VERIFICATION_WAIT_AGE_SECONDS);
    expect(MAX_WAIT_REPLACEMENTS).toBe(MAX_VERIFICATION_REPLACEMENTS);
    expect(HELPER_REASONS).toEqual(CONTRACT_REASONS);
    expect(VERIFICATION_WAIT_ATTENTIONS).toEqual(VERIFICATION_WAIT_ATTENTION);
    expect(HELPER_ESCALATIONS).toEqual(CONTRACT_ESCALATIONS);
    expect(HELPER_NEXT_ACTIONS).toEqual(CONTRACT_NEXT_ACTIONS);
  });

  it('produces contract-valid diagnostics for every stage and attention state', () => {
    const cases: Array<{
      label: string;
      expectedAttention: VerificationWaitDiagnostic['attention'];
      expectedEscalation: VerificationWaitDiagnostic['escalation'];
      input: Omit<VerificationWaitDisplayInput, 'stage'>;
    }> = [
      {
        label: 'waiting',
        expectedAttention: 'waiting',
        expectedEscalation: 'none',
        input: {
          state: 'waiting_unavailable',
          approvedCapability: 'ios-arm64',
          waitingSince: '2026-12-22T09:50:00.000Z',
          now: NOW,
          replacementsUsed: 0,
          maxReplacements: 1,
          lastOutcome: 'unavailable',
          lastReason: 'runtime_unavailable',
        },
      },
      {
        label: 'timed_escalation',
        expectedAttention: 'timed_escalation',
        expectedEscalation: 'timed_wait',
        input: {
          state: 'waiting_unavailable',
          approvedCapability: 'macos:xcode-16',
          waitingSince: '2026-12-22T09:00:00.000Z',
          now: NOW,
          waitEscalatedAt: '2026-12-22T09:30:00.000Z',
          replacementsUsed: 0,
          maxReplacements: 1,
          lastOutcome: 'unavailable',
          lastReason: 'dependency_unavailable',
        },
      },
      {
        label: 'exhausted (replacement_exhausted)',
        expectedAttention: 'exhausted',
        expectedEscalation: 'replacement_exhausted',
        input: {
          state: 'escalated',
          approvedCapability: 'linux.amd64',
          waitingSince: '2026-12-22T08:00:00.000Z',
          now: NOW,
          exhaustedEscalatedAt: '2026-12-22T09:45:00.000Z',
          replacementsUsed: 1,
          maxReplacements: 1,
          lastOutcome: 'unavailable',
          lastReason: 'execution_interrupted',
        },
      },
      {
        label: 'exhausted (manual_triage with contradictory counters)',
        expectedAttention: 'exhausted',
        expectedEscalation: 'manual_triage',
        input: {
          state: 'escalated',
          exhaustedEscalatedAt: '2026-12-22T09:45:00.000Z',
          replacementsUsed: 0,
          maxReplacements: 1,
          lastOutcome: 'unavailable',
          lastReason: 'runtime_unavailable',
        },
      },
      {
        label: 'exhausted (manual_triage with unknown outcome)',
        expectedAttention: 'exhausted',
        expectedEscalation: 'manual_triage',
        input: {
          state: 'pending',
          lastOutcome: 'unknown',
          lastReason: 'missing_evidence',
        },
      },
      {
        label: 'suspect_ownership',
        expectedAttention: 'suspect_ownership',
        expectedEscalation: 'none',
        input: {
          state: 'suspect',
          waitingSince: '2026-12-22T09:55:00.000Z',
          now: NOW,
        },
      },
      {
        label: 'assertion_failed',
        expectedAttention: 'assertion_failed',
        expectedEscalation: 'none',
        input: {
          state: 'assertion_failed',
          lastOutcome: 'assertion_failure',
          lastReason: 'contract_or_output_mismatch',
        },
      },
    ];

    for (const stage of VERIFICATION_STAGES satisfies readonly VerificationStage[]) {
      for (const entry of cases) {
        const display = buildVerificationWaitDisplay({ stage, ...entry.input });
        expect(display, `${stage}:${entry.label}`).not.toBeNull();
        expect(display!.attention, `${stage}:${entry.label}`).toBe(entry.expectedAttention);
        expect(display!.escalation, `${stage}:${entry.label}`).toBe(entry.expectedEscalation);
        expect(
          Value.Check(VerificationWaitDiagnosticSchema, display),
          `${stage}:${entry.label} schema`,
        ).toBe(true);
        expect(isValidVerificationWaitDiagnostic(display), `${stage}:${entry.label} guard`).toBe(
          true,
        );
      }
    }

    // Suppressed states never produce contract payloads.
    for (const suppressed of [
      { stage: 'qa' as const, state: 'passed' as const },
      { stage: 'qa' as const, state: 'superseded' as const },
      { stage: 'qa' as const, state: 'waiting_unavailable' as const, recovered: true },
      { stage: 'qa' as const, state: 'waiting_unavailable' as const, stale: true },
    ]) {
      expect(buildVerificationWaitDisplay(suppressed)).toBeNull();
    }
  });

  it('preserves absent optional fields and clamps future or invalid timestamps without inferring escalation', () => {
    const minimal = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'pending',
    });
    expect(minimal).not.toBeNull();
    expect(Object.hasOwn(minimal!, 'ageSeconds')).toBe(false);
    expect(Object.hasOwn(minimal!, 'replacementsUsed')).toBe(false);
    expect(Object.hasOwn(minimal!, 'maxReplacements')).toBe(false);
    const roundTripped = JSON.parse(JSON.stringify(minimal)) as Record<string, unknown>;
    expect(Object.hasOwn(roundTripped, 'ageSeconds')).toBe(false);
    expect(Object.hasOwn(roundTripped, 'replacementsUsed')).toBe(false);
    expect(Object.hasOwn(roundTripped, 'maxReplacements')).toBe(false);
    expect(isValidVerificationWaitDiagnostic(roundTripped)).toBe(true);

    const future = buildVerificationWaitDisplay({
      stage: 'review',
      state: 'waiting_unavailable',
      waitingSince: '2026-12-22T12:00:00.000Z',
      now: NOW,
    });
    expect(future).not.toBeNull();
    expect(future!.ageSeconds).toBe(0);
    expect(future!.attention).toBe('waiting');
    expect(future!.needsTriage).toBe(false);
    expect(isValidVerificationWaitDiagnostic(future)).toBe(true);

    const oldWithoutEscalation = buildVerificationWaitDisplay({
      stage: 'work',
      state: 'waiting_unavailable',
      waitingSince: '2020-01-01T00:00:00.000Z',
      now: NOW,
    });
    expect(oldWithoutEscalation).not.toBeNull();
    expect(oldWithoutEscalation!.ageSeconds).toBe(MAX_VERIFICATION_WAIT_AGE_SECONDS);
    expect(oldWithoutEscalation!.attention).toBe('waiting');
    expect(oldWithoutEscalation!.escalation).toBe('none');
    expect(oldWithoutEscalation!.needsTriage).toBe(false);
    expect(isValidVerificationWaitDiagnostic(oldWithoutEscalation)).toBe(true);

    const invalidTimestampsAndCounters = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'waiting_unavailable',
      waitingSince: 'not-a-timestamp',
      waitEscalatedAt: 'also-invalid',
      exhaustedEscalatedAt: 'nope',
      replacementsUsed: 3,
      maxReplacements: 1,
      now: NOW,
    });
    expect(invalidTimestampsAndCounters).not.toBeNull();
    expect(Object.hasOwn(invalidTimestampsAndCounters!, 'ageSeconds')).toBe(false);
    expect(Object.hasOwn(invalidTimestampsAndCounters!, 'replacementsUsed')).toBe(false);
    expect(Object.hasOwn(invalidTimestampsAndCounters!, 'maxReplacements')).toBe(false);
    expect(invalidTimestampsAndCounters!.attention).toBe('waiting');
    expect(invalidTimestampsAndCounters!.escalation).toBe('none');
    expect(isValidVerificationWaitDiagnostic(invalidTimestampsAndCounters)).toBe(true);
  });

  it('sanitizes poison inputs and rejects injected sensitive fields while Fastify strips them under the response schema', async () => {
    const poisoned = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'waiting_unavailable',
      approvedCapability: 'ghp_secretTokenValue1234567890',
      lastReason: 'arbitrary-check-id:/tmp/private/provider-codex-host-123',
      now: NOW,
    });
    expect(poisoned).not.toBeNull();
    expect(poisoned!.capability).toBe(CONTRACT_GENERIC_CAPABILITY);
    expect(poisoned!.reason).toBe('unknown_reason');
    expect(isValidVerificationWaitDiagnostic(poisoned)).toBe(true);
    const summary = formatVerificationWaitSummary(poisoned!);
    for (const canary of ['ghp_', 'arbitrary-check-id', '/tmp/private', 'codex', 'host-123']) {
      expect(JSON.stringify(poisoned)).not.toContain(canary);
      expect(summary).not.toContain(canary);
    }

    const injectedContract = {
      ...poisoned!,
      provider: 'CODEX_CANARY',
      hostId: 'HOST_CANARY',
      actorId: 'ACTOR_CANARY',
      url: 'https://private.example/canary',
      checkId: 'CHECK_CANARY',
      evidence: 'EVIDENCE_CANARY',
    };
    expect(Value.Check(VerificationWaitDiagnosticSchema, injectedContract)).toBe(false);
    expect(isValidVerificationWaitDiagnostic(injectedContract)).toBe(false);

    const app = Fastify();
    try {
      const joinedDisplay = buildVerificationWaitDisplay({
        stage: 'qa',
        state: 'waiting_unavailable',
        approvedCapability: 'ios-arm64',
        waitingSince: '2026-12-22T09:00:00.000Z',
        waitEscalatedAt: '2026-12-22T09:30:00.000Z',
        replacementsUsed: 0,
        maxReplacements: 1,
        lastOutcome: 'unavailable',
        lastReason: 'dependency_unavailable',
        now: NOW,
      })!;
      app.get('/synthetic/board', { schema: { response: { 200: RunBoardProjectionSchema } } }, () =>
        makeSyntheticBoard('01ARZ3NDEKTSV4RRFFQ69G5FAV', joinedDisplay),
      );
      app.get(
        '/synthetic/snapshot',
        { schema: { response: { 200: MissionControlSnapshotSchema } } },
        () => makeSyntheticSnapshot('01ARZ3NDEKTSV4RRFFQ69G5FAV', joinedDisplay),
      );
      app.get(
        '/synthetic/poisoned-board',
        { schema: { response: { 200: RunBoardProjectionSchema } } },
        () =>
          makeSyntheticBoard(
            '01ARZ3NDEKTSV4RRFFQ69G5FAV',
            injectedContract as VerificationWaitDiagnostic,
          ),
      );

      const boardRes = await app.inject('/synthetic/board');
      expect(boardRes.statusCode).toBe(200);
      const boardJson = boardRes.json() as CrewBoardResponse;
      expect(Value.Check(RunBoardProjectionSchema, boardJson)).toBe(true);
      expect(isValidVerificationWaitDiagnostic(boardJson.waitDiagnostic?.verificationWait)).toBe(
        true,
      );
      expect(
        isValidVerificationWaitDiagnostic(boardJson.tasks[0]?.waitDiagnostic?.verificationWait),
      ).toBe(true);
      expect(boardJson.waitDiagnostic?.verificationWait).toEqual(joinedDisplay);
      expect(boardJson.tasks[0]?.waitDiagnostic?.verificationWait).toEqual(joinedDisplay);

      const snapRes = await app.inject('/synthetic/snapshot');
      expect(snapRes.statusCode).toBe(200);
      const snapJson = snapRes.json() as MissionControlResponse;
      expect(Value.Check(MissionControlSnapshotSchema, snapJson)).toBe(true);
      expect(
        isValidVerificationWaitDiagnostic(
          snapJson.buckets.active[0]?.waitDiagnostic?.verificationWait,
        ),
      ).toBe(true);
      expect(
        isValidVerificationWaitDiagnostic(
          snapJson.buckets.active[0]?.tasks[0]?.waitDiagnostic?.verificationWait,
        ),
      ).toBe(true);

      const poisonedRes = await app.inject('/synthetic/poisoned-board');
      expect(poisonedRes.statusCode).toBe(200);
      for (const canary of [
        'CODEX_CANARY',
        'HOST_CANARY',
        'ACTOR_CANARY',
        'https://private.example/canary',
        'CHECK_CANARY',
        'EVIDENCE_CANARY',
      ]) {
        expect(poisonedRes.body).not.toContain(canary);
      }
      const poisonedBoardJson = poisonedRes.json() as CrewBoardResponse;
      expect(
        isValidVerificationWaitDiagnostic(poisonedBoardJson.waitDiagnostic?.verificationWait),
      ).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('preserves legacy operator, shared scoped, portal boundaries, and OpenAPI schema without emitting fake waits', async () => {
    const doc = buildOpenApiDocument();
    expect(doc.paths).toMatchObject({
      '/crew/now': { get: { operationId: 'postbox_crew_now' } },
      '/crew/runs/{id}/board': { get: { operationId: 'postbox_crew_board' } },
    });
    const waitDiagnosticSchema =
      RunBoardProjectionSchema.properties.waitDiagnostic.properties.verificationWait;
    expect(waitDiagnosticSchema).toBeDefined();

    // Local legacy operator seams emit no fake verificationWait.
    h = await makeHarness();
    const caller = { tenantId: 'default', actorId: 'operator' };
    const localRun = await h.services.crew.start(caller, {
      brief: 'Legacy local run',
      workingContext: { repoPath: '/tmp/synthetic-project' },
    });
    const localNow = await h.app.inject('/v1/crew/now');
    expect(localNow.statusCode).toBe(200);
    expect(Value.Check(MissionControlSnapshotSchema, localNow.json())).toBe(true);
    expect(localNow.body).not.toContain('verificationWait');
    const localBoard = await h.app.inject(`/v1/crew/runs/${localRun.id}/board`);
    expect(localBoard.statusCode).toBe(200);
    expect(Value.Check(RunBoardProjectionSchema, localBoard.json())).toBe(true);
    expect(localBoard.body).not.toContain('verificationWait');

    // Shared scoped /v1 + /mission-control portal seams with real route registration and guard.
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
        ...envelope('join-admit'),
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
        brief: 'PRIVATE_JOIN_CANARY',
      });
      shared.store.putSharedRun({
        ...shared.store.getSharedRun(tenant, runId)!,
        runId: privateRunId,
        scopeId: 'private-scope',
      });

      // Unauthenticated /v1 rejected; authorized contributor sees only its scope and no fake wait.
      expect((await app.inject('/v1/crew/now')).statusCode).toBe(401);
      const scopedNow = await app.inject({
        url: '/v1/crew/now',
        headers: { authorization: `Bearer ${tokens.contributor}` },
      });
      expect(scopedNow.statusCode).toBe(200);
      expect(Value.Check(MissionControlSnapshotSchema, scopedNow.json())).toBe(true);
      expect(scopedNow.body).not.toContain('PRIVATE_JOIN_CANARY');
      expect(scopedNow.body).not.toContain('verificationWait');
      const scopedBoard = await app.inject({
        url: `/v1/crew/runs/${runId}/board`,
        headers: { authorization: `Bearer ${tokens.contributor}` },
      });
      expect(scopedBoard.statusCode).toBe(200);
      expect(Value.Check(RunBoardProjectionSchema, scopedBoard.json())).toBe(true);
      expect(scopedBoard.body).not.toContain('verificationWait');
      expect(
        (
          await app.inject({
            url: `/v1/crew/runs/${privateRunId}/board`,
            headers: { authorization: `Bearer ${tokens.contributor}` },
          })
        ).statusCode,
      ).toBe(404);

      // Anonymous portal viewer is signed-out and cannot read private or non-public runs.
      const anonData = await app.inject('/mission-control/data');
      expect(anonData.statusCode).toBe(200);
      expect(anonData.json()).toMatchObject({ portalAccess: 'signed-out' });
      expect(anonData.body).not.toContain(runId);
      expect(anonData.body).not.toContain('PRIVATE_JOIN_CANARY');
      expect((await app.inject(`/mission-control/runs/${runId}/board`)).statusCode).toBe(404);

      // Restricted (non-operator) portal session gets no run expansion.
      const authSpy = vi.spyOn(portalAuth, 'authenticateSession');
      const cookie = `${PORTAL_SESSION_COOKIE}=synthetic-token`;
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
      expect(restrictedData.json()).toMatchObject({ portalAccess: 'restricted' });
      expect(restrictedData.body).not.toContain(runId);
      expect(
        (await app.inject({ url: `/mission-control/runs/${runId}/board`, headers: { cookie } }))
          .statusCode,
      ).toBe(404);

      // Observer (operator) portal session sees only authorized scope and zero mutation/private leaks.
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
      expect(observerData.statusCode).toBe(200);
      expect(observerData.json()).toMatchObject({ portalAccess: 'observer' });
      expect(observerData.body).toContain(runId);
      expect(observerData.body).not.toContain(privateRunId);
      expect(observerData.body).not.toContain('PRIVATE_JOIN_CANARY');
      expect(observerData.body).not.toContain('verificationWait');
      const observerBoard = await app.inject({
        url: `/mission-control/runs/${runId}/board`,
        headers: { cookie },
      });
      expect(observerBoard.statusCode).toBe(200);
      expect(Value.Check(RunBoardProjectionSchema, observerBoard.json())).toBe(true);
      expect(
        (
          await app.inject({
            url: `/mission-control/runs/${privateRunId}/board`,
            headers: { cookie },
          })
        ).statusCode,
      ).toBe(404);

      // Expired session falls back to signed-out rather than expanding access.
      authSpy.mockRejectedValue(new PostboxError('UNAUTHENTICATED', 'expired'));
      const expiredData = await app.inject({
        url: '/mission-control/data',
        headers: { cookie },
      });
      expect(expiredData.statusCode).toBe(200);
      expect(expiredData.json()).toMatchObject({ portalAccess: 'signed-out' });
      expect(expiredData.body).not.toContain(runId);
    } finally {
      await app.close();
      await shared.close();
    }
  });
});
