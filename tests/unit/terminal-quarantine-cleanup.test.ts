import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import type {
  SharedAssignmentRecord,
  SharedCredential,
  SharedRunRecord,
  SharedSessionRecord,
  SharedVerificationJobGeneration,
  SharedVerificationJobRecord,
} from '../../src/domain/shared';
import type { CrewRun } from '../../src/domain/types';
import { buildServices } from '../../src/services/container';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { SharedLeases } from '../../src/services/shared/shared-leases';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const tenantId = 'shared:terminal-cleanup';
const runId = 'run';
const scopeId = 'scope';
const old = '2026-01-01T00:00:00.000Z';
const now = '2026-01-02T00:00:00.000Z';
const future = '2026-01-03T00:00:00.000Z';
const stores: SqliteStore[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
});

function assignment(
  kind: SharedAssignmentRecord['kind'],
  state: SharedAssignmentRecord['state'],
): SharedAssignmentRecord {
  const id = `${kind}-${state}`;
  return {
    assignmentId: id,
    kind,
    runId,
    scopeId,
    planningAttempt: 0,
    taskId: 'task',
    attempt: 0,
    credentialId: 'runner',
    userId: 'contributor',
    poolId: 'pool',
    hostId: 'host',
    agentId: 'agent',
    sessionId: 'session',
    generation: 1,
    memberId: `member-${id}`,
    workspaceId: `workspace-${id}`,
    tokenHash: 'lease-hash',
    processInstanceId: 'process',
    leaseRevision: 0,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: future,
    renewBy: future,
    noProgressDeadlineAt: future,
    continuousDeadlineAt: future,
    state,
    requiredChecks: ['test'],
    createdAt: old,
    updatedAt: old,
    invitationMessageId: `invitation-${id}`,
  };
}

function generation(
  number: number,
  state: SharedVerificationJobGeneration['state'],
): SharedVerificationJobGeneration {
  return {
    generation: number,
    leaseId: `verification-lease-${number}`,
    credentialId: 'runner',
    userId: 'contributor',
    poolId: 'pool',
    hostId: 'host',
    agentId: 'agent',
    sessionId: 'session',
    sessionGeneration: 1,
    processInstanceId: 'process',
    workspaceId: `verification-workspace-${number}`,
    tokenHash: 'token-hash',
    claimNonceHash: 'nonce-hash',
    leaseRevision: 0,
    renewSequence: 0,
    leaseExpiresAt: future,
    renewBy: future,
    noProgressDeadlineAt: future,
    continuousDeadlineAt: future,
    probeDigest: 'probe-digest',
    environmentId: 'environment',
    attemptFingerprint: 'fingerprint',
    state,
    createdAt: old,
    updatedAt: old,
  };
}

function job(
  state: SharedVerificationJobRecord['state'],
  generations: SharedVerificationJobGeneration[],
): SharedVerificationJobRecord {
  return {
    jobId: `job-${state}`,
    runId,
    scopeId,
    stage: 'qa',
    target: {
      kind: 'integrated_qa',
      scopeId,
      runId,
      qaAttempt: 0,
      integratedCommitSha: 'a'.repeat(40),
      integratedTreeSha: 'b'.repeat(40),
    },
    checkId: 'test',
    profileVersion: '1',
    profileDigest: 'profile-digest',
    policyDigest: 'policy-digest',
    inputsDigest: 'inputs-digest',
    inputDigest: 'input-digest',
    requiredChecksDigest: 'checks-digest',
    eligibilityGeneration: 1,
    state,
    latestGeneration: generations.at(-1)?.generation ?? 0,
    generations,
    recovery: { replacementsUsed: 0, maxReplacements: 3, failedEnvironments: [] },
    createdAt: old,
    updatedAt: old,
  };
}

