import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import type {
  ArbiterDirective,
  CrossCrewArbiter,
  CrossCrewDeclarations,
  CrossCrewDependency,
  CrossCrewPlanContext,
} from '../../src/domain/cross-crew';
import type {
  SharedAssignmentRecord,
  SharedConfiguration,
  SharedPlanInput,
  SharedPlanTask,
  SharedRunRecord,
} from '../../src/domain/shared';
import { buildServices } from '../../src/services/container';
import { HybridPeerArbiter } from '../../src/services/cross-crew';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const tenantId = 'shared:arbiter-plugin-059';
const token = 'arbiter-plugin-059-credential';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const envelope = (requestId: string) => ({
  contractVersion: '1.0' as const,
  correlationId: 'arbiter-plugin-059',
  requestId,
});
const workspace = { id: 'workspace', repositoryId: '20', isolation: 'isolated' as const };
const identity = { installationId: '10', repositoryId: '20', owner: 'owner', repository: 'repo' };
const task = (key: string, patch: Partial<SharedPlanTask> = {}): SharedPlanTask => ({
  key,
  title: key,
  description: 'Implement ' + key,
  dependsOn: [],
  substantial: false,
  integration: false,
  role: 'worker',
  capabilities: [],
  reviewCapabilities: [],
  ...patch,
});

