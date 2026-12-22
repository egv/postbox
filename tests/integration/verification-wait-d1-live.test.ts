import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
  type CrewBoardResponse,
  type MissionControlResponse,
} from '../../src/contracts/mission-control';
import { PostboxError, httpStatusForCode } from '../../src/domain/errors';
import {
  mergeRequiredChecks,
  type EffectiveVerificationPolicy,
  type VerificationStage,
} from '../../src/domain/placement-rules';
import type {
  SharedCoordinationState,
  SharedRunRecord,
  SharedVerificationJobRecord,
  SharedWaitingCandidateRecord,
  VerificationCandidateIdentity,
  VerificationQaIdentity,
  VerificationRequiredCheck,
} from '../../src/domain/shared';
import type { Review, Task } from '../../src/domain/types';
import {
  GENERIC_VERIFICATION_CAPABILITY,
  formatVerificationWaitSummary,
} from '../../src/domain/verification-wait';
import {
  PORTAL_SESSION_COOKIE,
  createPortalSessionGuard,
} from '../../src/http/routes/factory-portal';
import { registerMissionControlRoutes } from '../../src/http/routes/mission-control';
import { registerMissionControlWebRoutes } from '../../src/http/routes/mission-control-web';
import { MissionControlService } from '../../src/services/mission-control';
import { PortalAuthService } from '../../src/services/portal-auth';
import { PresenceService } from '../../src/services/presence';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { canonicalCrewPayload } from '../../src/store/store';
import { envelope, tenant, tokens } from '../helpers/shared-026';
import { githubHarness } from '../helpers/shared-026.github';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const PROFILE_VERSION = 'v1';
const PROFILE_DIGEST = sha('profile-digest-1');
const INPUTS_DIGEST = sha('inputs-digest-1');
const POLICY_DIGEST = sha('policy-digest-1');
const BASE_SHA = 'a'.repeat(40);
const COMMIT_SHA = 'b'.repeat(40);
const TREE_SHA = 'c'.repeat(40);
const INTEGRATION_SHA = 'd'.repeat(40);
const INTEGRATION_TREE_SHA = 'e'.repeat(40);
const SOURCE_DIGEST = sha('source-digest-1');
const EVIDENCE_DIGEST = sha('evidence-digest-1');
const CHECK_ID = 'SECRET_CHECK_ID:/tmp/private/provider-codex';
const SYNTHETIC_TOKEN_CANARY = ['ghp', 'secretTokenValue1234567890'].join('_');