function fixture(state: CrewRun['state'] = 'executing') {
  const store = new SqliteStore(':memory:');
  stores.push(store);
  const clock = new FakeClock(new Date(now));
  store.insertTenant({ id: tenantId, name: tenantId, createdAt: old });
  store.insertCrewRun({
    id: runId,
    tenantId,
    brief: 'Terminal lease cleanup',
    workingContext: { repoPath: '/tmp/terminal-cleanup', isolation: 'worktree' },
    config: { mode: 'autonomous', workerConcurrency: 8, reviewIterationCap: 3, models: {} },
    state,
    summary: null,
    createdAt: old,
    updatedAt: old,
  });
  const session: SharedSessionRecord = {
    tenantId,
    scopeId,
    sessionId: 'session',
    actorId: 'runner-actor',
    credentialId: 'runner',
    userId: 'contributor',
    poolId: 'pool',
    hostId: 'host',
    agentId: 'agent',
    bootId: 'boot',
    provider: 'test',
    runnerType: 'cli',
    generation: 1,
    roles: ['planner', 'worker', 'reviewer', 'qa'],
    capabilities: [],
    workspaceIds: [],
    maxConcurrent: 16,
    status: 'active',
    expiresAt: future,
    activity: 'Ready',
    createdAt: old,
    updatedAt: old,
  };
  store.putSharedSession(session);
  const assignments = (['planning', 'work', 'review', 'qa'] as const).flatMap((kind) => [
    assignment(kind, 'active'),
    assignment(kind, 'suspect'),
  ]);
  const verificationJobs = [
    job('pending', []),
    job('leased', [generation(1, 'suspect'), generation(2, 'active')]),
    job('suspect', [generation(3, 'suspect')]),
    job('passed', [generation(4, 'passed')]),
  ];
  const metadata: SharedRunRecord = {
    tenantId,
    scopeId,
    runId,
    parentIssueId: 'issue',
    planningAttempt: 0,
    planningState: 'suspect',
    projectionState: 'confirmed',
    taskLabels: {},
    memberIdentities: [],
    coordination: {
      coordinatorActorId: 'coordinator',
      assignments,
      invitations: [],
      outcomes: [],
      reviewBindings: [],
      recoveries: [],
      invitationGeneration: 0,
      verificationJobs,
      quarantines: [
        ...assignments
          .filter((entry) => entry.state === 'suspect')
          .map((entry) => ({
            assignmentId: entry.assignmentId,
            scopeId,
            poolId: entry.poolId,
            hostId: entry.hostId,
            workspaceId: entry.workspaceId,
            reason: 'explicit recovery required',
          })),
        {
          assignmentId: 'vjob:job-suspect:g3',
          scopeId,
          poolId: 'pool',
          hostId: 'host',
          workspaceId: 'verification-workspace-3',
          reason: 'explicit recovery required',
          recordKind: 'verification_job',
          jobId: 'job-suspect',
          generation: 3,
        },
      ],
    },
  };
  for (const entry of assignments)
    store.insertCrewMember({
      id: entry.memberId,
      tenantId,
      crewRunId: runId,
      role: entry.kind === 'planning' ? 'planner' : entry.kind,
      bbThreadId: null,
      state: 'active',
      lastHeartbeatAt: old,
      currentActivity: 'Working',
      createdAt: old,
    });
  store.putSharedRun(metadata);
  const unused = (): never => {
    throw new Error('lease observation must not invoke claim collaborators');
  };
  const syncAlerts = vi.fn(() => false);
  const leases = new SharedLeases(
    store,
    clock,
    {},
    tenantId,
    { register: unused },
    { send: unused },
    {
      authenticate: unused,
      authorized: unused,
      boundRun: unused,
      currentSession: unused,
      grant: unused,
      replay: unused,
      role: unused,
      hasRole: unused,
      eligible: unused,
      waitingCandidateBaseContext: unused,
      designAuthorization: unused,
      assignmentArtifacts: unused,
      assignmentView: unused,
      buildC3WorkHeaderLine: unused,
      isEvidenceOnlyTask: unused,
      prerequisites: unused,
      outcomeFor: unused,
      independentQa: unused,
      requiredChecks: unused,
      changes: unused,
      syncVerificationAlertIntentsInTx: syncAlerts,
      retireInvitation: unused,
      notify: unused,
    },
  );
  const read = () => store.getSharedRun(tenantId, runId)!;
  const observe = () => store.transaction(() => leases.observeLeases(read()));
  return { store, clock, metadata, leases, read, observe, syncAlerts };
}