async function harness(store: Store, arbiters: readonly CrossCrewArbiter[]) {
  const clock = new FakeClock(new Date('2026-12-20T10:00:00.000Z'));
  const now = clock.now().toISOString();
  const deadline = '2026-12-20T11:00:00.000Z';
  const manifestDigest = hash('accepted design');
  const config: SharedConfiguration = {
    collaborationId: 'arbiter-plugin-059',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 7),
    credentials: [
      {
        id: 'planner',
        audience: 'shared-v1',
        tokenHash: hash(token),
        userId: 'planner-user',
        poolId: 'pool',
        scopeIds: ['scope'],
        permissions: ['operator', 'audit', 'contribute', 'plan'],
        repositories: [{ installationId: '10', repositoryId: '20' }],
        roles: ['planner', 'worker', 'reviewer'],
        capabilities: [],
        workspaces: [workspace],
        maxConcurrent: 3,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
    ],
    acceptedDesigns: [
      {
        receiptId: 'design',
        registryRevision: 1,
        enabled: true,
        authorizedScopeIds: ['scope'],
        receipt: {
          id: 'design',
          runId: 'design-run',
          taskId: 'design-task',
          attempt: 0,
          authorMemberId: 'design-author',
          reviewerMemberId: 'design-reviewer',
          reviewerUserId: 'design-review-user',
          manifestDigest,
          decision: 'SHIP',
          proofEvidenceDigest: hash('proof'),
          validatedByOperatorId: 'operator',
        },
      },
    ],
    verifyRepository: async () => identity,
  };
  const services = buildServices(
    { ...loadConfig({ AUTH_MODE: 'local' }), listenerProfile: 'shared', shared: config },
    store,
    clock,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {},
    arbiters,
  );
  const service = services.shared!;
  await service.execute('scope_put', token, {
    ...envelope('scope'),
    ...identity,
    scopeId: 'scope',
    expectedRevision: 0,
    integrationId: 'integration',
    eligibleLabel: 'crew',
    allowedPoolIds: ['pool'],
    plannerPoolIds: ['pool'],
    requiredChecks: ['test'],
    maxConcurrent: 3,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    coordinationMode: 'team_lead',
    pactTimeoutSeconds: 120,
  });
  await service.execute('grant_put', token, {
    ...envelope('grant'),
    scopeId: 'scope',
    poolId: 'pool',
    expectedRevision: 0,
    roles: ['planner', 'worker', 'reviewer'],
    capabilities: [],
    workspaces: [workspace],
    maxConcurrent: 3,
    enabled: true,
  });
  const registered = (await service.execute('host_register', token, {
    ...envelope('register'),
    scopeId: 'scope',
    hostId: 'host',
    agentId: 'agent',
    bootId: 'boot',
    roles: ['planner', 'worker', 'reviewer'],
    capabilities: [],
    workspaceIds: [workspace.id],
    maxConcurrent: 3,
    runnerType: 'cli',
    provider: 'fake',
  })) as { sessionId: string; generation: number };
  const designAuthorization = {
    receiptId: 'design',
    manifestDigest,
    registryRevision: 1,
    scopeId: 'scope',
    runId: 'local',
    designRunId: 'design-run',
    designTaskId: 'design-task',
    designTaskAttempt: 0,
    reviewerMemberId: 'design-reviewer',
    decision: 'SHIP' as const,
  };
  const assignment: SharedAssignmentRecord = {
    assignmentId: 'assignment',
    kind: 'planning',
    runId: 'local',
    scopeId: 'scope',
    planningAttempt: 0,
    credentialId: 'planner',
    userId: 'planner-user',
    poolId: 'pool',
    hostId: 'host',
    agentId: 'agent',
    sessionId: registered.sessionId,
    generation: registered.generation,
    memberId: 'planner-member',
    workspaceId: workspace.id,
    tokenHash: hash('assignment-token'.repeat(4)),
    processInstanceId: 'process',
    leaseRevision: 0,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: deadline,
    renewBy: deadline,
    noProgressDeadlineAt: deadline,
    continuousDeadlineAt: deadline,
    state: 'active',
    requiredChecks: ['test'],
    designAuthorization,
    createdAt: now,
    updatedAt: now,
    invitationMessageId: 'planning-invitation',
  };
  function seedRun(
    runId: string,
    options: {
      scopeId?: string;
      tenantId?: string;
      taskCount?: number;
      terminal?: boolean;
      territory?: string[];
      contracts?: string[];
    } = {},
  ) {
    const owner = options.tenantId ?? tenantId;
    const createdAt = runId === 'local' ? now : '2026-12-19T10:00:00.000Z';
    store.insertCrewRun({
      id: runId,
      tenantId: owner,
      brief: 'Run ' + runId,
      workingContext: { repoPath: '/tmp/arbiter-plugin-059', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 3, reviewIterationCap: 3, models: {} },
      state: runId === 'local' ? 'planning' : options.terminal ? 'done' : 'executing',
      summary: null,
      createdAt,
      updatedAt: createdAt,
    });
    const metadata: SharedRunRecord & CrossCrewDeclarations = {
      tenantId: owner,
      runId,
      scopeId: options.scopeId ?? 'scope',
      parentIssueId: 'parent-' + runId,
      planningAttempt: 0,
      planningState: runId === 'local' ? 'claimed' : 'planned',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
      ...(options.territory ? { territory: options.territory } : {}),
      ...(options.contracts ? { contracts: options.contracts } : {}),
      projection: {
        parentIssueNumber: 1,
        tasks: {},
        intents: [
          {
            key: 'dashboard',
            kind: 'dashboard',
            marker: '<!-- dashboard -->',
            state: 'confirmed',
            generation: 0,
            retries: 0,
            desiredRevision: 0,
            payloadHash: hash('dashboard'),
          },
        ],
      },
      coordination: {
        coordinatorActorId: 'coordinator',
        invitations: [],
        assignments: runId === 'local' ? [assignment] : [],
        outcomes: [],
        reviewBindings: [],
        quarantines: [],
        recoveries: [],
        invitationGeneration: 0,
      },
    };
    for (let index = 0; index < (options.taskCount ?? 0); index++) {
      const id = runId + ':task-' + index;
      store.insertTask({
        id,
        tenantId: owner,
        crewRunId: runId,
        description: 'Peer task ' + index,
        dependsOn: [],
        role: 'worker',
        state: 'ready',
        claimedBy: null,
        attempt: 0,
        createdAt,
        updatedAt: createdAt,
      });
      metadata.taskLabels[id] = {
        key: 'key-' + index,
        title: 'Peer ' + index,
        capabilities: [],
        reviewCapabilities: [],
        integration: false,
      };
    }
    store.putSharedRun(metadata);
    return metadata;
  }
  store.insertActor({
    id: 'coordinator',
    tenantId,
    kind: 'agent',
    displayName: 'Coordinator',
    createdAt: now,
  });
  seedRun('local');
  seedRun('peer', { taskCount: 1 });
  const input: SharedPlanInput = {
    ...envelope('plan'),
    runId: 'local',
    sessionId: registered.sessionId,
    generation: registered.generation,
    assignmentId: assignment.assignmentId,
    token: 'assignment-token'.repeat(4),
    processInstanceId: 'process',
    planningAttempt: 0,
    expectedRevision: store.getCrewRevision(tenantId, 'local'),
    designManifestDigest: manifestDigest,
    designReviewReceiptId: 'design',
    expectedDesignRegistryRevision: 1,
    tasks: [
      task('selected'),
      task('unrelated'),
      task('integration', {
        integration: true,
        dependsOn: ['selected', 'unrelated'],
      }),
    ],
  };
  const submit = (value: SharedPlanInput = input) => service.execute('plan', token, value);
  const snapshot = () =>
    structuredClone({
      runs: store.listCrewRuns(tenantId),
      metadata: store.listSharedRuns(tenantId),
      tasks: store.listCrewRuns(tenantId).flatMap((run) => store.listTasks(run.id)),
      revisions: store.listCrewRuns(tenantId).map((run) => store.getCrewRevision(tenantId, run.id)),
      decisions: store
        .listCrewRuns(tenantId)
        .flatMap((run) => store.listTaskDecisions(tenantId, run.id)),
      pacts: [tenantId, 'shared:other'].flatMap((owner) =>
        ['scope', 'elsewhere'].flatMap((scope) => store.listCrossCrewPacts(owner, scope)),
      ),
      dependencies: [tenantId, 'shared:other'].flatMap((owner) =>
        ['scope', 'elsewhere'].flatMap((scope) => store.listCrossCrewDependencies(owner, scope)),
      ),
      scopes: store.listSharedScopes(tenantId),
      actors: store.listActors(tenantId),
      inboxes: store
        .listActors(tenantId)
        .flatMap((actor) => store.listInboxForActor(tenantId, actor.id, 100)),
      presence: store.listPresence(tenantId),
      request: store.getSharedRequest(tenantId, 'planner', 'plan', input.requestId),
    });
  return { store, clock, service, input, submit, snapshot, seedRun };
}

