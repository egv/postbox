import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { GitHubClient, GitHubFailure } from '../../src/adapters/github';
import type {
  EffectiveVerificationPolicy,
  PlacementRunMetadata,
  VerificationStage,
} from '../../src/domain/placement-rules';
import { mergeRequiredChecks } from '../../src/domain/placement-rules';
import type {
  SharedAssignmentRecord,
  SharedSessionRecord,
  SharedVerificationJobRecord,
  VerificationCandidateIdentity,
  VerificationQaIdentity,
  VerificationRequiredCheck,
} from '../../src/domain/shared';
import { GENERIC_VERIFICATION_CAPABILITY } from '../../src/domain/verification-wait';
import { VERIFICATION_WAIT_ESCALATION_MS } from '../../src/domain/verification-recovery';
import { parseVerificationAlertMarker } from '../../src/services/shared-github';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { canonicalCrewPayload } from '../../src/store/store';
import { envelope, tenant, tokens } from '../helpers/shared-026';
import { githubHarness } from '../helpers/shared-026.github';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const PROFILE_VERSION = 'v1';
const PROFILE_DIGEST = sha('d2b-profile-digest');
const INPUTS_DIGEST = sha('d2b-inputs-digest');
const POLICY_DIGEST = sha('d2b-policy-digest');
const BASE_SHA = 'a'.repeat(40);
const COMMIT_SHA = 'b'.repeat(40);
const TREE_SHA = 'c'.repeat(40);
const INTEGRATION_SHA = 'd'.repeat(40);
const INTEGRATION_TREE_SHA = 'e'.repeat(40);
const SOURCE_DIGEST = sha('d2b-source-digest');
const RAW_CHECK_ID = 'SECRET_CHECK_ID:/tmp/private/provider-codex';
const TOKEN_CANARY = ['ghp', 'secretCanaryToken1234567890'].join('_');

