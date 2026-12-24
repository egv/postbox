import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitHubIssue } from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import { normalizeSharedRole } from '../../src/domain/shared';
import type * as Coordination from '../../src/domain/shared';
import type { CrewRun, Task } from '../../src/domain/types';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import {
  SharedProjection,
  type SharedProjectionCollaborators,
} from '../../src/services/shared/shared-projection';
import { MemoryStore } from '../../src/store/memory';
import { canonicalCrewPayload } from '../../src/store/store';

const tenantId = 'shared:projection';
const now = '2026-12-24T12:00:00.000Z';
const future = '2026-12-24T13:00:00.000Z';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function fixture(missionControlUrl = 'https://control.example/app/?secret=hidden#private') {
  const store = new MemoryStore();
  stores.push(store);
  const clock = new FakeClock(new Date(now));
  const scope: Coordination.SharedScopeRecord = {
    tenantId,
    scopeId: 'scope',
    installationId: '1',
    repositoryId: '2',
    owner: 'owner',
    repository: 'repo',
    integrationId: 'integration',
    eligibleLabel: 'crew',
    allowedPoolIds: ['pool'],
    plannerPoolIds: ['pool'],
    requiredChecks: [],
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  const credential: Coordination.SharedCredential = {
    id: 'credential',
    audience: 'shared-v1',
    tokenHash: 'token',
    userId: 'user',
    poolId: 'pool',
    scopeIds: ['scope'],
    permissions: ['operator'],
    repositories: [{ installationId: '1', repositoryId: '2' }],
    roles: ['worker'],
    capabilities: [],
    workspaces: [{ id: 'workspace', repositoryId: '2', isolation: 'isolated' }],
    maxConcurrent: 2,
    expiresAt: future,
    revokedAt: null,
  };
  const principal: Coordination.SharedPrincipal = {
    credentialId: credential.id,
    userId: credential.userId,
    poolId: 'pool',
    tenantId,
  };
  const assignment: Coordination.SharedAssignmentRecord = {
    assignmentId: 'assignment',
    kind: 'work',
    runId: 'run',
    scopeId: 'scope',
    taskId: 'task',
    attempt: 1,
    credentialId: credential.id,
    userId: 'user',
    poolId: 'pool',
    hostId: 'host',
    agentId: 'agent',
    sessionId: 'session',
    generation: 1,
    memberId: 'member',
    workspaceId: 'workspace',
    tokenHash: 'token',
    processInstanceId: 'process',
    leaseRevision: 1,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: future,
    renewBy: future,
    noProgressDeadlineAt: future,
    continuousDeadlineAt: future,
    state: 'active',
    requiredChecks: [],
    createdAt: now,
    updatedAt: now,
    invitationMessageId: 'invitation',
  };
  const metadata: Coordination.SharedRunRecord = {
    tenantId,
    scopeId: 'scope',
    runId: 'run',
    parentIssueId: 'issue',
    planningAttempt: 1,
    planningState: 'complete',
    projectionState: 'confirmed',
    taskLabels: {
      task: {
        key: 'task',
        title: 'Build *feature*',
        capabilities: [],
        reviewCapabilities: [],
        integration: false,
      },
    },
    memberIdentities: [],
    projection: {
      parentIssueNumber: 7,
      tasks: {
        task: { substantial: true, marker: 'task-marker', issueId: 'child', issueNumber: 8 },
      },
      intents: [],
    },
    coordination: {
      coordinatorActorId: 'coordinator',
      invitations: [],
      assignments: [assignment],
      outcomes: [],
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
      invitationGeneration: 1,
    },
  };
  const run: CrewRun = {
    id: 'run',
    tenantId,
    brief: 'Build\nThe requested feature',
    state: 'executing',
    workingContext: { repoPath: '/repo', isolation: 'worktree' },
    config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 1, models: {} },
    summary: null,
    createdAt: now,
    updatedAt: now,
  };
  const task: Task = {
    id: 'task',
    tenantId,
    crewRunId: 'run',
    description: 'Build',
    dependsOn: [],
    state: 'in_progress',
    claimedBy: 'member',
    attempt: 1,
    createdAt: now,
    updatedAt: now,
  };
  store.insertCrewRun(run);
  store.insertTask(task);
  store.putSharedScope(scope);
  store.putSharedRun(metadata);
  const context = (): SharedRunContext => {
    const metadata = store.getSharedRun(tenantId, 'run')!;
    return {
      metadata,
      scope,
      run: store.getCrewRun(tenantId, 'run')!,
      coordination: metadata.coordination!,
    };
  };
  const parent: GitHubIssue = {
    id: 'issue',
    number: 7,
    title: 'Build',
    body: 'The requested feature',
    labels: ['crew'],
    state: 'open',
    pullRequest: false,
    appCreator: false,
  };
  const github = {
    getIssue: vi.fn(async () => parent),
    parent: vi.fn(async () => parent),
    relation: vi.fn(async (): Promise<string[]> => []),
  };
  const adapter = github as unknown as NonNullable<Coordination.SharedConfiguration['github']>;
  const config = { github: adapter, verifyRepository: vi.fn(async () => scope) };
  const unused = () => {
    throw new Error('unexpected projection collaborator');
  };
  const overrides = {
    authenticate: vi.fn(() => ({ credential, principal })),
    asyncCredential: vi.fn(() => credential),
    boundRun: vi.fn(context),
    github: () => adapter,
    taskView: (
      _metadata: Coordination.SharedRunRecord,
      _scope: Coordination.SharedScopeRecord,
      task: Task,
    ) => ({ taskId: task.id, title: metadata.taskLabels[task.id]!.title, state: 'active' }),
    artifactAllowed: () => true,
    capabilityStarvation: () => [],
    verificationReadinessWaits: () => [],
    deliveryEnabled: () => false,
    changes: () => [],
    outcomeFor: (metadata: Coordination.SharedRunRecord, task: Task) =>
      metadata.coordination?.outcomes.find(
        (outcome) => outcome.taskId === task.id && outcome.attempt === task.attempt,
      ),
    qaCapabilitiesOf: () => ['ios-arm64'],
    hasRole: (
      authority: Pick<Coordination.SharedCredential, 'roles' | 'capabilities'>,
      role: Coordination.CanonicalSharedRole,
    ) =>
      authority.roles.map(normalizeSharedRole).includes(role) ||
      (role === 'qa' && authority.capabilities.includes('qa')),
    failDownstreamCrossCrewDependenciesInTx: vi.fn(() => false),
    notify: vi.fn(),
  };
  const collaborators: SharedProjectionCollaborators = {
    ...overrides,
    withLease: unused,
    replay: unused,
    ingestQuestionAnswers: unused,
    refreshReady: unused,
    advanceDelivery: unused,
    reconcileDeliveryPullRequest: unused,
  };
  const projection = new SharedProjection(
    store,
    clock,
    config,
    tenantId,
    collaborators,
    missionControlUrl,
  );
  return {
    store,
    clock,
    scope,
    credential,
    principal,
    task,
    parent,
    github,
    config,
    projection,
    collaborators: overrides,
    context,
  };
}