type AppliedDirective = Extract<ArbiterDirective, { kind: 'apply_pact' }>;

// Test-only policy: all inputs come from the container's consumer, with no store or runner.
function teamLeadDirective(context: CrossCrewPlanContext): AppliedDirective {
  const dependentTaskId = context.blackboard.entries
    .find((entry) => entry.runId === context.runId)!
    .tasks.find((task) => task.key === 'selected')!.taskId;
  const terms = {
    dependentRunId: context.runId,
    dependentTaskId,
    upstreamRunId: 'peer',
    upstreamTaskId: 'peer:task-0',
    gitMode: 'wait_only' as const,
  };
  return {
    kind: 'apply_pact',
    pacts: [
      {
        pactId: 'mock-team-lead-pact',
        tenantId: context.tenantId,
        scopeId: context.scopeId,
        proposerRunId: context.runId,
        targetRunId: 'peer',
        arbiterMode: 'team_lead',
        state: 'accepted',
        round: 1,
        expiresAt: new Date(
          Date.parse(context.now) + context.pactTimeoutSeconds * 1_000,
        ).toISOString(),
        decidedBy: 'plugin-supplied-identity',
        createdAt: context.now,
        updatedAt: context.now,
        kind: 'sequence',
        terms: {
          reason: 'Mock TeamLead selected the peer API',
          dependencies: [terms],
        },
      },
    ],
    dependencies: [
      {
        ...terms,
        depId: 'mock-team-lead-dependency',
        tenantId: context.tenantId,
        scopeId: context.scopeId,
        state: 'waiting',
        createdAt: context.now,
        updatedAt: context.now,
      },
    ],
  };
}

