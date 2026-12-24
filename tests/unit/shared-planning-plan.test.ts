import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitHubIssue } from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';
import type { CrossCrewArbiter, CrossCrewDependencyTerms } from '../../src/domain/cross-crew';
import { PostboxError } from '../../src/domain/errors';
import type * as Coordination from '../../src/domain/shared';
import type { CrewRun } from '../../src/domain/types';
import type {
  SharedAssignmentContext,
  SharedRunContext,
} from '../../src/services/shared/shared-context';
import {
  SharedPlanning,
  type SharedPlanningCollaborators,
} from '../../src/services/shared/shared-planning';
import { MemoryStore } from '../../src/store/memory';
import { canonicalCrewPayload } from '../../src/store/store';

const tenantId = 'shared:planning-plan';
const now = '2026-12-24T12:00:00.000Z';
const future = '2026-12-24T13:00:00.000Z';
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
interface PlanStatus {
  runId: string;
  ownerNeeded: boolean;
  revision: number;
  taskIds: string[];
}
const task = (
  key: string,
  patch: Partial<Coordination.SharedPlanTask> = {},
): Coordination.SharedPlanTask => ({
  key,
  title: `Implement ${key}`,
  description: `Update src/${key}.ts`,
  dependsOn: [],
  substantial: true,
  integration: false,
  role: 'worker',
  capabilities: ['planner-added'],
  reviewCapabilities: ['reviewer-added'],
  ...patch,
});