function qaWait(metadata: Coordination.SharedRunRecord) {
  const checkId = 'private-check:/tmp/provider';
  const pin = {
    profileVersion: '1',
    profileDigest: hash('profile'),
    inputsDigest: hash('inputs'),
    requiredCapabilities: ['ios-arm64'],
  };
  metadata.effectiveVerificationPolicy = {
    policyVersion: '1',
    policyDigest: hash('policy'),
    rules: [],
    checks: { [checkId]: pin },
    stageChecks: { work: [], review: [], qa: [checkId] },
  };
  metadata.qaState = 'in_qa';
  metadata.qaAttempt = 2;
  metadata.reviewedIntegrationSha = 'a'.repeat(40);
  metadata.reviewedIntegrationTreeSha = 'b'.repeat(40);
  const job: Coordination.SharedVerificationJobRecord = {
    jobId: 'current-job',
    runId: metadata.runId,
    scopeId: metadata.scopeId,
    stage: 'qa',
    target: {
      kind: 'integrated_qa',
      runId: metadata.runId,
      scopeId: metadata.scopeId,
      qaAttempt: 2,
      integratedCommitSha: metadata.reviewedIntegrationSha,
      integratedTreeSha: metadata.reviewedIntegrationTreeSha,
    },
    checkId,
    profileVersion: pin.profileVersion,
    profileDigest: pin.profileDigest,
    policyDigest: metadata.effectiveVerificationPolicy.policyDigest,
    inputsDigest: pin.inputsDigest,
    inputDigest: hash('input'),
    requiredChecksDigest: hash(
      canonicalCrewPayload([
        {
          checkId,
          stage: 'qa',
          profileVersion: pin.profileVersion,
          profileDigest: pin.profileDigest,
        },
      ]),
    ),
    eligibilityGeneration: 1,
    state: 'waiting_unavailable',
    latestGeneration: 0,
    generations: [],
    recovery: {
      replacementsUsed: 0,
      maxReplacements: 1,
      failedEnvironments: [],
      waitingSince: '2026-12-24T11:00:00.000Z',
      waitEscalatedAt: now,
      lastOutcome: 'unavailable',
      lastReason: 'runtime_unavailable',
    },
    createdAt: now,
    updatedAt: now,
  };
  metadata.coordination!.verificationJobs = [job];
  return job;
}