class MockTeamLeadArbiter implements CrossCrewArbiter {
  readonly mode = 'team_lead' as const;
  readonly evaluatePlan = vi.fn<CrossCrewArbiter['evaluatePlan']>(teamLeadDirective);
  readonly evaluateEvent = vi.fn<CrossCrewArbiter['evaluateEvent']>(() => ({ kind: 'allow' }));
}

describe.each(['memory', 'sqlite'] as const)('%s TeamLead arbiter plugin substitution', (kind) => {
  let store: Store;
  afterEach(() => {
    vi.restoreAllMocks();
    store?.close();
  });
  const setup = async (arbiter: MockTeamLeadArbiter) => {
    store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
    return harness(store, [arbiter]);
  };

  it('uses the injected policy and existing consumer to record team_lead coordination', async () => {
    const hybrid = vi.spyOn(HybridPeerArbiter.prototype, 'evaluatePlan');
    const arbiter = new MockTeamLeadArbiter();
    const h = await setup(arbiter);
    const scope = store.getSharedScope(tenantId, 'scope')!;
    expect(scope).toMatchObject({ coordinationMode: 'team_lead', pactTimeoutSeconds: 120 });
    expect(h.service.resolveCrossCrewCoordination(scope).arbiter).toBe(arbiter);
    expect(arbiter.evaluatePlan).not.toHaveBeenCalled();
    // With no declarations, only the substituted policy can introduce this peer obligation.
    expect(h.input.peerRelations).toBeUndefined();
    const result = await h.submit();
    expect(arbiter.evaluatePlan).toHaveBeenCalledTimes(1);
    expect(arbiter.evaluateEvent).not.toHaveBeenCalled();
    expect(hybrid).not.toHaveBeenCalled();

    const context = arbiter.evaluatePlan.mock.calls[0]![0];
    expect(context).toMatchObject({
      tenantId,
      scopeId: 'scope',
      runId: 'local',
      now: h.clock.now().toISOString(),
      pactTimeoutSeconds: 120,
      pacts: [],
      dependencies: [],
      plan: { tasks: h.input.tasks },
      blackboard: {
        scopeId: 'scope',
        entries: expect.arrayContaining([
          expect.objectContaining({ runId: 'local' }),
          expect.objectContaining({ runId: 'peer' }),
        ]),
      },
    });
    const metadata = store.getSharedRun(tenantId, 'local')!;
    const selected = Object.entries(metadata.taskLabels).find(
      ([, label]) => label.key === 'selected',
    )![0];
    const unrelated = Object.entries(metadata.taskLabels).find(
      ([, label]) => label.key === 'unrelated',
    )![0];
    const directive = arbiter.evaluatePlan.mock.results[0]!.value as AppliedDirective;
    expect(selected).not.toBe('selected');
    expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual([
      { ...directive.pacts[0], decidedBy: 'cross-crew:team_lead' },
    ]);
    expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual(directive.dependencies);
    expect(directive.dependencies).toEqual([
      expect.objectContaining({
        dependentTaskId: selected,
        dependentRunId: 'local',
        upstreamRunId: 'peer',
        upstreamTaskId: 'peer:task-0',
        state: 'waiting',
      }),
    ]);
    expect(store.listTaskDecisions(tenantId, 'local')).toEqual([
      expect.objectContaining({
        tenantId,
        crewRunId: 'local',
        taskId: selected,
        decisionClass: 'B',
        choice: 'sequence: peer',
        rationale: 'Mock TeamLead selected the peer API',
        decidedBy: 'cross-crew:team_lead',
      }),
    ]);
    expect(store.getCrewRun(tenantId, 'local')?.state).toBe('executing');
    expect(metadata.planningState).toBe('planned');
    expect(store.getTask(tenantId, selected)?.state).toBe('blocked');
    expect(store.getTask(tenantId, unrelated)?.state).toBe('ready');
    expect(metadata.coordination!.invitations.map((invite) => invite.taskId)).toEqual([unrelated]);
    expect(directive.pacts[0]!.decidedBy).toBe('plugin-supplied-identity');

    const committed = h.snapshot();
    expect(await h.submit()).toEqual(result);
    expect(h.snapshot()).toEqual(committed);
    expect(arbiter.evaluatePlan).toHaveBeenCalledTimes(1);
  });

  it.each([
    'pact tenant',
    'pact scope',
    'dependency tenant',
    'dependency scope',
    'foreign scope peer',
    'foreign tenant peer',
    'proposal-local task key',
    'wrong arbiter mode',
    'null dependency list',
  ])('rejects a malformed plugin directive (%s) without mutation', async (invalid) => {
    const arbiter = new MockTeamLeadArbiter();
    arbiter.evaluatePlan.mockImplementation((context) => {
      const directive = teamLeadDirective(context);
      const pact = directive.pacts[0]!;
      const dependency = directive.dependencies[0]!;
      if (pact.kind !== 'sequence') throw new Error('Expected the mock sequence pact');
      const terms = pact.terms.dependencies[0]!;
      if (invalid === 'pact tenant') pact.tenantId = 'shared:other';
      if (invalid === 'pact scope') pact.scopeId = 'elsewhere';
      if (invalid === 'dependency tenant') dependency.tenantId = 'shared:other';
      if (invalid === 'dependency scope') dependency.scopeId = 'elsewhere';
      if (invalid === 'foreign scope peer' || invalid === 'foreign tenant peer') {
        const runId = invalid === 'foreign scope peer' ? 'other-scope' : 'other-tenant';
        pact.targetRunId = runId;
        terms.upstreamRunId = dependency.upstreamRunId = runId;
        terms.upstreamTaskId = dependency.upstreamTaskId = runId + ':task-0';
        // Even editing the policy's blackboard copy cannot expand the consumer's scope.
        context.blackboard.entries.push({
          ...context.blackboard.entries.find((entry) => entry.runId === 'peer')!,
          runId,
          tasks: [],
        });
      }
      if (invalid === 'proposal-local task key')
        terms.dependentTaskId = dependency.dependentTaskId = 'selected';
      if (invalid === 'wrong arbiter mode') pact.arbiterMode = 'hybrid';
      if (invalid === 'null dependency list')
        return { ...directive, dependencies: null } as unknown as ArbiterDirective;
      return directive;
    });
    const h = await setup(arbiter);
    h.seedRun('other-scope', { scopeId: 'elsewhere', taskCount: 1 });
    store.insertTenant({
      id: 'shared:other',
      name: 'Other',
      createdAt: h.clock.now().toISOString(),
    });
    h.seedRun('other-tenant', { tenantId: 'shared:other', taskCount: 1 });

    const before = h.snapshot();
    await expect(h.submit()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(arbiter.evaluatePlan).toHaveBeenCalledTimes(1);
    expect(h.snapshot()).toEqual(before);
  });

  it.each([false, true])(
    'rejects a plugin dependency cycle (policy cancels its ledger copy: %s)',
    async (cancelCopy) => {
      const arbiter = new MockTeamLeadArbiter();
      arbiter.evaluatePlan.mockImplementation((context) => {
        if (cancelCopy)
          for (const dependency of context.dependencies) dependency.state = 'cancelled';
        return teamLeadDirective(context);
      });
      const h = await setup(arbiter);
      const existing: CrossCrewDependency = {
        depId: 'peer-waits-for-local',
        tenantId,
        scopeId: 'scope',
        dependentRunId: 'peer',
        upstreamRunId: 'local',
        gitMode: 'wait_only',
        state: 'waiting',
        createdAt: h.clock.now().toISOString(),
        updatedAt: h.clock.now().toISOString(),
      };
      store.putCrossCrewDependency(existing);

      const before = h.snapshot();
      await expect(h.submit()).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'Cross-crew dependency cycle',
      });
      expect(arbiter.evaluatePlan).toHaveBeenCalledTimes(1);
      expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual([existing]);
      expect(h.snapshot()).toEqual(before);
    },
  );
});
