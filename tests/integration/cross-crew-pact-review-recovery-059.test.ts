import { describe, expect, it } from 'vitest';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import type {
  SharedLegacyVerificationRecheckRecord,
  SharedOutcomeRecord,
  SharedVerificationJobRecord,
  VerificationCandidateIdentity,
} from '../../src/domain/shared';
import type { SharedCrossCrewRuntime } from '../../src/services/shared/shared-cross-crew-runtime';
import type { SharedInvitations } from '../../src/services/shared/shared-invitations';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import { canonicalCrewPayload } from '../../src/store/store';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, hash, scopeInput, tenant, tokens } from '../helpers/shared-026';

type Harness = Awaited<ReturnType<typeof pactHarness>>;

function prepareRecoveredReview(h: Harness) {
  const taskId = h.taskId(h.newer);
  const metadata = h.store.getSharedRun(tenant, h.newer)!;
  const task = h.store.getTask(tenant, taskId)!;
  const now = h.clock.now().toISOString();
  const policyDigest = hash('review-recovery-policy');
  const profileDigest = hash('review-recovery-profile');
  const inputsDigest = hash('review-recovery-inputs');
  const requiredChecksDigest = hash(
    canonicalCrewPayload([
      { checkId: 'test', stage: 'review', profileVersion: '1', profileDigest },
    ]),
  );
  const target: VerificationCandidateIdentity = {
    kind: 'candidate',
    scopeId: 'scope',
    runId: h.newer,
    taskId,
    workAttempt: 0,
    originalProducerMemberId: 'original-producer-member',
    originalProducerUserId: 'original-producer-user',
    baseSha: 'a'.repeat(40),
    commitSha: 'b'.repeat(40),
    treeSha: 'c'.repeat(40),
    sourceDigest: hash('recovered-source'),
  };
  const evidenceDigest = hash('recovered-evidence');
  const checks = [{ name: 'test', status: 'pass' as const, evidenceDigest }];
  const outcome: SharedOutcomeRecord = {
    taskId,
    attempt: 0,
    assignmentId: 'original-producer-assignment',
    outcome: 'completed',
    sourceDigest: target.sourceDigest,
    evidenceDigest,
    checks,
    checksDigest: hash(canonicalCrewPayload(checks)),
    artifacts: [
      {
        kind: 'source',
        uri: 'https://artifacts.example.test/source',
        digest: target.sourceDigest,
        shareWithTaskIds: [taskId],
      },
      {
        kind: 'evidence',
        uri: 'https://artifacts.example.test/evidence',
        digest: evidenceDigest,
        shareWithTaskIds: [taskId],
      },
    ],
    completedAt: now,
  };
  const job: SharedVerificationJobRecord = {
    jobId: 'recovery-job',
    runId: h.newer,
    scopeId: 'scope',
    stage: 'review',
    target,
    checkId: 'test',
    profileVersion: '1',
    profileDigest,
    policyDigest,
    inputsDigest,
    inputDigest: hash('recovery-input'),
    requiredChecksDigest,
    eligibilityGeneration: 1,
    state: 'passed',
    latestGeneration: 1,
    generations: [],
    recovery: { replacementsUsed: 0, maxReplacements: 1, failedEnvironments: [] },
    createdAt: now,
    updatedAt: now,
  };
  const recheck: SharedLegacyVerificationRecheckRecord = {
    recheckId: 'legacy-recheck',
    requestId: 'legacy-recheck-request',
    scopeId: 'scope',
    runId: h.newer,
    taskId,
    sourceAttempt: 0,
    currentTaskAttempt: 1,
    priorReviewId: 'legacy-review',
    priorProducerAssignmentId: outcome.assignmentId,
    originalProducerMemberId: target.originalProducerMemberId,
    originalProducerUserId: target.originalProducerUserId,
    baseSha: target.baseSha,
    commitSha: target.commitSha,
    treeSha: target.treeSha,
    sourceDigest: target.sourceDigest,
    checksDigest: outcome.checksDigest,
    policyDigest,
    requiredChecksDigest,
    requiredChecks: ['test'],
    transferKey: 'legacy-candidate-transfer',
    verificationJobIds: [job.jobId],
    state: 'checking',
    confirmedByUserId: 'operator',
    confirmedByCredentialId: 'operator',
    confirmVerificationOnly: true,
    createdAt: now,
    updatedAt: now,
  };
  metadata.effectiveVerificationPolicy = {
    policyVersion: '1',
    policyDigest,
    rules: [],
    checks: {
      test: { profileVersion: '1', profileDigest, inputsDigest, requiredCapabilities: [] },
    },
    stageChecks: { work: [], review: ['test'], qa: [] },
  };
  const originalPlanner = metadata.coordination!.assignments.find(
    (assignment) => assignment.assignmentId === h.newerAssignment.assignmentId,
  )!;
  metadata.coordination!.assignments.push({
    ...originalPlanner,
    assignmentId: outcome.assignmentId,
    kind: 'work',
    taskId,
    attempt: 0,
    memberId: target.originalProducerMemberId,
    userId: target.originalProducerUserId,
    state: 'fenced',
  });
  metadata.coordination!.outcomes.push(outcome);
  metadata.coordination!.verificationJobs = [job];
  metadata.coordination!.legacyVerificationRechecks = [recheck];
  h.config.artifactOrigins = ['https://artifacts.example.test'];
  h.store.updateTask({ ...task, attempt: 1, state: 'blocked' });
  h.store.putSharedRun(metadata);

  const credential = h.config.credentials.find((entry) => entry.id === 'operator')!;
  const scope = h.store.getSharedScope(tenant, 'scope')!;
  const recovery = h.service as unknown as Pick<
    SharedInvitations,
    'evaluateReviewRecoveryJobsInTx'
  >;
  recovery.evaluateReviewRecoveryJobsInTx(
    credential,
    scope,
    metadata,
    target,
    policyDigest,
    requiredChecksDigest,
    'publish-recovered-review',
    'reconcile',
  );
  h.store.putSharedRun(metadata);
  expect(metadata.coordination!.legacyVerificationRechecks![0]!.state).toBe('review_ready');
  const invitation = metadata.coordination!.invitations.find(
    (entry) => entry.kind === 'review' && entry.taskId === taskId && entry.state === 'active',
  )!;
  expect(invitation).toBeDefined();
  return { taskId, target, invitation };
}