function makePolicy(requiredCapabilities: string[] = ['ios-arm64']): EffectiveVerificationPolicy {
  return {
    policyVersion: '1',
    policyDigest: POLICY_DIGEST,
    rules: [],
    checks: {
      [RAW_CHECK_ID]: {
        profileVersion: PROFILE_VERSION,
        profileDigest: PROFILE_DIGEST,
        inputsDigest: INPUTS_DIGEST,
        requiredCapabilities,
      },
    },
    stageChecks: {
      work: [RAW_CHECK_ID],
      review: [RAW_CHECK_ID],
      qa: [RAW_CHECK_ID],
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

function makeQaTarget(runId: string, qaAttempt = 1): VerificationQaIdentity {
  return {
    kind: 'integrated_qa',
    scopeId: 'scope',
    runId,
    qaAttempt,
    integratedCommitSha: INTEGRATION_SHA,
    integratedTreeSha: INTEGRATION_TREE_SHA,
  };
}

function makeCandidateTarget(
  runId: string,
  taskId: string,
  workAttempt = 1,
  sourceDigest = SOURCE_DIGEST,
): VerificationCandidateIdentity {
  return {
    kind: 'candidate',
    scopeId: 'scope',
    runId,
    taskId,
    workAttempt,
    originalProducerMemberId: 'member-worker-1',
    originalProducerUserId: 'user-worker-1',
    baseSha: BASE_SHA,
    commitSha: COMMIT_SHA,
    treeSha: TREE_SHA,
    sourceDigest,
  };
}

function makeJob(params: {
  jobId: string;
  runId: string;
  stage: VerificationStage;
  target: VerificationCandidateIdentity | VerificationQaIdentity;
  policy: EffectiveVerificationPolicy;
  state: SharedVerificationJobRecord['state'];
  nowIso: string;
  recovery?: Partial<SharedVerificationJobRecord['recovery']>;
  latestGeneration?: number;
  generations?: SharedVerificationJobRecord['generations'];
}): SharedVerificationJobRecord {
  const requiredChecksDigest = requiredChecksDigestFor(params.policy, params.stage, [RAW_CHECK_ID]);
  return {
    jobId: params.jobId,
    runId: params.runId,
    scopeId: 'scope',
    stage: params.stage,
    target: params.target,
    checkId: RAW_CHECK_ID,
    profileVersion: PROFILE_VERSION,
    profileDigest: PROFILE_DIGEST,
    policyDigest: params.policy.policyDigest,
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
    activity?: string;
    maxConcurrent?: number;
    status?: SharedSessionRecord['status'];
    expiresInMs?: number;
  },
) {
  const nowMs = g.clock.now().getTime();
  const nowIso = new Date(nowMs).toISOString();
  const session: SharedSessionRecord = {
    tenantId: tenant,
    actorId: `actor-${opts.sessionId}`,
    sessionId: opts.sessionId,
    credentialId: 'cred-qa',
    userId: 'user-qa',
    poolId: 'pool-a',
    generation: 1,
    scopeId: 'scope',
    hostId: opts.hostId,
    agentId: `agent-${opts.sessionId}`,
    bootId: `boot-${opts.sessionId}`,
    roles: ['qa'],
    capabilities: opts.capabilities,
    workspaceIds: ['ws-qa'],
    maxConcurrent: opts.maxConcurrent ?? 1,
    runnerType: 'cli',
    provider: 'fake',
    expiresAt: new Date(nowMs + (opts.expiresInMs ?? 24 * 60 * 60 * 1000)).toISOString(),
    status: opts.status ?? 'active',
    activity: opts.activity ?? 'idle',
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
    state: 'active',
    requiredChecks: [],
    leaseExpiresAt: farFuture,
    renewBy: farFuture,
    noProgressDeadlineAt: farFuture,
    continuousDeadlineAt: farFuture,
    createdAt: nowIso,
    updatedAt: nowIso,
    invitationMessageId: `inv-busy-${session.sessionId}`,
  };
  metadata.coordination!.assignments.push(assignment);
  g.store.putSharedRun(metadata);
}

function putCompletedReviewTask(
  g: Awaited<ReturnType<typeof githubHarness>>,
  runId: string,
  taskId: string,
  attempt: number,
  sourceDigest: string,
  nowIso: string,
) {
  g.store.insertTask({
    id: taskId,
    tenantId: tenant,
    crewRunId: runId,
    description: 'Completed task awaiting review verification',
    state: 'completed',
    claimedBy: null,
    attempt,
    dependsOn: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const metadata = g.store.getSharedRun(tenant, runId)!;
  metadata.taskLabels[taskId] = {
    key: taskId,
    title: 'Task Alpha',
    capabilities: ['ios-arm64'],
    reviewCapabilities: ['ios-arm64'],
    integration: false,
  };
  metadata.coordination!.outcomes.push({
    taskId,
    attempt,
    outcome: 'completed',
    memberId: 'member-worker-1',
    userId: 'user-worker-1',
    baseSha: BASE_SHA,
    commitSha: COMMIT_SHA,
    treeSha: TREE_SHA,
    sourceDigest,
    checks: [],
    reportedAt: nowIso,
  } as unknown as NonNullable<typeof metadata.coordination>['outcomes'][number]);
  metadata.coordination!.assignments.push({
    assignmentId: `work-${taskId}-${attempt}`,
    runId,
    scopeId: 'scope',
    kind: 'work',
    taskId,
    attempt,
    credentialId: 'cred-worker-1',
    agentId: 'agent-worker-1',
    sessionId: 'sess-work',
    memberId: 'member-worker-1',
    userId: 'user-worker-1',
    poolId: 'pool-a',
    hostId: 'host-work',
    workspaceId: 'ws-work',
    generation: 1,
    tokenHash: sha(`work-token-${taskId}-${attempt}`),
    processInstanceId: `proc-work-${taskId}-${attempt}`,
    leaseRevision: 1,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    state: 'completed',
    requiredChecks: [],
    leaseExpiresAt: nowIso,
    renewBy: nowIso,
    noProgressDeadlineAt: nowIso,
    continuousDeadlineAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
    invitationMessageId: `inv-work-${taskId}-${attempt}`,
  });
  g.store.putSharedRun(metadata);
}

async function setupRun(kind: 'memory' | 'sqlite') {
  const g = await githubHarness(kind);
  await g.bootstrap();
  const admitted = await g.admit('admit-d2b');
  expect(admitted.status).toBe(200);
  const runId = String(admitted.body.runId);
  const run = g.store.getCrewRun(tenant, runId)!;
  g.store.updateCrewRun({ ...run, state: 'executing' });
  const metadata = g.store.getSharedRun(tenant, runId)!;
  metadata.effectiveVerificationPolicy = makePolicy();
  metadata.stage = 'in_qa';
  metadata.qaState = 'in_qa';
  metadata.qaAttempt = 1;
  metadata.reviewedIntegrationSha = INTEGRATION_SHA;
  metadata.reviewedIntegrationTreeSha = INTEGRATION_TREE_SHA;
  (metadata as typeof metadata & PlacementRunMetadata).qaCapabilities = ['ios-arm64'];
  g.store.putSharedRun(metadata);
  return { g, runId };
}

function alertComments(comments: Array<Record<string, unknown>>) {
  return comments.filter(
    (comment) => parseVerificationAlertMarker(String(comment.body ?? '')) !== undefined,
  );
}

function dashboardComment(comments: Array<Record<string, unknown>>, runId: string) {
  return comments.find((comment) =>
    String(comment.body ?? '').startsWith(`<!-- postbox:${tenant}:${runId}:dashboard -->`),
  );
}

function alertIntents(store: Pick<SqliteStore, 'getSharedRun'>, runId: string) {
  return (store.getSharedRun(tenant, runId)?.projection?.intents ?? []).filter(
    (intent) => intent.kind === 'verification_alert',
  );
}

describe.each(['memory', 'sqlite'] as const)(
  'D2b durable verification-wait notices (%s)',
  (kind) => {
    it('renders sanitized dashboard waits without raw checkId and suppresses alerts for ordinary waiting when a capable host exists', async () => {
      const { g, runId } = await setupRun(kind);
      try {
        const nowIso = g.clock.now().toISOString();
        const metadata = g.store.getSharedRun(tenant, runId)!;
        metadata.effectiveVerificationPolicy = makePolicy([TOKEN_CANARY]);
        (metadata as typeof metadata & PlacementRunMetadata).qaCapabilities = [];
        metadata.coordination!.verificationJobs = [
          makeJob({
            jobId: 'job-waiting-1',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId),
            policy: metadata.effectiveVerificationPolicy,
            state: 'waiting_unavailable',
            nowIso,
            recovery: {
              waitingSince: nowIso,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
        ];
        g.store.putSharedRun(metadata);
        // Online capable host exists (merely waiting, NOT missing capability).
        putQaSession(g, {
          sessionId: 'sess-capable-ordinary',
          hostId: 'host-capable',
          capabilities: [TOKEN_CANARY],
          activity: 'working',
        });

        const rec = await g.request(
          'reconcile',
          { ...envelope('reconcile-ordinary'), runId },
          tokens.operator,
        );
        expect(rec.status).toBe(200);

        expect(alertIntents(g.store, runId)).toEqual([]);
        expect(alertComments(g.comments)).toHaveLength(0);

        const board = String(dashboardComment(g.comments, runId)?.body ?? '');
        expect(board).toContain('Verification waits');
        expect(board).toContain('Verification runtime unavailable');
        expect(board).toContain(`capability: ${GENERIC_VERIFICATION_CAPABILITY}`);
        expect(board).not.toContain(RAW_CHECK_ID);
        expect(board).not.toContain('/tmp/private/provider-codex');
        expect(board).not.toContain(TOKEN_CANARY);
        expect(board).not.toContain('Verification alerts');
        expect(board).not.toMatch(
          /Timed wait escalation|Replacement budget exhausted|Manual triage/i,
        );
      } finally {
        await g.close();
      }
    });

    it('notifies once promptly on confirmed missing capability, stays non-triage, does not charge attempts, and does not duplicate at 30 minutes', async () => {
      const { g, runId } = await setupRun(kind);
      try {
        const startIso = g.clock.now().toISOString();
        const metadata = g.store.getSharedRun(tenant, runId)!;
        metadata.coordination!.verificationJobs = [
          makeJob({
            jobId: 'job-missing-cap',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'waiting_unavailable',
            nowIso: startIso,
            recovery: {
              waitingSince: startIso,
              replacementsUsed: 0,
              maxReplacements: 1,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
        ];
        g.store.putSharedRun(metadata);
        // Only an online host WITHOUT the required capability exists.
        putQaSession(g, {
          sessionId: 'sess-linux-only',
          hostId: 'host-linux',
          capabilities: ['linux-amd64'],
        });

        g.services.shared!.sweepVerificationRecovery();
        g.services.shared!.sweepVerificationRecovery();

        const intentsPrompt = alertIntents(g.store, runId);
        expect(intentsPrompt).toHaveLength(1);
        expect(intentsPrompt[0]?.noticeKind).toBe('missing_capability');
        expect(intentsPrompt[0]?.alertStatus).toBe('active');

        const rec1 = await g.request(
          'reconcile',
          { ...envelope('reconcile-missing-1'), runId },
          tokens.operator,
        );
        expect(rec1.status).toBe(200);
        const comments1 = alertComments(g.comments);
        expect(comments1).toHaveLength(1);
        const body1 = String(comments1[0]?.body ?? '');
        expect(body1).toContain('ios-arm64');
        expect(body1).not.toContain(RAW_CHECK_ID);
        expect(body1).not.toContain('job-missing-cap');
        expect(body1).not.toContain(runId);
        expect(body1).not.toMatch(
          /Timed wait escalation|Manual triage|Replacement budget exhausted/i,
        );

        // Attempts / replacements must remain untouched.
        const jobAfterPrompt = g.store.getSharedRun(tenant, runId)!.coordination!
          .verificationJobs![0]!;
        expect(jobAfterPrompt.recovery.replacementsUsed).toBe(0);
        expect(jobAfterPrompt.state).toBe('waiting_unavailable');

        // Advance past C6 30-minute threshold -> NO second alert for the same unresolved absence.
        g.clock.advanceMs(VERIFICATION_WAIT_ESCALATION_MS + 1000);
        g.services.shared!.sweepVerificationRecovery();

        if (kind === 'sqlite') {
          const reopened = new SqliteStore(g.dbPath);
          try {
            const persisted = alertIntents(reopened, runId);
            expect(persisted).toHaveLength(1);
            expect(persisted[0]?.noticeKind).toBe('missing_capability');
            expect(persisted[0]?.state).toBe('confirmed');
          } finally {
            reopened.close();
          }
        }

        const rec2 = await g.request(
          'reconcile',
          { ...envelope('reconcile-missing-30m'), runId },
          tokens.operator,
        );
        expect(rec2.status).toBe(200);
        expect(alertIntents(g.store, runId)).toHaveLength(1);
        expect(alertComments(g.comments)).toHaveLength(1);
        expect(
          g.store.getSharedRun(tenant, runId)!.coordination!.verificationJobs![0]!.recovery
            .replacementsUsed,
        ).toBe(0);
      } finally {
        await g.close();
      }
    });

    it('stays silent when an online capable host is merely busy at capacity', async () => {
      const { g, runId } = await setupRun(kind);
      try {
        const startIso = g.clock.now().toISOString();
        const metadata = g.store.getSharedRun(tenant, runId)!;
        metadata.coordination!.verificationJobs = [
          makeJob({
            jobId: 'job-busy-capable',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'waiting_unavailable',
            nowIso: startIso,
            recovery: {
              waitingSince: startIso,
              replacementsUsed: 0,
              maxReplacements: 1,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
        ];
        g.store.putSharedRun(metadata);

        const busySession = putQaSession(g, {
          sessionId: 'sess-ios-busy',
          hostId: 'host-ios-busy',
          capabilities: ['ios-arm64'],
          activity: 'working',
          maxConcurrent: 1,
        });
        putBusyAssignmentOnHost(g, runId, busySession);

        g.services.shared!.sweepVerificationRecovery();
        const rec = await g.request(
          'reconcile',
          { ...envelope('reconcile-busy-silent'), runId },
          tokens.operator,
        );
        expect(rec.status).toBe(200);

        expect(alertIntents(g.store, runId)).toEqual([]);
        expect(alertComments(g.comments)).toHaveLength(0);
        expect(
          g.store.getSharedRun(tenant, runId)!.coordination!.verificationJobs![0]!.recovery
            .replacementsUsed,
        ).toBe(0);
        const board = String(dashboardComment(g.comments, runId)?.body ?? '');
        expect(board).not.toContain('Verification alerts');
      } finally {
        await g.close();
      }
    });

    it('clears missing-capability notice when capability returns and leaves unrelated C6 failures intact', async () => {
      const { g, runId } = await setupRun(kind);
      try {
        const startIso = g.clock.now().toISOString();
        const metadata = g.store.getSharedRun(tenant, runId)!;
        metadata.coordination!.verificationJobs = [
          makeJob({
            jobId: 'job-cap-return',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'waiting_unavailable',
            nowIso: startIso,
            recovery: {
              waitingSince: startIso,
              replacementsUsed: 0,
              maxReplacements: 1,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
          makeJob({
            jobId: 'job-unrelated-exhausted',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'escalated',
            nowIso: startIso,
            recovery: {
              replacementsUsed: 1,
              maxReplacements: 1,
              exhaustedEscalatedAt: startIso,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
        ];
        g.store.putSharedRun(metadata);

        g.services.shared!.sweepVerificationRecovery();
        const intentsBefore = alertIntents(g.store, runId);
        expect(intentsBefore).toHaveLength(2);
        const missingIntent = intentsBefore.find((i) => i.noticeKind === 'missing_capability');
        const exhaustedIntent = intentsBefore.find((i) => i.noticeKind !== 'missing_capability');
        expect(missingIntent?.alertStatus).toBe('active');
        expect(exhaustedIntent?.alertStatus).toBe('active');

        await g.request(
          'reconcile',
          { ...envelope('reconcile-cap-before'), runId },
          tokens.operator,
        );
        expect(alertComments(g.comments)).toHaveLength(2);

        // Capability returns -> missing-capability notice clears; unrelated exhausted alert stays active.
        putQaSession(g, {
          sessionId: 'sess-ios-returned',
          hostId: 'host-ios-returned',
          capabilities: ['ios-arm64'],
        });
        g.services.shared!.sweepVerificationRecovery();

        const intentsAfter = alertIntents(g.store, runId);
        expect(intentsAfter.find((i) => i.alertKey === missingIntent?.alertKey)?.alertStatus).toBe(
          'cleared',
        );
        expect(
          intentsAfter.find((i) => i.alertKey === exhaustedIntent?.alertKey)?.alertStatus,
        ).toBe('active');

        await g.request(
          'reconcile',
          { ...envelope('reconcile-cap-after'), runId },
          tokens.operator,
        );
        // Zero duplicate comment emitted after clearing.
        expect(alertComments(g.comments)).toHaveLength(2);
      } finally {
        await g.close();
      }
    });

    it('sanitizes unsafe missing capability tokens in durable missing-capability notices', async () => {
      const { g, runId } = await setupRun(kind);
      try {
        const startIso = g.clock.now().toISOString();
        const metadata = g.store.getSharedRun(tenant, runId)!;
        metadata.effectiveVerificationPolicy = makePolicy([TOKEN_CANARY]);
        (metadata as typeof metadata & PlacementRunMetadata).qaCapabilities = [];
        metadata.coordination!.verificationJobs = [
          makeJob({
            jobId: 'job-unsafe-missing',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId),
            policy: metadata.effectiveVerificationPolicy,
            state: 'waiting_unavailable',
            nowIso: startIso,
            recovery: {
              waitingSince: startIso,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
        ];
        g.store.putSharedRun(metadata);

        await g.request(
          'reconcile',
          { ...envelope('reconcile-unsafe-missing'), runId },
          tokens.operator,
        );
        const comments = alertComments(g.comments);
        expect(comments).toHaveLength(1);
        const body = String(comments[0]?.body ?? '');
        expect(body).toContain(GENERIC_VERIFICATION_CAPABILITY);
        expect(body).not.toContain(TOKEN_CANARY);
        expect(body).not.toContain(RAW_CHECK_ID);
      } finally {
        await g.close();
      }
    });

    it('hides stale old-attempt, completed-candidate, and mismatched-qaAttempt jobs from dashboard and creates no intent', async () => {
      const { g, runId } = await setupRun(kind);
      try {
        const nowIso = g.clock.now().toISOString();
        // Current task-stale is completed at attempt 2 with a newer sourceDigest.
        putCompletedReviewTask(g, runId, 'task-stale', 2, sha('newer-source'), nowIso);

        // Current task-done-wc has a COMPLETED waitingCandidate.
        g.store.insertTask({
          id: 'task-done-wc',
          tenantId: tenant,
          crewRunId: runId,
          description: 'Completed candidate',
          state: 'in_progress',
          claimedBy: null,
          attempt: 1,
          dependsOn: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        const metadata = g.store.getSharedRun(tenant, runId)!;
        metadata.taskLabels['task-done-wc'] = {
          key: 'task-done-wc',
          title: 'Task Done Candidate',
          capabilities: ['ios-arm64'],
          reviewCapabilities: ['ios-arm64'],
          integration: false,
        };
        const staleWorkTarget = makeCandidateTarget(runId, 'task-done-wc', 1, SOURCE_DIGEST);
        const requiredChecksDigest = requiredChecksDigestFor(
          metadata.effectiveVerificationPolicy!,
          'work',
          [RAW_CHECK_ID],
        );
        metadata.coordination!.waitingCandidates = [
          {
            waitingCandidateId: 'wc-completed',
            scopeId: 'scope',
            runId,
            taskId: 'task-done-wc',
            workAttempt: 1,
            originalProducerMemberId: staleWorkTarget.originalProducerMemberId,
            originalProducerUserId: staleWorkTarget.originalProducerUserId,
            baseSha: BASE_SHA,
            commitSha: COMMIT_SHA,
            treeSha: TREE_SHA,
            sourceDigest: SOURCE_DIGEST,
            policyDigest: POLICY_DIGEST,
            requiredChecksDigest,
            requiredChecks: [],
            verificationJobIds: ['job-completed-wc'],
            resumeState: 'waiting_verification',
            completedAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          } as unknown as NonNullable<
            NonNullable<typeof metadata.coordination>['waitingCandidates']
          >[number],
        ];
        metadata.coordination!.verificationJobs = [
          makeJob({
            jobId: 'job-old-review-attempt',
            runId,
            stage: 'review',
            target: makeCandidateTarget(runId, 'task-stale', 1, SOURCE_DIGEST),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'escalated',
            nowIso,
            recovery: {
              replacementsUsed: 1,
              maxReplacements: 1,
              exhaustedEscalatedAt: nowIso,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
          makeJob({
            jobId: 'job-completed-wc',
            runId,
            stage: 'work',
            target: staleWorkTarget,
            policy: metadata.effectiveVerificationPolicy!,
            state: 'escalated',
            nowIso,
            recovery: {
              replacementsUsed: 1,
              maxReplacements: 1,
              exhaustedEscalatedAt: nowIso,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
          makeJob({
            jobId: 'job-stale-qa-attempt',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId, 99),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'escalated',
            nowIso,
            recovery: {
              replacementsUsed: 1,
              maxReplacements: 1,
              exhaustedEscalatedAt: nowIso,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
        ];
        g.store.putSharedRun(metadata);

        g.services.shared!.sweepVerificationRecovery();
        const rec = await g.request(
          'reconcile',
          { ...envelope('reconcile-stale-binding'), runId },
          tokens.operator,
        );
        expect(rec.status).toBe(200);

        expect(alertIntents(g.store, runId)).toEqual([]);
        expect(alertComments(g.comments)).toHaveLength(0);
        const board = String(dashboardComment(g.comments, runId)?.body ?? '');
        expect(board).not.toContain('Verification alerts');
        expect(board).not.toContain('Verification waits');
        expect(board).not.toContain('Replacement budget exhausted');
        expect(board).not.toContain('Verification exhausted');
        expect(board).not.toContain(RAW_CHECK_ID);
      } finally {
        await g.close();
      }
    });

    it('deduplicates alert intent creation and emission under concurrent reconciliation passes', async () => {
      const { g, runId } = await setupRun(kind);
      try {
        const startIso = g.clock.now().toISOString();
        const metadata = g.store.getSharedRun(tenant, runId)!;
        metadata.coordination!.verificationJobs = [
          makeJob({
            jobId: 'job-concurrent',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'escalated',
            nowIso: startIso,
            recovery: {
              replacementsUsed: 1,
              maxReplacements: 1,
              exhaustedEscalatedAt: startIso,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
        ];
        g.store.putSharedRun(metadata);

        const [r1, r2] = await Promise.all([
          g.request('reconcile', { ...envelope('reconcile-race-1'), runId }, tokens.operator),
          g.request('reconcile', { ...envelope('reconcile-race-2'), runId }, tokens.operator),
        ]);
        expect([r1.status, r2.status].some((status) => status === 200)).toBe(true);
        for (const res of [r1, r2]) {
          expect([200, 409]).toContain(res.status);
        }

        // Follow-up reconcile guarantees delivery finished even if one racer yielded the lease.
        await g.request('reconcile', { ...envelope('reconcile-race-3'), runId }, tokens.operator);

        expect(alertIntents(g.store, runId)).toHaveLength(1);
        expect(alertComments(g.comments)).toHaveLength(1);
      } finally {
        await g.close();
      }
    });

    it('delivers wait_timeout alert once on C6 transition, deduplicates across replays/polls, and clears without touching unrelated needsAuthor triage', async () => {
      const { g, runId } = await setupRun(kind);
      try {
        const startIso = g.clock.now().toISOString();
        const metadata = g.store.getSharedRun(tenant, runId)!;
        metadata.waitReason = 'waiting_on_github_author';
        metadata.ownerNeeded = true;
        metadata.questions = [
          {
            questionId: 'q-author-1',
            runId,
            githubIssueNumber: 1,
            question: 'Confirm release behavior',
            reasonCategory: 'user_behavior_scope',
            impactedBoundary: 'release docs',
            askedAt: startIso,
            status: 'open',
          },
        ];
        metadata.coordination!.verificationJobs = [
          makeJob({
            jobId: 'job-timeout-1',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'waiting_unavailable',
            nowIso: startIso,
            recovery: {
              waitingSince: startIso,
              lastOutcome: 'unavailable',
              lastReason: 'dependency_unavailable',
            },
          }),
        ];
        g.store.putSharedRun(metadata);
        // Capable host is online (busy/unavailable dependency), so C6 wait_timeout applies.
        putQaSession(g, {
          sessionId: 'sess-ios-dep',
          hostId: 'host-ios-dep',
          capabilities: ['ios-arm64'],
          activity: 'working',
        });

        // Advance past C6 wait escalation threshold (30 minutes) and run sweep.
        g.clock.advanceMs(VERIFICATION_WAIT_ESCALATION_MS + 1000);
        g.services.shared!.sweepVerificationRecovery();
        // Repeated sweep must remain idempotent.
        g.services.shared!.sweepVerificationRecovery();

        const intentsAfterSweep = alertIntents(g.store, runId);
        expect(intentsAfterSweep).toHaveLength(1);
        expect(intentsAfterSweep[0]?.alertStatus).toBe('active');
        expect(intentsAfterSweep[0]?.state).toBe('pending');

        const first = await g.request(
          'reconcile',
          { ...envelope('reconcile-timeout-1'), runId },
          tokens.operator,
        );
        expect(first.status).toBe(200);
        const replay = await g.request(
          'reconcile',
          { ...envelope('reconcile-timeout-1'), runId },
          tokens.operator,
        );
        expect(replay.status).toBe(200);
        g.clock.advanceMs(60_000);
        const second = await g.request(
          'reconcile',
          { ...envelope('reconcile-timeout-2'), runId },
          tokens.operator,
        );
        expect(second.status).toBe(200);

        const alerts = alertComments(g.comments);
        expect(alerts).toHaveLength(1);
        const alertBody = String(alerts[0]?.body ?? '');
        expect(alertBody).toContain('Timed escalation');
        expect(alertBody).toContain('Verification dependency unavailable');
        expect(alertBody).toContain('capability: ios-arm64');
        expect(alertBody).not.toContain(RAW_CHECK_ID);
        expect(alertBody).not.toContain('job-timeout-1');
        expect(alertBody).not.toContain(runId);

        const boardDuring = String(dashboardComment(g.comments, runId)?.body ?? '');
        expect(boardDuring).toContain('Verification alerts');
        expect(boardDuring).toContain('Timed wait escalation');
        expect(boardDuring).not.toContain(RAW_CHECK_ID);

        // Job recovers (passes) -> alert clears cleanly, unrelated needsAuthor stays intact.
        const updated = g.store.getSharedRun(tenant, runId)!;
        updated.coordination!.verificationJobs![0]!.state = 'passed';
        updated.coordination!.verificationJobs![0]!.updatedAt = g.clock.now().toISOString();
        delete updated.coordination!.verificationJobs![0]!.recovery.waitEscalatedAt;
        delete updated.coordination!.verificationJobs![0]!.recovery.waitingSince;
        g.store.putSharedRun(updated);

        g.services.shared!.sweepVerificationRecovery();
        const cleared = alertIntents(g.store, runId);
        expect(cleared).toHaveLength(1);
        expect(cleared[0]?.alertStatus).toBe('cleared');

        const afterRecovery = g.store.getSharedRun(tenant, runId)!;
        expect(afterRecovery.ownerNeeded).toBe(true);
        expect(afterRecovery.waitReason).toBe('waiting_on_github_author');
        expect(afterRecovery.questions?.[0]?.status).toBe('open');

        const third = await g.request(
          'reconcile',
          { ...envelope('reconcile-timeout-3'), runId },
          tokens.operator,
        );
        expect(third.status).toBe(200);
        expect(alertComments(g.comments)).toHaveLength(1);
        const boardAfter = String(dashboardComment(g.comments, runId)?.body ?? '');
        expect(boardAfter).not.toContain('Verification alerts');
        expect(boardAfter).not.toContain('Timed wait escalation');
      } finally {
        await g.close();
      }
    });

    it('delivers budget_exhausted, non_retryable_unknown, and suspect escalation alerts and clears them cleanly on recovery/supersession', async () => {
      const { g, runId } = await setupRun(kind);
      try {
        const nowIso = g.clock.now().toISOString();
        putCompletedReviewTask(g, runId, 'task-1', 1, SOURCE_DIGEST, nowIso);
        const metadata = g.store.getSharedRun(tenant, runId)!;
        metadata.stage = 'in_review';
        metadata.coordination!.verificationJobs = [
          makeJob({
            jobId: 'job-budget',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'escalated',
            nowIso,
            recovery: {
              replacementsUsed: 1,
              maxReplacements: 1,
              exhaustedEscalatedAt: nowIso,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
          makeJob({
            jobId: 'job-unknown',
            runId,
            stage: 'review',
            target: makeCandidateTarget(runId, 'task-1', 1),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'escalated',
            nowIso,
            recovery: {
              replacementsUsed: 0,
              maxReplacements: 1,
              exhaustedEscalatedAt: nowIso,
              lastOutcome: 'unknown',
              lastReason: 'unknown_outcome',
            },
          }),
          makeJob({
            jobId: 'job-suspect',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId, 1),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'suspect',
            nowIso,
            latestGeneration: 1,
            generations: [
              {
                generation: 1,
                leaseId: 'vlease-1',
                sessionId: 'sess-1',
                sessionGeneration: 1,
                poolId: 'pool-a',
                hostId: 'host-a',
                credentialId: 'cred-1',
                userId: 'user-1',
                agentId: 'agent-1',
                processInstanceId: 'proc-1',
                environmentId: 'env-1',
                state: 'suspect',
                tokenHash: sha('token-hash-1'),
                claimNonceHash: sha('nonce-hash-1'),
                leaseRevision: 1,
                renewSequence: 0,
                leaseExpiresAt: nowIso,
                renewBy: nowIso,
                noProgressDeadlineAt: nowIso,
                continuousDeadlineAt: nowIso,
                probeDigest: sha('probe-1'),
                attemptFingerprint: sha('attempt-fp-1'),
                createdAt: nowIso,
                updatedAt: nowIso,
              },
            ],
          }),
        ];
        g.store.putSharedRun(metadata);

        const rec = await g.request(
          'reconcile',
          { ...envelope('reconcile-all-3'), runId },
          tokens.operator,
        );
        expect(rec.status).toBe(200);

        const alerts = alertComments(g.comments);
        expect(alerts).toHaveLength(3);
        const combined = alerts.map((a) => String(a.body ?? '')).join('\n');
        expect(combined).toContain('Replacement budget exhausted');
        expect(combined).toContain('Manual triage required');
        expect(combined).toContain('Suspect ownership');
        expect(combined).not.toContain(RAW_CHECK_ID);
        expect(combined).not.toContain('job-budget');
        expect(combined).not.toContain('job-unknown');
        expect(combined).not.toContain('job-suspect');

        // Supersede all 3 -> all alert intents clear cleanly and dashboard has zero stale alerts.
        const updated = g.store.getSharedRun(tenant, runId)!;
        for (const job of updated.coordination!.verificationJobs!) {
          job.state = 'superseded';
          job.updatedAt = g.clock.now().toISOString();
        }
        g.store.putSharedRun(updated);
        g.services.shared!.sweepVerificationRecovery();

        const cleared = alertIntents(g.store, runId);
        expect(cleared).toHaveLength(3);
        expect(cleared.every((intent) => intent.alertStatus === 'cleared')).toBe(true);

        await g.request('reconcile', { ...envelope('reconcile-cleared'), runId }, tokens.operator);
        expect(alertComments(g.comments)).toHaveLength(3);
        const board = String(dashboardComment(g.comments, runId)?.body ?? '');
        expect(board).not.toContain('Verification alerts');
      } finally {
        await g.close();
      }
    });

    it('retries transient RATE_LIMITED alert delivery until confirmed without duplicate sends', async () => {
      const { g, runId } = await setupRun(kind);
      let writeSpy: { mockRestore(): void } | undefined;
      try {
        const startIso = g.clock.now().toISOString();
        const metadata = g.store.getSharedRun(tenant, runId)!;
        metadata.coordination!.verificationJobs = [
          makeJob({
            jobId: 'job-retry',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'escalated',
            nowIso: startIso,
            recovery: {
              replacementsUsed: 1,
              maxReplacements: 1,
              exhaustedEscalatedAt: startIso,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
        ];
        g.store.putSharedRun(metadata);

        const originalWrite = GitHubClient.prototype.writeComment;
        let failOnce = true;
        const retryAt = new Date(g.clock.now().getTime() + 5000).toISOString();
        writeSpy = vi
          .spyOn(GitHubClient.prototype, 'writeComment')
          .mockImplementation(async function (this: GitHubClient, ...args) {
            if (failOnce && String(args[2]).includes('postbox-verification-alert:')) {
              failOnce = false;
              throw new GitHubFailure('RATE_LIMITED', false, retryAt);
            }
            return originalWrite.apply(this, args);
          });

        await g.request('reconcile', { ...envelope('reconcile-rate-1'), runId }, tokens.operator);
        expect(alertComments(g.comments)).toHaveLength(0);
        expect(alertIntents(g.store, runId)[0]?.state).toBe('pending');
        expect(alertIntents(g.store, runId)[0]?.lastError).toBe('RATE_LIMITED');

        // Advance past backoff and reconcile again -> confirms exactly once.
        g.clock.advanceMs(6000);
        const lease = g.store.getSharedReconcileLease(tenant, 'integration');
        if (lease) {
          lease.nextAttemptAt = new Date(g.clock.now().getTime() - 1).toISOString();
          g.store.putSharedReconcileLease(lease);
        }
        await g.request('reconcile', { ...envelope('reconcile-rate-2'), runId }, tokens.operator);
        expect(alertComments(g.comments)).toHaveLength(1);
        expect(alertIntents(g.store, runId)[0]?.state).toBe('confirmed');

        // Extra reconcile must not send again.
        await g.request('reconcile', { ...envelope('reconcile-rate-3'), runId }, tokens.operator);
        expect(alertComments(g.comments)).toHaveLength(1);
      } finally {
        writeSpy?.mockRestore();
        await g.close();
      }
    });

    it('recovers uncertain alert delivery via marker readback with zero duplicate comment', async () => {
      const { g, runId } = await setupRun(kind);
      try {
        const startIso = g.clock.now().toISOString();
        const metadata = g.store.getSharedRun(tenant, runId)!;
        metadata.coordination!.verificationJobs = [
          makeJob({
            jobId: 'job-uncertain',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'escalated',
            nowIso: startIso,
            recovery: {
              replacementsUsed: 1,
              maxReplacements: 1,
              exhaustedEscalatedAt: startIso,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
        ];
        g.store.putSharedRun(metadata);

        g.faults.loseComment = true;
        await g.request('reconcile', { ...envelope('reconcile-lose-1'), runId }, tokens.operator);
        expect(alertComments(g.comments)).toHaveLength(1);
        expect(alertIntents(g.store, runId)[0]?.state).toBe('uncertain');

        await g.request('reconcile', { ...envelope('reconcile-lose-2'), runId }, tokens.operator);
        expect(alertComments(g.comments)).toHaveLength(1);
        expect(alertIntents(g.store, runId)[0]?.state).toBe('confirmed');
      } finally {
        await g.close();
      }
    });

    it('never sends a pending alert that cleared before delivery and does not leave projectionState stuck pending', async () => {
      const { g, runId } = await setupRun(kind);
      try {
        const startIso = g.clock.now().toISOString();
        const metadata = g.store.getSharedRun(tenant, runId)!;
        metadata.coordination!.verificationJobs = [
          makeJob({
            jobId: 'job-preclear',
            runId,
            stage: 'qa',
            target: makeQaTarget(runId),
            policy: metadata.effectiveVerificationPolicy!,
            state: 'waiting_unavailable',
            nowIso: startIso,
            recovery: {
              waitingSince: startIso,
              lastOutcome: 'unavailable',
              lastReason: 'runtime_unavailable',
            },
          }),
        ];
        g.store.putSharedRun(metadata);
        // Capable host exists so this tests wait_timeout clearing before delivery.
        putQaSession(g, {
          sessionId: 'sess-ios-preclear',
          hostId: 'host-ios-preclear',
          capabilities: ['ios-arm64'],
          activity: 'working',
        });

        g.clock.advanceMs(VERIFICATION_WAIT_ESCALATION_MS + 1000);
        g.services.shared!.sweepVerificationRecovery();
        expect(alertIntents(g.store, runId)[0]?.state).toBe('pending');
        expect(alertIntents(g.store, runId)[0]?.alertStatus).toBe('active');

        // Recover BEFORE reconcile sends the pending comment.
        const updated = g.store.getSharedRun(tenant, runId)!;
        updated.coordination!.verificationJobs![0]!.state = 'passed';
        updated.coordination!.verificationJobs![0]!.updatedAt = g.clock.now().toISOString();
        g.store.putSharedRun(updated);
        g.services.shared!.sweepVerificationRecovery();

        const intent = alertIntents(g.store, runId)[0]!;
        expect(intent.alertStatus).toBe('cleared');

        const rec = await g.request(
          'reconcile',
          { ...envelope('reconcile-preclear'), runId },
          tokens.operator,
        );
        expect(rec.status).toBe(200);
        expect(alertComments(g.comments)).toHaveLength(0);
        expect(g.store.getSharedRun(tenant, runId)?.projectionState).toBe('confirmed');
      } finally {
        await g.close();
      }
    });
  },
);

describe('D2b SQLite restart durability', () => {
  it('preserves pending alerts across SQLite close & reopen and never re-sends confirmed alerts', async () => {
    const { g, runId } = await setupRun('sqlite');
    const dbPath = g.dbPath;
    try {
      const startIso = g.clock.now().toISOString();
      const metadata = g.store.getSharedRun(tenant, runId)!;
      metadata.coordination!.verificationJobs = [
        makeJob({
          jobId: 'job-sqlite-restart',
          runId,
          stage: 'qa',
          target: makeQaTarget(runId),
          policy: metadata.effectiveVerificationPolicy!,
          state: 'escalated',
          nowIso: startIso,
          recovery: {
            replacementsUsed: 1,
            maxReplacements: 1,
            exhaustedEscalatedAt: startIso,
            lastOutcome: 'unavailable',
            lastReason: 'runtime_unavailable',
          },
        }),
      ];
      g.store.putSharedRun(metadata);

      // Force pending alert persisted before restart.
      g.services.shared!.sweepVerificationRecovery();
      const pendingBefore = alertIntents(g.store, runId);
      expect(pendingBefore).toHaveLength(1);
      expect(pendingBefore[0]?.state).toBe('pending');

      // Reopen SQLite store directly to prove persistence on disk.
      const reopened = new SqliteStore(dbPath);
      try {
        const afterReopen = alertIntents(reopened, runId);
        expect(afterReopen).toHaveLength(1);
        expect(afterReopen[0]?.alertKey).toBe(pendingBefore[0]?.alertKey);
        expect(afterReopen[0]?.state).toBe('pending');
      } finally {
        reopened.close();
      }

      // Now deliver via reconcile -> confirms once.
      await g.request('reconcile', { ...envelope('reconcile-restart-1'), runId }, tokens.operator);
      expect(alertComments(g.comments)).toHaveLength(1);

      // Reopen again and confirm state persisted as confirmed.
      const reopenedConfirmed = new SqliteStore(dbPath);
      try {
        const confirmed = alertIntents(reopenedConfirmed, runId);
        expect(confirmed).toHaveLength(1);
        expect(confirmed[0]?.state).toBe('confirmed');
        expect(confirmed[0]?.remoteId).toBeDefined();
      } finally {
        reopenedConfirmed.close();
      }

      // Reconcile again -> zero duplicate re-send.
      await g.request('reconcile', { ...envelope('reconcile-restart-2'), runId }, tokens.operator);
      expect(alertComments(g.comments)).toHaveLength(1);
    } finally {
      await g.close();
    }
  });
});