function fixture(arbiters: readonly CrossCrewArbiter[] = []) {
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
    requiredChecks: ['test'],
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  const credential: Coordination.SharedCredential = {
    id: 'planner',
    audience: 'shared-v1',
    tokenHash: 'token',
    userId: 'user',
    poolId: 'pool',
    scopeIds: ['scope'],
    permissions: ['plan'],
    repositories: [{ installationId: '1', repositoryId: '2' }],
    roles: ['planner'],
    capabilities: [],
    workspaces: [{ id: 'workspace', repositoryId: '2', isolation: 'isolated' }],
    maxConcurrent: 2,
    expiresAt: future,
    revokedAt: null,
  };
  const principal: Coordination.SharedPrincipal = {
    credentialId: credential.id,
    userId: credential.userId,
    poolId: credential.poolId,
    tenantId,
  };
  const design: Coordination.SharedDesignAuthorization = {
    receiptId: 'design',
    manifestDigest: 'a'.repeat(64),
    registryRevision: 3,
    scopeId: scope.scopeId,
    runId: 'run',
    designRunId: 'design-run',
    designTaskId: 'design-task',
    designTaskAttempt: 1,
    reviewerMemberId: 'reviewer',
    decision: 'SHIP',
  };
  const session: Coordination.SharedSessionRecord = {
    tenantId,
    scopeId: scope.scopeId,
    sessionId: 'session',
    credentialId: credential.id,
    userId: credential.userId,
    poolId: 'pool',
    actorId: 'actor',
    hostId: 'host',
    agentId: 'agent',
    bootId: 'boot',
    generation: 1,
    roles: ['planner'],
    capabilities: [],
    workspaceIds: ['workspace'],
    maxConcurrent: 2,
    runnerType: 'cli',
    provider: 'test',
    expiresAt: future,
    status: 'active',
    activity: 'idle',
    createdAt: now,
    updatedAt: now,
  };
  const assignment: Coordination.SharedAssignmentRecord = {
    assignmentId: 'assignment',
    kind: 'planning',
    runId: 'run',
    scopeId: scope.scopeId,
    planningAttempt: 1,
    credentialId: credential.id,
    userId: credential.userId,
    poolId: 'pool',
    hostId: session.hostId,
    agentId: session.agentId,
    sessionId: session.sessionId,
    generation: session.generation,
    memberId: 'planner-member',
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
    designAuthorization: design,
    createdAt: now,
    updatedAt: now,
    invitationMessageId: 'invitation',
  };
  const metadata: Coordination.SharedRunRecord = {
    tenantId,
    scopeId: scope.scopeId,
    runId: 'run',
    parentIssueId: 'parent',
    planningAttempt: 1,
    planningState: 'claimed',
    projectionState: 'pending',
    taskLabels: {},
    memberIdentities: [],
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
    projection: {
      parentIssueNumber: 7,
      tasks: {},
      intents: [
        {
          key: 'dashboard',
          kind: 'dashboard',
          marker: '<!-- dashboard -->',
          state: 'pending',
          generation: 0,
          retries: 0,
          desiredRevision: 0,
          payloadHash: 'a'.repeat(64),
        },
      ],
    },
  };
  const run: CrewRun = {
    id: metadata.runId,
    tenantId,
    brief: 'Implement the approved plan',
    state: 'planning',
    workingContext: { repoPath: 'shared:2', isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
    summary: null,
    createdAt: now,
    updatedAt: now,
  };
  store.insertCrewRun(run);
  store.putSharedScope(scope);
  store.putSharedRun(metadata);
  const context = (): SharedRunContext => {
    const current = store.getSharedRun(tenantId, run.id)!;
    return {
      metadata: current,
      scope: store.getSharedScope(tenantId, scope.scopeId)!,
      run: store.getCrewRun(tenantId, run.id)!,
      coordination: current.coordination!,
    };
  };
  const issue: GitHubIssue = {
    id: 'existing',
    number: 8,
    title: 'Existing task',
    body: 'Task details',
    labels: [],
    state: 'open',
    pullRequest: false,
    appCreator: false,
  };
  const github = {
    findIssue: vi.fn(async () => issue),
    parent: vi.fn<() => Promise<GitHubIssue | undefined>>(async () => undefined),
  };
  const config: Coordination.SharedConfiguration = {
    collaborationId: 'planning-plan',
    keyId: 'key',
    replayKey: new Uint8Array(32),
    credentials: [credential],
    verifyRepository: async (repository) => repository,
    github: github as unknown as NonNullable<Coordination.SharedConfiguration['github']>,
    leasePolicy: { noProgressMs: 120_000 },
  };
  const replay: SharedPlanningCollaborators<PlanStatus>['replay'] = (
    currentCredential,
    operation,
    input,
    action,
  ) => {
    const fingerprint = canonicalCrewPayload(input);
    const previous = store.getSharedRequest(
      tenantId,
      currentCredential.id,
      operation,
      input.requestId,
    );
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new PostboxError('CONFLICT', 'request ID reused with changed payload');
      return structuredClone(previous.response) as ReturnType<typeof action>;
    }
    const response = action();
    store.putSharedRequest({
      tenantId,
      credentialId: currentCredential.id,
      operation,
      ...input,
      userId: currentCredential.userId,
      poolId: currentCredential.poolId,
      createdAt: clock.now().toISOString(),
      fingerprint,
      response,
    });
    return response;
  };
  const unused = () => {
    throw new Error('unexpected admission-only callback');
  };
  const collaborators = {
    asyncCredential: vi.fn(() => credential),
    scope: () => scope,
    github: () => config.github!,
    authorized: <T>(
      _credential: Coordination.SharedCredential,
      _scopeId: string,
      _operation: Coordination.SharedOperation,
      action: () => T,
    ) => action(),
    replay,
    boundRun: context,
    currentSession: () => session,
    currentAssignment: vi.fn(
      (
        _credential: Coordination.SharedCredential,
        _input: Coordination.SharedPlanInput,
        _kind: 'planning',
      ): SharedAssignmentContext => {
        const current = context();
        return { ...current, session, assignment: current.coordination.assignments[0]! };
      },
    ),
    designAuthorization: vi.fn(() => design),
    planningPlacement: unused,
    placementRules: vi.fn(() => []),
    placedTask: vi.fn(
      (_metadata: Coordination.SharedRunRecord, definition: Coordination.SharedPlanTask) => ({
        capabilities: [...definition.capabilities, 'placed-worker'],
        reviewCapabilities: [...definition.reviewCapabilities, 'placed-reviewer'],
        workChecks: ['work-check'],
        reviewChecks: ['review-check'],
        paths: [`src/${definition.key}.ts`],
      }),
    ),
    unionQaCapabilities: vi.fn(),
    unionQaChecks: vi.fn(),
    currentCandidateAuthority: unused,
    evaluateSessionReadiness: unused,
    held: (current: Coordination.SharedAssignmentRecord) => current.state === 'active',
    dashboard: vi.fn(() => 'Plan dashboard'),
    openQuestion: unused,
    questionBlocks: vi.fn(() => false),
    projectQuestion: unused,
    publishInvitation: unused,
    status: vi.fn(
      (
        _credential: Coordination.SharedCredential,
        input: Coordination.SharedStatusInput,
      ): PlanStatus => ({
        runId: input.runId,
        ownerNeeded: false,
        revision: store.getCrewRevision(tenantId, input.runId),
        taskIds: store.listTasks(input.runId).map((current) => current.id),
      }),
    ),
    refreshReady: vi.fn(),
  } satisfies SharedPlanningCollaborators<PlanStatus>;
  const planning = new SharedPlanning(
    store,
    clock,
    config,
    tenantId,
    { register: unused },
    collaborators,
    arbiters,
  );
  const input: Coordination.SharedPlanInput = {
    contractVersion: '1.0',
    requestId: 'plan',
    correlationId: 'correlation',
    runId: run.id,
    sessionId: session.sessionId,
    generation: session.generation,
    processInstanceId: assignment.processInstanceId,
    expectedRevision: store.getCrewRevision(tenantId, run.id),
    designManifestDigest: design.manifestDigest,
    designReviewReceiptId: design.receiptId,
    expectedDesignRegistryRevision: design.registryRevision,
    planningAttempt: 1,
    assignmentId: assignment.assignmentId,
    token: 'token',
    tasks: [task('work'), task('integration', { integration: true, dependsOn: ['work'] })],
    territory: ['src'],
    contracts: ['public-api'],
  };
  return {
    store,
    clock,
    scope,
    credential,
    principal,
    design,
    metadata,
    run,
    context,
    issue,
    github,
    collaborators,
    planning,
    input,
  };
}