function makePolicy(
  overrides: Partial<EffectiveVerificationPolicy> = {},
): EffectiveVerificationPolicy {
  return {
    policyVersion: '1',
    policyDigest: POLICY_DIGEST,
    rules: [],
    checks: {
      [CHECK_ID]: {
        profileVersion: PROFILE_VERSION,
        profileDigest: PROFILE_DIGEST,
        inputsDigest: INPUTS_DIGEST,
        requiredCapabilities: ['ios-arm64'],
      },
    },
    stageChecks: {
      work: [CHECK_ID],
      review: [CHECK_ID],
      qa: [CHECK_ID],
    },
    ...overrides,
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

function makeCandidateTarget(
  scopeId: string,
  runId: string,
  taskId: string,
  workAttempt: number,
): VerificationCandidateIdentity {
  return {
    kind: 'candidate',
    scopeId,
    runId,
    taskId,
    workAttempt,
    originalProducerMemberId: 'member-worker-1',
    originalProducerUserId: 'user-worker-1',
    baseSha: BASE_SHA,
    commitSha: COMMIT_SHA,
    treeSha: TREE_SHA,
    sourceDigest: SOURCE_DIGEST,
  };
}

function makeQaTarget(scopeId: string, runId: string, qaAttempt = 1): VerificationQaIdentity {
  return {
    kind: 'integrated_qa',
    scopeId,
    runId,
    qaAttempt,
    integratedCommitSha: INTEGRATION_SHA,
    integratedTreeSha: INTEGRATION_TREE_SHA,
  };
}

function makeJob(params: {
  jobId: string;
  scopeId: string;
  runId: string;
  stage: VerificationStage;
  target: VerificationCandidateIdentity | VerificationQaIdentity;
  policy: EffectiveVerificationPolicy;
  checkId?: string;
  state: SharedVerificationJobRecord['state'];
  nowIso: string;
  recovery?: Partial<SharedVerificationJobRecord['recovery']>;
  latestGeneration?: number;
  generations?: SharedVerificationJobRecord['generations'];
  requiredChecksDigest?: string;
  inputsDigest?: string;
  policyDigest?: string;
  profileVersion?: string;
  profileDigest?: string;
}): SharedVerificationJobRecord {
  const checkId = params.checkId ?? CHECK_ID;
  const requiredChecksDigest =
    params.requiredChecksDigest ?? requiredChecksDigestFor(params.policy, params.stage, [checkId]);
  return {
    jobId: params.jobId,
    runId: params.runId,
    scopeId: params.scopeId,
    stage: params.stage,
    target: params.target,
    checkId,
    profileVersion: params.profileVersion ?? PROFILE_VERSION,
    profileDigest: params.profileDigest ?? PROFILE_DIGEST,
    policyDigest: params.policyDigest ?? params.policy.policyDigest,
    inputsDigest: params.inputsDigest ?? INPUTS_DIGEST,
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

function makeWaitingCandidate(params: {
  taskId: string;
  workAttempt: number;
  policy: EffectiveVerificationPolicy;
  jobIds: string[];
  nowIso: string;
  resumeState?: SharedWaitingCandidateRecord['resumeState'];
  completedAt?: string;
}): SharedWaitingCandidateRecord {
  return {
    waitingCandidateId: `wc-${params.taskId}-${params.workAttempt}`,
    originalAssignmentId: 'assign-work-1',
    originalProducerMemberId: 'member-worker-1',
    originalProducerUserId: 'user-worker-1',
    taskId: params.taskId,
    workAttempt: params.workAttempt,
    baseSha: BASE_SHA,
    commitSha: COMMIT_SHA,
    treeSha: TREE_SHA,
    sourceDigest: SOURCE_DIGEST,
    policyDigest: params.policy.policyDigest,
    requiredChecks: [CHECK_ID],
    requiredChecksDigest: requiredChecksDigestFor(params.policy, 'work', [CHECK_ID]),
    unavailableCheckIds: [CHECK_ID],
    transferKey: 'transfer-work-1',
    verificationJobIds: params.jobIds,
    resumeState: params.resumeState ?? 'waiting_checks',
    ...(params.completedAt ? { completedAt: params.completedAt } : {}),
    createdAt: params.nowIso,
    updatedAt: params.nowIso,
  };
}

function baseCoordination(existing?: SharedCoordinationState): SharedCoordinationState {
  return (
    existing ?? {
      coordinatorActorId: 'coordinator',
      invitations: [],
      assignments: [],
      outcomes: [],
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
      invitationGeneration: 1,
    }
  );
}

function seedTask(
  store: Awaited<ReturnType<typeof githubHarness>>['store'],
  runId: string,
  taskId: string,
  state: Task['state'],
  nowIso: string,
  attempt = 1,
): Task {
  const task: Task = {
    id: taskId,
    tenantId: tenant,
    crewRunId: runId,
    description: 'Synthetic verification task',
    dependsOn: [],
    role: 'worker',
    state,
    claimedBy: state === 'completed' ? 'member-worker-1' : null,
    attempt,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  store.insertTask(task);
  return task;
}

function ensureRunning(
  store: Awaited<ReturnType<typeof githubHarness>>['store'],
  runId: string,
  nowIso: string,
) {
  const run = store.getCrewRun(tenant, runId)!;
  store.updateCrewRun({ ...run, state: 'executing', updatedAt: nowIso });
}

function attachSharedRunUpdate(
  store: Awaited<ReturnType<typeof githubHarness>>['store'],
  runId: string,
  update: (current: SharedRunRecord) => SharedRunRecord,
) {
  const current = store.getSharedRun(tenant, runId)!;
  store.putSharedRun(update(current));
}

function assertNoCanaries(payload: unknown) {
  const serialized = JSON.stringify(payload);
  for (const canary of [
    CHECK_ID,
    'SECRET_CHECK_ID',
    '/tmp/private',
    'provider-codex',
    SYNTHETIC_TOKEN_CANARY,
  ]) {
    expect(serialized).not.toContain(canary);
  }
}

describe.each(['memory', 'sqlite'] as const)(
  'D1 live Mission Control verification-wait projection (%s)',
  (kind) => {
    const cleanups: Array<() => Promise<void>> = [];
    afterEach(async () => {
      while (cleanups.length) {
        const fn = cleanups.pop()!;
        await fn();
      }
      vi.restoreAllMocks();
    });

    async function setup() {
      const h = await githubHarness(kind);
      cleanups.push(() => h.close());
      await h.bootstrap();
      const admission = (await h.services.shared!.execute('admit', tokens.operator, {
        ...envelope(`d1-admit-${kind}-${Math.random().toString(36).slice(2, 8)}`),
        scopeId: 'scope',
        parentIssueId: '30',
        parentIssueNumber: 1,
      })) as { runId: string };
      const nowIso = h.clock.now().toISOString();
      ensureRunning(h.store, admission.runId, nowIso);
      const policy = makePolicy();
      attachSharedRunUpdate(h.store, admission.runId, (current) => ({
        ...current,
        effectiveVerificationPolicy: policy,
        taskLabels: {
          ...current.taskLabels,
          'task-work': {
            key: 'task-work',
            title: 'Work verification task',
            capabilities: ['ios-fallback'],
            reviewCapabilities: ['macos-review'],
            workChecks: [CHECK_ID],
            reviewChecks: [CHECK_ID],
            integration: false,
          },
          'task-review': {
            key: 'task-review',
            title: 'Review verification task',
            capabilities: ['ios-fallback'],
            reviewCapabilities: ['macos-review'],
            workChecks: [],
            reviewChecks: [CHECK_ID],
            integration: false,
          },
          'task-qa': {
            key: 'task-qa',
            title: 'QA verification task',
            capabilities: [],
            reviewCapabilities: [],
            integration: false,
          },
        },
        qaCapabilities: ['linux-qa'],
        qaChecks: [CHECK_ID],
        coordination: baseCoordination(current.coordination),
      }));
      const authorizedScopes = new Set(['scope']);
      return { h, runId: admission.runId, policy, nowIso, authorizedScopes };
    }

    it('projects ordinary recoverable work, review, and qa waiting WITHOUT triggering triage', async () => {
      const { h, runId, policy, nowIso, authorizedScopes } = await setup();

      // Work stage waiting candidate
      seedTask(h.store, runId, 'task-work', 'blocked', nowIso, 1);
      const workTarget = makeCandidateTarget('scope', runId, 'task-work', 1);
      const workWaitStart = new Date(h.clock.now().getTime() - 125_000).toISOString();
      const workJob = makeJob({
        jobId: 'job-work-wait',
        scopeId: 'scope',
        runId,
        stage: 'work',
        target: workTarget,
        policy,
        state: 'waiting_unavailable',
        nowIso,
        recovery: {
          waitingSince: workWaitStart,
          replacementsUsed: 0,
          maxReplacements: 2,
          lastOutcome: 'unavailable',
          lastReason: 'runtime_unavailable',
        },
      });
      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        waitReason: 'waiting_on_verification_checks',
        coordination: {
          ...baseCoordination(current.coordination),
          verificationJobs: [workJob],
          waitingCandidates: [
            makeWaitingCandidate({
              taskId: 'task-work',
              workAttempt: 1,
              policy,
              jobIds: [workJob.jobId],
              nowIso,
            }),
          ],
        },
      }));

      const board = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
      expect(Value.Check(RunBoardProjectionSchema, board)).toBe(true);
      expect(board.bucket).toBe('active');
      expect(board.ownerNeeded).toBe(false);
      expect(board.waitReason).toBe('waiting_on_worker_slot');
      expect(board.counts.needsTriageTasks).toBe(0);
      expect(board.waitDiagnostic?.verificationWait).toEqual({
        stage: 'work',
        capability: 'ios-arm64',
        ageSeconds: 125,
        replacementsUsed: 0,
        maxReplacements: 2,
        reason: 'runtime_unavailable',
        attention: 'waiting',
        needsTriage: false,
        escalation: 'none',
        nextAction: 'wait_for_capable_runner',
      });
      expect(board.tasks[0]?.waitDiagnostic?.verificationWait).toEqual(
        board.waitDiagnostic?.verificationWait,
      );
      assertNoCanaries(board);

      const snapshot = h.services.missionControl.getNow(tenant, {}, authorizedScopes);
      expect(Value.Check(MissionControlSnapshotSchema, snapshot)).toBe(true);
      expect(snapshot.attentionCounts.needsTriage).toBe(0);
      expect(snapshot.buckets.needsAttention).toHaveLength(0);
      expect(snapshot.buckets.active).toHaveLength(1);
      expect(snapshot.buckets.active[0]?.waitDiagnostic?.verificationWait?.attention).toBe(
        'waiting',
      );
      assertNoCanaries(snapshot);

      // Review stage waiting (task-review completed with matching outcome)
      seedTask(h.store, runId, 'task-review', 'completed', nowIso, 1);
      const reviewTarget = makeCandidateTarget('scope', runId, 'task-review', 1);
      const reviewJob = makeJob({
        jobId: 'job-review-wait',
        scopeId: 'scope',
        runId,
        stage: 'review',
        target: reviewTarget,
        policy,
        state: 'waiting_unavailable',
        nowIso,
        recovery: {
          waitingSince: new Date(h.clock.now().getTime() - 60_000).toISOString(),
          replacementsUsed: 0,
          maxReplacements: 1,
          lastOutcome: 'unavailable',
          lastReason: 'dependency_unavailable',
        },
      });
      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        coordination: {
          ...baseCoordination(current.coordination),
          verificationJobs: [workJob, reviewJob],
          outcomes: [
            {
              taskId: 'task-review',
              attempt: 1,
              assignmentId: 'assign-work-review-1',
              outcome: 'completed',
              sourceDigest: SOURCE_DIGEST,
              evidenceDigest: EVIDENCE_DIGEST,
              checks: [],
              checksDigest: sha('checks'),
              artifacts: [],
              completedAt: nowIso,
            },
          ],
          assignments: [
            {
              assignmentId: 'assign-work-review-1',
              kind: 'work',
              runId,
              scopeId: 'scope',
              taskId: 'task-review',
              attempt: 1,
              credentialId: 'cred-1',
              userId: 'user-worker-1',
              poolId: 'pool-a',
              hostId: 'host-a',
              agentId: 'agent-a',
              sessionId: 'sess-1',
              generation: 1,
              memberId: 'member-worker-1',
              workspaceId: 'ws-1',
              tokenHash: sha('tok'),
              processInstanceId: 'proc-1',
              leaseRevision: 1,
              renewSequence: 0,
              progressSequence: 0,
              progressDigest: null,
              leaseExpiresAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              renewBy: nowIso,
              noProgressDeadlineAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              continuousDeadlineAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              state: 'completed',
              requiredChecks: [],
              sourceDigest: SOURCE_DIGEST,
              createdAt: nowIso,
              updatedAt: nowIso,
              invitationMessageId: 'inv-1',
            },
          ],
        },
      }));

      const reviewBoard = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
      const reviewCard = reviewBoard.tasks.find((t) => t.taskId === 'task-review')!;
      expect(reviewCard.stage).toBe('in_review');
      expect(reviewCard.waitReason).toBe('waiting_on_reviewer_slot');
      expect(reviewCard.waitDiagnostic?.verificationWait).toMatchObject({
        stage: 'review',
        capability: 'ios-arm64',
        reason: 'dependency_unavailable',
        attention: 'waiting',
        needsTriage: false,
      });

      // QA stage waiting (task-qa completed + SHIP review + qaState in_qa)
      // Advance prior work and review tasks to QA stage so no unrelated starvation overrides QA board waitReason.
      h.store.updateTask({
        ...h.store.getTask(tenant, 'task-work')!,
        state: 'completed',
        updatedAt: nowIso,
      });
      h.store.insertReview({
        id: 'rev-work-ship',
        tenantId: tenant,
        crewRunId: runId,
        taskId: 'task-work',
        attempt: 1,
        decision: 'SHIP',
        feedback: 'done',
        createdAt: nowIso,
      });
      h.store.insertReview({
        id: 'rev-review-ship',
        tenantId: tenant,
        crewRunId: runId,
        taskId: 'task-review',
        attempt: 1,
        decision: 'SHIP',
        feedback: 'done',
        createdAt: nowIso,
      });
      seedTask(h.store, runId, 'task-qa', 'completed', nowIso, 1);
      const shipReview: Review = {
        id: 'rev-qa-ship',
        tenantId: tenant,
        crewRunId: runId,
        taskId: 'task-qa',
        attempt: 1,
        decision: 'SHIP',
        feedback: 'looks good',
        createdAt: nowIso,
      };
      h.store.insertReview(shipReview);
      const qaTarget = makeQaTarget('scope', runId, 1);
      const qaJob = makeJob({
        jobId: 'job-qa-wait',
        scopeId: 'scope',
        runId,
        stage: 'qa',
        target: qaTarget,
        policy,
        state: 'waiting_unavailable',
        nowIso,
        recovery: {
          waitingSince: new Date(h.clock.now().getTime() - 30_000).toISOString(),
          replacementsUsed: 0,
          maxReplacements: 1,
          lastOutcome: 'unavailable',
          lastReason: 'profile_unavailable',
        },
      });
      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        qaState: 'in_qa',
        qaAttempt: 1,
        reviewedIntegrationSha: INTEGRATION_SHA,
        reviewedIntegrationTreeSha: INTEGRATION_TREE_SHA,
        coordination: {
          ...baseCoordination(current.coordination),
          waitingCandidates: [],
          verificationJobs: [qaJob],
        },
      }));

      const qaBoard = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
      expect(qaBoard.bucket).toBe('active');
      expect(qaBoard.waitReason).toBe('waiting_on_qa_slot');
      const qaCard = qaBoard.tasks.find((t) => t.taskId === 'task-qa')!;
      expect(qaCard.stage).toBe('in_qa');
      expect(qaCard.waitReason).toBe('waiting_on_qa_slot');
      expect(qaCard.waitDiagnostic?.verificationWait).toMatchObject({
        stage: 'qa',
        capability: 'ios-arm64',
        ageSeconds: 30,
        reason: 'profile_unavailable',
        attention: 'waiting',
        needsTriage: false,
        escalation: 'none',
        nextAction: 'wait_for_capable_runner',
      });
      expect(formatVerificationWaitSummary(qaCard.waitDiagnostic!.verificationWait!)).not.toContain(
        CHECK_ID,
      );
      assertNoCanaries(qaBoard);
    });

    it('sanitizes poisoned policy capability tags and falls back to approved labels or generic fallback', async () => {
      const { h, runId, nowIso, authorizedScopes } = await setup();
      seedTask(h.store, runId, 'task-qa', 'completed', nowIso, 1);
      h.store.insertReview({
        id: 'rev-cap-ship',
        tenantId: tenant,
        crewRunId: runId,
        taskId: 'task-qa',
        attempt: 1,
        decision: 'SHIP',
        feedback: 'ok',
        createdAt: nowIso,
      });

      const poisonedPolicy = makePolicy({
        checks: {
          [CHECK_ID]: {
            profileVersion: PROFILE_VERSION,
            profileDigest: PROFILE_DIGEST,
            inputsDigest: INPUTS_DIGEST,
            requiredCapabilities: [SYNTHETIC_TOKEN_CANARY],
          },
        },
      });
      const qaJob = makeJob({
        jobId: 'job-qa-poison',
        scopeId: 'scope',
        runId,
        stage: 'qa',
        target: makeQaTarget('scope', runId, 1),
        policy: poisonedPolicy,
        state: 'waiting_unavailable',
        nowIso,
      });
      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        effectiveVerificationPolicy: poisonedPolicy,
        qaState: 'in_qa',
        qaAttempt: 1,
        reviewedIntegrationSha: INTEGRATION_SHA,
        reviewedIntegrationTreeSha: INTEGRATION_TREE_SHA,
        coordination: {
          ...baseCoordination(current.coordination),
          verificationJobs: [qaJob],
        },
      }));

      const poisonedBoard = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
      expect(poisonedBoard.waitDiagnostic?.verificationWait?.capability).toBe(
        GENERIC_VERIFICATION_CAPABILITY,
      );
      assertNoCanaries(poisonedBoard);

      // When policy pin omits requiredCapabilities, fall back to approved stage capability (qaCapabilities).
      const noCapPolicy = makePolicy({
        checks: {
          [CHECK_ID]: {
            profileVersion: PROFILE_VERSION,
            profileDigest: PROFILE_DIGEST,
            inputsDigest: INPUTS_DIGEST,
          },
        },
      });
      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        effectiveVerificationPolicy: noCapPolicy,
        coordination: {
          ...baseCoordination(current.coordination),
          verificationJobs: [
            makeJob({
              jobId: 'job-qa-fallback',
              scopeId: 'scope',
              runId,
              stage: 'qa',
              target: makeQaTarget('scope', runId, 1),
              policy: noCapPolicy,
              state: 'waiting_unavailable',
              nowIso,
            }),
          ],
        },
      }));
      const fallbackBoard = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
      expect(fallbackBoard.waitDiagnostic?.verificationWait?.capability).toBe('linux-qa');
    });

    it('distinguishes timed_escalation, exhausted, unknown, suspect, assertion_failed, and plain NEEDS_WORK', async () => {
      const { h, runId, policy, nowIso, authorizedScopes } = await setup();
      seedTask(h.store, runId, 'task-qa', 'completed', nowIso, 1);
      h.store.insertReview({
        id: 'rev-states-ship',
        tenantId: tenant,
        crewRunId: runId,
        taskId: 'task-qa',
        attempt: 1,
        decision: 'SHIP',
        feedback: 'ok',
        createdAt: nowIso,
      });

      const target = makeQaTarget('scope', runId, 1);
      const scenarios: Array<{
        label: string;
        state: SharedVerificationJobRecord['state'];
        recovery: Partial<SharedVerificationJobRecord['recovery']>;
        expectedAttention: string;
        expectedEscalation: string;
        expectedNextAction: string;
        expectedReason: string;
      }> = [
        {
          label: 'wait_timeout',
          state: 'waiting_unavailable',
          recovery: {
            waitingSince: new Date(h.clock.now().getTime() - 3600_000).toISOString(),
            waitEscalatedAt: nowIso,
            replacementsUsed: 0,
            maxReplacements: 1,
            lastOutcome: 'unavailable',
            lastReason: 'runtime_unavailable',
          },
          expectedAttention: 'timed_escalation',
          expectedEscalation: 'timed_wait',
          expectedNextAction: 'inspect_timed_wait',
          expectedReason: 'runtime_unavailable',
        },
        {
          label: 'budget_exhausted',
          state: 'escalated',
          recovery: {
            waitingSince: new Date(h.clock.now().getTime() - 3600_000).toISOString(),
            exhaustedEscalatedAt: nowIso,
            replacementsUsed: 1,
            maxReplacements: 1,
            lastOutcome: 'unavailable',
            lastReason: 'execution_interrupted',
          },
          expectedAttention: 'exhausted',
          expectedEscalation: 'replacement_exhausted',
          expectedNextAction: 'inspect_exhausted_verification',
          expectedReason: 'execution_interrupted',
        },
        {
          label: 'non_retryable_unknown',
          state: 'escalated',
          recovery: {
            lastOutcome: 'unknown',
            lastReason: 'missing_evidence',
            replacementsUsed: 0,
            maxReplacements: 1,
          },
          expectedAttention: 'exhausted',
          expectedEscalation: 'manual_triage',
          expectedNextAction: 'inspect_exhausted_verification',
          expectedReason: 'missing_evidence',
        },
        {
          label: 'suspect',
          state: 'suspect',
          recovery: {
            waitingSince: nowIso,
            replacementsUsed: 0,
            maxReplacements: 1,
          },
          expectedAttention: 'suspect_ownership',
          expectedEscalation: 'none',
          expectedNextAction: 'inspect_suspect_ownership',
          expectedReason: 'suspect_lease',
        },
        {
          label: 'assertion_failed',
          state: 'assertion_failed',
          recovery: {
            lastOutcome: 'assertion_failure',
            lastReason: 'contract_or_output_mismatch',
            replacementsUsed: 0,
            maxReplacements: 1,
          },
          expectedAttention: 'assertion_failed',
          expectedEscalation: 'none',
          expectedNextAction: 'review_assertion_failure',
          expectedReason: 'contract_or_output_mismatch',
        },
      ];

      for (const s of scenarios) {
        attachSharedRunUpdate(h.store, runId, (current) => ({
          ...current,
          qaState: 'in_qa',
          qaAttempt: 1,
          reviewedIntegrationSha: INTEGRATION_SHA,
          reviewedIntegrationTreeSha: INTEGRATION_TREE_SHA,
          coordination: {
            ...baseCoordination(current.coordination),
            verificationJobs: [
              makeJob({
                jobId: `job-${s.label}`,
                scopeId: 'scope',
                runId,
                stage: 'qa',
                target,
                policy,
                state: s.state,
                nowIso,
                recovery: s.recovery,
              }),
            ],
          },
        }));

        const board = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
        expect(board.bucket, s.label).toBe('needs_attention');
        expect(board.waitReason, s.label).toBe('waiting_on_operator_triage');
        expect(board.counts.needsTriageTasks, s.label).toBe(1);
        expect(board.waitDiagnostic?.verificationWait, s.label).toMatchObject({
          stage: 'qa',
          attention: s.expectedAttention,
          escalation: s.expectedEscalation,
          nextAction: s.expectedNextAction,
          reason: s.expectedReason,
          needsTriage: true,
        });
        const snap = h.services.missionControl.getNow(tenant, {}, authorizedScopes);
        expect(snap.attentionCounts.needsTriage, s.label).toBe(1);
        assertNoCanaries(board);
      }

      // Plain NEEDS_WORK review without verification job must NOT emit verificationWait.
      seedTask(h.store, runId, 'task-needs-work', 'claimed', nowIso, 2);
      h.store.insertReview({
        id: 'rev-needs-work',
        tenantId: tenant,
        crewRunId: runId,
        taskId: 'task-needs-work',
        attempt: 1,
        decision: 'NEEDS_WORK',
        feedback: 'fix bug',
        createdAt: nowIso,
      });
      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        qaState: 'idle',
        coordination: {
          ...baseCoordination(current.coordination),
          verificationJobs: [],
        },
      }));
      const nwBoard = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
      const nwCard = nwBoard.tasks.find((t) => t.taskId === 'task-needs-work')!;
      expect(nwCard.waitDiagnostic?.verificationWait).toBeUndefined();
      expect(nwBoard.waitDiagnostic?.verificationWait).toBeUndefined();
      expect(nwBoard.bucket).toBe('active');
    });

    it('rejects stale, mismatched, superseded, passed, and expired verification jobs strictly', async () => {
      const { h, runId, policy, nowIso, authorizedScopes } = await setup();
      seedTask(h.store, runId, 'task-qa', 'completed', nowIso, 1);
      h.store.insertReview({
        id: 'rev-stale-ship',
        tenantId: tenant,
        crewRunId: runId,
        taskId: 'task-qa',
        attempt: 1,
        decision: 'SHIP',
        feedback: 'ok',
        createdAt: nowIso,
      });

      const validTarget = makeQaTarget('scope', runId, 1);
      const staleJobs: SharedVerificationJobRecord[] = [
        // Wrong scopeId
        makeJob({
          jobId: 'stale-scope',
          scopeId: 'other-scope',
          runId,
          stage: 'qa',
          target: validTarget,
          policy,
          state: 'suspect',
          nowIso,
        }),
        // Wrong runId
        makeJob({
          jobId: 'stale-run',
          scopeId: 'scope',
          runId: 'other-run',
          stage: 'qa',
          target: validTarget,
          policy,
          state: 'suspect',
          nowIso,
        }),
        // Wrong policyDigest
        makeJob({
          jobId: 'stale-policy',
          scopeId: 'scope',
          runId,
          stage: 'qa',
          target: validTarget,
          policy,
          policyDigest: sha('old-policy'),
          state: 'escalated',
          nowIso,
          recovery: { exhaustedEscalatedAt: nowIso },
        }),
        // Wrong profileDigest
        makeJob({
          jobId: 'stale-profile',
          scopeId: 'scope',
          runId,
          stage: 'qa',
          target: validTarget,
          policy,
          profileDigest: sha('old-profile'),
          state: 'waiting_unavailable',
          nowIso,
        }),
        // Wrong inputsDigest
        makeJob({
          jobId: 'stale-inputs',
          scopeId: 'scope',
          runId,
          stage: 'qa',
          target: validTarget,
          policy,
          inputsDigest: sha('old-inputs'),
          state: 'waiting_unavailable',
          nowIso,
        }),
        // Wrong requiredChecksDigest (no path rules)
        makeJob({
          jobId: 'stale-req-checks',
          scopeId: 'scope',
          runId,
          stage: 'qa',
          target: validTarget,
          policy,
          requiredChecksDigest: sha('old-req-checks'),
          state: 'waiting_unavailable',
          nowIso,
        }),
        // Wrong qaAttempt
        makeJob({
          jobId: 'stale-qa-attempt',
          scopeId: 'scope',
          runId,
          stage: 'qa',
          target: makeQaTarget('scope', runId, 0),
          policy,
          state: 'suspect',
          nowIso,
        }),
        // Wrong integratedCommitSha
        makeJob({
          jobId: 'stale-qa-sha',
          scopeId: 'scope',
          runId,
          stage: 'qa',
          target: { ...validTarget, integratedCommitSha: 'f'.repeat(40) },
          policy,
          state: 'waiting_unavailable',
          nowIso,
        }),
        // Superseded
        makeJob({
          jobId: 'stale-superseded',
          scopeId: 'scope',
          runId,
          stage: 'qa',
          target: validTarget,
          policy,
          state: 'superseded',
          nowIso,
          recovery: { exhaustedEscalatedAt: nowIso },
        }),
        // Passed
        makeJob({
          jobId: 'stale-passed',
          scopeId: 'scope',
          runId,
          stage: 'qa',
          target: validTarget,
          policy,
          state: 'passed',
          nowIso,
          recovery: { waitEscalatedAt: nowIso },
        }),
        // Stale latestGeneration pointer (generation 2 exists while latestGeneration is 1)
        makeJob({
          jobId: 'stale-gen-ptr',
          scopeId: 'scope',
          runId,
          stage: 'qa',
          target: validTarget,
          policy,
          state: 'waiting_unavailable',
          nowIso,
          latestGeneration: 1,
          generations: [
            {
              generation: 2,
              leaseId: 'lease-2',
              credentialId: 'cred-1',
              userId: 'u-1',
              poolId: 'pool-a',
              hostId: 'host-a',
              agentId: 'agent-a',
              sessionId: 'sess-1',
              sessionGeneration: 1,
              processInstanceId: 'proc-1',
              tokenHash: sha('tok'),
              claimNonceHash: sha('nonce'),
              leaseRevision: 1,
              renewSequence: 0,
              leaseExpiresAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              renewBy: nowIso,
              noProgressDeadlineAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              continuousDeadlineAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              probeDigest: sha('probe'),
              environmentId: 'env-1',
              attemptFingerprint: sha('fp'),
              state: 'active',
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          ],
        }),
        // Leased job whose latest generation is expired
        makeJob({
          jobId: 'stale-leased-expired',
          scopeId: 'scope',
          runId,
          stage: 'qa',
          target: validTarget,
          policy,
          state: 'leased',
          nowIso,
          latestGeneration: 1,
          generations: [
            {
              generation: 1,
              leaseId: 'lease-1',
              credentialId: 'cred-1',
              userId: 'u-1',
              poolId: 'pool-a',
              hostId: 'host-a',
              agentId: 'agent-a',
              sessionId: 'sess-1',
              sessionGeneration: 1,
              processInstanceId: 'proc-1',
              tokenHash: sha('tok'),
              claimNonceHash: sha('nonce'),
              leaseRevision: 1,
              renewSequence: 0,
              leaseExpiresAt: new Date(h.clock.now().getTime() - 1000).toISOString(),
              renewBy: new Date(h.clock.now().getTime() - 2000).toISOString(),
              noProgressDeadlineAt: new Date(h.clock.now().getTime() - 1000).toISOString(),
              continuousDeadlineAt: new Date(h.clock.now().getTime() - 1000).toISOString(),
              probeDigest: sha('probe'),
              environmentId: 'env-1',
              attemptFingerprint: sha('fp'),
              state: 'active',
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          ],
        }),
      ];

      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        qaState: 'in_qa',
        qaAttempt: 1,
        reviewedIntegrationSha: INTEGRATION_SHA,
        reviewedIntegrationTreeSha: INTEGRATION_TREE_SHA,
        coordination: {
          ...baseCoordination(current.coordination),
          verificationJobs: staleJobs,
        },
      }));

      const board = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
      expect(board.bucket).toBe('active');
      expect(board.waitDiagnostic?.verificationWait).toBeUndefined();
      expect(board.tasks[0]?.waitDiagnostic?.verificationWait).toBeUndefined();
      expect(board.counts.needsTriageTasks).toBe(0);

      // Stale work candidate: checks_passed, completedAt set, or mismatched producer/commit/tree/base/sourceDigest.
      seedTask(h.store, runId, 'task-work-stale', 'blocked', nowIso, 1);
      const staleWorkTarget = makeCandidateTarget('scope', runId, 'task-work-stale', 1);
      const staleWorkJob = makeJob({
        jobId: 'stale-work-job',
        scopeId: 'scope',
        runId,
        stage: 'work',
        target: staleWorkTarget,
        policy,
        state: 'waiting_unavailable',
        nowIso,
      });
      for (const badWc of [
        makeWaitingCandidate({
          taskId: 'task-work-stale',
          workAttempt: 1,
          policy,
          jobIds: [staleWorkJob.jobId],
          nowIso,
          resumeState: 'checks_passed',
        }),
        makeWaitingCandidate({
          taskId: 'task-work-stale',
          workAttempt: 1,
          policy,
          jobIds: [staleWorkJob.jobId],
          nowIso,
          completedAt: nowIso,
        }),
        {
          ...makeWaitingCandidate({
            taskId: 'task-work-stale',
            workAttempt: 1,
            policy,
            jobIds: [staleWorkJob.jobId],
            nowIso,
          }),
          originalProducerMemberId: 'different-member',
        },
        {
          ...makeWaitingCandidate({
            taskId: 'task-work-stale',
            workAttempt: 1,
            policy,
            jobIds: [staleWorkJob.jobId],
            nowIso,
          }),
          sourceDigest: sha('different-source'),
        },
        {
          ...makeWaitingCandidate({
            taskId: 'task-work-stale',
            workAttempt: 1,
            policy,
            jobIds: [staleWorkJob.jobId],
            nowIso,
          }),
          baseSha: '0'.repeat(40),
        },
        {
          ...makeWaitingCandidate({
            taskId: 'task-work-stale',
            workAttempt: 1,
            policy,
            jobIds: [staleWorkJob.jobId],
            nowIso,
          }),
          commitSha: '0'.repeat(40),
        },
        {
          ...makeWaitingCandidate({
            taskId: 'task-work-stale',
            workAttempt: 1,
            policy,
            jobIds: [staleWorkJob.jobId],
            nowIso,
          }),
          treeSha: '0'.repeat(40),
        },
      ]) {
        attachSharedRunUpdate(h.store, runId, (current) => ({
          ...current,
          qaState: 'idle',
          coordination: {
            ...baseCoordination(current.coordination),
            verificationJobs: [staleWorkJob],
            waitingCandidates: [badWc],
          },
        }));
        const workBoard = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
        expect(
          workBoard.tasks.find((t) => t.taskId === 'task-work-stale')?.waitDiagnostic
            ?.verificationWait,
        ).toBeUndefined();
        expect(workBoard.waitDiagnostic?.verificationWait).toBeUndefined();
      }

      // Stale review jobs: wrong sourceDigest, wrong workAttempt, wrong producer, or wrong requiredChecksDigest.
      seedTask(h.store, runId, 'task-review-stale', 'completed', nowIso, 1);
      const revTarget = makeCandidateTarget('scope', runId, 'task-review-stale', 1);
      const staleReviewJobs: SharedVerificationJobRecord[] = [
        makeJob({
          jobId: 'stale-rev-source',
          scopeId: 'scope',
          runId,
          stage: 'review',
          target: { ...revTarget, sourceDigest: sha('wrong-source') },
          policy,
          state: 'waiting_unavailable',
          nowIso,
        }),
        makeJob({
          jobId: 'stale-rev-attempt',
          scopeId: 'scope',
          runId,
          stage: 'review',
          target: { ...revTarget, workAttempt: 0 },
          policy,
          state: 'waiting_unavailable',
          nowIso,
        }),
        makeJob({
          jobId: 'stale-rev-producer',
          scopeId: 'scope',
          runId,
          stage: 'review',
          target: { ...revTarget, originalProducerUserId: 'wrong-user' },
          policy,
          state: 'waiting_unavailable',
          nowIso,
        }),
        makeJob({
          jobId: 'stale-rev-checks',
          scopeId: 'scope',
          runId,
          stage: 'review',
          target: revTarget,
          policy,
          requiredChecksDigest: sha('wrong-req-checks'),
          state: 'waiting_unavailable',
          nowIso,
        }),
      ];
      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        qaState: 'idle',
        coordination: {
          ...baseCoordination(current.coordination),
          waitingCandidates: [],
          verificationJobs: staleReviewJobs,
          outcomes: [
            {
              taskId: 'task-review-stale',
              attempt: 1,
              assignmentId: 'assign-rev-stale',
              outcome: 'completed',
              sourceDigest: SOURCE_DIGEST,
              evidenceDigest: EVIDENCE_DIGEST,
              checks: [],
              checksDigest: sha('checks'),
              artifacts: [],
              completedAt: nowIso,
            },
          ],
          assignments: [
            {
              assignmentId: 'assign-rev-stale',
              kind: 'work',
              runId,
              scopeId: 'scope',
              taskId: 'task-review-stale',
              attempt: 1,
              credentialId: 'cred-1',
              userId: 'user-worker-1',
              poolId: 'pool-a',
              hostId: 'host-a',
              agentId: 'agent-a',
              sessionId: 'sess-1',
              generation: 1,
              memberId: 'member-worker-1',
              workspaceId: 'ws-1',
              tokenHash: sha('tok'),
              processInstanceId: 'proc-1',
              leaseRevision: 1,
              renewSequence: 0,
              progressSequence: 0,
              progressDigest: null,
              leaseExpiresAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              renewBy: nowIso,
              noProgressDeadlineAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              continuousDeadlineAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              state: 'completed',
              requiredChecks: [],
              sourceDigest: SOURCE_DIGEST,
              createdAt: nowIso,
              updatedAt: nowIso,
              invitationMessageId: 'inv-1',
            },
          ],
        },
      }));
      const revStaleBoard = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
      expect(
        revStaleBoard.tasks.find((t) => t.taskId === 'task-review-stale')?.waitDiagnostic
          ?.verificationWait,
      ).toBeUndefined();
      expect(revStaleBoard.waitDiagnostic?.verificationWait).toBeUndefined();
    });

    it('clears verificationWait and escalation on recovery/pass without clearing unrelated needsAuthor triage', async () => {
      const { h, runId, policy, nowIso, authorizedScopes } = await setup();
      seedTask(h.store, runId, 'task-qa', 'completed', nowIso, 1);
      h.store.insertReview({
        id: 'rev-clear-ship',
        tenantId: tenant,
        crewRunId: runId,
        taskId: 'task-qa',
        attempt: 1,
        decision: 'SHIP',
        feedback: 'ok',
        createdAt: nowIso,
      });

      const escalatedJob = makeJob({
        jobId: 'job-qa-escalated',
        scopeId: 'scope',
        runId,
        stage: 'qa',
        target: makeQaTarget('scope', runId, 1),
        policy,
        state: 'waiting_unavailable',
        nowIso,
        recovery: {
          waitingSince: new Date(h.clock.now().getTime() - 3600_000).toISOString(),
          waitEscalatedAt: nowIso,
          replacementsUsed: 0,
          maxReplacements: 1,
          lastOutcome: 'unavailable',
          lastReason: 'runtime_unavailable',
        },
      });
      // Seed unrelated needsAuthor hold alongside escalated verification wait.
      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        qaState: 'in_qa',
        qaAttempt: 1,
        reviewedIntegrationSha: INTEGRATION_SHA,
        reviewedIntegrationTreeSha: INTEGRATION_TREE_SHA,
        ownerNeeded: true,
        waitReason: 'waiting_on_github_author',
        coordination: {
          ...baseCoordination(current.coordination),
          verificationJobs: [escalatedJob],
        },
      }));

      const beforeSnap = h.services.missionControl.getNow(tenant, {}, authorizedScopes);
      expect(beforeSnap.attentionCounts.needsAuthor).toBe(1);
      expect(beforeSnap.attentionCounts.needsTriage).toBe(1);
      expect(beforeSnap.buckets.needsAttention[0]?.waitDiagnostic?.verificationWait).toMatchObject({
        attention: 'timed_escalation',
        needsTriage: true,
      });

      // Readiness returns -> job requeued to pending and escalation markers cleared.
      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        coordination: {
          ...baseCoordination(current.coordination),
          verificationJobs: [
            makeJob({
              jobId: 'job-qa-escalated',
              scopeId: 'scope',
              runId,
              stage: 'qa',
              target: makeQaTarget('scope', runId, 1),
              policy,
              state: 'pending',
              nowIso,
              recovery: {
                replacementsUsed: 1,
                maxReplacements: 1,
                lastOutcome: 'unavailable',
                lastReason: 'runtime_unavailable',
              },
            }),
          ],
        },
      }));

      const recoveredSnap = h.services.missionControl.getNow(tenant, {}, authorizedScopes);
      expect(recoveredSnap.attentionCounts.needsAuthor).toBe(1);
      expect(recoveredSnap.attentionCounts.needsTriage).toBe(0);
      expect(recoveredSnap.buckets.active[0]?.waitDiagnostic?.verificationWait).toMatchObject({
        attention: 'waiting',
        needsTriage: false,
      });

      // Job passes -> verificationWait clears completely, unrelated needsAuthor stays intact.
      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        coordination: {
          ...baseCoordination(current.coordination),
          verificationJobs: [
            makeJob({
              jobId: 'job-qa-escalated',
              scopeId: 'scope',
              runId,
              stage: 'qa',
              target: makeQaTarget('scope', runId, 1),
              policy,
              state: 'passed',
              nowIso,
            }),
          ],
        },
      }));

      const passedSnap = h.services.missionControl.getNow(tenant, {}, authorizedScopes);
      expect(passedSnap.attentionCounts.needsAuthor).toBe(1);
      expect(passedSnap.attentionCounts.needsTriage).toBe(0);
      expect(passedSnap.buckets.active[0]?.waitDiagnostic?.verificationWait).toBeUndefined();
    });

    it('enforces scoping, portal observer filtering, HTTP schema serialization, and SQLite reopen persistence', async () => {
      const { h, runId, policy, nowIso, authorizedScopes } = await setup();
      seedTask(h.store, runId, 'task-qa', 'completed', nowIso, 1);
      h.store.insertReview({
        id: 'rev-scope-ship',
        tenantId: tenant,
        crewRunId: runId,
        taskId: 'task-qa',
        attempt: 1,
        decision: 'SHIP',
        feedback: 'ok',
        createdAt: nowIso,
      });
      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        qaState: 'in_qa',
        qaAttempt: 1,
        reviewedIntegrationSha: INTEGRATION_SHA,
        reviewedIntegrationTreeSha: INTEGRATION_TREE_SHA,
        coordination: {
          ...baseCoordination(current.coordination),
          verificationJobs: [
            makeJob({
              jobId: 'job-qa-visible',
              scopeId: 'scope',
              runId,
              stage: 'qa',
              target: makeQaTarget('scope', runId, 1),
              policy,
              state: 'waiting_unavailable',
              nowIso,
              recovery: {
                waitingSince: new Date(h.clock.now().getTime() - 90_000).toISOString(),
                replacementsUsed: 0,
                maxReplacements: 2,
                lastOutcome: 'unavailable',
                lastReason: 'runtime_unavailable',
              },
            }),
          ],
        },
      }));

      // Private out-of-scope run with escalated wait must never leak.
      const scope = h.store.getSharedScope(tenant, 'scope')!;
      h.store.putSharedScope({ ...scope, scopeId: 'private-scope' });
      const privateRunId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
      h.store.insertCrewRun({
        ...h.store.getCrewRun(tenant, runId)!,
        id: privateRunId,
        brief: 'PRIVATE_WAIT_CANARY',
      });
      h.store.putSharedRun({
        ...h.store.getSharedRun(tenant, runId)!,
        runId: privateRunId,
        scopeId: 'private-scope',
        coordination: {
          ...baseCoordination(),
          verificationJobs: [
            makeJob({
              jobId: 'job-private-escalated',
              scopeId: 'private-scope',
              runId: privateRunId,
              stage: 'qa',
              target: makeQaTarget('private-scope', privateRunId, 1),
              policy,
              state: 'escalated',
              nowIso,
              recovery: { exhaustedEscalatedAt: nowIso },
            }),
          ],
        },
      });
      seedTask(h.store, privateRunId, 'task-qa-private', 'completed', nowIso, 1);
      h.store.insertReview({
        id: 'rev-private-ship',
        tenantId: tenant,
        crewRunId: privateRunId,
        taskId: 'task-qa-private',
        attempt: 1,
        decision: 'SHIP',
        feedback: 'ok',
        createdAt: nowIso,
      });

      const portalAuth = new PortalAuthService({
        store: h.store,
        shared: h.services.config.shared!,
        coordinatorUrl: 'https://coord.example',
        clock: h.clock,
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
      registerMissionControlRoutes(app, h.services, '/v1');
      registerMissionControlWebRoutes(app, h.services, guard);
      cleanups.push(() => app.close());

      // Authorized contributor sees sanitized wait for own scope only.
      const scopedNow = await app.inject({
        url: '/v1/crew/now',
        headers: { authorization: `Bearer ${tokens.contributor}` },
      });
      expect(scopedNow.statusCode).toBe(200);
      const snap = scopedNow.json() as MissionControlResponse;
      expect(Value.Check(MissionControlSnapshotSchema, snap)).toBe(true);
      expect(snap.attentionCounts.needsTriage).toBe(0);
      expect(snap.buckets.active[0]?.waitDiagnostic?.verificationWait).toMatchObject({
        stage: 'qa',
        capability: 'ios-arm64',
        attention: 'waiting',
        needsTriage: false,
      });
      expect(scopedNow.body).not.toContain('PRIVATE_WAIT_CANARY');
      expect(scopedNow.body).not.toContain(privateRunId);
      assertNoCanaries(snap);

      const scopedBoard = await app.inject({
        url: `/v1/crew/runs/${runId}/board`,
        headers: { authorization: `Bearer ${tokens.contributor}` },
      });
      expect(scopedBoard.statusCode).toBe(200);
      const boardJson = scopedBoard.json() as CrewBoardResponse;
      expect(Value.Check(RunBoardProjectionSchema, boardJson)).toBe(true);
      expect(boardJson.waitDiagnostic?.verificationWait?.capability).toBe('ios-arm64');
      assertNoCanaries(boardJson);

      expect(
        (
          await app.inject({
            url: `/v1/crew/runs/${privateRunId}/board`,
            headers: { authorization: `Bearer ${tokens.contributor}` },
          })
        ).statusCode,
      ).toBe(404);

      // Anonymous portal viewer sees no run or wait leakage.
      const anonData = await app.inject('/mission-control/data');
      expect(anonData.statusCode).toBe(200);
      expect(anonData.body).not.toContain('verificationWait');
      expect(anonData.body).not.toContain(runId);
      expect(anonData.body).not.toContain(privateRunId);

      // Observer portal session sees sanitized wait for authorized scope ONLY.
      const authSpy = vi.spyOn(portalAuth, 'authenticateSession');
      const cookie = `${PORTAL_SESSION_COOKIE}=synthetic-token`;
      authSpy.mockResolvedValue({
        session: {
          sessionId: 'sess-observer',
          githubUserId: '2',
          githubLogin: 'observer',
          role: 'operator',
          authorizedScopeIds: ['scope'],
          createdAt: nowIso,
          expiresAt: new Date(h.clock.now().getTime() + 3600_000).toISOString(),
          verifiedAt: nowIso,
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
      expect(observerData.body).toContain('ios-arm64');
      expect(observerData.body).not.toContain('PRIVATE_WAIT_CANARY');
      expect(observerData.body).not.toContain(privateRunId);
      assertNoCanaries(observerData.json());

      const observerBoard = await app.inject({
        url: `/mission-control/runs/${runId}/board`,
        headers: { cookie },
      });
      expect(observerBoard.statusCode).toBe(200);
      expect(
        (observerBoard.json() as CrewBoardResponse).waitDiagnostic?.verificationWait,
      ).toMatchObject({
        stage: 'qa',
        capability: 'ios-arm64',
        attention: 'waiting',
        needsTriage: false,
      });
      expect(
        (
          await app.inject({
            url: `/mission-control/runs/${privateRunId}/board`,
            headers: { cookie },
          })
        ).statusCode,
      ).toBe(404);

      // SQLite close/reopen persistence check.
      if (kind === 'sqlite') {
        const reopened = new SqliteStore(h.dbPath);
        cleanups.push(async () => {
          reopened.close();
        });
        const mc = new MissionControlService(
          reopened,
          h.clock,
          h.services.config,
          new PresenceService(reopened, h.clock, h.services.config.livenessWindowMs),
          h.services.shared,
        );
        const reopenedBoard = mc.getBoard(tenant, runId, authorizedScopes);
        expect(reopenedBoard.waitDiagnostic?.verificationWait).toEqual(
          boardJson.waitDiagnostic?.verificationWait,
        );
        expect(mc.getNow(tenant, {}, authorizedScopes).attentionCounts.needsTriage).toBe(0);
        assertNoCanaries(reopenedBoard);
      }
    });

    it('accepts canonical sorted multi-check pinned requiredChecksDigest from unsorted inputs without active invitations and hides unsorted digests (P2-1/P2-3)', async () => {
      const { h, runId, nowIso, authorizedScopes } = await setup();
      const firstCheck = 'z-final-check';
      const secondCheck = 'a-first-check';
      const multiPolicy = makePolicy({
        checks: {
          [firstCheck]: {
            profileVersion: PROFILE_VERSION,
            profileDigest: PROFILE_DIGEST,
            inputsDigest: INPUTS_DIGEST,
            requiredCapabilities: ['linux-multi'],
          },
          [secondCheck]: {
            profileVersion: PROFILE_VERSION,
            profileDigest: PROFILE_DIGEST,
            inputsDigest: INPUTS_DIGEST,
            requiredCapabilities: ['linux-multi'],
          },
        },
        stageChecks: {
          work: [firstCheck, secondCheck],
          review: [firstCheck, secondCheck],
          qa: [firstCheck, secondCheck],
        },
      });
      const expectedQaDigest = requiredChecksDigestFor(multiPolicy, 'qa', [
        firstCheck,
        secondCheck,
      ]);
      const expectedReviewDigest = requiredChecksDigestFor(multiPolicy, 'review', [
        firstCheck,
        secondCheck,
      ]);
      const unsortedDigestFor = (stage: VerificationStage) =>
        sha(
          canonicalCrewPayload(
            [firstCheck, secondCheck].map((checkId) => ({
              checkId,
              stage,
              profileVersion: multiPolicy.checks[checkId]!.profileVersion,
              profileDigest: multiPolicy.checks[checkId]!.profileDigest,
            })),
          ),
        );
      const unsortedQaDigest = unsortedDigestFor('qa');
      const unsortedReviewDigest = unsortedDigestFor('review');
      expect(expectedQaDigest).not.toBe(unsortedQaDigest);
      expect(expectedReviewDigest).not.toBe(unsortedReviewDigest);

      // Review stage with non-alphabetical multi-check list and NO active/claimed invitations
      seedTask(h.store, runId, 'task-multi-rev', 'completed', nowIso, 1);
      const revTarget = makeCandidateTarget('scope', runId, 'task-multi-rev', 1);
      const revJob = makeJob({
        jobId: 'job-multi-rev-esc',
        scopeId: 'scope',
        runId,
        stage: 'review',
        target: revTarget,
        policy: multiPolicy,
        checkId: firstCheck,
        requiredChecksDigest: expectedReviewDigest,
        state: 'escalated',
        nowIso,
        recovery: {
          waitingSince: new Date(h.clock.now().getTime() - 3600_000).toISOString(),
          exhaustedEscalatedAt: nowIso,
          replacementsUsed: 1,
          maxReplacements: 1,
          lastOutcome: 'unavailable',
          lastReason: 'runtime_unavailable',
        },
      });

      // QA stage with non-alphabetical multi-check list and NO active/claimed invitations
      seedTask(h.store, runId, 'task-multi-qa', 'completed', nowIso, 1);
      h.store.insertReview({
        id: 'rev-multi-qa-ship',
        tenantId: tenant,
        crewRunId: runId,
        taskId: 'task-multi-qa',
        attempt: 1,
        decision: 'SHIP',
        feedback: 'ship',
        createdAt: nowIso,
      });
      const qaJob = makeJob({
        jobId: 'job-multi-qa-wait',
        scopeId: 'scope',
        runId,
        stage: 'qa',
        target: makeQaTarget('scope', runId, 1),
        policy: multiPolicy,
        checkId: firstCheck,
        requiredChecksDigest: expectedQaDigest,
        state: 'waiting_unavailable',
        nowIso,
        recovery: {
          waitingSince: new Date(h.clock.now().getTime() - 60_000).toISOString(),
          replacementsUsed: 0,
          maxReplacements: 1,
          lastOutcome: 'unavailable',
          lastReason: 'profile_unavailable',
        },
      });

      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        effectiveVerificationPolicy: multiPolicy,
        qaState: 'in_qa',
        qaAttempt: 1,
        reviewedIntegrationSha: INTEGRATION_SHA,
        reviewedIntegrationTreeSha: INTEGRATION_TREE_SHA,
        qaChecks: [firstCheck],
        taskLabels: {
          ...current.taskLabels,
          'task-multi-rev': {
            key: 'task-multi-rev',
            title: 'Multi check review task',
            capabilities: [],
            reviewCapabilities: [],
            reviewChecks: [firstCheck],
            integration: false,
          },
          'task-multi-qa': {
            key: 'task-multi-qa',
            title: 'Multi check QA task',
            capabilities: [],
            reviewCapabilities: [],
            integration: false,
          },
        },
        coordination: {
          ...baseCoordination(current.coordination),
          invitations: [],
          verificationJobs: [revJob, qaJob],
          outcomes: [
            {
              taskId: 'task-multi-rev',
              attempt: 1,
              assignmentId: 'assign-multi-rev',
              outcome: 'completed',
              sourceDigest: SOURCE_DIGEST,
              evidenceDigest: EVIDENCE_DIGEST,
              checks: [],
              checksDigest: sha('checks'),
              artifacts: [],
              completedAt: nowIso,
            },
          ],
          assignments: [
            {
              assignmentId: 'assign-multi-rev',
              kind: 'work',
              runId,
              scopeId: 'scope',
              taskId: 'task-multi-rev',
              attempt: 1,
              credentialId: 'cred-1',
              userId: 'user-worker-1',
              poolId: 'pool-a',
              hostId: 'host-a',
              agentId: 'agent-a',
              sessionId: 'sess-1',
              generation: 1,
              memberId: 'member-worker-1',
              workspaceId: 'ws-1',
              tokenHash: sha('tok'),
              processInstanceId: 'proc-1',
              leaseRevision: 1,
              renewSequence: 0,
              progressSequence: 0,
              progressDigest: null,
              leaseExpiresAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              renewBy: nowIso,
              noProgressDeadlineAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              continuousDeadlineAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              state: 'completed',
              requiredChecks: [],
              sourceDigest: SOURCE_DIGEST,
              createdAt: nowIso,
              updatedAt: nowIso,
              invitationMessageId: 'inv-1',
            },
          ],
        },
      }));

      const board = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
      expect(board.bucket).toBe('needs_attention');
      expect(board.waitDiagnostic?.verificationWait).toMatchObject({
        stage: 'review',
        capability: 'linux-multi',
        attention: 'exhausted',
        needsTriage: true,
        escalation: 'replacement_exhausted',
      });
      const revCard = board.tasks.find((t) => t.taskId === 'task-multi-rev')!;
      expect(revCard.waitDiagnostic?.verificationWait).toMatchObject({
        stage: 'review',
        attention: 'exhausted',
        needsTriage: true,
      });
      const qaCard = board.tasks.find((t) => t.taskId === 'task-multi-qa')!;
      expect(qaCard.waitDiagnostic?.verificationWait).toMatchObject({
        stage: 'qa',
        capability: 'linux-multi',
        attention: 'waiting',
        needsTriage: false,
      });

      // Negative control: insertion-ordered (unsorted) digest does NOT match coordinator canonical digest and must stay hidden.
      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        coordination: {
          ...baseCoordination(current.coordination),
          verificationJobs: [
            { ...revJob, requiredChecksDigest: unsortedReviewDigest },
            { ...qaJob, requiredChecksDigest: unsortedQaDigest },
          ],
        },
      }));
      const unsortedBoard = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
      expect(unsortedBoard.waitDiagnostic?.verificationWait).toBeUndefined();
      expect(
        unsortedBoard.tasks.find((t) => t.taskId === 'task-multi-rev')?.waitDiagnostic
          ?.verificationWait,
      ).toBeUndefined();
      expect(
        unsortedBoard.tasks.find((t) => t.taskId === 'task-multi-qa')?.waitDiagnostic
          ?.verificationWait,
      ).toBeUndefined();
    });

    it('preserves capabilityStarvation and missingCapabilities when needsTriage verification waits coexist with starvation (P2-2)', async () => {
      const { h, runId, policy, nowIso, authorizedScopes } = await setup();

      // Work card with exhausted verification wait + unsatisfied work capability (ios-fallback)
      seedTask(h.store, runId, 'task-work', 'blocked', nowIso, 1);
      const workJob = makeJob({
        jobId: 'job-work-starved-esc',
        scopeId: 'scope',
        runId,
        stage: 'work',
        target: makeCandidateTarget('scope', runId, 'task-work', 1),
        policy,
        state: 'escalated',
        nowIso,
        recovery: {
          waitingSince: new Date(h.clock.now().getTime() - 3600_000).toISOString(),
          exhaustedEscalatedAt: nowIso,
          replacementsUsed: 1,
          maxReplacements: 1,
          lastOutcome: 'unavailable',
          lastReason: 'runtime_unavailable',
        },
      });

      // Review card with exhausted verification wait + unsatisfied review capability (macos-review)
      seedTask(h.store, runId, 'task-review', 'completed', nowIso, 1);
      const reviewJob = makeJob({
        jobId: 'job-review-starved-esc',
        scopeId: 'scope',
        runId,
        stage: 'review',
        target: makeCandidateTarget('scope', runId, 'task-review', 1),
        policy,
        state: 'escalated',
        nowIso,
        recovery: {
          waitingSince: new Date(h.clock.now().getTime() - 1800_000).toISOString(),
          exhaustedEscalatedAt: nowIso,
          replacementsUsed: 1,
          maxReplacements: 1,
          lastOutcome: 'unavailable',
          lastReason: 'dependency_unavailable',
        },
      });

      // QA card with exhausted verification wait + unsatisfied QA capability (linux-qa)
      seedTask(h.store, runId, 'task-qa', 'completed', nowIso, 1);
      h.store.insertReview({
        id: 'rev-starved-qa-ship',
        tenantId: tenant,
        crewRunId: runId,
        taskId: 'task-qa',
        attempt: 1,
        decision: 'SHIP',
        feedback: 'ship',
        createdAt: nowIso,
      });
      const qaJob = makeJob({
        jobId: 'job-qa-starved-esc',
        scopeId: 'scope',
        runId,
        stage: 'qa',
        target: makeQaTarget('scope', runId, 1),
        policy,
        state: 'escalated',
        nowIso,
        recovery: {
          waitingSince: new Date(h.clock.now().getTime() - 900_000).toISOString(),
          exhaustedEscalatedAt: nowIso,
          replacementsUsed: 1,
          maxReplacements: 1,
          lastOutcome: 'unavailable',
          lastReason: 'profile_unavailable',
        },
      });

      attachSharedRunUpdate(h.store, runId, (current) => ({
        ...current,
        qaState: 'in_qa',
        qaAttempt: 1,
        reviewedIntegrationSha: INTEGRATION_SHA,
        reviewedIntegrationTreeSha: INTEGRATION_TREE_SHA,
        coordination: {
          ...baseCoordination(current.coordination),
          verificationJobs: [workJob, reviewJob, qaJob],
          waitingCandidates: [
            makeWaitingCandidate({
              taskId: 'task-work',
              workAttempt: 1,
              policy,
              jobIds: [workJob.jobId],
              nowIso,
            }),
          ],
          outcomes: [
            {
              taskId: 'task-review',
              attempt: 1,
              assignmentId: 'assign-work-review-starved',
              outcome: 'completed',
              sourceDigest: SOURCE_DIGEST,
              evidenceDigest: EVIDENCE_DIGEST,
              checks: [],
              checksDigest: sha('checks'),
              artifacts: [],
              completedAt: nowIso,
            },
          ],
          assignments: [
            {
              assignmentId: 'assign-work-review-starved',
              kind: 'work',
              runId,
              scopeId: 'scope',
              taskId: 'task-review',
              attempt: 1,
              credentialId: 'cred-1',
              userId: 'user-worker-1',
              poolId: 'pool-a',
              hostId: 'host-a',
              agentId: 'agent-a',
              sessionId: 'sess-1',
              generation: 1,
              memberId: 'member-worker-1',
              workspaceId: 'ws-1',
              tokenHash: sha('tok'),
              processInstanceId: 'proc-1',
              leaseRevision: 1,
              renewSequence: 0,
              progressSequence: 0,
              progressDigest: null,
              leaseExpiresAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              renewBy: nowIso,
              noProgressDeadlineAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              continuousDeadlineAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
              state: 'completed',
              requiredChecks: [],
              sourceDigest: SOURCE_DIGEST,
              createdAt: nowIso,
              updatedAt: nowIso,
              invitationMessageId: 'inv-1',
            },
          ],
        },
      }));

      const board = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
      expect(board.bucket).toBe('needs_attention');
      expect(board.waitReason).toBe('waiting_on_operator_triage');
      expect(board.waitDiagnostic?.verificationWait).toMatchObject({
        stage: 'work',
        attention: 'exhausted',
        needsTriage: true,
      });
      expect(board.waitDiagnostic?.missingCapabilities).toEqual(
        expect.arrayContaining(['ios-fallback', 'macos-review', 'linux-qa']),
      );
      expect(board.waitDiagnostic?.capabilityStarvation?.missing).toEqual(
        expect.arrayContaining(['ios-fallback', 'macos-review', 'linux-qa']),
      );

      const workCard = board.tasks.find((t) => t.taskId === 'task-work')!;
      expect(workCard.waitDiagnostic?.verificationWait?.needsTriage).toBe(true);
      expect(workCard.waitDiagnostic?.missingCapabilities).toEqual(['ios-fallback']);
      expect(workCard.waitDiagnostic?.capabilityStarvation?.missing).toEqual(['ios-fallback']);

      const reviewCard = board.tasks.find((t) => t.taskId === 'task-review')!;
      expect(reviewCard.waitDiagnostic?.verificationWait?.needsTriage).toBe(true);
      expect(reviewCard.waitDiagnostic?.missingCapabilities).toEqual(['macos-review']);
      expect(reviewCard.waitDiagnostic?.capabilityStarvation?.missing).toEqual(['macos-review']);

      const qaCard = board.tasks.find((t) => t.taskId === 'task-qa')!;
      expect(qaCard.waitDiagnostic?.verificationWait?.needsTriage).toBe(true);
      expect(qaCard.waitDiagnostic?.missingCapabilities).toEqual(['linux-qa']);
      expect(qaCard.waitDiagnostic?.capabilityStarvation?.missing).toEqual(['linux-qa']);
    });

    it('keeps legacy runs without verification policy or jobs completely clean', async () => {
      const { h, runId, nowIso, authorizedScopes } = await setup();
      seedTask(h.store, runId, 'task-legacy', 'ready', nowIso, 0);
      attachSharedRunUpdate(h.store, runId, (current) => {
        const next = { ...current };
        delete next.effectiveVerificationPolicy;
        if (next.coordination) {
          delete next.coordination.verificationJobs;
          delete next.coordination.waitingCandidates;
        }
        return next;
      });
      const board = h.services.missionControl.getBoard(tenant, runId, authorizedScopes);
      expect(Value.Check(RunBoardProjectionSchema, board)).toBe(true);
      expect(JSON.stringify(board)).not.toContain('verificationWait');
    });
  },
);
