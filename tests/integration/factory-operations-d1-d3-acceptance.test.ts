import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeCommittedSourceDigest,
  resolveCommittedTreeSha,
} from '../../src/adapters/candidate-preservation';
import { runGit } from '../../src/adapters/git-guards';
import { factoryOperatorCatalog } from '../../src/contracts/factory-operator';
import {
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
  type CrewBoardResponse,
} from '../../src/contracts/mission-control';
import {
  mergeRequiredChecks,
  type EffectiveVerificationPolicy,
  type VerificationStage,
} from '../../src/domain/placement-rules';
import type {
  SharedAssignmentRecord,
  SharedCredential,
  SharedOutcomeRecord,
  SharedReviewBinding,
  SharedSessionRecord,
  SharedVerificationJobRecord,
  VerificationCandidateIdentity,
  VerificationQaIdentity,
  VerificationRequiredCheck,
} from '../../src/domain/shared';
import type { Task } from '../../src/domain/types';
import { VERIFICATION_WAIT_ESCALATION_MS } from '../../src/domain/verification-recovery';
import { buildApp } from '../../src/http/app';
import { PORTAL_SESSION_COOKIE } from '../../src/http/routes/factory-portal';
import { createFactoryMcpBridge } from '../../src/mcp/factory-bridge';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { MissionControlService } from '../../src/services/mission-control';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { PortalAuthService } from '../../src/services/portal-auth';
import { PresenceService } from '../../src/services/presence';
import { parseVerificationAlertMarker } from '../../src/services/shared-github';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { canonicalCrewPayload } from '../../src/store/store';
import { envelope, tenant, tokens } from '../helpers/shared-026';
import { githubHarness } from '../helpers/shared-026.github';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const CHECK_ID = 'unit_check';
const RAW_CHECK_ID = 'SECRET_CHECK_ID:/tmp/private/provider-codex';
const PROFILE_VERSION = 'v1';
const PROFILE_DIGEST = sha('combined-profile-digest');
const INPUTS_DIGEST = sha('combined-inputs-digest');
const POLICY_DIGEST = sha('combined-policy-digest');
const TOKEN_CANARY = ['ghp', 'secretCanaryToken1234567890'].join('_');
const PRIVATE_FEEDBACK_CANARY = 'RAW_FEEDBACK_CANARY_COMBINED';
const INT_SHA_HEX = 'd'.repeat(40);
const INT_TREE_SHA_HEX = 'e'.repeat(40);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

function makePolicy(
  checkId: string,
  requiredCapabilities: string[] = ['ios-arm64'],
  stages: { work?: string[]; review?: string[]; qa?: string[] } = {},
): EffectiveVerificationPolicy {
  return {
    policyVersion: '1',
    policyDigest: POLICY_DIGEST,
    rules: [],
    checks: {
      [checkId]: {
        profileVersion: PROFILE_VERSION,
        profileDigest: PROFILE_DIGEST,
        inputsDigest: INPUTS_DIGEST,
        requiredCapabilities,
      },
    },
    stageChecks: {
      work: stages.work ?? [checkId],
      review: stages.review ?? [checkId],
      qa: stages.qa ?? [checkId],
    },
  };
}

function requiredChecksDigestFor(
  policy: EffectiveVerificationPolicy,
  stage: VerificationStage,
  checkIds: readonly string[],
): string {
  const entries: VerificationRequiredCheck[] = mergeRequiredChecks(checkIds)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((checkId) => {
      const pin = policy.checks[checkId]!;
      return {
        checkId,
        stage,
        profileVersion: pin.profileVersion,
        profileDigest: pin.profileDigest,
      };
    });
  return sha(canonicalCrewPayload(entries));
}

function makeQaTarget(runId: string, qaAttempt = 0): VerificationQaIdentity {
  return {
    kind: 'integrated_qa',
    scopeId: 'scope',
    runId,
    qaAttempt,
    integratedCommitSha: INT_SHA_HEX,
    integratedTreeSha: INT_TREE_SHA_HEX,
  };
}

function makeJob(params: {
  jobId: string;
  runId: string;
  scopeId?: string;
  stage: VerificationStage;
  target: VerificationCandidateIdentity | VerificationQaIdentity;
  policy: EffectiveVerificationPolicy;
  checkId: string;
  state: SharedVerificationJobRecord['state'];
  nowIso: string;
  recovery?: Partial<SharedVerificationJobRecord['recovery']>;
  requiredChecksDigest?: string;
  policyDigest?: string;
  latestGeneration?: number;
  generations?: SharedVerificationJobRecord['generations'];
}): SharedVerificationJobRecord {
  const requiredChecksDigest =
    params.requiredChecksDigest ??
    requiredChecksDigestFor(params.policy, params.stage, [params.checkId]);
  return {
    jobId: params.jobId,
    runId: params.runId,
    scopeId: params.scopeId ?? 'scope',
    stage: params.stage,
    target: params.target,
    checkId: params.checkId,
    profileVersion: PROFILE_VERSION,
    profileDigest: PROFILE_DIGEST,
    policyDigest: params.policyDigest ?? params.policy.policyDigest,
    inputsDigest: INPUTS_DIGEST,
    inputDigest: sha(`input-${params.jobId}`),
    requiredChecksDigest,
    eligibilityGeneration: 1,
    state: params.state,
    latestGeneration: params.latestGeneration ?? 0,
    generations: params.generations ?? [],
    recovery: {
      replacementsUsed: 0,
      maxReplacements: 1,
      failedEnvironments: [],
      ...params.recovery,
    },
    createdAt: params.nowIso,
    updatedAt: params.nowIso,
  };
}