const sequenceArbiter = (): CrossCrewArbiter => ({
  mode: 'hybrid',
  evaluateEvent: () => ({ kind: 'allow' }),
  evaluatePlan: (context) => {
    const local = context.blackboard.entries.find((entry) => entry.runId === context.runId)!;
    const dependentTaskId = local.tasks.find((entry) => entry.key === 'work')!.taskId;
    const terms: CrossCrewDependencyTerms = {
      dependentRunId: context.runId,
      dependentTaskId,
      upstreamRunId: 'peer',
      gitMode: 'wait_only',
    };
    return {
      kind: 'apply_pact',
      pacts: [
        {
          pactId: 'pact',
          tenantId,
          scopeId: context.scopeId,
          proposerRunId: context.runId,
          targetRunId: 'peer',
          arbiterMode: 'hybrid',
          kind: 'sequence',
          state: 'accepted',
          round: 1,
          expiresAt: future,
          terms: { reason: 'Wait for the peer contract', dependencies: [terms] },
          createdAt: now,
          updatedAt: now,
        },
      ],
      dependencies: [
        {
          ...terms,
          depId: 'dependency',
          tenantId,
          scopeId: context.scopeId,
          state: 'waiting',
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
  },
});

function addPeer(f: ReturnType<typeof fixture>) {
  f.store.insertCrewRun({ ...f.run, id: 'peer', state: 'executing' });
  f.store.putSharedRun({
    ...f.metadata,
    runId: 'peer',
    parentIssueId: 'peer-parent',
    coordination: undefined,
  });
}

describe('SharedPlanning plan orchestration', () => {
  it('replays without remote issue lookups or duplicate writes while rechecking assignment and design authority', async () => {
    const f = fixture();
    f.input.tasks[0]!.existingIssueId = f.issue.id;
    const first = await f.planning.plan('token', f.input, f.principal);
    const second = await f.planning.plan('token', f.input, f.principal);
    expect(second).toEqual(first);
    expect(f.github.findIssue).toHaveBeenCalledTimes(1);
    expect(f.github.parent).toHaveBeenCalledTimes(1);
    expect(f.collaborators.currentAssignment).toHaveBeenCalledTimes(4);
    expect(f.collaborators.designAuthorization).toHaveBeenCalledTimes(4);
    expect(f.collaborators.refreshReady).toHaveBeenCalledTimes(1);
    expect(f.store.listTasks('run')).toHaveLength(2);
    f.design.registryRevision += 1;
    await expect(f.planning.plan('token', f.input, f.principal)).rejects.toMatchObject({
      code: 'DESIGN_NOT_ACCEPTED',
    });
    expect(f.store.listTasks('run')).toHaveLength(2);
  });

  it('requires plan permission and canonical pinned design identity before issue preflight', async () => {
    const f = fixture();
    f.input.tasks[0]!.existingIssueId = f.issue.id;
    f.credential.permissions = ['operator'];
    await expect(f.planning.plan('token', f.input, f.principal)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(f.collaborators.currentAssignment).not.toHaveBeenCalled();
    f.credential.permissions = ['plan'];
    f.design.reviewerMemberId = 'replacement-reviewer';
    await expect(f.planning.plan('token', f.input, f.principal)).rejects.toMatchObject({
      code: 'DESIGN_NOT_ACCEPTED',
    });
    expect(f.github.findIssue).not.toHaveBeenCalled();
    expect(f.store.listTasks('run')).toEqual([]);
  });

  it('rechecks authority after asynchronous existing-issue lookup', async () => {
    const f = fixture();
    f.input.tasks[0]!.existingIssueId = f.issue.id;
    f.github.parent.mockImplementationOnce(async () => {
      f.credential.permissions = [];
      return undefined;
    });
    await expect(f.planning.plan('token', f.input, f.principal)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(f.collaborators.asyncCredential).toHaveBeenCalledTimes(2);
    expect(f.store.listTasks('run')).toEqual([]);
    expect(f.store.getSharedRequest(tenantId, f.credential.id, 'plan', 'plan')).toBeUndefined();
  });

  it.each(['closed', 'pull-request', 'another-parent'] as const)(
    'rejects an existing issue that is %s without committing tasks',
    async (kind) => {
      const f = fixture();
      f.input.tasks[0]!.existingIssueId = f.issue.id;
      if (kind === 'closed') f.issue.state = 'closed';
      if (kind === 'pull-request') f.issue.pullRequest = true;
      if (kind === 'another-parent')
        f.github.parent.mockResolvedValueOnce({ ...f.issue, id: 'other-parent' });
      await expect(f.planning.plan('token', f.input, f.principal)).rejects.toMatchObject({
        code: kind === 'another-parent' ? 'CONFLICT' : 'FORBIDDEN',
      });
      expect(f.store.listTasks('run')).toEqual([]);
      expect(f.store.getCrewRevision(tenantId, 'run')).toBe(f.input.expectedRevision);
    },
  );

  it('blocks a stale graph or author question before placement and task creation', async () => {
    const f = fixture();
    f.collaborators.questionBlocks.mockReturnValueOnce(true);
    await expect(f.planning.plan('token', f.input, f.principal)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'waiting on GitHub issue author',
    });
    await expect(
      f.planning.plan('token', { ...f.input, expectedRevision: -1 }, f.principal),
    ).rejects.toMatchObject({ code: 'STALE_REVISION' });
    expect(f.collaborators.placedTask).not.toHaveBeenCalled();
    expect(f.store.listTasks('run')).toEqual([]);
  });

  it('pins native task IDs across graph, placement, projections, and cross-crew obligations', async () => {
    const f = fixture([sequenceArbiter()]);
    addPeer(f);
    const result = await f.planning.plan('token', f.input, f.principal);
    const metadata = f.store.getSharedRun(tenantId, 'run')!;
    const workId = Object.entries(metadata.taskLabels).find(
      ([, label]) => label.key === 'work',
    )![0];
    const integrationId = Object.entries(metadata.taskLabels).find(
      ([, label]) => label.key === 'integration',
    )![0];
    expect(result.taskIds).toEqual(expect.arrayContaining([workId, integrationId]));
    expect([workId, integrationId]).not.toContain('work');
    expect(f.store.getTask(tenantId, integrationId)!.dependsOn).toEqual([workId]);
    expect(metadata.taskLabels[workId]).toMatchObject({
      capabilities: ['planner-added', 'placed-worker'],
      reviewCapabilities: ['reviewer-added', 'placed-reviewer'],
      workChecks: ['work-check'],
      reviewChecks: ['review-check'],
    });
    expect(
      metadata.projection!.intents.find((intent) => intent.kind === 'dependency'),
    ).toMatchObject({
      taskId: integrationId,
      dependencyId: workId,
    });
    expect(metadata.projection!.tasks[workId]!.marker).toContain(`:task:${workId}`);
    expect(f.store.listCrossCrewDependencies(tenantId, 'scope')).toMatchObject([
      { dependentTaskId: workId, upstreamRunId: 'peer', state: 'waiting' },
    ]);
    expect(f.store.listCrossCrewPacts(tenantId, 'scope')).toMatchObject([
      { decidedBy: 'cross-crew:hybrid', terms: { dependencies: [{ dependentTaskId: workId }] } },
    ]);
    expect(f.store.listTaskDecisions(tenantId, 'run')).toMatchObject([
      { taskId: workId, decisionClass: 'B', decidedBy: 'cross-crew:hybrid' },
    ]);
    expect(metadata).toMatchObject({
      planningState: 'planned',
      stage: 'in_dev',
      territory: ['src'],
      contracts: ['public-api'],
      requiredChecks: ['test'],
    });
    expect(metadata.coordination!.assignments[0]!.noProgressDeadlineAt).toBe(
      '2026-12-24T12:02:00.000Z',
    );
    expect(f.collaborators.refreshReady).toHaveBeenCalledWith(
      f.credential,
      expect.objectContaining({ run: expect.objectContaining({ id: 'run' }) }),
      'correlation',
      'plan',
    );
    expect(f.collaborators.unionQaChecks).toHaveBeenCalledWith(expect.anything(), [
      'src/work.ts',
      'src/integration.ts',
    ]);
  });

  it('rolls back graph, coordination, metadata, revision, and replay after a readiness failure', async () => {
    const f = fixture([sequenceArbiter()]);
    addPeer(f);
    const originalMetadata = f.store.getSharedRun(tenantId, 'run');
    const originalRun = f.store.getCrewRun(tenantId, 'run');
    const failure = new Error('readiness failed');
    f.collaborators.refreshReady.mockImplementationOnce(() => {
      throw failure;
    });
    await expect(f.planning.plan('token', f.input, f.principal)).rejects.toBe(failure);
    expect(f.store.listTasks('run')).toEqual([]);
    expect(f.store.listCrossCrewPacts(tenantId, 'scope')).toEqual([]);
    expect(f.store.listCrossCrewDependencies(tenantId, 'scope')).toEqual([]);
    expect(f.store.listTaskDecisions(tenantId, 'run')).toEqual([]);
    expect(f.store.getSharedRun(tenantId, 'run')).toEqual(originalMetadata);
    expect(f.store.getCrewRun(tenantId, 'run')).toEqual(originalRun);
    expect(f.store.getCrewRevision(tenantId, 'run')).toBe(f.input.expectedRevision);
    expect(f.store.getSharedRequest(tenantId, f.credential.id, 'plan', 'plan')).toBeUndefined();
    await expect(f.planning.plan('token', f.input, f.principal)).resolves.toMatchObject({
      runId: 'run',
    });
  });
});