function refreshReady(h: Harness) {
  const runtime = h.service as unknown as {
    crossCrewRuntime: SharedCrossCrewRuntime;
    boundRun: (
      credential: Harness['config']['credentials'][number],
      runId: string,
    ) => SharedRunContext;
  };
  const credential = h.config.credentials.find((entry) => entry.id === 'operator')!;
  const context = runtime.boundRun(credential, h.newer);
  runtime.crossCrewRuntime.refreshReady(credential, context, 'refresh-review', 'reconcile');
  h.store.putSharedRun(context.metadata);
}

describe.each(['memory', 'sqlite'] as const)('%s recovered review pact holds', (adapter) => {
  it('restores a recovered review invitation after acceptance and preserves the claimed review', async () => {
    const h = await pactHarness(adapter);
    try {
      const { taskId, target, invitation } = prepareRecoveredReview(h);
      const pact = (await h.service.execute(
        'pact_propose',
        tokens.contributor,
        h.proposeInput(),
      )) as CrossCrewPact;
      const held = h.store.getSharedRun(tenant, h.newer)!;
      expect(
        held.coordination!.invitations.find((entry) => entry.messageId === invitation.messageId),
      ).toMatchObject({ state: 'retired', retirementReason: 'waiting on peer pact' });
      expect(held.coordination!.legacyVerificationRechecks![0]!.state).toBe('review_ready');
      await expect(
        h.service.execute('claim', tokens.contributor, {
          ...envelope('claim-held-review'),
          ...h.session,
          runId: h.newer,
          kind: 'review',
          taskId,
          expectedAttempt: 1,
          expectedSourceDigest: target.sourceDigest,
          invitationMessageId: invitation.messageId,
          processInstanceId: 'review-process',
        }),
      ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });

      h.restart();
      refreshReady(h);
      expect(
        h.store
          .getSharedRun(tenant, h.newer)!
          .coordination!.invitations.filter(
            (entry) =>
              entry.kind === 'review' && entry.taskId === taskId && entry.state === 'active',
          ),
      ).toHaveLength(0);
      const response = await h.claimResponse(pact);
      await h.service.execute('pact_respond', tokens.contributor, h.respondInput(pact, response));
      const restoredAfterAcceptance = h.store
        .getSharedRun(tenant, h.newer)!
        .coordination!.invitations.filter(
          (entry) => entry.kind === 'review' && entry.taskId === taskId && entry.state === 'active',
        );
      expect(restoredAfterAcceptance).toHaveLength(1);
      refreshReady(h);
      h.restart();
      refreshReady(h);
      const restored = h.store.getSharedRun(tenant, h.newer)!;
      const invitations = restored.coordination!.invitations.filter(
        (entry) => entry.kind === 'review' && entry.taskId === taskId && entry.state === 'active',
      );
      expect(invitations).toHaveLength(1);
      expect(invitations[0]!.messageId).toBe(restoredAfterAcceptance[0]!.messageId);
      expect(invitations[0]).toMatchObject({
        attempt: 1,
        sourceDigest: target.sourceDigest,
        requiredChecksDigest: invitation.requiredChecksDigest,
        verificationJobIds: invitation.verificationJobIds,
        stageCheckOutcomeSummary: 'all_passed',
      });
      expect(invitations[0]!.messageId).not.toBe(invitation.messageId);
      expect(h.store.getTask(tenant, taskId)).toMatchObject({ state: 'blocked', attempt: 1 });
      const review = (await h.service.execute('claim', tokens.contributor, {
        ...envelope('claim-restored-review'),
        ...h.session,
        runId: h.newer,
        kind: 'review',
        taskId,
        expectedAttempt: 1,
        expectedSourceDigest: target.sourceDigest,
        invitationMessageId: invitations[0]!.messageId,
        processInstanceId: 'review-process',
      })) as { assignmentId: string; kind: string };
      expect(review.kind).toBe('review');
      refreshReady(h);
      const claimed = h.store.getSharedRun(tenant, h.newer)!;
      expect(
        claimed.coordination!.invitations.filter(
          (entry) =>
            entry.kind === 'review' && entry.taskId === taskId && entry.state !== 'retired',
        ),
      ).toMatchObject([{ state: 'claimed', assignmentId: review.assignmentId }]);
      expect(
        claimed.coordination!.assignments.find(
          (entry) => entry.assignmentId === review.assignmentId,
        ),
      ).toMatchObject({ state: 'active' });
    } finally {
      await h.close();
    }
  });

  it('drains a legacy newer worker before releasing older work after timeout', async () => {
    const h = await pactHarness(adapter);
    try {
      await h.service.execute('scope_put', tokens.operator, {
        ...scopeInput('legacy-short-timeout'),
        expectedRevision: 1,
        pactTimeoutSeconds: 1,
      });
      const taskId = h.taskId(h.newer);
      const metadata = h.store.getSharedRun(tenant, h.newer)!;
      const workInvitation = metadata.coordination!.invitations.find(
        (entry) => entry.kind === 'work' && entry.taskId === taskId && entry.state === 'active',
      )!;
      const worker = (await h.service.execute('claim', tokens.contributor, {
        ...envelope('legacy-worker-claim'),
        ...h.session,
        runId: h.newer,
        kind: 'work',
        taskId,
        expectedAttempt: 0,
        invitationMessageId: workInvitation.messageId,
        processInstanceId: 'legacy-worker-process',
      })) as { assignmentId: string; token: string; processInstanceId: string };
      const activeMetadata = h.store.getSharedRun(tenant, h.newer)!;
      const activeWorker = structuredClone(
        activeMetadata.coordination!.assignments.find(
          (entry) => entry.assignmentId === worker.assignmentId,
        )!,
      );
      const activeTask = h.store.getTask(tenant, taskId)!;
      // Reconstruct a pre-upgrade snapshot: newer work could previously start
      // after an older proposal. Current proposal guards correctly prohibit this.
      activeMetadata.coordination!.assignments.find(
        (entry) => entry.assignmentId === worker.assignmentId,
      )!.state = 'fenced';
      h.store.putSharedRun(activeMetadata);
      h.store.updateTask({ ...activeTask, state: 'ready', claimedBy: null });
      const proposed = (await h.service.execute('pact_propose', tokens.contributor, {
        ...envelope('legacy-older-proposal'),
        ...h.session,
        runId: h.older,
        assignmentId: h.olderAssignment.assignmentId,
        token: h.olderAssignment.token,
        processInstanceId: h.olderAssignment.processInstanceId,
        expectedRevision: h.store.getCrewRevision(tenant, h.older),
        targetRunId: h.newer,
        proposal: {
          kind: 'shared_contract',
          terms: { reason: 'One shared contract', contracts: ['API.v2'] },
        },
      })) as CrossCrewPact;
      const legacyMetadata = h.store.getSharedRun(tenant, h.newer)!;
      Object.assign(
        legacyMetadata.coordination!.assignments.find(
          (entry) => entry.assignmentId === worker.assignmentId,
        )!,
        activeWorker,
      );
      h.store.putSharedRun(legacyMetadata);
      h.store.updateTask(activeTask);
      const poll = async () => {
        await h.service.webhooks.runOnce();
        return h.service.execute('inbox', tokens.contributor, {
          contractVersion: '1.0',
          correlationId: 'legacy-poll',
          scopeId: 'scope',
          ...h.session,
          role: 'planner',
          waitMs: 0,
          limit: 100,
        });
      };
      h.clock.advanceMs(1000);
      h.restart();
      await poll();
      await poll();
      expect(h.store.getCrossCrewPact(tenant, 'scope', proposed.pactId)).toMatchObject({
        state: 'accepted',
        kind: 'sequence',
      });
      expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('blocked');
      expect(h.store.getTask(tenant, taskId)).toEqual(activeTask);
      expect(
        h.store
          .getSharedRun(tenant, h.newer)!
          .coordination!.assignments.find((entry) => entry.assignmentId === worker.assignmentId),
      ).toEqual(activeWorker);
      const dependencies = h.store.listCrossCrewDependencies(tenant, 'scope');
      expect(dependencies).toMatchObject([
        {
          dependentRunId: h.newer,
          dependentTaskId: taskId,
          upstreamRunId: h.older,
          gitMode: 'rebase_onto_peer',
          state: 'waiting',
        },
      ]);

      h.config.artifactOrigins = ['https://artifacts.example.test'];
      await h.service.execute('outcome', tokens.contributor, {
        ...envelope('legacy-worker-completed'),
        ...h.session,
        assignmentId: worker.assignmentId,
        token: worker.token,
        processInstanceId: worker.processInstanceId,
        runId: h.newer,
        taskId,
        attempt: 0,
        outcome: 'completed',
        sourceDigest: hash('legacy-source'),
        evidenceDigest: hash('legacy-evidence'),
        checks: [{ name: 'test', status: 'pass', evidenceDigest: hash('legacy-evidence') }],
        artifacts: [
          {
            kind: 'source',
            uri: 'https://artifacts.example.test/source',
            digest: hash('legacy-source'),
            shareWithTaskIds: [taskId],
          },
          {
            kind: 'evidence',
            uri: 'https://artifacts.example.test/evidence',
            digest: hash('legacy-evidence'),
            shareWithTaskIds: [taskId],
          },
        ],
      });
      await poll();
      expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('ready');
      expect(
        h.store
          .getSharedRun(tenant, h.older)!
          .coordination!.invitations.filter(
            (entry) =>
              entry.kind === 'work' &&
              entry.taskId === h.taskId(h.older) &&
              entry.state === 'active',
          ),
      ).toHaveLength(1);
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual(dependencies);
    } finally {
      await h.close();
    }
  });
});