function putQaSession(
  g: Awaited<ReturnType<typeof githubHarness>>,
  opts: {
    sessionId: string;
    hostId: string;
    capabilities: string[];
    maxConcurrent?: number;
    status?: SharedSessionRecord['status'];
    userId?: string;
    credentialId?: string;
    poolId?: string;
    roles?: SharedSessionRecord['roles'];
  },
) {
  const nowMs = g.clock.now().getTime();
  const nowIso = new Date(nowMs).toISOString();
  const session: SharedSessionRecord = {
    tenantId: tenant,
    actorId: `actor-${opts.sessionId}`,
    sessionId: opts.sessionId,
    credentialId: opts.credentialId ?? 'cred-qa',
    userId: opts.userId ?? 'user-qa',
    poolId: opts.poolId ?? 'pool-a',
    generation: 1,
    scopeId: 'scope',
    hostId: opts.hostId,
    agentId: `agent-${opts.sessionId}`,
    bootId: `boot-${opts.sessionId}`,
    roles: opts.roles ?? ['qa'],
    capabilities: opts.capabilities,
    workspaceIds: ['ws-qa'],
    maxConcurrent: opts.maxConcurrent ?? 1,
    runnerType: 'cli',
    provider: 'fake',
    expiresAt: new Date(nowMs + 24 * 60 * 60 * 1000).toISOString(),
    status: opts.status ?? 'active',
    activity: 'idle',
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  g.store.putSharedSession(session);
  return session;
}

function putBusyAssignmentOnHost(
  g: Awaited<ReturnType<typeof githubHarness>>,
  runId: string,
  session: SharedSessionRecord,
) {
  const nowMs = g.clock.now().getTime();
  const nowIso = new Date(nowMs).toISOString();
  const farFuture = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
  const metadata = g.store.getSharedRun(tenant, runId)!;
  const assignment: SharedAssignmentRecord = {
    assignmentId: `busy-${session.sessionId}`,
    runId,
    scopeId: 'scope',
    kind: 'qa',
    attempt: 99,
    credentialId: session.credentialId,
    agentId: session.agentId,
    sessionId: session.sessionId,
    memberId: 'member-busy',
    userId: session.userId,
    poolId: session.poolId,
    hostId: session.hostId,
    workspaceId: 'ws-qa',
    generation: session.generation,
    tokenHash: sha(`busy-token-${session.sessionId}`),
    processInstanceId: `proc-busy-${session.sessionId}`,
    leaseRevision: 1,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: farFuture,
    renewBy: farFuture,
    noProgressDeadlineAt: farFuture,
    continuousDeadlineAt: farFuture,
    state: 'active',
    requiredChecks: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    invitationMessageId: `inv-busy-${session.sessionId}`,
  };
  metadata.coordination!.assignments.push(assignment);
  g.store.putSharedRun(metadata);
  return assignment;
}

function alertIntents(store: Pick<SqliteStore, 'getSharedRun'>, runId: string) {
  return (store.getSharedRun(tenant, runId)?.projection?.intents ?? []).filter(
    (intent) => intent.kind === 'verification_alert',
  );
}

function alertComments(comments: Array<Record<string, unknown>>) {
  return comments.filter((comment) => parseVerificationAlertMarker(String(comment.body ?? '')));
}

function dashboardComment(comments: Array<Record<string, unknown>>, runId: string) {
  const marker = `<!-- postbox:${tenant}:${runId}:dashboard -->`;
  return comments.find((comment) => String(comment.body ?? '').startsWith(marker));
}

function assertNoLeaks(payload: unknown, extraSecrets: readonly string[] = []) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const secret of [
    RAW_CHECK_ID,
    '/tmp/private/provider-codex',
    TOKEN_CANARY,
    ...extraSecrets,
  ]) {
    expect(text).not.toContain(secret);
  }
}

async function createRealGitCandidate(repositoryId: string) {
  const dir = await mkdtemp(join(tmpdir(), 'postbox-combined-git-'));
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.email', 'combined-test@example.com']);
  await runGit(dir, ['config', 'user.name', 'Combined Test']);
  await writeFile(join(dir, 'README.md'), 'base\n', 'utf8');
  await runGit(dir, ['add', 'README.md']);
  await runGit(dir, ['commit', '-m', 'base commit']);
  const baseSha = (await runGit(dir, ['rev-parse', 'HEAD'])).stdout.trim();

  await writeFile(join(dir, 'feature.ts'), 'export const combined = true;\n', 'utf8');
  await runGit(dir, ['add', 'feature.ts']);
  await runGit(dir, ['commit', '-m', 'candidate commit']);
  const commitSha = (await runGit(dir, ['rev-parse', 'HEAD'])).stdout.trim();
  const treeSha = await resolveCommittedTreeSha(dir, commitSha);
  const sourceDigest = await computeCommittedSourceDigest(dir, repositoryId, baseSha, commitSha);
  return { dir, baseSha, commitSha, treeSha, sourceDigest };
}

