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
  PeerRelationDeclaration,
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
import { BULLETIN_MAX_BYTES } from '../../src/services/cross-crew-bulletins';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const tenantId = 'shared:plan-059';
const token = 'plan-059-credential';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const envelope = (requestId: string) => ({
  contractVersion: '1.0' as const,
  correlationId: 'plan-059',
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

async function harness(store: Store, arbiter: CrossCrewArbiter = new HybridPeerArbiter()) {
  const clock = new FakeClock(new Date('2026-12-20T10:00:00.000Z'));
  const now = clock.now().toISOString();
  const deadline = '2026-12-20T11:00:00.000Z';
  const manifestDigest = hash('accepted design');
  const config: SharedConfiguration = {
    collaborationId: 'plan-059',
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
    [arbiter],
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
    coordinationMode: arbiter.mode,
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
      workingContext: { repoPath: '/tmp/plan-059', isolation: 'shared' },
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
  const snapshot = () => ({
    runs: store.listCrewRuns(tenantId),
    metadata: store.listSharedRuns(tenantId),
    tasks: store.listCrewRuns(tenantId).flatMap((run) => store.listTasks(run.id)),
    revisions: store.listCrewRuns(tenantId).map((run) => store.getCrewRevision(tenantId, run.id)),
    decisions: store
      .listCrewRuns(tenantId)
      .flatMap((run) => store.listTaskDecisions(tenantId, run.id)),
    pacts: store.listCrossCrewPacts(tenantId, 'scope'),
    dependencies: store.listCrossCrewDependencies(tenantId, 'scope'),
    scopes: store.listSharedScopes(tenantId),
    actors: store.listActors(tenantId),
    inboxes: store
      .listActors(tenantId)
      .flatMap((actor) => store.listInboxForActor(tenantId, actor.id, 100)),
    presence: store.listPresence(tenantId),
    request: store.getSharedRequest(tenantId, 'planner', 'plan', input.requestId),
  });
  return { store, clock, config, service, input, submit, snapshot, seedRun, arbiter };
}

type Harness = Awaited<ReturnType<typeof harness>>;
const relation = (patch: Partial<PeerRelationDeclaration> = {}): PeerRelationDeclaration => ({
  kind: 'sequence',
  targetRunId: 'peer',
  taskKeys: ['selected'],
  upstreamTaskId: 'peer:task-0',
  gitMode: 'wait_only',
  reason: 'Consume the peer API first',
  ...patch,
});
const dependency = (patch: Partial<CrossCrewDependency> = {}): CrossCrewDependency => ({
  depId: 'existing-dep',
  tenantId,
  scopeId: 'scope',
  dependentRunId: 'peer',
  upstreamRunId: 'local',
  gitMode: 'wait_only',
  state: 'waiting',
  createdAt: '2026-12-20T09:00:00.000Z',
  updatedAt: '2026-12-20T09:00:00.000Z',
  ...patch,
});
const adapter = (
  evaluate: (context: CrossCrewPlanContext) => ArbiterDirective,
): CrossCrewArbiter => ({
  mode: 'team_lead',
  evaluatePlan: vi.fn(evaluate),
  evaluateEvent: () => ({ kind: 'allow' }),
});
const apply = (
  context: CrossCrewPlanContext,
): Extract<ArbiterDirective, { kind: 'apply_pact' }> => {
  const dependentTaskId = context.blackboard.entries
    .find((run) => run.runId === 'local')!
    .tasks.find((task) => task.key === 'selected')!.taskId;
  const row = dependency({
    depId: 'returned-dep',
    dependentRunId: 'local',
    upstreamRunId: 'peer',
    dependentTaskId,
  });
  return {
    kind: 'apply_pact',
    dependencies: [row],
    pacts: [
      {
        pactId: 'custom-pact',
        tenantId,
        scopeId: 'scope',
        proposerRunId: 'local',
        targetRunId: 'peer',
        arbiterMode: 'team_lead',
        state: 'accepted',
        round: 1,
        expiresAt: context.now,
        createdAt: context.now,
        updatedAt: context.now,
        kind: 'sequence',
        terms: {
          reason: 'Use peer work',
          dependencies: [
            {
              dependentRunId: 'local',
              dependentTaskId,
              upstreamRunId: 'peer',
              gitMode: 'wait_only',
            },
          ],
        },
      },
    ],
  };
};

async function rejectsWithoutMutation(h: Harness, code: string) {
  const before = h.snapshot();
  await expect(h.submit()).rejects.toMatchObject({ code });
  expect(h.snapshot()).toEqual(before);
}

describe.each(['memory', 'sqlite'] as const)('%s atomic cross-crew planning', (kind) => {
  let store: Store;
  afterEach(() => {
    vi.restoreAllMocks();
    store?.close();
  });
  const setup = async (arbiter?: CrossCrewArbiter) => {
    store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
    return harness(store, arbiter);
  };

  it('publishes the accepted planning milestone through every relevance route exactly once', async () => {
    const h = await setup(adapter(() => ({ kind: 'allow' })));
    h.input.territory = ['src/source'];
    h.input.contracts = ['SourceApi'];
    h.seedRun('territory-peer', { territory: ['src/source/api.ts'] });
    h.seedRun('contract-peer', { territory: ['src/elsewhere'], contracts: ['SourceApi'] });
    h.seedRun('pact-peer');
    h.seedRun('dependency-peer');
    h.seedRun('unrelated', { territory: ['src/unrelated'], contracts: ['OtherApi'] });
    h.seedRun('foreign-scope', { scopeId: 'elsewhere', contracts: ['SourceApi'] });
    h.seedRun('foreign-tenant', { tenantId: 'shared:other', contracts: ['SourceApi'] });
    const now = h.clock.now().toISOString();
    store.putCrossCrewPact({
      pactId: 'milestone-pact',
      tenantId,
      scopeId: 'scope',
      proposerRunId: 'local',
      targetRunId: 'pact-peer',
      kind: 'shared_contract',
      terms: { reason: 'Existing shared agreement', contracts: ['ExistingApi'] },
      state: 'accepted',
      arbiterMode: 'team_lead',
      round: 1,
      expiresAt: '2026-12-20T11:00:00.000Z',
      createdAt: now,
      updatedAt: now,
    });
    store.putCrossCrewDependency(
      dependency({ dependentRunId: 'dependency-peer', state: 'satisfied' }),
    );
    await h.submit();
    const expected = ['territory-peer', 'contract-peer', 'pact-peer', 'dependency-peer'];
    for (const peer of expected)
      expect(store.getSharedRun(tenantId, peer)?.bulletins?.entries).toEqual([
        expect.objectContaining({
          sourceRunId: 'local',
          targetRunId: peer,
          kind: 'peer_planned',
          paths: ['src/source'],
        }),
      ]);
    const published = expected.map((peer) => store.getSharedRun(tenantId, peer)?.bulletins);
    await h.submit();
    expect(expected.map((peer) => store.getSharedRun(tenantId, peer)?.bulletins)).toEqual(
      published,
    );
    for (const peer of ['local', 'peer', 'unrelated', 'foreign-scope'])
      expect(store.getSharedRun(tenantId, peer)?.bulletins).toBeUndefined();
    expect(store.getSharedRun('shared:other', 'foreign-tenant')?.bulletins).toBeUndefined();
  });

  it('does not publish a planning milestone for a rejected plan', async () => {
    const h = await setup();
    h.seedRun('territory-peer', { territory: ['src/source'] });
    h.input.territory = ['src/source'];
    h.input.expectedRevision += 1;
    await expect(h.submit()).rejects.toMatchObject({ code: 'STALE_REVISION' });
    expect(store.getSharedRun(tenantId, 'territory-peer')?.bulletins).toBeUndefined();
  });

  it('accepts a 20-task plan with a bounded milestone while routing through omitted paths', async () => {
    const h = await setup(adapter(() => ({ kind: 'allow' })));
    // Keep the plan at its task bound and exceed the bulletin byte budget with paths.
    const tasks = Array.from({ length: 19 }, (_, index) =>
      task(`component-${index}`, {
        territory: Array.from(
          { length: 7 },
          (_, file) =>
            `src/components/billing/subscriptions/generated/interfaces/customer/account-${String(index).padStart(3, '0')}-field-${file}.ts`,
        ),
      }),
    );
    const paths = tasks.flatMap((entry) => entry.territory!);
    h.input.tasks = [
      ...tasks,
      task('integration', {
        integration: true,
        dependsOn: tasks.map((entry) => entry.key),
        territory: [],
      }),
    ];
    h.seedRun('last-path-peer', { territory: [paths.at(-1)!] });
    h.seedRun('unrelated', { territory: ['src/unrelated'] });

    const response = await h.submit();
    const metadata = store.getSharedRun(tenantId, 'local')!;
    expect(store.getCrewRun(tenantId, 'local')?.state).toBe('executing');
    expect(store.listTasks('local')).toHaveLength(20);
    expect(
      Object.values(metadata.taskLabels)
        .flatMap((label) => label.territory ?? [])
        .sort(),
    ).toEqual([...paths].sort());
    const aggregate = store.getSharedRun(tenantId, 'last-path-peer')!.bulletins!;
    expect(aggregate.entries).toEqual([
      expect.objectContaining({ kind: 'peer_planned', sourceRunId: 'local' }),
    ]);
    expect(Buffer.byteLength(JSON.stringify(aggregate), 'utf8')).toBeLessThanOrEqual(
      BULLETIN_MAX_BYTES,
    );
    expect(aggregate.paths.length).toBeLessThan(paths.length);
    expect(aggregate.paths).not.toContain(paths.at(-1));
    expect(aggregate.paths.every((path) => paths.includes(path))).toBe(true);
    expect(store.getSharedRun(tenantId, 'unrelated')!.bulletins).toBeUndefined();

    expect(await h.submit()).toEqual(response);
    expect(store.listTasks('local')).toHaveLength(20);
    expect(store.getSharedRun(tenantId, 'last-path-peer')!.bulletins).toEqual(aggregate);
  });

  it.each(['sequence', 'deduplicate'] as const)(
    'persists %s using native task IDs and leaves unrelated work ready',
    async (kind) => {
      const h = await setup();
      h.input.territory = ['src/'];
      h.input.contracts = ['run-contract'];
      h.input.tasks[0]!.territory = ['src/consumer/'];
      h.input.tasks[0]!.contracts = ['consumer-api'];
      h.input.peerRelations = [relation({ kind })];
      await h.submit();
      const metadata = store.getSharedRun(tenantId, 'local')! as SharedRunRecord &
        CrossCrewDeclarations;
      const selected = Object.entries(metadata.taskLabels).find(
        ([, label]) => label.key === 'selected',
      )![0];
      const unrelated = Object.entries(metadata.taskLabels).find(
        ([, label]) => label.key === 'unrelated',
      )![0];
      expect(selected).not.toBe('selected');
      expect(store.getCrewRun(tenantId, 'local')).toMatchObject({
        territory: ['src'],
        state: 'executing',
      });
      expect(metadata).toMatchObject({
        territory: ['src'],
        contracts: ['run-contract'],
        planningState: 'planned',
      });
      expect(metadata.taskLabels[selected]).toMatchObject({
        territory: ['src/consumer'],
        contracts: ['consumer-api'],
      });
      expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual([
        expect.objectContaining({
          kind,
          state: 'accepted',
          proposerRunId: 'local',
          targetRunId: 'peer',
          decidedBy: 'cross-crew:hybrid',
          ...(kind === 'deduplicate'
            ? { terms: expect.objectContaining({ taskIds: [selected] }) }
            : {}),
        }),
      ]);
      expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual([
        expect.objectContaining({
          dependentRunId: 'local',
          dependentTaskId: selected,
          upstreamRunId: 'peer',
          upstreamTaskId: 'peer:task-0',
          state: 'waiting',
          gitMode: 'wait_only',
        }),
      ]);
      expect(store.getTask(tenantId, selected)?.state).toBe('blocked');
      expect(store.getTask(tenantId, unrelated)?.state).toBe('ready');
      expect(metadata.coordination!.invitations.map((invite) => invite.taskId)).toEqual([
        unrelated,
      ]);
      expect(store.listTaskDecisions(tenantId, 'local')).toEqual([
        expect.objectContaining({
          taskId: selected,
          decisionClass: 'B',
          decidedBy: 'cross-crew:hybrid',
        }),
      ]);
      expect(store.getSharedRequest(tenantId, 'planner', 'plan', 'plan')).toBeDefined();
    },
  );

  it('resolves terminal peers and task IDs omitted from the bounded awareness snapshot', async () => {
    const h = await setup();
    h.seedRun('old-delivered', { taskCount: 30, terminal: true });
    h.input.peerRelations = [
      relation({ targetRunId: 'old-delivered', upstreamTaskId: 'old-delivered:task-29' }),
    ];
    await h.submit();
    expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual([
      expect.objectContaining({
        upstreamRunId: 'old-delivered',
        upstreamTaskId: 'old-delivered:task-29',
      }),
    ]);
  });

  it('applies an omitted task selection to the whole run even for a nested declaration', async () => {
    const h = await setup();
    h.input.tasks[0]!.peerRelations = [relation({ taskKeys: undefined })];
    const peerBefore = store.getSharedRun(tenantId, 'peer');
    const peerTasksBefore = store.listTasks('peer');
    await h.submit();
    expect(store.listTasks('local').every((task) => task.state === 'blocked')).toBe(true);
    expect(store.listCrossCrewDependencies(tenantId, 'scope')[0]).not.toHaveProperty(
      'dependentTaskId',
    );
    expect(store.listTaskDecisions(tenantId, 'local')).toContainEqual(
      expect.objectContaining({ taskId: null, decisionClass: 'B', decidedBy: 'cross-crew:hybrid' }),
    );
    expect(store.getSharedRun(tenantId, 'peer')).toEqual({
      ...peerBefore,
      bulletins: expect.objectContaining({
        entries: [expect.objectContaining({ kind: 'peer_planned', sourceRunId: 'local' })],
      }),
      pendingBulletins: [expect.objectContaining({ kind: 'peer_planned', sourceRunId: 'local' })],
    });
    expect(store.listTasks('peer')).toEqual(peerTasksBefore);
  });

  it('resolves peer state loaded after issue lookup in the committing transaction', async () => {
    const h = await setup();
    h.input.tasks[0]!.substantial = true;
    h.input.tasks[0]!.existingIssueId = '42';
    h.input.peerRelations = [
      relation({ targetRunId: 'late-peer', upstreamTaskId: 'late-peer:task-0' }),
    ];
    h.config.github = {
      findIssue: async () => {
        h.seedRun('late-peer', { taskCount: 1 });
        return { id: '42', number: 42, state: 'open', pullRequest: false };
      },
      parent: async () => undefined,
    } as unknown as SharedConfiguration['github'];
    await h.submit();
    expect(store.listCrossCrewDependencies(tenantId, 'scope')).toContainEqual(
      expect.objectContaining({ upstreamRunId: 'late-peer', upstreamTaskId: 'late-peer:task-0' }),
    );
  });

  it.each([false, true])(
    'preserves legacy/disjoint plan readiness (declarations: %s)',
    async (declarations) => {
      const h = await setup();
      if (declarations) {
        h.input.territory = ['src/local/'];
        h.input.contracts = ['local-api'];
        const peer = store.getSharedRun(tenantId, 'peer')!;
        store.putSharedRun({
          ...peer,
          territory: ['src/peer/'],
          contracts: ['peer-api'],
        } as SharedRunRecord);
      }
      await h.submit();
      expect(
        store
          .listTasks('local')
          .map((task) => task.state)
          .sort(),
      ).toEqual(['blocked', 'ready', 'ready']);
      expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual([]);
      expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual([]);
      expect(store.listTaskDecisions(tenantId, 'local')).toEqual([]);
    },
  );

  it.each(['hybrid', 'team_lead'] as const)(
    'rejects invalid relation references independently of %s policy',
    async (mode) => {
      const arbiter =
        mode === 'team_lead' ? adapter(() => ({ kind: 'allow' })) : new HybridPeerArbiter();
      const h = await setup(arbiter);
      h.seedRun('other-scope', { scopeId: 'elsewhere', taskCount: 1 });
      store.insertTenant({
        id: 'shared:other',
        name: 'Other',
        createdAt: h.clock.now().toISOString(),
      });
      h.seedRun('other-tenant', { tenantId: 'shared:other', taskCount: 1 });
      for (const patch of [
        { targetRunId: 'missing' },
        { targetRunId: 'local' },
        { targetRunId: 'other-scope' },
        { targetRunId: 'other-tenant' },
        { upstreamTaskId: 'other-scope:task-0' },
        { upstreamTaskId: 'other-tenant:task-0' },
        { taskKeys: ['not-submitted'] },
        { taskKeys: [] },
      ]) {
        h.input.peerRelations = [relation(patch)];
        await rejectsWithoutMutation(h, 'BAD_REQUEST');
      }
    },
  );

  it.each([
    'pact run',
    'pact task',
    'pact proposer',
    'pact tenant',
    'pact scope',
    'dependency run',
    'dependency task',
    'dependency owner',
    'foreign scope',
    'foreign tenant',
  ])('validates custom arbiter %s targets before committing', async (invalid) => {
    const h = await setup(
      adapter((context) => {
        const directive = apply(context);
        if (invalid === 'pact run') directive.pacts[0]!.targetRunId = 'missing';
        if (invalid === 'pact proposer') directive.pacts[0]!.proposerRunId = 'peer';
        if (invalid === 'pact tenant') directive.pacts[0]!.tenantId = 'shared:other';
        if (invalid === 'pact scope') directive.pacts[0]!.scopeId = 'elsewhere';
        if (invalid === 'pact task' && directive.pacts[0]!.kind === 'sequence')
          directive.pacts[0]!.terms.dependencies[0]!.dependentTaskId = 'selected';
        if (invalid === 'dependency run') directive.dependencies[0]!.upstreamRunId = 'missing';
        if (invalid === 'dependency owner') directive.dependencies[0]!.dependentRunId = 'peer';
        if (invalid === 'dependency task')
          directive.dependencies[0]!.dependentTaskId = 'peer:task-0';
        if (invalid === 'foreign scope') directive.dependencies[0]!.scopeId = 'elsewhere';
        if (invalid === 'foreign tenant') directive.dependencies[0]!.tenantId = 'shared:other';
        return directive;
      }),
    );
    await rejectsWithoutMutation(h, 'BAD_REQUEST');
  });

  it('rejects malformed negotiation without persisting the partial directive', async () => {
    const h = await setup(
      adapter((context) => ({
        ...apply(context),
        kind: 'negotiate_pact',
        blockedTaskIds: [],
        recipientRole: 'team_lead',
      })),
    );
    await rejectsWithoutMutation(h, 'BAD_REQUEST');
  });

  it('rejects deduplication whose dependency blocks a different valid local task', async () => {
    const h = await setup(
      adapter((context) => {
        const directive = apply(context);
        const local = context.blackboard.entries.find((run) => run.runId === 'local')!;
        const selected = local.tasks.find((task) => task.key === 'selected')!.taskId;
        const unrelated = local.tasks.find((task) => task.key === 'unrelated')!.taskId;
        directive.dependencies[0]!.dependentTaskId = unrelated;
        directive.pacts[0] = {
          ...directive.pacts[0]!,
          kind: 'deduplicate',
          terms: {
            reason: 'Use peer work for the selected task',
            taskIds: [selected],
            dependencies: [
              {
                dependentRunId: 'local',
                dependentTaskId: unrelated,
                upstreamRunId: 'peer',
                gitMode: 'wait_only',
              },
            ],
          },
        };
        return directive;
      }),
    );
    await rejectsWithoutMutation(h, 'BAD_REQUEST');
  });

  it.each([
    'null directive',
    'null pact list',
    'null dependency list',
    'null terms',
    'null nested dependency',
  ])(
    'rejects malformed custom arbitration (%s) with a domain error and no writes',
    async (invalid) => {
      const h = await setup(
        adapter((context) => {
          const directive = apply(context);
          if (invalid === 'null directive') return null as unknown as ArbiterDirective;
          if (invalid === 'null pact list')
            return { ...directive, pacts: null } as unknown as ArbiterDirective;
          if (invalid === 'null dependency list')
            return { ...directive, dependencies: null } as unknown as ArbiterDirective;
          if (invalid === 'null terms')
            return {
              ...directive,
              pacts: [{ ...directive.pacts[0]!, terms: null }],
            } as unknown as ArbiterDirective;
          if (invalid === 'null nested dependency')
            return {
              ...directive,
              pacts: [
                {
                  ...directive.pacts[0]!,
                  terms: { reason: 'Invalid terms', dependencies: [null] },
                },
              ],
            } as unknown as ArbiterDirective;
          throw new Error('Unknown malformed fixture');
        }),
      );
      await rejectsWithoutMutation(h, 'BAD_REQUEST');
    },
  );

  it.each(['partition', 'shared_contract'] as const)(
    'rejects unsupported %s declarations atomically',
    async (kind) => {
      const h = await setup();
      h.input.peerRelations = [relation({ kind })];
      await rejectsWithoutMutation(h, 'UNSUPPORTED_CAPABILITY');
    },
  );

  it('records accepted custom-mode decisions with the selected arbiter identity', async () => {
    const h = await setup(adapter(apply));
    await h.submit();
    expect(store.listTaskDecisions(tenantId, 'local')).toEqual([
      expect.objectContaining({
        decisionClass: 'B',
        decidedBy: 'cross-crew:team_lead',
      }),
    ]);
    expect(store.listCrossCrewPacts(tenantId, 'scope')[0]).toMatchObject({
      decidedBy: 'cross-crew:team_lead',
    });
  });

  it.each(['hybrid', 'team_lead'] as const)(
    'rejects a cycle introduced by %s with zero committed mutation',
    async (mode) => {
      const h = await setup(mode === 'hybrid' ? new HybridPeerArbiter() : adapter(apply));
      store.putCrossCrewDependency(dependency());
      h.input.peerRelations = [relation()];
      await rejectsWithoutMutation(h, 'CONFLICT');
    },
  );

  it('checks the complete existing DAG even when the arbiter allows a disjoint plan', async () => {
    const h = await setup(adapter(() => ({ kind: 'allow' })));
    h.seedRun('old-a', { terminal: true });
    h.seedRun('old-b', { terminal: true });
    store.putCrossCrewDependency(
      dependency({ dependentRunId: 'old-a', upstreamRunId: 'old-b', state: 'satisfied' }),
    );
    store.putCrossCrewDependency(
      dependency({
        depId: 'cycle-back',
        dependentRunId: 'old-b',
        upstreamRunId: 'old-a',
        state: 'upstream_failed',
      }),
    );
    await rejectsWithoutMutation(h, 'CONFLICT');
  });

  it('ignores cancelled and other-scope edges in the dependency DAG', async () => {
    const h = await setup();
    store.putCrossCrewDependency(dependency({ state: 'cancelled' }));
    store.putCrossCrewDependency(dependency({ depId: 'foreign-edge', scopeId: 'elsewhere' }));
    h.input.peerRelations = [relation()];
    await h.submit();
    expect(
      store.listCrossCrewDependencies(tenantId, 'scope', { dependentRunId: 'local' }),
    ).toHaveLength(1);
  });

  it.each([
    ['credential', 'UNAUTHENTICATED'],
    ['session', 'STALE_ASSIGNMENT'],
    ['design', 'DESIGN_NOT_ACCEPTED'],
  ])('rechecks %s authority after issue I/O before calling arbitration', async (changed, code) => {
    const arbiter = adapter(() => ({ kind: 'allow' }));
    const h = await setup(arbiter);
    h.input.tasks[0]!.substantial = true;
    h.input.tasks[0]!.existingIssueId = '42';
    h.config.github = {
      findIssue: async () => {
        if (changed === 'credential')
          h.config.credentials[0]!.revokedAt = h.clock.now().toISOString();
        if (changed === 'session') h.clock.advanceMs(60_000);
        if (changed === 'design') h.config.acceptedDesigns![0]!.registryRevision++;
        return { id: '42', number: 42, state: 'open', pullRequest: false };
      },
      parent: async () => undefined,
    } as unknown as SharedConfiguration['github'];
    await rejectsWithoutMutation(h, code!);
    expect(arbiter.evaluatePlan).not.toHaveBeenCalled();
  });

  it('replays the exact committed response without re-arbitrating or duplicating ledger records', async () => {
    const arbiter = new HybridPeerArbiter();
    const evaluate = vi.spyOn(arbiter, 'evaluatePlan');
    const h = await setup(arbiter);
    h.input.peerRelations = [relation()];
    const first = await h.submit();
    const committed = h.snapshot();
    expect(await h.submit()).toEqual(first);
    expect(h.snapshot()).toEqual(committed);
    expect(evaluate).toHaveBeenCalledTimes(1);
    await expect(h.submit({ ...h.input, contracts: ['changed'] })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(h.snapshot()).toEqual(committed);
  });

  it.each([
    'putCrossCrewPact',
    'putCrossCrewDependency',
    'insertTaskDecision',
    'putSharedRequest',
  ] as const)(
    'rolls back plan, ledger, projection and replay if %s fails after its write',
    async (method) => {
      const h = await setup();
      h.input.peerRelations = [relation()];
      const before = h.snapshot();
      const original = store[method].bind(store) as (value: unknown) => void;
      const injected = vi.spyOn(store, method).mockImplementation((value) => {
        original(value);
        throw new Error('injected rollback');
      });
      await expect(h.submit()).rejects.toThrow('injected rollback');
      expect(h.snapshot()).toEqual(before);
      injected.mockRestore();
      await h.submit();
      expect(store.listCrossCrewPacts(tenantId, 'scope')).toHaveLength(1);
      expect(store.listCrossCrewDependencies(tenantId, 'scope')).toHaveLength(1);
    },
  );
});
