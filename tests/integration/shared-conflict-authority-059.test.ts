import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boundRecheckForTaskReview } from '../../src/domain/factory-legacy-recovery';
import { canonicalCrewPayload } from '../../src/store/store';
import { conflictHarness } from '../helpers/shared-conflict-059';
import { hash, tenant, tokens } from '../helpers/shared-026';

describe.each(['memory', 'sqlite'] as const)('%s conflict reporting authority', (kind) => {
  let h: Awaited<ReturnType<typeof conflictHarness>>;
  beforeEach(async () => {
    h = await conflictHarness(kind);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await h?.close();
  });

  function snapshot() {
    const input = h.reportInput();
    return [input.runId, input.peerRunId].map((runId) => h.store.getSharedRun(tenant, runId));
  }

  async function rejectWithoutMutation(input: object, code = 'STALE_ASSIGNMENT') {
    const before = snapshot();
    await expect(
      h.service.execute('conflict_report', tokens.contributor, input),
    ).rejects.toMatchObject({
      code,
    });
    expect(snapshot()).toEqual(before);
  }

  it('lets the current contributor recover a published SHIP after its review process has exited', async () => {
    const input = h.reportInput();
    const metadata = h.store.getSharedRun(tenant, input.runId)!;
    const review = metadata.coordination!.assignments.find(
      (row) => row.assignmentId === input.assignmentId,
    )!;
    // Publication recovery has no live review process. Its separate authority is
    // the current contributor session plus exact accepted and published pins.
    review.sessionId = 'retired-review-session';
    review.generation += 1;
    review.processInstanceId = 'exited-review-process';
    review.tokenHash = 'f'.repeat(64);
    h.store.putSharedRun(metadata);
    await rejectWithoutMutation(input);

    const recovery = h.recoveryInput();
    const result = await h.service.execute('conflict_report', tokens.contributor, recovery);
    expect(await h.service.execute('conflict_report', tokens.contributor, recovery)).toEqual(
      result,
    );
    for (const [runId, peerRunId] of [
      [input.runId, input.peerRunId],
      [input.peerRunId, input.runId],
    ])
      expect(h.store.getSharedRun(tenant, runId!)!.crossCrewConflictWarnings).toEqual([
        { peerRunId, paths: input.paths, reportedAt: h.clock.now().toISOString() },
      ]);
  });

  it('derives cleared legacy recheck publication pins from the original source attempt', async () => {
    const input = { ...h.recoveryInput(), attempt: h.task.attempt + 1 };
    const metadata = h.store.getSharedRun(tenant, input.runId)!;
    const coordination = metadata.coordination!;
    const task = { ...h.task, attempt: input.attempt };
    const producer = coordination.assignments.find(
      (row) => row.assignmentId === h.producer.assignmentId,
    )!;
    producer.state = 'fenced';
    const review = { ...h.review, assignmentId: 'recheck-review', attempt: task.attempt };
    coordination.assignments.push(review);
    const ship = { ...h.ship, id: 'recheck-ship', attempt: task.attempt };
    h.store.insertReview(ship);
    coordination.reviewBindings.push({
      ...coordination.reviewBindings[0]!,
      reviewId: ship.id,
      assignmentId: review.assignmentId,
      attempt: task.attempt,
    });
    const profileDigest = hash('recheck-profile');
    const policyDigest = hash('recheck-policy');
    const requiredChecksDigest = hash(
      canonicalCrewPayload([
        { checkId: 'test', stage: 'review', profileVersion: '1.0', profileDigest },
      ]),
    );
    const target = {
      kind: 'candidate' as const,
      scopeId: input.scopeId,
      runId: input.runId,
      taskId: task.id,
      workAttempt: h.task.attempt,
      originalProducerMemberId: producer.memberId,
      originalProducerUserId: producer.userId,
      baseSha: input.baseSha,
      commitSha: input.reviewedSha,
      treeSha: 'd'.repeat(40),
      sourceDigest: input.sourceDigest,
    };
    metadata.effectiveVerificationPolicy = {
      policyVersion: '1.0',
      policyDigest,
      checks: { test: { profileVersion: '1.0', profileDigest } },
      rules: [],
      stageChecks: { work: [], review: ['test'], qa: [] },
    };
    const now = h.clock.now().toISOString();
    coordination.verificationJobs = [
      {
        jobId: 'recheck-job',
        scopeId: input.scopeId,
        runId: input.runId,
        stage: 'review',
        target,
        checkId: 'test',
        profileVersion: '1.0',
        profileDigest,
        policyDigest,
        inputsDigest: hash('inputs'),
        inputDigest: hash('input'),
        requiredChecksDigest,
        eligibilityGeneration: 1,
        state: 'passed',
        latestGeneration: 1,
        generations: [],
        recovery: { replacementsUsed: 0, maxReplacements: 1, failedEnvironments: [] },
        transferKey: 'recheck-transfer',
        createdAt: now,
        updatedAt: now,
      },
    ];
    coordination.verificationBundles = [
      {
        transferKey: 'recheck-transfer',
        bundleDigest: hash('bundle'),
        scopeId: input.scopeId,
        runId: input.runId,
        stage: 'review',
        target,
        createdAt: now,
      },
    ];
    coordination.legacyVerificationRechecks = [
      {
        recheckId: 'legacy-recheck',
        requestId: 'legacy-recheck-request',
        scopeId: input.scopeId,
        runId: input.runId,
        taskId: task.id,
        sourceAttempt: h.task.attempt,
        currentTaskAttempt: task.attempt,
        priorReviewId: h.ship.id,
        priorProducerAssignmentId: producer.assignmentId,
        originalProducerMemberId: producer.memberId,
        originalProducerUserId: producer.userId,
        baseSha: target.baseSha,
        commitSha: target.commitSha,
        treeSha: target.treeSha,
        sourceDigest: input.sourceDigest,
        checksDigest: review.checksDigest!,
        policyDigest,
        requiredChecksDigest,
        requiredChecks: ['test'],
        transferKey: 'recheck-transfer',
        verificationJobIds: ['recheck-job'],
        state: 'cleared',
        clearedByReviewId: ship.id,
        confirmedByUserId: 'operator',
        confirmedByCredentialId: 'operator',
        confirmVerificationOnly: true,
        createdAt: now,
        updatedAt: now,
      },
    ];
    expect(boundRecheckForTaskReview({ metadata, task, mode: 'cleared' })).toBeDefined();
    h.store.updateTask(task);
    h.store.putSharedRun(metadata);
    expect(
      h.store.getTaskAttemptGit(tenant, input.runId, input.taskId, input.attempt),
    ).toBeUndefined();

    await expect(
      h.service.execute('conflict_report', tokens.contributor, input),
    ).resolves.toMatchObject({
      runId: input.runId,
      peerRunId: input.peerRunId,
      paths: input.paths,
    });
    await rejectWithoutMutation(
      { ...input, requestId: 'caller-source-attempt', sourceAttempt: 0 },
      'BAD_REQUEST',
    );
  });

  it.each(['assignmentId', 'processInstanceId', 'token'] as const)(
    'does not accept an ambiguous recovery identity containing %s',
    async (field) => {
      const report = h.reportInput();
      await rejectWithoutMutation({ ...h.recoveryInput(), [field]: report[field] }, 'BAD_REQUEST');
    },
  );

  it.each(['generation', 'sessionId'] as const)('rejects a stale recovery %s', async (field) => {
    const input = h.recoveryInput();
    await rejectWithoutMutation({
      ...input,
      [field]: field === 'generation' ? input.generation + 1 : 'old-session',
    });
  });

  it.each(['inactive session', 'expired session', 'revoked grant', 'planner-only role'])(
    'requires current scoped publication recovery authority: %s',
    async (reason) => {
      const input = h.recoveryInput();
      const session = h.store.getSharedSession(tenant, input.sessionId)!;
      if (reason === 'inactive session') session.status = 'fenced';
      if (reason === 'expired session') session.expiresAt = '2020-01-01T00:00:00.000Z';
      if (reason === 'planner-only role') session.roles = ['planner'];
      h.store.putSharedSession(session);
      if (reason === 'revoked grant') {
        const grant = h.store.getSharedGrant(tenant, input.scopeId, session.poolId)!;
        h.store.putSharedGrant({ ...grant, enabled: false });
      }
      await rejectWithoutMutation(
        input,
        reason.endsWith('session') ? 'STALE_ASSIGNMENT' : 'FORBIDDEN',
      );
    },
  );

  it.each(['sourceDigest', 'baseSha', 'reviewedSha', 'integratedSha'] as const)(
    'rejects recovery with an unconfirmed %s',
    async (field) => {
      await rejectWithoutMutation({
        ...h.recoveryInput(),
        [field]: 'f'.repeat(field === 'sourceDigest' ? 64 : 40),
      });
    },
  );

  it.each(['unpublished', 'changed branch tip', 'wrong branch', 'stale task attempt'])(
    'rejects recovery when publication is no longer authoritative: %s',
    async (reason) => {
      const input = h.recoveryInput();
      if (reason === 'unpublished') {
        const git = h.store.getTaskAttemptGit(tenant, input.runId, input.taskId, input.attempt)!;
        h.store.upsertTaskAttemptGit({ ...git, integratedSha: null });
      } else if (reason === 'stale task attempt') {
        const task = h.store.getTask(tenant, input.taskId)!;
        h.store.updateTask({ ...task, attempt: task.attempt + 1 });
      } else {
        const pin = h.store.getRunGitState(tenant, input.runId)!;
        h.store.upsertRunGitState({
          ...pin,
          ...(reason === 'changed branch tip'
            ? { integrationSha: 'e'.repeat(40) }
            : { integrationBranch: 'postbox/run-unrelated' }),
        });
      }
      await rejectWithoutMutation(input);
    },
  );

  it.each(['review binding', 'review receipt', 'evidence', 'completed outcome', 'completed task'])(
    'requires a durable accepted SHIP with %s',
    async (missing) => {
      const input = h.recoveryInput();
      const metadata = h.store.getSharedRun(tenant, input.runId)!;
      const coordination = metadata.coordination!;
      if (missing === 'review binding') coordination.reviewBindings = [];
      if (missing === 'evidence')
        for (const outcome of coordination.outcomes) outcome.artifacts = [];
      if (missing === 'completed outcome') coordination.outcomes = [];
      if (missing === 'completed task') {
        const task = h.store.getTask(tenant, input.taskId)!;
        h.store.updateTask({ ...task, state: 'in_progress' });
      }
      if (missing === 'review receipt') vi.spyOn(h.store, 'listReviewsForTask').mockReturnValue([]);
      h.store.putSharedRun(metadata);
      await rejectWithoutMutation(input);
    },
  );

  it.each(['source', 'peer'] as const)(
    'rejects mismatched tenant metadata on the %s run before any side effects',
    async (side) => {
      const input = h.recoveryInput();
      const runId = side === 'source' ? input.runId : input.peerRunId;
      const read = h.store.getSharedRun.bind(h.store);
      vi.spyOn(h.store, 'getSharedRun').mockImplementation((tenantId, id) => {
        const row = read(tenantId, id);
        return id === runId && row ? { ...row, tenantId: 'shared:foreign' } : row;
      });
      const before = snapshot();
      await expect(
        h.service.execute('conflict_report', tokens.contributor, input),
      ).rejects.toBeDefined();
      expect(snapshot()).toEqual(before);
    },
  );

  it.each(['source', 'peer'] as const)(
    'rejects mismatched native tenant on the %s run before any side effects',
    async (side) => {
      const input = h.recoveryInput();
      const runId = side === 'source' ? input.runId : input.peerRunId;
      const read = h.store.getCrewRun.bind(h.store);
      vi.spyOn(h.store, 'getCrewRun').mockImplementation((tenantId, id) => {
        const row = read(tenantId, id);
        return id === runId && row ? { ...row, tenantId: 'shared:foreign' } : row;
      });
      const before = snapshot();
      await expect(
        h.service.execute('conflict_report', tokens.contributor, input),
      ).rejects.toBeDefined();
      expect(snapshot()).toEqual(before);
    },
  );

  it('rejects a peer in another authenticated scope without writing bilateral metadata', async () => {
    const input = h.recoveryInput();
    const peer = h.store.getSharedRun(tenant, input.peerRunId)!;
    h.store.putSharedRun({ ...peer, scopeId: 'other-scope' });
    const before = snapshot();
    await expect(
      h.service.execute('conflict_report', tokens.contributor, input),
    ).rejects.toBeDefined();
    expect(snapshot()).toEqual(before);
  });

  it('cannot address a real peer record in another tenant even when its scope ID matches', async () => {
    const input = h.recoveryInput();
    const peer = h.store.getSharedRun(tenant, input.peerRunId)!;
    const native = h.store.getCrewRun(tenant, input.peerRunId)!;
    const foreignTenant = 'shared:foreign';
    const foreignRunId = 'foreign-peer';
    h.store.insertTenant({
      id: foreignTenant,
      name: 'Foreign collaboration',
      createdAt: h.clock.now().toISOString(),
    });
    h.store.insertCrewRun({ ...native, id: foreignRunId, tenantId: foreignTenant });
    h.store.putSharedRun({ ...peer, runId: foreignRunId, tenantId: foreignTenant });
    const before = snapshot();
    const foreignBefore = h.store.getSharedRun(foreignTenant, foreignRunId);
    await expect(
      h.service.execute('conflict_report', tokens.contributor, {
        ...input,
        peerRunId: foreignRunId,
      }),
    ).rejects.toBeDefined();
    expect(snapshot()).toEqual(before);
    expect(h.store.getSharedRun(foreignTenant, foreignRunId)).toEqual(foreignBefore);
  });

  it('rejects a task whose native run differs from the accepted metadata', async () => {
    const input = h.recoveryInput();
    const read = h.store.getTask.bind(h.store);
    vi.spyOn(h.store, 'getTask').mockImplementation((tenantId, id) => {
      const row = read(tenantId, id);
      return id === input.taskId && row ? { ...row, crewRunId: input.peerRunId } : row;
    });
    await rejectWithoutMutation(input);
  });

  it('rejects a SHIP receipt from another tenant even when its ID matches the binding', async () => {
    const input = h.recoveryInput();
    const read = h.store.listReviewsForTask.bind(h.store);
    vi.spyOn(h.store, 'listReviewsForTask').mockImplementation((taskId) =>
      read(taskId).map((review) => ({ ...review, tenantId: 'shared:foreign' })),
    );
    await rejectWithoutMutation(input);
  });
});