async function createAppWithPortal(
  g: Awaited<ReturnType<typeof githubHarness>>,
  nowIso: string,
  extra: {
    portalAuth?: PortalAuthService;
    poolInvites?: PoolInvitesService;
  } = {},
) {
  const portalAuth =
    extra.portalAuth ??
    new PortalAuthService({
      store: g.store,
      shared: g.services.config.shared!,
      coordinatorUrl: 'https://coord.example',
      clock: g.clock,
      portal: {
        githubClientId: 'synthetic-client',
        sessionSigningKey: new Uint8Array(32),
      },
    });
  if (!extra.portalAuth) {
    vi.spyOn(portalAuth, 'authenticateSession').mockResolvedValue({
      session: {
        sessionId: 'sess-observer-combined',
        githubUserId: '2',
        githubLogin: 'observer',
        role: 'operator',
        authorizedScopeIds: ['scope'],
        createdAt: nowIso,
        expiresAt: new Date(Date.parse(nowIso) + 3600_000).toISOString(),
        verifiedAt: nowIso,
      },
      csrfToken: 'csrf-observer',
      scopes: [],
    });
  }
  const app = buildApp(g.services, {
    portalAuth,
    ...(extra.poolInvites ? { factoryOperator: { poolInvites: extra.poolInvites } } : {}),
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('expected TCP listener');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  cleanups.push(() => app.close());
  return {
    app,
    baseUrl,
    cookie: `${PORTAL_SESSION_COOKIE}=synthetic-observer-token`,
  };
}

function seedPrivateScopeAndRun(g: Awaited<ReturnType<typeof githubHarness>>, nowIso: string) {
  const privateScopeId = 'private-scope';
  const privateRunId = '01ARZ3NDEKTSV4RRFFQ69G9PVT';
  const baseScope = g.store.getSharedScope(tenant, 'scope')!;
  g.store.putSharedScope({
    ...baseScope,
    scopeId: privateScopeId,
    repositoryId: '999',
    repository: 'private-repo',
    requiredChecks: [RAW_CHECK_ID],
  });
  const baseRun = g.store.listCrewRuns(tenant)[0]!;
  g.store.insertCrewRun({
    ...baseRun,
    id: privateRunId,
    brief: 'PRIVATE_WAIT_CANARY',
    state: 'executing',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const policy = makePolicy(RAW_CHECK_ID, ['ios-arm64']);
  g.store.putSharedRun({
    tenantId: tenant,
    runId: privateRunId,
    scopeId: privateScopeId,
    parentIssueId: '999',
    projectionState: 'confirmed',
    ownerNeeded: false,
    waitReason: 'waiting_on_qa_slot',
    stage: 'in_qa',
    qaStage: 'required',
    qaState: 'in_qa',
    qaAttempt: 0,
    effectiveVerificationPolicy: policy,
    taskLabels: {
      'private-task': {
        key: 'private-task',
        title: 'PRIVATE_WAIT_CANARY',
        capabilities: ['ios-arm64'],
        reviewCapabilities: ['ios-arm64'],
        integration: false,
      },
    },
    memberIdentities: [],
    questions: [],
    planningAttempt: 0,
    planningState: 'complete',
    coordination: {
      coordinatorActorId: 'coordinator',
      invitations: [],
      assignments: [],
      outcomes: [],
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
      invitationGeneration: 1,
      verificationJobs: [
        makeJob({
          jobId: 'job-private-1',
          runId: privateRunId,
          scopeId: privateScopeId,
          stage: 'qa',
          target: {
            ...makeQaTarget(privateRunId, 0),
            scopeId: privateScopeId,
          },
          policy,
          checkId: RAW_CHECK_ID,
          state: 'waiting_unavailable',
          nowIso,
          recovery: { waitingSince: nowIso },
        }),
      ],
    },
  });
  return { privateScopeId, privateRunId };
}

describe.each(['memory', 'sqlite'] as const)(
  'Combined D1-D3 operations acceptance (%s)',
  (kind) => {
    it('Scenario 1: ordinary wait stays silent -> C6 escalation emits one durable alert -> readiness clears wait without erasing unrelated human triage', async () => {
      const g = await githubHarness(kind);
      cleanups.push(() => g.close());
      await g.bootstrap();

      const admitted = await g.admit('admit-combined-s1');
      expect(admitted.status).toBe(200);
      const runId = String(admitted.body.runId);
      const nowIso = g.clock.now().toISOString();

      const run = g.store.getCrewRun(tenant, runId)!;
      g.store.updateCrewRun({ ...run, state: 'executing' });

      const policy = makePolicy(RAW_CHECK_ID, ['ios-arm64']);
      const metadata = g.store.getSharedRun(tenant, runId)!;
      metadata.effectiveVerificationPolicy = policy;
      metadata.stage = 'in_qa';
      metadata.qaStage = 'required';
      metadata.qaState = 'in_qa';
      metadata.qaAttempt = 0;
      metadata.waitReason = 'waiting_on_qa_slot';
      metadata.reviewedIntegrationSha = INT_SHA_HEX;
      metadata.reviewedIntegrationTreeSha = INT_TREE_SHA_HEX;
      metadata.coordination!.verificationJobs = [
        makeJob({
          jobId: 'job-combined-wait',
          runId,
          stage: 'qa',
          target: makeQaTarget(runId, 0),
          policy,
          checkId: RAW_CHECK_ID,
          state: 'waiting_unavailable',
          nowIso,
          recovery: {
            waitingSince: nowIso,
            replacementsUsed: 0,
            maxReplacements: 1,
            lastOutcome: 'unavailable',
            lastReason: 'runtime_unavailable',
          },
        }),
      ];
      metadata.taskLabels['task-unrelated-triage'] = {
        key: 'task-unrelated-triage',
        title: 'Unrelated Human Decision',
        capabilities: ['linux-amd64'],
        reviewCapabilities: ['linux-amd64'],
        integration: false,
      };
      g.store.putSharedRun(metadata);

      // Add an unrelated task parked in needs_human to confirm clearing the wait preserves it.
      const unrelatedTask: Task = {
        id: 'task-unrelated-triage',
        tenantId: tenant,
        crewRunId: runId,
        description: 'Unrelated human decision task',
        dependsOn: [],
        role: 'worker',
        state: 'needs_human',
        claimedBy: null,
        attempt: 2,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      g.store.insertTask(unrelatedTask);

      // Online capable host is merely busy at capacity -> ordinary recoverable wait.
      const busySession = putQaSession(g, {
        sessionId: 'sess-busy-capable',
        hostId: 'host-capable-1',
        capabilities: ['ios-arm64'],
        maxConcurrent: 1,
      });
      putBusyAssignmentOnHost(g, runId, busySession);

      const { app, cookie } = await createAppWithPortal(g, nowIso);

      // Phase A: ordinary wait -> visible sanitized on Mission Control + web dashboard + GitHub comment, ZERO alerts.
      g.services.shared!.sweepVerificationRecovery();
      const recA = await g.request(
        'reconcile',
        { ...envelope('reconcile-s1-a'), runId },
        tokens.operator,
      );
      expect(recA.status, JSON.stringify(recA.body)).toBe(200);
      expect(alertIntents(g.store, runId)).toEqual([]);
      expect(alertComments(g.comments)).toHaveLength(0);

      const boardA = await app.inject({
        url: `/v1/crew/runs/${runId}/board`,
        headers: { authorization: `Bearer ${tokens.operator}` },
      });
      expect(boardA.statusCode).toBe(200);
      const boardAJson = boardA.json() as CrewBoardResponse;
      expect(Value.Check(RunBoardProjectionSchema, boardAJson)).toBe(true);
      expect(boardAJson.waitDiagnostic?.verificationWait).toMatchObject({
        stage: 'qa',
        attention: 'waiting',
        needsTriage: false,
      });
      assertNoLeaks(boardAJson, ['job-combined-wait']);

      const webBoardA = await app.inject({
        url: `/mission-control/runs/${runId}/board`,
        headers: { cookie },
      });
      expect(webBoardA.statusCode).toBe(200);
      expect(
        (webBoardA.json() as CrewBoardResponse).waitDiagnostic?.verificationWait,
      ).toMatchObject({
        stage: 'qa',
        attention: 'waiting',
        needsTriage: false,
      });
      assertNoLeaks(webBoardA.json(), ['job-combined-wait']);

      const dashA = String(dashboardComment(g.comments, runId)?.body ?? '');
      expect(dashA).toContain('Verification waits');
      expect(dashA).toContain('capability: ios-arm64');
      assertNoLeaks(dashA, ['job-combined-wait']);

      // Phase B: real C6 escalation past 30m -> ONE durable sanitized alert deduped across sweeps, replays & restart.
      g.clock.advanceMs(VERIFICATION_WAIT_ESCALATION_MS + 1000);
      g.services.shared!.sweepVerificationRecovery();
      g.services.shared!.sweepVerificationRecovery();

      const [recB1, recB2] = await Promise.all([
        g.request('reconcile', { ...envelope('reconcile-s1-b1'), runId }, tokens.operator),
        g.request('reconcile', { ...envelope('reconcile-s1-b2'), runId }, tokens.operator),
      ]);
      expect([recB1.status, recB2.status]).toContain(200);
      expect(alertIntents(g.store, runId)).toHaveLength(1);
      expect(alertIntents(g.store, runId)[0]).toMatchObject({
        noticeKind: 'escalation',
        alertStatus: 'active',
      });
      expect(alertIntents(g.store, runId)[0]?.body).toContain('Timed wait escalation');
      expect(alertComments(g.comments)).toHaveLength(1);
      assertNoLeaks(String(alertComments(g.comments)[0]?.body ?? ''), ['job-combined-wait', runId]);

      const boardB = (
        await app.inject({
          url: `/v1/crew/runs/${runId}/board`,
          headers: { authorization: `Bearer ${tokens.operator}` },
        })
      ).json() as CrewBoardResponse;
      expect(boardB.waitDiagnostic?.verificationWait).toMatchObject({
        stage: 'qa',
        needsTriage: true,
      });
      assertNoLeaks(boardB, ['job-combined-wait']);

      if (kind === 'sqlite') {
        const reopened = new SqliteStore(g.dbPath);
        try {
          const persisted = alertIntents(reopened, runId);
          expect(persisted).toHaveLength(1);
          expect(persisted[0]?.noticeKind).toBe('escalation');
          expect(persisted[0]?.state).toBe('confirmed');
          const mcReopened = new MissionControlService(
            reopened,
            g.clock,
            g.services.config,
            new PresenceService(reopened, g.clock, g.services.config.livenessWindowMs),
            g.services.shared,
          );
          const reopenedBoard = mcReopened.getBoard(tenant, runId, new Set(['scope']));
          expect(reopenedBoard.waitDiagnostic?.verificationWait?.needsTriage).toBe(true);
          assertNoLeaks(reopenedBoard, ['job-combined-wait']);
        } finally {
          reopened.close();
        }
      }

      // Phase C: readiness returns & verification job passes -> diagnostic clears, alert clears, unrelated needs_human preserved.
      const metaC = g.store.getSharedRun(tenant, runId)!;
      metaC.coordination!.verificationJobs![0]!.state = 'passed';
      metaC.coordination!.verificationJobs![0]!.updatedAt = g.clock.now().toISOString();
      metaC.waitReason = 'none';
      g.store.putSharedRun(metaC);

      g.services.shared!.sweepVerificationRecovery();
      const recC = await g.request(
        'reconcile',
        { ...envelope('reconcile-s1-c'), runId },
        tokens.operator,
      );
      expect(recC.status).toBe(200);

      const boardC = (
        await app.inject({
          url: `/v1/crew/runs/${runId}/board`,
          headers: { authorization: `Bearer ${tokens.operator}` },
        })
      ).json() as CrewBoardResponse;
      expect(boardC.waitDiagnostic?.verificationWait).toBeUndefined();

      const webBoardC = (
        await app.inject({
          url: `/mission-control/runs/${runId}/board`,
          headers: { cookie },
        })
      ).json() as CrewBoardResponse;
      expect(webBoardC.waitDiagnostic?.verificationWait).toBeUndefined();

      // Alert intent is no longer active and no duplicate alert comment was emitted.
      expect(alertIntents(g.store, runId)[0]?.alertStatus).not.toBe('active');
      expect(alertComments(g.comments)).toHaveLength(1);
      // Unrelated needs_human task was NOT cleared.
      expect(g.store.getTask(tenant, unrelatedTask.id)?.state).toBe('needs_human');
    });

    it('Scenario 2: anti-lying proofs for stale snapshots, exhausted recovery, duplicate alerts, and observer/portal isolation', async () => {
      const g = await githubHarness(kind);
      cleanups.push(() => g.close());
      await g.bootstrap();

      const admitted = await g.admit('admit-combined-s2');
      expect(admitted.status).toBe(200);
      const runId = String(admitted.body.runId);
      const nowIso = g.clock.now().toISOString();

      const run = g.store.getCrewRun(tenant, runId)!;
      g.store.updateCrewRun({ ...run, state: 'executing' });

      const policy = makePolicy(RAW_CHECK_ID, ['ios-arm64']);
      const metadata = g.store.getSharedRun(tenant, runId)!;
      metadata.effectiveVerificationPolicy = policy;
      metadata.stage = 'in_qa';
      metadata.qaStage = 'required';
      metadata.qaState = 'in_qa';
      metadata.qaAttempt = 0;
      metadata.waitReason = 'waiting_on_qa_slot';
      metadata.reviewedIntegrationSha = INT_SHA_HEX;
      metadata.reviewedIntegrationTreeSha = INT_TREE_SHA_HEX;
      metadata.coordination!.verificationJobs = [
        // Stale / superseded job with drifted policyDigest marked passed: must NOT claim readiness or QA pass.
        makeJob({
          jobId: 'job-stale-passed',
          runId,
          stage: 'qa',
          target: makeQaTarget(runId, 0),
          policy,
          policyDigest: sha('obsolete-policy-digest'),
          checkId: RAW_CHECK_ID,
          state: 'passed',
          nowIso,
        }),
        // Current job with exhausted recovery budget -> MUST surface needsTriage: true, never passed.
        makeJob({
          jobId: 'job-exhausted',
          runId,
          stage: 'qa',
          target: makeQaTarget(runId, 0),
          policy,
          checkId: RAW_CHECK_ID,
          state: 'escalated',
          nowIso,
          recovery: {
            waitingSince: nowIso,
            replacementsUsed: 1,
            maxReplacements: 1,
            exhaustedEscalatedAt: nowIso,
            lastOutcome: 'unavailable',
            lastReason: 'runtime_unavailable',
          },
        }),
      ];
      g.store.putSharedRun(metadata);

      const { privateRunId } = seedPrivateScopeAndRun(g, nowIso);
      const { app, cookie } = await createAppWithPortal(g, nowIso);

      g.services.shared!.sweepVerificationRecovery();
      const rec1 = await g.request(
        'reconcile',
        { ...envelope('reconcile-s2-1'), runId },
        tokens.operator,
      );
      const rec2 = await g.request(
        'reconcile',
        { ...envelope('reconcile-s2-2'), runId },
        tokens.operator,
      );
      expect(rec1.status).toBe(200);
      expect(rec2.status).toBe(200);

      // Exhausted recovery escalates once and NEVER lies that QA passed.
      expect(alertIntents(g.store, runId)).toHaveLength(1);
      expect(alertIntents(g.store, runId)[0]?.noticeKind).toBe('escalation');
      expect(alertIntents(g.store, runId)[0]?.body).toContain('Replacement budget exhausted');
      expect(alertComments(g.comments)).toHaveLength(1);
      expect(g.store.getSharedRun(tenant, runId)?.qaState).not.toBe('passed');

      // Anonymous portal sees ZERO runs or diagnostics.
      const anon = await app.inject('/mission-control/data');
      expect(anon.statusCode).toBe(200);
      expect(anon.body).not.toContain(runId);
      expect(anon.body).not.toContain(privateRunId);
      expect(anon.body).not.toContain('verificationWait');

      // Observer portal sees authorized scope run ONLY with needsTriage: true and zero leaks.
      const obsData = await app.inject({
        url: '/mission-control/data',
        headers: { cookie },
      });
      expect(obsData.statusCode).toBe(200);
      const obsSnap = obsData.json() as Static<typeof MissionControlSnapshotSchema> & {
        portalAccess?: string;
      };
      expect(Value.Check(MissionControlSnapshotSchema, obsSnap)).toBe(true);
      expect(obsSnap.portalAccess).toBe('observer');
      expect(obsData.body).toContain(runId);
      expect(obsData.body).not.toContain(privateRunId);
      expect(obsData.body).not.toContain('PRIVATE_WAIT_CANARY');
      assertNoLeaks(obsData.body, ['job-stale-passed', 'job-exhausted']);

      const obsBoard = await app.inject({
        url: `/mission-control/runs/${runId}/board`,
        headers: { cookie },
      });
      expect(obsBoard.statusCode).toBe(200);
      expect((obsBoard.json() as CrewBoardResponse).waitDiagnostic?.verificationWait).toMatchObject(
        {
          stage: 'qa',
          attention: 'exhausted',
          needsTriage: true,
        },
      );

      // Unauthorized cross-scope run returns 404 on both observer portal and scoped operator API.
      expect(
        (
          await app.inject({
            url: `/mission-control/runs/${privateRunId}/board`,
            headers: { cookie },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            url: `/v1/crew/runs/${privateRunId}/board`,
            headers: { authorization: `Bearer ${tokens.contributor}` },
          })
        ).statusCode,
      ).toBe(404);

      if (kind === 'sqlite') {
        const reopened = new SqliteStore(g.dbPath);
        try {
          expect(alertIntents(reopened, runId)).toHaveLength(1);
          expect(reopened.getSharedRun(tenant, runId)?.qaState).not.toBe('passed');
        } finally {
          reopened.close();
        }
      }
    });

    it('Scenario 3: full end-to-end D3 recovery (dry-run -> HTTP/MCP execute -> D1/D2a wait -> fresh SHIP -> advanceDelivery -> QA_PASS -> delivery PR + SQLite audit)', async () => {
      const root = await mkdtemp(join(tmpdir(), 'postbox-combined-d3-'));
      const g = await githubHarness(kind);
      cleanups.push(async () => {
        await g.close();
        await rm(root, { recursive: true, force: true });
      });
      await g.bootstrap();

      const scope = g.store.getSharedScope(tenant, 'scope')!;
      g.store.putSharedScope({ ...scope, requiredChecks: [CHECK_ID], qaStage: 'required' });
      const git = await createRealGitCandidate(scope.repositoryId);
      cleanups.push(() => rm(git.dir, { recursive: true, force: true }));

      const sharedConfigAny = g.services.config.shared as { artifactOrigins?: string[] };
      sharedConfigAny.artifactOrigins = ['https://artifacts.example.test'];
      const sharedAny = g.services.shared as unknown as {
        sharedRepoPaths: ReadonlyMap<string, string>;
        review: (
          credential: unknown,
          input: Record<string, unknown>,
          verifiedReviewChecksDigest?: string,
        ) => unknown;
        accepted: (metadata: unknown, scope: unknown, task: unknown) => boolean;
      };
      sharedAny.sharedRepoPaths = new Map([
        [`${scope.owner}/${scope.repository}`.toLowerCase(), git.dir],
      ]);

      // Configure synthetic GitHub delivery/integration sink (ZERO live calls).
      const prs: Array<Record<string, unknown>> = [];
      Object.assign(g.services.config.shared!.github!, {
        async getIntegrationRevision() {
          return { headSha: git.commitSha, treeSha: git.treeSha };
        },
        async listPullRequests(_s: unknown, headBranch: string, baseBranch: string) {
          return prs.filter((pr) => pr.headBranch === headBranch && pr.baseBranch === baseBranch);
        },
        async upsertPullRequest(
          _s: unknown,
          input: { headBranch: string; baseBranch: string; headSha: string },
          authorize?: () => void,
        ) {
          authorize?.();
          const pr = {
            number: 777,
            url: 'https://github.example.test/owner/repo/pull/777',
            headBranch: input.headBranch,
            baseBranch: input.baseBranch,
            headSha: input.headSha,
          };
          prs.splice(0, prs.length, pr);
          return pr;
        },
      });

      const admitted = await g.admit('admit-combined-s3');
      expect(admitted.status).toBe(200);
      const runId = String(admitted.body.runId);
      const taskId = 'task-combined-d3';
      const taskAttempt = 2;
      const sourceAttempt = 1;
      const nowIso = g.clock.now().toISOString();
      const farFuture = new Date(g.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();
      const priorReviewId = 'rev-legacy-combined-1';
      const producerAssignmentId = 'assign-work-producer-combined';
      const evidenceDigest = sha('combined-evidence-digest');
      const policy = makePolicy(CHECK_ID, ['linux-amd64'], {
        work: [],
        review: [CHECK_ID],
        qa: [],
      });

      const checks = [{ name: CHECK_ID, status: 'pass' as const, evidenceDigest }];
      const checksDigest = sha(canonicalCrewPayload(checks));

      const run = g.store.getCrewRun(tenant, runId)!;
      g.store.updateCrewRun({
        ...run,
        state: 'executing',
        config: { ...run.config, reviewIterationCap: 2 },
      });
      g.store.insertTask({
        id: taskId,
        tenantId: tenant,
        crewRunId: runId,
        description: 'Legacy verification-only blocked task in combined flow',
        state: 'needs_human',
        claimedBy: null,
        attempt: taskAttempt,
        dependsOn: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      // Real integration branch pin + task_attempt_git ONLY at sourceAttempt (N=1), NOT at N+1 (2)!
      g.store.upsertRunGitState({
        tenantId: tenant,
        crewRunId: runId,
        baseBranch: 'main',
        baseSha: git.baseSha,
        integrationBranch: `postbox/run-${runId}`,
        integrationSha: git.commitSha,
        updatedAt: nowIso,
      });
      g.store.upsertTaskAttemptGit({
        tenantId: tenant,
        crewRunId: runId,
        taskId,
        attempt: sourceAttempt,
        baseSha: git.baseSha,
        reviewedSha: git.commitSha,
        integratedSha: git.commitSha,
        rescueRef: null,
        updatedAt: nowIso,
      });

      g.store.insertReview({
        id: priorReviewId,
        tenantId: tenant,
        crewRunId: runId,
        taskId,
        attempt: sourceAttempt,
        decision: 'NEEDS_WORK',
        feedback: `${PRIVATE_FEEDBACK_CANARY} verification runner unavailable during review checks`,
        createdAt: nowIso,
      });

      const metadata = g.store.getSharedRun(tenant, runId)!;
      metadata.effectiveVerificationPolicy = policy;
      metadata.stage = 'in_review';
      metadata.qaStage = 'required';
      metadata.qaState = 'idle';
      metadata.taskLabels[taskId] = {
        key: taskId,
        title: 'Combined Legacy Recovery Task',
        capabilities: ['linux-amd64'],
        reviewCapabilities: ['linux-amd64'],
        integration: true,
      };

      const producer: SharedAssignmentRecord = {
        assignmentId: producerAssignmentId,
        kind: 'work',
        runId,
        scopeId: 'scope',
        taskId,
        attempt: sourceAttempt,
        credentialId: 'cred-worker',
        userId: 'user-worker-1',
        poolId: 'pool-a',
        hostId: 'host-worker',
        agentId: 'agent-worker',
        sessionId: 'sess-worker',
        generation: 1,
        memberId: 'member-worker-1',
        workspaceId: 'ws-worker',
        tokenHash: sha('tok-worker'),
        processInstanceId: 'proc-worker',
        leaseRevision: 1,
        renewSequence: 0,
        progressSequence: 0,
        progressDigest: null,
        leaseExpiresAt: farFuture,
        renewBy: farFuture,
        noProgressDeadlineAt: farFuture,
        continuousDeadlineAt: farFuture,
        state: 'fenced',
        requiredChecks: [CHECK_ID],
        sourceDigest: git.sourceDigest,
        checksDigest,
        createdAt: nowIso,
        updatedAt: nowIso,
        invitationMessageId: 'inv-work-combined',
      };
      const outcome: SharedOutcomeRecord = {
        taskId,
        attempt: sourceAttempt,
        assignmentId: producerAssignmentId,
        outcome: 'completed',
        sourceDigest: git.sourceDigest,
        evidenceDigest,
        checks,
        checksDigest,
        artifacts: [
          {
            uri: `https://artifacts.example.test/source/${git.sourceDigest}`,
            digest: git.sourceDigest,
            shareWithTaskIds: [taskId],
            kind: 'source',
          },
          {
            uri: `https://artifacts.example.test/evidence/${evidenceDigest}`,
            digest: evidenceDigest,
            shareWithTaskIds: [taskId],
            kind: 'evidence',
          },
        ],
        completedAt: nowIso,
      };
      const binding: SharedReviewBinding = {
        reviewId: priorReviewId,
        assignmentId: 'assign-review-prior-combined',
        taskId,
        attempt: sourceAttempt,
        sourceDigest: git.sourceDigest,
        checksDigest,
        evidenceDigest,
        reviewerUserId: 'user-reviewer-prior',
        reviewerMemberId: 'member-reviewer-prior',
      };
      metadata.coordination!.assignments.push(producer);
      metadata.coordination!.outcomes.push(outcome);
      metadata.coordination!.reviewBindings.push(binding);
      g.store.putSharedRun(metadata);

      // Seed coordinator-owned source verification bundle.
      const bundleDir = join(root, 'verification-bundles');
      const artifactDir = join(root, 'artifacts');
      await mkdir(bundleDir, { recursive: true, mode: 0o700 });
      await mkdir(artifactDir, { recursive: true, mode: 0o700 });
      const poolInvites = new PoolInvitesService({
        coordinatorUrl: 'http://127.0.0.1:0',
        binaryBaseUrl: 'http://127.0.0.1:0',
        clock: g.clock,
        store: g.store,
        bus: g.services.bus,
        wakeup: g.services.wakeup,
        shared: g.services.config.shared!,
        artifactDirectory: artifactDir,
        verificationBundleDirectory: bundleDir,
        verificationBundleRepoPath: () => git.dir,
        verifyGitHubIdentity: async () => null,
      });

      const { app, baseUrl, cookie } = await createAppWithPortal(g, nowIso, { poolInvites });

      const credFile = join(root, 'operator.token');
      await writeFile(credFile, `${tokens.operator}\n`, { mode: 0o600 });
      const mcpServer: Server = createFactoryMcpBridge({
        coordinatorUrl: new URL(baseUrl),
        credentialFile: credFile,
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await mcpServer.connect(serverTransport);
      const mcpClient = new Client({ name: 'combined-test', version: '1.0' });
      await mcpClient.connect(clientTransport);
      cleanups.push(async () => {
        await mcpClient.close();
        await mcpServer.close();
      });

      const callMcp = async (args: Record<string, unknown>) => {
        const result = await mcpClient.callTool({
          name: 'factory_verification_recheck',
          arguments: args,
        });
        const text = (result.content as Array<{ text?: string }>)[0]?.text ?? '{}';
        return {
          isError: Boolean(result.isError),
          body: JSON.parse(text) as Record<string, unknown>,
        };
      };
      const postRecheck = async (body: Record<string, unknown>, token = tokens.operator) => {
        const res = await fetch(`${baseUrl}/v1/factory/verification/recheck`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });
        return { status: res.status, json: (await res.json()) as Record<string, unknown> };
      };

      const expectedRevision = g.store.getCrewRevision(tenant, runId);
      const baseReq = {
        requestId: 'combined-d3-req-1',
        dryRun: true,
        confirmVerificationOnly: true,
        scopeId: 'scope',
        runId,
        taskId,
        expectedRevision,
        expectedTaskAttempt: taskAttempt,
        sourceAttempt,
        priorReviewId,
        originalProducerMemberId: 'member-worker-1',
        originalProducerUserId: 'user-worker-1',
        baseSha: git.baseSha,
        commitSha: git.commitSha,
        treeSha: git.treeSha,
        sourceDigest: git.sourceDigest,
        checksDigest,
        policyDigest: policy.policyDigest,
      };

      // Isolation: unauthenticated 401, contributor 403, observer cookie cannot call operator POST.
      expect(
        (
          await fetch(`${baseUrl}/v1/factory/verification/recheck`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(baseReq),
          })
        ).status,
      ).toBe(401);
      expect((await postRecheck(baseReq, tokens.contributor)).status).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/v1/factory/verification/recheck',
            headers: { cookie, 'content-type': 'application/json' },
            payload: baseReq,
          })
        ).statusCode,
      ).toBe(401);

      const priorReviewBefore = canonicalCrewPayload(g.store.listReviewsForTask(taskId));
      const priorBindingBefore = canonicalCrewPayload(
        g.store.getSharedRun(tenant, runId)!.coordination!.reviewBindings,
      );

      // Step 1: Dry-run parity (HTTP + MCP) with zero mutations.
      const dryHttp = await postRecheck(baseReq);
      expect(dryHttp.status).toBe(200);
      expect(dryHttp.json).toMatchObject({ mode: 'dry_run', eligible: true, outcome: 'eligible' });
      const dryMcp = await callMcp(baseReq);
      expect(dryMcp.isError).toBe(false);
      expect(dryMcp.body).toEqual(dryHttp.json);
      const toolDef = factoryOperatorCatalog.find(
        (e) => e.name === 'factory_verification_recheck',
      )!;
      expect(Value.Check(toolDef.outputSchema, dryHttp.json)).toBe(true);

      // Step 2: Explicit authorized execute over HTTP + idempotent replay over MCP.
      const execReq = { ...baseReq, requestId: 'combined-d3-exec-1', dryRun: false };
      const execHttp = await postRecheck(execReq);
      expect(execHttp.status, JSON.stringify(execHttp.json)).toBe(200);
      expect(execHttp.json).toMatchObject({
        mode: 'execute',
        eligible: true,
        outcome: 'scheduled',
        replayed: false,
      });
      const auditEventId = execHttp.json.auditEventId as string;
      const replayMcp = await callMcp(execReq);
      expect(replayMcp.isError).toBe(false);
      expect(replayMcp.body).toMatchObject({
        mode: 'execute',
        outcome: 'replayed',
        replayed: true,
        recheckId: execHttp.json.recheckId,
        auditEventId,
      });

      // Immutable prior review & binding untouched.
      expect(canonicalCrewPayload(g.store.listReviewsForTask(taskId))).toBe(priorReviewBefore);
      expect(
        canonicalCrewPayload(g.store.getSharedRun(tenant, runId)!.coordination!.reviewBindings),
      ).toBe(priorBindingBefore);

      // Step 3: D1 Mission Control & D2a web dashboard show active recheck verification wait cleanly.
      const metaWait = g.store.getSharedRun(tenant, runId)!;
      const recheckJob = metaWait.coordination!.verificationJobs![0]!;
      recheckJob.state = 'waiting_unavailable';
      recheckJob.recovery.waitingSince = nowIso;
      g.store.putSharedRun(metaWait);
      const waitBoard = (
        await app.inject({
          url: `/mission-control/runs/${runId}/board`,
          headers: { cookie },
        })
      ).json() as CrewBoardResponse;
      expect(waitBoard.waitDiagnostic?.verificationWait).toMatchObject({
        stage: 'review',
        needsTriage: false,
      });
      assertNoLeaks(waitBoard, [PRIVATE_FEEDBACK_CANARY, git.dir]);

      // Step 4: Verification check passes -> fresh independent reviewer SHIPs.
      const metaReady = g.store.getSharedRun(tenant, runId)!;
      metaReady.coordination!.verificationJobs![0]!.state = 'passed';
      const recheck = metaReady.coordination!.legacyVerificationRechecks![0]!;
      recheck.state = 'review_ready';
      const revSession = putQaSession(g, {
        sessionId: 'sess-rev-combined',
        hostId: 'host-rev-combined',
        capabilities: ['linux-amd64'],
        userId: 'user-reviewer-fresh',
        credentialId: 'cred-reviewer-fresh',
        roles: ['reviewer'],
      });
      g.store.putSharedGrant({
        tenantId: tenant,
        scopeId: 'scope',
        poolId: 'pool-a',
        ownerUserId: 'user-reviewer-fresh',
        roles: ['reviewer'],
        capabilities: ['linux-amd64'],
        workspaces: [{ id: 'ws-qa', repositoryId: scope.repositoryId, root: '/tmp/ws' }],
        maxConcurrent: 2,
        enabled: true,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      } as never);
      g.store.insertCrewMember({
        id: 'member-rev-fresh',
        tenantId: tenant,
        crewRunId: runId,
        role: 'reviewer',
        bbThreadId: null,
        host: revSession.hostId,
        environmentId: null,
        state: 'active',
        lastHeartbeatAt: nowIso,
        currentActivity: 'reviewing',
        createdAt: nowIso,
      });
      metaReady.coordination!.assignments.push({
        assignmentId: 'assign-rev-fresh',
        kind: 'review',
        runId,
        scopeId: 'scope',
        taskId,
        attempt: taskAttempt,
        credentialId: 'cred-reviewer-fresh',
        userId: 'user-reviewer-fresh',
        poolId: 'pool-a',
        hostId: revSession.hostId,
        agentId: revSession.agentId,
        sessionId: revSession.sessionId,
        generation: 1,
        memberId: 'member-rev-fresh',
        workspaceId: 'ws-qa',
        tokenHash: sha('tok-rev-fresh'),
        processInstanceId: 'proc-rev-fresh',
        leaseRevision: 1,
        renewSequence: 0,
        progressSequence: 0,
        progressDigest: null,
        leaseExpiresAt: farFuture,
        renewBy: farFuture,
        noProgressDeadlineAt: farFuture,
        continuousDeadlineAt: farFuture,
        state: 'active',
        requiredChecks: [CHECK_ID],
        sourceDigest: git.sourceDigest,
        checksDigest,
        createdAt: nowIso,
        updatedAt: nowIso,
        invitationMessageId: 'inv-rev-fresh',
      });
      g.store.putSharedRun(metaReady);

      sharedAny.review(
        {
          id: 'cred-reviewer-fresh',
          audience: 'shared',
          tokenHash: sha('tok-rev-fresh'),
          userId: 'user-reviewer-fresh',
          poolId: 'pool-a',
          scopeIds: [scope.scopeId],
          permissions: ['contribute'],
          repositories: [
            {
              installationId: scope.installationId,
              repositoryId: scope.repositoryId,
              owner: scope.owner,
              repository: scope.repository,
            },
          ],
          roles: ['reviewer'],
          capabilities: ['linux-amd64'],
          workspaces: [{ id: 'ws-qa', repositoryId: scope.repositoryId, root: '/tmp/ws' }],
          maxConcurrent: 2,
          expiresAt: farFuture,
          revokedAt: null,
        },
        {
          requestId: 'combined-fresh-ship-1',
          correlationId: 'corr-combined-ship',
          scopeId: 'scope',
          runId,
          sessionId: revSession.sessionId,
          generation: 1,
          assignmentId: 'assign-rev-fresh',
          processInstanceId: 'proc-rev-fresh',
          token: 'tok-rev-fresh',
          leaseRevision: 1,
          taskId,
          attempt: taskAttempt,
          sourceDigest: git.sourceDigest,
          evidenceDigest,
          decision: 'SHIP',
          feedback: 'Independent reviewer SHIP after recheck',
        },
        recheck.requiredChecksDigest,
      );

      const postShipMeta = g.store.getSharedRun(tenant, runId)!;
      const postShipTask = g.store.getTask(tenant, taskId)!;
      expect(postShipMeta.coordination!.legacyVerificationRechecks![0]!.state).toBe('cleared');
      expect(postShipTask.state).toBe('completed');
      expect(postShipTask.attempt).toBe(2);
      expect(postShipMeta.qaState).not.toBe('passed'); // NO inherited QA pass!
      expect(
        sharedAny.accepted(postShipMeta, g.store.getSharedScope(tenant, 'scope')!, postShipTask),
      ).toBe(true);
      expect(prs).toHaveLength(0);

      // Step 5: Mandatory downstream integrated QA via reconcile -> advanceDelivery().
      // This requires publishedRun() to resolve task_attempt_git at sourceAttempt (N=1) for the cleared recheck!
      const recQa = await g.request(
        'reconcile',
        { ...envelope('reconcile-combined-qa'), runId },
        tokens.operator,
      );
      expect(recQa.status, JSON.stringify(recQa.body)).toBe(200);
      const inQaMeta = g.store.getSharedRun(tenant, runId)!;
      expect(inQaMeta.qaState).toBe('in_qa');
      expect(inQaMeta.reviewedIntegrationSha).toBe(git.commitSha);
      expect(inQaMeta.reviewedIntegrationTreeSha).toBe(git.treeSha);
      const qaInvite = inQaMeta.coordination!.invitations.find(
        (inv) => inv.kind === 'qa' && inv.state !== 'retired',
      );
      expect(qaInvite).toBeDefined();
      expect(prs).toHaveLength(0);

      // Step 6: Fresh independent QA session claims & submits QA_PASS -> run completes with ONE delivery PR.
      const qaToken = 'tok-qa-fresh';
      (g.services.config.shared!.credentials as SharedCredential[]).push({
        id: 'cred-qa-fresh',
        audience: 'shared-v1',
        tokenHash: sha(qaToken),
        userId: 'user-qa-fresh',
        poolId: 'pool-b',
        scopeIds: [scope.scopeId],
        permissions: ['contribute'],
        repositories: [{ installationId: scope.installationId, repositoryId: scope.repositoryId }],
        roles: ['qa'],
        capabilities: ['linux-amd64'],
        workspaces: [{ id: 'ws-qa', repositoryId: scope.repositoryId, isolation: 'isolated' }],
        maxConcurrent: 1,
        expiresAt: farFuture,
        revokedAt: null,
      });
      g.store.putSharedGrant({
        tenantId: tenant,
        scopeId: scope.scopeId,
        poolId: 'pool-b',
        ownerUserId: 'user-qa-fresh',
        roles: ['qa'],
        capabilities: ['linux-amd64'],
        workspaces: [{ id: 'ws-qa', repositoryId: scope.repositoryId, isolation: 'isolated' }],
        maxConcurrent: 1,
        enabled: true,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      } as never);
      const qaReg = await g.request(
        'host_register',
        {
          ...envelope('reg-combined-qa'),
          scopeId: 'scope',
          hostId: 'host-combined-qa',
          agentId: 'agent-combined-qa',
          bootId: 'boot-combined-qa',
          roles: ['qa'],
          capabilities: ['linux-amd64'],
          workspaceIds: ['ws-qa'],
          maxConcurrent: 1,
          runnerType: 'cli',
          provider: 'fake',
        },
        qaToken,
      );
      expect(qaReg.status, JSON.stringify(qaReg.body)).toBe(200);
      const qaClaim = await g.request(
        'claim',
        {
          ...envelope('claim-combined-qa'),
          runId,
          sessionId: qaReg.body.sessionId,
          generation: qaReg.body.generation,
          kind: 'qa',
          processInstanceId: 'proc-combined-qa',
          invitationMessageId: qaInvite!.messageId,
          expectedAttempt: qaInvite!.attempt,
          expectedIntegrationSha: git.commitSha,
        },
        qaToken,
      );
      expect(qaClaim.status, JSON.stringify(qaClaim.body)).toBe(200);

      const qaVerdict = await app.inject({
        method: 'POST',
        url: '/v1/shared/qa/verdicts',
        headers: { authorization: `Bearer ${qaToken}` },
        payload: {
          ...envelope('qa-verdict-combined'),
          runId,
          sessionId: qaReg.body.sessionId,
          generation: qaReg.body.generation,
          assignmentId: qaClaim.body.assignmentId,
          token: qaClaim.body.token,
          processInstanceId: 'proc-combined-qa',
          attempt: qaClaim.body.attempt,
          reviewedIntegrationSha: git.commitSha,
          headSha: git.commitSha,
          observedTreeSha: git.treeSha,
          worktreeDirty: false,
          verdict: 'QA_PASS',
          criteriaChecks: [
            {
              criterion: 'Rechecked candidate passes integrated QA',
              passed: true,
              evidence: 'Synthetic combined QA passed',
            },
          ],
          commandEvidence: [
            { command: 'npm test', exitCode: 0, evidence: 'combined suite passed' },
          ],
          findings: [],
        },
      });
      expect(qaVerdict.statusCode, qaVerdict.body).toBe(200);
      const finalMeta = g.store.getSharedRun(tenant, runId)!;
      expect(finalMeta.qaState).toBe('passed');
      expect(prs).toHaveLength(1);
      expect(g.store.getCrewRun(tenant, runId)?.state).toBe('done');

      // Step 7: Durable sanitized operator audit survives SQLite close/reopen restart.
      if (kind === 'sqlite') {
        const reopened = new SqliteStore(g.dbPath);
        try {
          const restartedOp = new FactoryOperatorService({ ...g.services, store: reopened });
          const audit = (await restartedOp.execute(
            'factory_audit_tail',
            tokens.operator,
            { limit: 50 },
            'combined-reopen-audit',
          )) as { events: Array<Record<string, unknown>> };
          const found = audit.events.find((e) => e.eventId === auditEventId);
          expect(found).toBeDefined();
          assertNoLeaks(found, [PRIVATE_FEEDBACK_CANARY, git.dir]);
        } finally {
          reopened.close();
        }
      }
    });
  },
);