const deliveryPr = {
  runId,
  prNumber: 1,
  prUrl: 'https://github.com/owner/repository/pull/1',
  headBranch: 'delivery',
  headSha: 'a'.repeat(40),
  baseBranch: 'main',
  updatedAt: old,
  mergedAt: old,
};

describe('terminal lease and quarantine cleanup', () => {
  it.each([
    { name: 'done', state: 'done', patch: {}, absent: false },
    { name: 'delivered', state: 'executing', patch: { stage: 'delivered' }, absent: false },
    { name: 'merged delivery', state: 'executing', patch: { deliveryPr }, absent: false },
    {
      name: 'merged delivery with completed planning and unfinished QA',
      state: 'executing',
      patch: { deliveryPr, planningState: 'complete', qaState: 'in_qa' },
      absent: false,
    },
    {
      name: 'absent run with delivered stage',
      state: 'executing',
      patch: { stage: 'delivered' },
      absent: true,
    },
    {
      name: 'absent run with merged delivery',
      state: 'executing',
      patch: { deliveryPr },
      absent: true,
    },
    {
      name: 'absent run with merged delivery and unfinished QA',
      state: 'executing',
      patch: { deliveryPr, planningState: 'complete', qaState: 'in_qa' },
      absent: true,
    },
    { name: 'stopped', state: 'stopped', patch: {}, absent: false },
  ] satisfies Array<{
    name: string;
    state: CrewRun['state'];
    patch: Partial<SharedRunRecord>;
    absent: boolean;
  }>)('persists cleanup and releases capacity for $name', ({ state, patch, absent }) => {
    const f = fixture(state);
    Object.assign(f.metadata, patch);
    f.store.putSharedRun(f.metadata);
    if (absent) vi.spyOn(f.store, 'getCrewRun').mockReturnValue(undefined);
    const getRun = vi.spyOn(f.store, 'getCrewRun');
    const save = vi.spyOn(f.store, 'putSharedRun');
    expect(f.leases.heldCapacityUnits({ runId })).toBe(11);

    f.observe();

    const cleaned = f.read();
    expect(getRun).toHaveBeenCalledWith(tenantId, runId);
    expect(cleaned.planningState).toBe(state === 'stopped' ? 'suspect' : 'complete');
    for (const entry of cleaned.coordination!.assignments) {
      expect(entry.state).toBe(
        entry.kind === 'planning' && state !== 'stopped' ? 'completed' : 'fenced',
      );
      expect(entry.updatedAt).toBe(now);
      expect(f.store.getCrewMember(tenantId, entry.memberId)?.state).toBe('finished');
    }
    const jobs = cleaned.coordination!.verificationJobs!;
    for (const entry of jobs.slice(0, 3)) {
      expect(entry.state).toBe('superseded');
      expect(entry.updatedAt).toBe(now);
      for (const gen of entry.generations) {
        expect(gen.state).toBe('fenced');
        expect(gen.updatedAt).toBe(now);
      }
    }
    expect(jobs[3]).toEqual(f.metadata.coordination!.verificationJobs![3]);
    expect(cleaned.coordination!.quarantines).toEqual([]);
    expect(f.leases.heldCapacityUnits({ runId })).toBe(0);
    expect(f.leases.heldCapacityUnits({ poolId: 'pool', hostId: 'host' })).toBe(0);
    expect(save).toHaveBeenCalledTimes(1);
    expect(f.syncAlerts).not.toHaveBeenCalled();

    f.clock.advanceMs(60_000);
    f.observe();
    expect(f.read()).toEqual(cleaned);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it.each(['done', 'stopped'] as const)('persists quarantine-only cleanup for %s', (state) => {
    const f = fixture(state);
    f.metadata.planningState = 'complete';
    f.metadata.coordination!.assignments = [];
    f.metadata.coordination!.verificationJobs = [];
    f.store.putSharedRun(f.metadata);
    const save = vi.spyOn(f.store, 'putSharedRun');
    f.observe();
    expect(f.read().coordination!.quarantines).toEqual([]);
    expect(save).toHaveBeenCalledTimes(1);
    f.observe();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('preserves already-ended assignments, generations, and inactive members', () => {
    const f = fixture('done');
    const ended = [
      assignment('planning', 'completed'),
      assignment('review', 'reviewed'),
      assignment('work', 'fenced'),
    ];
    f.metadata.coordination!.assignments.push(...ended);
    const dead = f.store.getCrewMember(tenantId, 'member-work-active')!;
    f.store.updateCrewMember({ ...dead, state: 'dead', currentActivity: 'already retired' });
    f.store.putSharedRun(f.metadata);
    f.observe();
    expect(f.read().coordination!.assignments.slice(-3)).toEqual(ended);
    expect(f.store.getCrewMember(tenantId, dead.id)).toEqual({
      ...dead,
      state: 'dead',
      currentActivity: 'already retired',
    });
  });

  it.each(['planning', 'executing', 'reviewing', 'paused', 'failed', undefined] as const)(
    'retains reconnect quarantine and held capacity for an expired %s run',
    (state) => {
      const f = fixture(state ?? 'executing');
      if (state === undefined) vi.spyOn(f.store, 'getCrewRun').mockReturnValue(undefined);
      f.metadata.deliveryPr = { ...deliveryPr, mergedAt: undefined };
      for (const entry of f.metadata.coordination!.assignments) entry.leaseExpiresAt = old;
      for (const entry of f.metadata.coordination!.verificationJobs!)
        for (const gen of entry.generations) gen.leaseExpiresAt = old;
      f.store.putSharedRun(f.metadata);
      const existingQuarantines = structuredClone(f.metadata.coordination!.quarantines);
      f.observe();
      const observed = f.read();
      expect(observed.planningState).toBe('suspect');
      expect(observed.coordination!.assignments.every((entry) => entry.state === 'suspect')).toBe(
        true,
      );
      expect(observed.coordination!.verificationJobs![1]!.state).toBe('suspect');
      expect(
        observed.coordination!.verificationJobs![1]!.generations.every(
          (gen) => gen.state === 'suspect',
        ),
      ).toBe(true);
      expect(observed.coordination!.quarantines).toEqual(
        expect.arrayContaining(existingQuarantines),
      );
      expect(observed.coordination!.quarantines).toHaveLength(existingQuarantines.length + 5);
      expect(observed.coordination!.quarantines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            assignmentId: 'planning-active',
            reason: expect.stringContaining('explicit recovery required'),
          }),
          expect.objectContaining({
            assignmentId: 'vjob:job-leased:g2',
            recordKind: 'verification_job',
            reason: expect.stringContaining('explicit recovery required'),
          }),
        ]),
      );
      expect(f.leases.heldCapacityUnits({ runId })).toBe(11);
      expect(f.store.listCrewMembers(runId).every((member) => member.state === 'active')).toBe(
        true,
      );
      expect(f.syncAlerts).toHaveBeenCalled();
      // Reconnecting the original host does not release suspect leases or their quarantines.
      f.store.putSharedSession({
        ...f.store.getSharedSession(tenantId, 'session')!,
        generation: 2,
        updatedAt: now,
      });
      f.observe();
      expect(f.read()).toEqual(observed);
      expect(f.leases.heldCapacityUnits({ runId })).toBe(11);
    },
  );

  it('keeps current leases active on an unfinished run', () => {
    const f = fixture();
    const save = vi.spyOn(f.store, 'putSharedRun');
    f.observe();
    expect(f.read()).toEqual(f.metadata);
    expect(f.leases.heldCapacityUnits({ runId })).toBe(11);
    expect(save).not.toHaveBeenCalled();
  });

  it('persists operator cancellation cleanup before any subsequent observation', async () => {
    const f = fixture();
    const token = 'terminal-cleanup-operator';
    const credential: SharedCredential = {
      id: 'operator',
      audience: 'shared-v1',
      tokenHash: createHash('sha256').update(token).digest('hex'),
      userId: 'operator',
      poolId: null,
      scopeIds: [scopeId],
      repositories: [{ installationId: '1', repositoryId: '2' }],
      permissions: ['operator'],
      roles: [],
      capabilities: [],
      workspaces: [],
      maxConcurrent: 16,
      expiresAt: future,
      revokedAt: null,
    };
    const services = buildServices(
      {
        ...loadConfig({ AUTH_MODE: 'local' }),
        listenerProfile: 'shared',
        shared: {
          collaborationId: 'terminal-cleanup',
          keyId: 'key',
          replayKey: Buffer.alloc(32, 7),
          credentials: [credential],
          verifyRepository: async (identity) => identity,
        },
      },
      f.store,
      f.clock,
    );
    f.store.putSharedScope({
      tenantId,
      scopeId,
      revision: 1,
      integrationId: 'integration',
      installationId: '1',
      repositoryId: '2',
      owner: 'owner',
      repository: 'repository',
      eligibleLabel: 'crew',
      allowedPoolIds: ['pool'],
      plannerPoolIds: ['pool'],
      requiredChecks: ['test'],
      maxConcurrent: 16,
      enabled: true,
      acceptedDesignReceiptId: 'design',
      createdAt: old,
      updatedAt: old,
    });
    f.metadata.coordination!.invitations.push({
      messageId: 'outstanding-invitation',
      mailboxActorId: 'mailbox',
      kind: 'work',
      state: 'active',
      eligibilityGeneration: 0,
    });
    f.store.putSharedRun(f.metadata);
    const operator = new FactoryOperatorService(services);
    const observe = vi.spyOn(SharedLeases.prototype, 'observeLeases');
    const save = vi.spyOn(f.store, 'putSharedRun');
    expect(f.leases.heldCapacityUnits({ runId })).toBe(11);
    const result = await operator.execute(
      'factory_run_control',
      token,
      { runId, action: 'cancel' },
      'cancel-terminal-cleanup',
    );
    expect(result.state).toBe('stopped');
    expect(f.store.getCrewRun(tenantId, runId)?.state).toBe('stopped');
    const cancelled = f.read();
    expect(
      cancelled.coordination!.assignments.every(
        (entry) => entry.state === 'fenced' && entry.updatedAt === now,
      ),
    ).toBe(true);
    expect(cancelled.coordination!.invitations[0]!.state).toBe('retired');
    expect(cancelled.coordination!.quarantines).toEqual([]);
    for (const entry of cancelled.coordination!.verificationJobs!.slice(0, 3)) {
      expect(entry.state).toBe('superseded');
      expect(entry.updatedAt).toBe(now);
      expect(
        entry.generations.every((gen) => gen.state === 'fenced' && gen.updatedAt === now),
      ).toBe(true);
    }
    expect(cancelled.coordination!.verificationJobs![3]).toEqual(
      f.metadata.coordination!.verificationJobs![3],
    );
    expect(f.leases.heldCapacityUnits({ runId })).toBe(0);
    expect(f.store.listCrewMembers(runId).every((member) => member.state !== 'active')).toBe(true);
    expect(observe).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(1);
    f.clock.advanceMs(60_000);
    await operator.execute(
      'factory_run_control',
      token,
      { runId, action: 'cancel' },
      'cancel-terminal-cleanup-again',
    );
    expect(f.read()).toEqual(cancelled);
    expect(save).toHaveBeenCalledTimes(1);
  });
});
