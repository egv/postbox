import type { SharedAssignmentRecord, SharedConflictReportInput } from '../../src/domain/shared';
import { pactHarness } from './cross-crew-pact-059';
import { envelope, hash, tenant } from './shared-026';

/** Durable SHIP/publication fixtures; transport and authority checks remain real. */
export async function conflictHarness(kind: 'memory' | 'sqlite' = 'memory') {
  const h = await pactHarness(kind);
  const source = h.newer;
  const peer = h.older;
  const metadata = h.store.getSharedRun(tenant, source)!;
  const task = { ...h.store.getTask(tenant, h.taskId(source))!, state: 'completed' as const };
  h.store.updateTask(task);
  const now = h.clock.now().toISOString();
  const token = 'R'.repeat(43);
  const sourceDigest = hash('published source');
  const evidenceDigest = hash('passing tests');
  const checksDigest = hash('test checks');
  const baseSha = 'a'.repeat(40);
  const reviewedSha = 'b'.repeat(40);
  const integratedSha = 'c'.repeat(40);
  const planning = metadata.coordination!.assignments.find(
    (assignment) => assignment.assignmentId === h.newerAssignment.assignmentId,
  )!;
  const review: SharedAssignmentRecord = {
    ...planning,
    assignmentId: 'published-review',
    kind: 'review',
    taskId: task.id,
    attempt: task.attempt,
    memberId: 'review-member',
    processInstanceId: 'review-process',
    tokenHash: hash(token),
    state: 'reviewed',
    sourceDigest,
    checksDigest,
  };
  const producer: SharedAssignmentRecord = {
    ...review,
    assignmentId: 'published-work',
    kind: 'work',
    memberId: 'producer-member',
    userId: 'independent-producer',
    state: 'completed',
  };
  for (const assignment of [producer, review])
    h.store.insertCrewMember({
      id: assignment.memberId,
      tenantId: tenant,
      crewRunId: source,
      role: assignment.kind === 'work' ? 'worker' : 'reviewer',
      bbThreadId: null,
      state: 'finished',
      lastHeartbeatAt: now,
      currentActivity: null,
      createdAt: now,
    });
  metadata.coordination!.assignments.push(producer, review);
  metadata.coordination!.outcomes.push({
    taskId: task.id,
    attempt: task.attempt,
    assignmentId: producer.assignmentId,
    outcome: 'completed',
    sourceDigest,
    evidenceDigest,
    checksDigest,
    checks: [{ name: 'test', status: 'pass', evidenceDigest }],
    artifacts: [
      { kind: 'source' as const, digest: sourceDigest },
      { kind: 'evidence' as const, digest: evidenceDigest },
    ].map(({ kind: artifactKind, digest }) => ({
      kind: artifactKind,
      digest,
      uri: `https://example.invalid/${digest}`,
      shareWithTaskIds: [task.id],
    })),
    completedAt: now,
  });
  const ship = {
    id: 'published-ship',
    tenantId: tenant,
    crewRunId: source,
    taskId: task.id,
    attempt: task.attempt,
    decision: 'SHIP' as const,
    feedback: 'Accepted',
    createdAt: now,
  };
  h.store.insertReview(ship);
  metadata.coordination!.reviewBindings.push({
    reviewId: ship.id,
    assignmentId: review.assignmentId,
    taskId: task.id,
    attempt: task.attempt,
    sourceDigest,
    checksDigest,
    evidenceDigest,
    reviewerUserId: review.userId,
    reviewerMemberId: review.memberId,
  });
  h.store.putSharedRun(metadata);
  h.store.upsertRunGitState({
    tenantId: tenant,
    crewRunId: source,
    baseBranch: 'main',
    baseSha,
    integrationBranch: `postbox/run-${source}`,
    integrationSha: integratedSha,
    updatedAt: now,
  });
  h.store.upsertTaskAttemptGit({
    tenantId: tenant,
    crewRunId: source,
    taskId: task.id,
    attempt: task.attempt,
    baseSha,
    reviewedSha,
    integratedSha,
    rescueRef: null,
    updatedAt: now,
  });
  function recoveryInput(
    requestId = 'conflict-report',
  ): Extract<SharedConflictReportInput, { authority: 'publication_recovery' }> {
    return {
      ...envelope(requestId),
      contractVersion: '1.0',
      authority: 'publication_recovery',
      scopeId: 'scope',
      runId: source,
      ...h.session,
      taskId: task.id,
      attempt: task.attempt,
      sourceDigest,
      baseSha,
      reviewedSha,
      integratedSha,
      peerRunId: peer,
      paths: ['src/common/api.ts'],
    };
  }
  function reportInput(
    requestId = 'conflict-report',
  ): Extract<SharedConflictReportInput, { authority: 'review' }> {
    return {
      ...recoveryInput(requestId),
      authority: 'review',
      assignmentId: review.assignmentId,
      processInstanceId: review.processInstanceId,
      token,
    };
  }
  return {
    ...h,
    get service() {
      return h.service;
    },
    get services() {
      return h.services;
    },
    source,
    peer,
    task,
    review,
    producer,
    ship,
    reportInput,
    recoveryInput,
  };
}