describe('SharedProjection direct module regressions', () => {
  it('renders escaped task text, stable update time and a sanitized Mission Control link', () => {
    const f = fixture();
    const metadata = f.context().metadata;
    metadata.reconciliation = { decisions: { scope: 'owner *decision*' } };
    metadata.projection!.intents.push({
      key: 'cleared',
      kind: 'verification_alert',
      marker: 'cleared',
      state: 'blocked',
      alertStatus: 'cleared',
      generation: 0,
      retries: 0,
      desiredRevision: 0,
      payloadHash: hash('cleared'),
    });
    expect(f.projection.dashboard(metadata, f.scope)).toBe(
      [
        'Shared crew run',
        `State: executing; planning: complete; revision: ${f.store.getCrewRevision(tenantId, 'run')}`,
        'Stage: In Dev',
        '[Mission Control](<https://control.example/app/mission-control?run=run>)',
        '',
        '| Stage | Wave | Shipped | Contributors |',
        '| --- | --- | --- | --- |',
        '| In Dev | 1 / 1 | 0 / 1 | 0 |',
        '',
        'Tasks',
        '- [ ] Build \\*feature\\* — active (attempt 1) #8',
        'Contributors',
        '- Owner decision: owner \\*decision\\*',
        `Updated: ${now}`,
      ].join('\n'),
    );
    expect(
      fixture('https://user:secret@control.example').projection.missionControlDashboard(
        'run',
        'In Dev',
        [f.task],
        ['task'],
        0,
      ),
    ).toEqual([]);
  });

  it('quarantines live assignments once on opt-out and retains quarantine when the label returns', async () => {
    const f = fixture();
    f.parent.labels = [];
    const authorize = vi.fn();
    expect(await f.projection.observeRemote('run', authorize)).toBe(false);
    expect(await f.projection.observeRemote('run', authorize)).toBe(false);
    const metadata = f.context().metadata;
    expect(metadata.projectionState).toBe('blocked');
    expect(metadata.reconciliation?.blocked).toBe('opted_out');
    expect(metadata.coordination!.assignments[0]!.state).toBe('suspect');
    expect(metadata.coordination!.quarantines).toEqual([
      expect.objectContaining({
        assignmentId: 'assignment',
        workspaceId: 'workspace',
        scopeId: 'scope',
      }),
    ]);
    expect(f.collaborators.failDownstreamCrossCrewDependenciesInTx).toHaveBeenCalledWith(
      'scope',
      'run',
      now,
    );
    expect(f.collaborators.notify).toHaveBeenCalledWith('scope');
    f.parent.labels = ['crew'];
    expect(await f.projection.observeRemote('run', authorize)).toBe(false);
    expect(f.context().metadata.reconciliation?.blocked).toBe('opted_out');
  });

  it('projects only current QA waits and ignores stale attempt, policy, checks, target and terminal records', () => {
    const f = fixture();
    const metadata = f.context().metadata;
    const job = qaWait(metadata);
    const stale = (id: string, patch: Partial<Coordination.SharedVerificationJobRecord>) => ({
      ...structuredClone(job),
      jobId: id,
      ...patch,
    });
    metadata.coordination!.verificationJobs!.push(
      stale('old-attempt', {
        target: { ...job.target, qaAttempt: 1 } as Coordination.VerificationQaIdentity,
      }),
      stale('old-policy', { policyDigest: hash('old-policy') }),
      stale('old-checks', { requiredChecksDigest: hash('old-checks') }),
      stale('old-tree', {
        target: {
          ...job.target,
          integratedTreeSha: 'c'.repeat(40),
        } as Coordination.VerificationQaIdentity,
      }),
      stale('wrong-scope', { scopeId: 'another-scope' }),
      stale('superseded', { state: 'superseded' }),
      stale('passed', { state: 'passed' }),
    );
    expect(
      f.projection.buildCurrentVerificationWaits(metadata).map((entry) => entry.jobId),
    ).toEqual(['current-job']);
    expect(f.projection.buildVerificationWaitEntries(metadata)).toEqual([
      expect.objectContaining({
        label: 'QA',
        diagnostic: expect.objectContaining({ needsTriage: true }),
      }),
    ]);
    expect(JSON.stringify(f.projection.buildVerificationWaitEntries(metadata))).not.toContain(
      job.checkId,
    );
    metadata.reconciliation = { blocked: 'repository_revoked', decisions: {} };
    expect(f.projection.buildCurrentVerificationWaits(metadata)).toEqual([]);
  });
});

describe('SharedProjection authority and alert lifecycle', () => {
  it.each(['repository', 'parent', 'child'] as const)(
    'rejects authority lost during the %s read before committing remote observations',
    async (boundary) => {
      const f = fixture();
      let permitted = true;
      const authorize = () => {
        if (!permitted) throw new PostboxError('FORBIDDEN', 'authority expired');
      };
      if (boundary === 'repository')
        f.config.verifyRepository.mockImplementation(async () => {
          permitted = false;
          return f.scope;
        });
      if (boundary === 'parent')
        f.github.getIssue.mockImplementation(async () => {
          permitted = false;
          return f.parent;
        });
      if (boundary === 'child') {
        const metadata = f.context().metadata;
        metadata.projection!.intents.push({
          key: 'child',
          kind: 'child',
          taskId: 'task',
          marker: 'child',
          state: 'confirmed',
          generation: 1,
          retries: 0,
          desiredRevision: 0,
          payloadHash: hash('child'),
        });
        f.store.putSharedRun(metadata);
        f.github.parent.mockImplementation(async () => {
          permitted = false;
          return { ...f.parent, id: 'different-parent' };
        });
      }
      await expect(f.projection.observeRemote('run', authorize)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      const after = f.context().metadata;
      expect(after.projectionState).toBe('confirmed');
      expect(after.coordination!.assignments[0]!.state).toBe('active');
      expect(after.coordination!.quarantines).toEqual([]);
      expect(after.projection!.intents.every((intent) => intent.state === 'confirmed')).toBe(true);
      expect(f.collaborators.failDownstreamCrossCrewDependenciesInTx).not.toHaveBeenCalled();
    },
  );

  it('records native relationship changes as blocked decisions without mutating task attempts', async () => {
    const f = fixture();
    const metadata = f.context().metadata;
    metadata.projection!.intents.push({
      key: 'child',
      kind: 'child',
      taskId: 'task',
      marker: 'child',
      state: 'confirmed',
      generation: 1,
      retries: 0,
      desiredRevision: 0,
      payloadHash: hash('child'),
    });
    f.store.putSharedRun(metadata);
    f.github.parent.mockResolvedValue({ ...f.parent, id: 'different-parent' });
    expect(await f.projection.observeRemote('run', () => {})).toBe(true);
    const after = f.context().metadata;
    expect(after.projection!.intents[0]).toMatchObject({ state: 'blocked', lastError: 'CONFLICT' });
    expect(after.reconciliation?.decisions.child).toBe(
      'human native parent changed; operator decision required',
    );
    expect(f.store.getTask(tenantId, 'task')).toEqual(f.task);
  });

  it('deduplicates capability alerts, suppresses the parallel timeout, and clears stale waits without clearing owner decisions', () => {
    const f = fixture();
    const metadata = f.context().metadata;
    const job = qaWait(metadata);
    metadata.ownerNeeded = true;
    metadata.waitReason = 'waiting_on_github_author';
    metadata.reconciliation = { decisions: { owner: 'clarification remains pending' } };
    expect(f.projection.syncVerificationAlertIntentsInTx(metadata, now)).toBe(true);
    expect(metadata.projectionState).toBe('pending');
    expect(metadata.projection!.intents).toHaveLength(1);
    expect(metadata.projection!.intents[0]).toMatchObject({
      kind: 'verification_alert',
      noticeKind: 'missing_capability',
      alertStatus: 'active',
    });
    expect(f.projection.syncVerificationAlertIntentsInTx(metadata, now)).toBe(false);
    job.state = 'superseded';
    expect(f.projection.syncVerificationAlertIntentsInTx(metadata, future)).toBe(true);
    expect(metadata.projection!.intents[0]).toMatchObject({
      alertStatus: 'cleared',
      clearedAt: future,
    });
    expect(f.projection.syncVerificationAlertIntentsInTx(metadata, future)).toBe(false);
    expect(metadata.ownerNeeded).toBe(true);
    expect(metadata.waitReason).toBe('waiting_on_github_author');
    expect(metadata.reconciliation.decisions).toEqual({ owner: 'clarification remains pending' });
  });
});

describe('SharedProjection candidate wait binding', () => {
  it.each(['work', 'review'] as const)(
    'requires the current %s attempt and source, and rejects completed work waits',
    (stage) => {
      const f = fixture();
      const metadata = f.context().metadata;
      const job = qaWait(metadata);
      job.stage = stage;
      metadata.effectiveVerificationPolicy!.stageChecks[stage] = [job.checkId];
      job.requiredChecksDigest = hash(
        canonicalCrewPayload([
          {
            checkId: job.checkId,
            stage,
            profileVersion: job.profileVersion,
            profileDigest: job.profileDigest,
          },
        ]),
      );
      const target: Coordination.VerificationCandidateIdentity = {
        kind: 'candidate',
        scopeId: 'scope',
        runId: 'run',
        taskId: 'task',
        workAttempt: 1,
        originalProducerMemberId: 'member',
        originalProducerUserId: 'user',
        baseSha: 'a'.repeat(40),
        commitSha: 'b'.repeat(40),
        treeSha: 'c'.repeat(40),
        sourceDigest: hash('source'),
      };
      job.target = target;
      const waiting: Coordination.SharedWaitingCandidateRecord = {
        waitingCandidateId: 'waiting',
        originalAssignmentId: 'assignment',
        originalProducerMemberId: target.originalProducerMemberId,
        originalProducerUserId: target.originalProducerUserId,
        taskId: 'task',
        workAttempt: 1,
        baseSha: target.baseSha,
        commitSha: target.commitSha,
        treeSha: target.treeSha,
        sourceDigest: target.sourceDigest,
        policyDigest: job.policyDigest,
        requiredChecks: [job.checkId],
        requiredChecksDigest: job.requiredChecksDigest,
        unavailableCheckIds: [job.checkId],
        transferKey: 'transfer',
        verificationJobIds: [job.jobId],
        resumeState: 'waiting_checks',
        createdAt: now,
        updatedAt: now,
      };
      if (stage === 'work') {
        metadata.coordination!.waitingCandidates = [waiting];
      } else {
        f.store.updateTask({ ...f.task, state: 'completed' });
        metadata.coordination!.assignments[0]!.state = 'completed';
        metadata.coordination!.outcomes.push({
          taskId: 'task',
          attempt: 1,
          assignmentId: 'assignment',
          outcome: 'completed',
          sourceDigest: target.sourceDigest,
          evidenceDigest: hash('evidence'),
          checks: [],
          checksDigest: hash('checks'),
          artifacts: [],
          completedAt: now,
        });
      }
      expect(
        f.projection.buildCurrentVerificationWaits(metadata).map((entry) => entry.jobId),
      ).toEqual([job.jobId]);
      for (const patch of [
        { workAttempt: 0 },
        { sourceDigest: hash('older-source') },
        { originalProducerUserId: 'other-user' },
      ]) {
        job.target = { ...target, ...patch };
        expect(f.projection.buildCurrentVerificationWaits(metadata)).toEqual([]);
      }
      job.target = target;
      if (stage === 'work') {
        waiting.completedAt = now;
      } else {
        f.store.updateTask({ ...f.task, state: 'in_progress' });
      }
      expect(f.projection.buildCurrentVerificationWaits(metadata)).toEqual([]);
    },
  );
});
