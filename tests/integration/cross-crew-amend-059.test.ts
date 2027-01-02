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
  SharedBlocker,
  SharedConfiguration,
  SharedChangeAmendInput,
  SharedPlanInput,
  SharedPlanTask,
  SharedRunRecord,
} from '../../src/domain/shared';
import { buildServices } from '../../src/services/container';
import { HybridPeerArbiter } from '../../src/services/cross-crew';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const tenantId = 'shared:amend-059';
const token = 'amend-059-credential';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const envelope = (requestId: string) => ({
  contractVersion: '1.0' as const,
  correlationId: 'amend-059',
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

async function harness(
  store: Store,
  arbiter: CrossCrewArbiter = new HybridPeerArbiter(),
  classification: SharedBlocker['classification'] = 'in_scope_prerequisite',
) {
  const clock = new FakeClock(new Date('2026-12-20T10:00:00.000Z'));
  const now = clock.now().toISOString();
  const deadline = '2026-12-20T11:00:00.000Z';
  const manifestDigest = hash('accepted design');
  const config: SharedConfiguration = {
    collaborationId: 'amend-059',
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
      createdAt?: string;
      territory?: string[];
      contracts?: string[];
    } = {},
  ) {
    const owner = options.tenantId ?? tenantId;
    const createdAt = options.createdAt ?? (runId === 'local' ? now : '2026-12-19T10:00:00.000Z');
    store.insertCrewRun({
      id: runId,
      tenantId: owner,
      brief: 'Run ' + runId,
      workingContext: { repoPath: '/tmp/amend-059', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 3, reviewIterationCap: 3, models: {} },
      state: options.terminal ? 'done' : 'executing',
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
      planningState: 'planned',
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
  const local = seedRun('local', {
    territory: ['src/original'],
    contracts: ['original-api'],
  });
  store.updateCrewRun({ ...store.getCrewRun(tenantId, 'local')!, territory: ['src/original'] });
  for (const key of ['affected', 'existing', 'integration']) {
    const id = 'local:' + key;
    store.insertTask({
      id,
      tenantId,
      crewRunId: 'local',
      description: 'Existing ' + key,
      dependsOn: key === 'integration' ? ['local:affected', 'local:existing'] : [],
      role: 'worker',
      state: key === 'integration' ? 'blocked' : 'ready',
      claimedBy: null,
      attempt: 0,
      createdAt: now,
      updatedAt: now,
    });
    const label: SharedRunRecord['taskLabels'][string] & CrossCrewDeclarations = {
      key,
      title: 'Existing ' + key,
      capabilities: [],
      reviewCapabilities: [],
      integration: key === 'integration',
      territory: ['src/' + key],
      contracts: [key + '-api'],
    };
    local.taskLabels[id] = label;
    local.projection!.tasks[id] = { substantial: false, marker: '<!-- ' + key + ' -->' };
  }
  store.putSharedRun(local);
  seedRun('peer', { taskCount: 1 });
  const requested = (await service.execute('change_request', token, {
    ...envelope('request-change'),
    runId: 'local',
    blocker: {
      classification,
      reason: 'Missing prerequisite for the affected task',
      affectedTaskIds: ['local:affected'],
      evidenceDigest: hash('bounded change evidence'),
    },
  })) as { requestId: string };
  const input: SharedChangeAmendInput = {
    ...envelope('amend'),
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
    changeRequestId: requested.requestId,
    newTasks: [task('prerequisite')],
    addDependencies: [{ taskId: 'local:affected', dependsOn: ['prerequisite'] }],
  };
  const submit = (value: SharedChangeAmendInput = input) =>
    service.execute('change_amend', token, value);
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
    records: store.listCrewRecords(tenantId, 'local'),
    activity: store.listCrewActivity('local'),
    request: store.getSharedRequest(tenantId, 'planner', 'change_amend', input.requestId),
  });
  return { store, clock, config, service, input, submit, snapshot, seedRun, arbiter };
}

type Harness = Awaited<ReturnType<typeof harness>>;
const relation = (patch: Partial<PeerRelationDeclaration> = {}): PeerRelationDeclaration => ({
  kind: 'sequence',
  targetRunId: 'peer',
  taskKeys: ['prerequisite'],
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
  taskKey = 'prerequisite',
): Extract<ArbiterDirective, { kind: 'apply_pact' }> => {
  const dependentTaskId = context.blackboard.entries
    .find((run) => run.runId === 'local')!
    .tasks.find((task) => task.key === taskKey)!.taskId;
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

const nativeId = (store: Store, key: string) =>
  Object.entries(store.getSharedRun(tenantId, 'local')!.taskLabels).find(
    ([, label]) => label.key === key,
  )![0];

function expectPeerAmendment(store: Store, before: SharedRunRecord) {
  const bulletin = expect.objectContaining({
    kind: 'peer_contract_changed',
    sourceRunId: 'local',
    targetRunId: before.runId,
  });
  expect(store.getSharedRun(tenantId, before.runId)).toEqual({
    ...before,
    bulletins: expect.objectContaining({
      entries: [...(before.bulletins?.entries ?? []), bulletin],
    }),
    pendingBulletins: [...(before.pendingBulletins ?? before.bulletins?.entries ?? []), bulletin],
  });
}

function makeImmutable(
  h: Harness,
  taskId: string,
  state: 'claimed' | 'in_progress' | 'completed' | 'active assignment' | 'suspect assignment',
) {
  if (state === 'active assignment' || state === 'suspect assignment') {
    const metadata = h.store.getSharedRun(tenantId, 'local')!;
    metadata.coordination!.assignments.push({
      ...metadata.coordination!.assignments[0]!,
      assignmentId: 'held-' + taskId,
      kind: 'work',
      taskId,
      attempt: 0,
      state: state === 'active assignment' ? 'active' : 'suspect',
    });
    h.store.putSharedRun(metadata);
  } else h.store.updateTask({ ...h.store.getTask(tenantId, taskId)!, state });
  h.input.expectedRevision = h.store.getCrewRevision(tenantId, 'local');
}

async function subsequentAmendment(h: Harness) {
  const change = (await h.service.execute('change_request', token, {
    ...envelope('request-subsequent-change'),
    runId: 'local',
    blocker: {
      classification: 'in_scope_prerequisite',
      reason: 'Another prerequisite for the affected task',
      affectedTaskIds: ['local:affected'],
      evidenceDigest: hash('subsequent change evidence'),
    },
  })) as { requestId: string };
  Object.assign(h.input, {
    ...envelope('subsequent-amend'),
    changeRequestId: change.requestId,
    expectedRevision: h.store.getCrewRevision(tenantId, 'local'),
    newTasks: [task('subsequent', { territory: ['src/unrelated'], contracts: [] })],
    addDependencies: [{ taskId: 'local:affected', dependsOn: ['subsequent'] }],
  });
  delete h.input.peerRelations;
}

describe.each(['memory', 'sqlite'] as const)('%s atomic cross-crew amendments', (kind) => {
  let store: Store;
  afterEach(() => {
    vi.restoreAllMocks();
    store?.close();
  });
  const setup = async (
    arbiter?: CrossCrewArbiter,
    classification?: SharedBlocker['classification'],
  ) => {
    store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
    return harness(store, arbiter, classification);
  };

  it('publishes declaration amendments to removed and added territory and contract intersections', async () => {
    const h = await setup(adapter(() => ({ kind: 'allow' })));
    const local = store.getSharedRun(tenantId, 'local')!;
    for (const label of Object.values(local.taskLabels)) {
      delete label.territory;
      delete label.contracts;
    }
    store.putSharedRun(local);
    h.seedRun('removed-territory', { territory: ['src/original/api.ts'] });
    h.seedRun('removed-contract', { contracts: ['original-api'] });
    h.seedRun('added-territory', { territory: ['src/changed/api.ts'] });
    h.seedRun('added-contract', { contracts: ['changed-api'] });
    h.seedRun('pact-peer', { territory: ['src/pact'] });
    h.seedRun('dependency-peer', { territory: ['src/dependency'] });
    h.seedRun('unrelated', { territory: ['src/unrelated'], contracts: ['other-api'] });
    h.seedRun('foreign-scope', { scopeId: 'elsewhere', contracts: ['original-api'] });
    h.seedRun('foreign-tenant', { tenantId: 'shared:other', contracts: ['original-api'] });
    const now = h.clock.now().toISOString();
    store.putCrossCrewPact({
      pactId: 'milestone-pact',
      tenantId,
      scopeId: 'scope',
      proposerRunId: 'local',
      targetRunId: 'pact-peer',
      kind: 'shared_contract',
      terms: { reason: 'Existing shared agreement', contracts: ['separate-api'] },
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
    h.input.territory = ['src/changed'];
    h.input.contracts = ['changed-api'];
    h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');
    await h.submit();
    const peers = [
      'removed-territory',
      'removed-contract',
      'added-territory',
      'added-contract',
      'pact-peer',
      'dependency-peer',
    ];
    for (const peer of peers)
      expect(store.getSharedRun(tenantId, peer)?.bulletins?.entries).toEqual([
        expect.objectContaining({
          sourceRunId: 'local',
          targetRunId: peer,
          kind: 'peer_contract_changed',
          paths: ['src/changed', 'src/original'],
        }),
      ]);
    const beforeReplay = peers.map((peer) => store.getSharedRun(tenantId, peer)?.bulletins);
    await h.submit();
    expect(peers.map((peer) => store.getSharedRun(tenantId, peer)?.bulletins)).toEqual(
      beforeReplay,
    );
    for (const peer of ['unrelated', 'foreign-scope'])
      expect(store.getSharedRun(tenantId, peer)?.bulletins).toBeUndefined();
    expect(store.getSharedRun('shared:other', 'foreign-tenant')?.bulletins).toBeUndefined();
  });

  it('does not emit a contract milestone when an amendment leaves effective declarations unchanged', async () => {
    const h = await setup(adapter(() => ({ kind: 'allow' })));
    h.seedRun('intersection', { territory: ['src/affected'], contracts: ['affected-api'] });
    h.input.territory = ['src/original/'];
    h.input.contracts = ['original-api'];
    h.input.newTasks[0]!.territory = [];
    h.input.newTasks[0]!.contracts = [];
    await h.submit();
    expect(store.getSharedRun(tenantId, 'intersection')?.bulletins).toBeUndefined();
  });

  it('bounds oversized amendment bulletins while routing full before-and-after declarations', async () => {
    const h = await setup(adapter(() => ({ kind: 'allow' })));
    const removedPath = 'src/z-removed/api.ts';
    const addedPath = 'src/z-added/api.ts';
    // Keep each declaration within 32 prefixes while exceeding the bulletin byte budget.
    const territory = (version: string, lastPath: string) => [
      ...Array.from(
        { length: 31 },
        (_, index) =>
          `src/a-${String(index).padStart(3, '0')}/${'component-'.repeat(48)}${version}.ts`,
      ),
      lastPath,
    ];
    const beforeTerritory = territory('removed', removedPath);
    const afterTerritory = territory('added', addedPath);
    const fullPaths = [...beforeTerritory, ...afterTerritory].sort();
    expect(Buffer.byteLength(JSON.stringify(fullPaths), 'utf8')).toBeGreaterThan(16_384);
    const local = store.getSharedRun(tenantId, 'local')!;
    local.territory = beforeTerritory;
    local.contracts = ['removed-api'];
    for (const label of Object.values(local.taskLabels)) {
      delete label.territory;
      delete label.contracts;
    }
    store.putSharedRun(local);
    store.updateCrewRun({ ...store.getCrewRun(tenantId, 'local')!, territory: beforeTerritory });
    h.seedRun('late-removed', { territory: [removedPath], contracts: [] });
    h.seedRun('late-added', { territory: [addedPath], contracts: [] });
    h.seedRun('removed-contract', { territory: [], contracts: ['removed-api'] });
    h.seedRun('added-contract', { territory: [], contracts: ['added-api'] });
    h.seedRun('unrelated', { territory: ['src/unrelated'], contracts: ['unrelated-api'] });
    h.input.territory = afterTerritory;
    h.input.contracts = ['added-api'];
    h.input.newTasks[0]!.territory = afterTerritory;
    h.input.newTasks[0]!.contracts = ['added-api'];
    h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');

    await h.submit();

    expect(store.getCrewRun(tenantId, 'local')!.territory).toEqual(afterTerritory);
    const amended = store.getSharedRun(tenantId, 'local')!;
    expect(amended.territory).toEqual(afterTerritory);
    expect(amended.contracts).toEqual(['added-api']);
    expect(amended.taskLabels[nativeId(store, 'prerequisite')]).toMatchObject({
      territory: afterTerritory,
      contracts: ['added-api'],
    });
    const peers = ['late-removed', 'late-added', 'removed-contract', 'added-contract'];
    for (const peer of peers) {
      const aggregate = store.getSharedRun(tenantId, peer)!.bulletins!;
      expect(aggregate.entries).toHaveLength(1);
      expect(Buffer.byteLength(JSON.stringify(aggregate), 'utf8')).toBeLessThanOrEqual(16_384);
      const bulletin = aggregate.entries[0]!;
      expect(bulletin).toMatchObject({
        sourceRunId: 'local',
        targetRunId: peer,
        kind: 'peer_contract_changed',
      });
      expect(bulletin.paths.length).toBeGreaterThan(0);
      expect(bulletin.paths).toEqual(fullPaths.slice(0, bulletin.paths.length));
      expect(bulletin.paths).not.toContain(removedPath);
      expect(bulletin.paths).not.toContain(addedPath);
      expect(bulletin.summary).toMatch(
        new RegExp(`\\b${fullPaths.length - bulletin.paths.length}\\b.*omitted`),
      );
    }
    expect(store.getSharedRun(tenantId, 'unrelated')!.bulletins).toBeUndefined();
    const beforeReplay = peers.map((peer) => store.getSharedRun(tenantId, peer)!.bulletins);
    await h.submit();
    expect(peers.map((peer) => store.getSharedRun(tenantId, peer)!.bulletins)).toEqual(
      beforeReplay,
    );
    expect(store.getSharedRun(tenantId, 'local')).toEqual(amended);
  });

  it('publishes an added task contract boundary even when the aggregate contracts are unchanged', async () => {
    const h = await setup(adapter(() => ({ kind: 'allow' })));
    h.seedRun('intersection', { contracts: ['affected-api'] });
    h.input.newTasks[0]!.territory = [];
    h.input.newTasks[0]!.contracts = ['affected-api'];
    await h.submit();
    expect(store.getSharedRun(tenantId, 'intersection')?.bulletins?.entries).toEqual([
      expect.objectContaining({ kind: 'peer_contract_changed', sourceRunId: 'local' }),
    ]);
  });

  it('publishes task-only contract changes while preserving existing execution leases', async () => {
    const h = await setup(adapter(() => ({ kind: 'allow' })));
    const peer = h.seedRun('intersection', { contracts: ['new-task-api'] });
    const local = store.getSharedRun(tenantId, 'local')!;
    peer.coordination!.assignments.push({
      ...local.coordination!.assignments[0]!,
      assignmentId: 'peer-active-worker',
      runId: 'intersection',
      kind: 'work',
      taskId: 'peer-task',
      attempt: 0,
    });
    store.putSharedRun(peer);
    const leases = structuredClone(peer.coordination!.assignments);
    h.input.newTasks[0]!.territory = [];
    h.input.newTasks[0]!.contracts = ['new-task-api'];
    await h.submit();
    const updated = store.getSharedRun(tenantId, 'intersection')!;
    expect(updated.bulletins?.entries).toEqual([
      expect.objectContaining({ kind: 'peer_contract_changed', sourceRunId: 'local' }),
    ]);
    expect(updated.coordination!.assignments).toEqual(leases);
  });

  it.each(['sequence', 'deduplicate'] as const)(
    'persists amended metadata and accepted %s coordination with native task IDs',
    async (kind) => {
      const h = await setup();
      const existingLabels = store.getSharedRun(tenantId, 'local')!.taskLabels;
      const peerBefore = store.getSharedRun(tenantId, 'peer');
      const peerTasksBefore = store.listTasks('peer');
      h.input.territory = ['src/amended/'];
      h.input.contracts = ['amended-api'];
      h.input.newTasks[0]!.territory = ['src/prerequisite/'];
      h.input.newTasks[0]!.contracts = ['prerequisite-api'];
      h.input.peerRelations = [relation({ kind })];
      await h.submit();
      const id = nativeId(store, 'prerequisite');
      expect(id).not.toBe('prerequisite');
      expect(store.getCrewRun(tenantId, 'local')).toMatchObject({
        territory: ['src/amended'],
        state: 'executing',
      });
      const metadata = store.getSharedRun(tenantId, 'local')! as SharedRunRecord &
        CrossCrewDeclarations;
      expect(metadata).toMatchObject({ territory: ['src/amended'], contracts: ['amended-api'] });
      expect(metadata.taskLabels[id]).toMatchObject({
        territory: ['src/prerequisite'],
        contracts: ['prerequisite-api'],
      });
      for (const [taskId, label] of Object.entries(existingLabels))
        expect(metadata.taskLabels[taskId]).toEqual(label);
      expect(store.getTask(tenantId, 'local:affected')).toMatchObject({
        dependsOn: [id],
        state: 'blocked',
      });
      expect(store.getTask(tenantId, id)?.state).toBe('blocked');
      expect(store.getTask(tenantId, 'local:existing')?.state).toBe('ready');
      expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual([
        expect.objectContaining({
          kind,
          state: 'accepted',
          proposerRunId: 'local',
          targetRunId: 'peer',
          decidedBy: 'cross-crew:hybrid',
          ...(kind === 'deduplicate' ? { terms: expect.objectContaining({ taskIds: [id] }) } : {}),
        }),
      ]);
      expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual([
        expect.objectContaining({
          dependentRunId: 'local',
          dependentTaskId: id,
          upstreamRunId: 'peer',
          upstreamTaskId: 'peer:task-0',
          state: 'waiting',
        }),
      ]);
      expect(store.listTaskDecisions(tenantId, 'local')).toEqual([
        expect.objectContaining({
          taskId: id,
          decisionClass: 'B',
          decidedBy: 'cross-crew:hybrid',
        }),
      ]);
      expect(store.listCrewRecords(tenantId, 'local')).toContainEqual(
        expect.objectContaining({
          kind: 'amendment',
          result: { changeRequestId: h.input.changeRequestId, state: 'applied' },
        }),
      );
      expect(store.getSharedRequest(tenantId, 'planner', 'change_amend', 'amend')).toBeDefined();
      expect(store.getSharedRun(tenantId, 'peer')).toEqual({
        ...peerBefore,
        bulletins: expect.objectContaining({
          entries: [
            expect.objectContaining({ kind: 'peer_contract_changed', sourceRunId: 'local' }),
          ],
        }),
        pendingBulletins: [
          expect.objectContaining({ kind: 'peer_contract_changed', sourceRunId: 'local' }),
        ],
      });
      expect(store.listTasks('peer')).toEqual(peerTasksBefore);
    },
  );

  describe.each(['sequence', 'deduplicate'] as const)('existing %s coordination', (kind) => {
    async function coordinated() {
      const h = await setup();
      h.seedRun('overlapping-peer', { taskCount: 1, territory: ['src/prerequisite'] });
      h.input.newTasks[0]!.territory = ['src/prerequisite'];
      const declaration = relation({
        kind,
        targetRunId: 'overlapping-peer',
        upstreamTaskId: 'overlapping-peer:task-0',
      });
      h.input.peerRelations = [declaration];
      await h.submit();
      return { h, declaration };
    }

    if (kind === 'sequence')
      it('does not newly deduplicate immutable work merely because its dependency already exists', async () => {
        const { h, declaration } = await coordinated();
        await subsequentAmendment(h);
        makeImmutable(h, nativeId(store, 'prerequisite'), 'completed');
        h.input.peerRelations = [{ ...declaration, kind: 'deduplicate' }];
        await rejectsWithoutMutation(h, 'CONFLICT');
      });

    it.each([
      'claimed',
      'in_progress',
      'completed',
      'active assignment',
      'suspect assignment',
    ] as const)('reuses exact accepted terms for an immutable task with %s work', async (state) => {
      const { h, declaration } = await coordinated();
      const prerequisiteId = nativeId(store, 'prerequisite');
      await subsequentAmendment(h);
      makeImmutable(h, prerequisiteId, state);
      h.input.peerRelations = [declaration];
      const originalTask = store.getTask(tenantId, prerequisiteId);
      const pacts = store.listCrossCrewPacts(tenantId, 'scope');
      const dependencies = store.listCrossCrewDependencies(tenantId, 'scope');
      const decisions = store.listTaskDecisions(tenantId, 'local');
      await h.submit();
      expect(store.getTask(tenantId, prerequisiteId)).toEqual(originalTask);
      expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual(pacts);
      expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual(dependencies);
      expect(store.listTaskDecisions(tenantId, 'local')).toEqual(decisions);
    });

    it.each(['waiting', 'satisfied', 'upstream_failed'] as const)(
      'expands overlapping old/new task selections while preserving the %s dependency',
      async (state) => {
        const { h, declaration } = await coordinated();
        const prerequisiteId = nativeId(store, 'prerequisite');
        const originalPact = store.listCrossCrewPacts(tenantId, 'scope')[0]!;
        const originalDecisions = store.listTaskDecisions(tenantId, 'local');
        const persisted = {
          ...store.listCrossCrewDependencies(tenantId, 'scope')[0]!,
          state,
          ...(state === 'satisfied'
            ? { satisfiedBranch: 'peer/delivery', satisfiedSha: 'a'.repeat(40) }
            : {}),
          updatedAt: '2026-12-20T10:01:00.000Z',
        };
        store.putCrossCrewDependency(persisted);
        await subsequentAmendment(h);
        makeImmutable(h, prerequisiteId, 'completed');
        const originalTask = store.getTask(tenantId, prerequisiteId);
        h.input.peerRelations = [{ ...declaration, taskKeys: ['prerequisite', 'subsequent'] }];
        const response = await h.submit();
        const subsequentId = nativeId(store, 'subsequent');
        const pacts = store.listCrossCrewPacts(tenantId, 'scope');
        expect(pacts).toHaveLength(2);
        expect(pacts).toContainEqual(originalPact);
        const expanded = pacts.find((pact) => pact.pactId !== originalPact.pactId)!;
        expect(expanded.terms).toMatchObject({
          dependencies: expect.arrayContaining([
            expect.objectContaining({ dependentTaskId: prerequisiteId }),
            expect.objectContaining({ dependentTaskId: subsequentId }),
          ]),
          ...(kind === 'deduplicate' ? { taskIds: [prerequisiteId, subsequentId].sort() } : {}),
        });
        expect(store.listCrossCrewDependencies(tenantId, 'scope')).toHaveLength(2);
        expect(store.listCrossCrewDependencies(tenantId, 'scope')).toContainEqual(persisted);
        expect(store.listCrossCrewDependencies(tenantId, 'scope')).toContainEqual(
          expect.objectContaining({ dependentTaskId: subsequentId, state: 'waiting' }),
        );
        expect(store.getTask(tenantId, prerequisiteId)).toEqual(originalTask);
        expect(store.listTaskDecisions(tenantId, 'local')).toHaveLength(3);
        expect(store.listTaskDecisions(tenantId, 'local')).toEqual(
          expect.arrayContaining(originalDecisions),
        );
        const committed = h.snapshot();
        expect(await h.submit()).toEqual(response);
        expect(h.snapshot()).toEqual(committed);
      },
    );

    it.each(['omitted', 'repeated', 'new'] as const)(
      'reuses accepted coordination on a subsequent amendment with %s relations',
      async (relations) => {
        const { h, declaration } = await coordinated();
        const pacts = store.listCrossCrewPacts(tenantId, 'scope');
        const dependencies = store.listCrossCrewDependencies(tenantId, 'scope');
        const decisions = store.listTaskDecisions(tenantId, 'local');
        const prerequisiteId = nativeId(store, 'prerequisite');
        await subsequentAmendment(h);
        if (relations === 'repeated') h.input.peerRelations = [declaration];
        if (relations === 'new')
          h.input.peerRelations = [relation({ kind, taskKeys: ['subsequent'] })];
        const response = await h.submit();
        const count = relations === 'new' ? 2 : 1;
        expect(store.listCrossCrewPacts(tenantId, 'scope')).toHaveLength(count);
        expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual(expect.arrayContaining(pacts));
        expect(store.listCrossCrewDependencies(tenantId, 'scope')).toHaveLength(count);
        expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual(
          expect.arrayContaining(dependencies),
        );
        expect(store.listTaskDecisions(tenantId, 'local')).toHaveLength(count);
        expect(store.listTaskDecisions(tenantId, 'local')).toEqual(
          expect.arrayContaining(decisions),
        );
        expect(store.getTask(tenantId, 'local:affected')?.dependsOn).toEqual([
          prerequisiteId,
          nativeId(store, 'subsequent'),
        ]);
        expect(store.getSharedRun(tenantId, 'local')!.taskLabels[prerequisiteId]).toMatchObject({
          territory: ['src/prerequisite'],
        });
        expect(
          store.listCrewRecords(tenantId, 'local').filter((row) => row.kind === 'amendment'),
        ).toHaveLength(2);
        const committed = h.snapshot();
        expect(await h.submit()).toEqual(response);
        expect(h.snapshot()).toEqual(committed);
      },
    );

    it.each(['new task', 'superseded pact', 'cancelled dependency'] as const)(
      'does not reuse accepted coordination for an unresolved overlap: %s',
      async (scenario) => {
        const { h } = await coordinated();
        await subsequentAmendment(h);
        if (scenario === 'new task') h.input.newTasks[0]!.territory = ['src/prerequisite'];
        if (scenario === 'superseded pact')
          store.putCrossCrewPact({
            ...store.listCrossCrewPacts(tenantId, 'scope')[0]!,
            state: 'superseded',
          });
        if (scenario === 'cancelled dependency')
          store.putCrossCrewDependency({
            ...store.listCrossCrewDependencies(tenantId, 'scope')[0]!,
            state: 'cancelled',
          });
        await rejectsWithoutMutation(h, 'UNSUPPORTED_CAPABILITY');
      },
    );
  });

  it('expands whole-run deduplication while retaining accepted immutable tasks and its satisfied dependency', async () => {
    const h = await setup();
    const declaration = relation({ kind: 'deduplicate', taskKeys: undefined });
    h.input.peerRelations = [declaration];
    await h.submit();
    const originalPact = store.listCrossCrewPacts(tenantId, 'scope')[0]!;
    const persisted = {
      ...store.listCrossCrewDependencies(tenantId, 'scope')[0]!,
      state: 'satisfied' as const,
      satisfiedBranch: 'peer/delivery',
      satisfiedSha: 'b'.repeat(40),
      updatedAt: '2026-12-20T10:01:00.000Z',
    };
    store.putCrossCrewDependency(persisted);
    await subsequentAmendment(h);
    makeImmutable(h, 'local:existing', 'completed');
    const originalTask = store.getTask(tenantId, 'local:existing');
    h.input.peerRelations = [declaration];
    await h.submit();
    expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual([persisted]);
    const pacts = store.listCrossCrewPacts(tenantId, 'scope');
    expect(pacts).toHaveLength(2);
    expect(pacts).toContainEqual(originalPact);
    expect(pacts.find((pact) => pact.pactId !== originalPact.pactId)?.terms).toMatchObject({
      taskIds: [
        'local:affected',
        'local:existing',
        'local:integration',
        nativeId(store, 'prerequisite'),
        nativeId(store, 'subsequent'),
      ].sort(),
    });
    expect(store.getTask(tenantId, 'local:existing')).toEqual(originalTask);
  });

  describe.each(['sequence', 'deduplicate'] as const)('new %s coordination targets', (kind) => {
    describe.each(['selected task', 'whole run'] as const)('%s', (selection) => {
      it.each(['executing', 'paused'] as const)(
        'blocks ready work outside the affected tasks and withdraws its invitations while %s',
        async (state) => {
          const h = await setup();
          await h.submit();
          await subsequentAmendment(h);
          const originalInvitations = store
            .getSharedRun(tenantId, 'local')!
            .coordination!.invitations.filter((invitation) => invitation.kind === 'work');
          const waitingIds =
            selection === 'selected task'
              ? ['local:existing']
              : store.listTasks('local').map((task) => task.id);
          const invitations = originalInvitations.filter((invitation) =>
            waitingIds.includes(invitation.taskId!),
          );
          expect(invitations.length).toBeGreaterThan(0);
          expect(invitations.every((invitation) => invitation.state === 'active')).toBe(true);
          expect(store.getTask(tenantId, 'local:existing')?.state).toBe('ready');
          const inbox = () =>
            h.service.execute('inbox', token, {
              contractVersion: '1.0',
              correlationId: 'amend-059',
              scopeId: 'scope',
              sessionId: h.input.sessionId,
              generation: h.input.generation,
              role: 'worker',
              limit: 100,
              waitMs: 0,
            }) as Promise<{ deliveries: Array<{ kind: string; taskId?: string }> }>;
          expect((await inbox()).deliveries).toContainEqual(
            expect.objectContaining({ kind: 'work_available', taskId: 'local:existing' }),
          );
          store.updateCrewRun({ ...store.getCrewRun(tenantId, 'local')!, state });
          h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');
          h.input.peerRelations = [
            relation({ kind, taskKeys: selection === 'selected task' ? ['existing'] : undefined }),
          ];
          const response = await h.submit();
          for (const id of waitingIds) expect(store.getTask(tenantId, id)?.state).toBe('blocked');
          const persistedInvitations = store.getSharedRun(tenantId, 'local')!.coordination!
            .invitations;
          for (const invitation of invitations) {
            expect(persistedInvitations).toContainEqual(
              expect.objectContaining({ messageId: invitation.messageId, state: 'retired' }),
            );
            expect(
              store.getDeliveryForMessageAndRecipient(
                tenantId,
                invitation.messageId,
                invitation.mailboxActorId,
              )?.state,
            ).toBe('aged_out');
          }
          for (const invitation of originalInvitations.filter(
            (invitation) => !waitingIds.includes(invitation.taskId!),
          ))
            expect(persistedInvitations).toContainEqual(invitation);
          const committed = h.snapshot();
          expect(await h.submit()).toEqual(response);
          expect(h.snapshot()).toEqual(committed);
          expect((await inbox()).deliveries).not.toContainEqual(
            expect.objectContaining({ kind: 'work_available', taskId: 'local:existing' }),
          );
        },
      );

      it.each([
        'claimed',
        'in_progress',
        'completed',
        'active assignment',
        'suspect assignment',
      ] as const)(
        'rejects newly targeting unrelated existing %s work without mutation',
        async (state) => {
          const h = await setup();
          makeImmutable(h, 'local:existing', state);
          const declaration = relation({
            kind,
            taskKeys: selection === 'selected task' ? ['existing'] : undefined,
          });
          if (selection === 'selected task') h.input.newTasks[0]!.peerRelations = [declaration];
          else h.input.peerRelations = [declaration];
          await rejectsWithoutMutation(h, 'CONFLICT');
        },
      );
    });
  });

  it.each(['whole run', 'selected upstream task'] as const)(
    'honors incoming accepted sequencing behind the amended %s without rewriting peer work',
    async (selection) => {
      const h = await setup();
      h.seedRun('younger-peer', { taskCount: 1, territory: ['src/existing'] });
      store.updateCrewRun({
        ...store.getCrewRun(tenantId, 'younger-peer')!,
        createdAt: '2026-12-20T10:01:00.000Z',
      });
      const terms = {
        dependentRunId: 'younger-peer',
        upstreamRunId: 'local',
        ...(selection === 'selected upstream task' ? { upstreamTaskId: 'local:existing' } : {}),
        gitMode: 'wait_only' as const,
      };
      store.putCrossCrewDependency(dependency(terms));
      store.putCrossCrewPact({
        pactId: 'incoming-sequence',
        tenantId,
        scopeId: 'scope',
        proposerRunId: 'younger-peer',
        targetRunId: 'local',
        arbiterMode: 'hybrid',
        state: 'accepted',
        round: 1,
        expiresAt: '2026-12-20T09:00:00.000Z',
        createdAt: '2026-12-20T08:00:00.000Z',
        updatedAt: '2026-12-20T08:00:00.000Z',
        kind: 'sequence',
        terms: { reason: 'Wait for the older run', dependencies: [terms] },
      });
      const before = {
        pacts: store.listCrossCrewPacts(tenantId, 'scope'),
        dependencies: store.listCrossCrewDependencies(tenantId, 'scope'),
        peer: store.getSharedRun(tenantId, 'younger-peer'),
        peerTasks: store.listTasks('younger-peer'),
        existing: store.getTask(tenantId, 'local:existing'),
      };
      h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');
      const response = await h.submit();
      expect(store.getTask(tenantId, 'local:affected')?.dependsOn).toEqual([
        nativeId(store, 'prerequisite'),
      ]);
      expect(store.getTask(tenantId, 'local:existing')).toEqual(before.existing);
      expect(store.getTask(tenantId, nativeId(store, 'prerequisite'))?.state).toBe('ready');
      expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual(before.pacts);
      expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual(before.dependencies);
      expectPeerAmendment(store, before.peer!);
      expect(store.listTasks('younger-peer')).toEqual(before.peerTasks);
      expect(store.listTaskDecisions(tenantId, 'local')).toEqual([]);
      const committed = h.snapshot();
      expect(await h.submit()).toEqual(response);
      expect(h.snapshot()).toEqual(committed);
    },
  );

  describe.each(['sequence', 'deduplicate'] as const)(
    'initial %s followed by an upstream amendment',
    (pactKind) => {
      async function planning(
        declaration: 'inherited run' | 'explicit task',
        field: 'territory' | 'contracts',
      ) {
        const h = await setup();
        const peer = h.seedRun('younger-peer', { createdAt: '2026-12-20T10:01:00.000Z' });
        const assignment = store.getSharedRun(tenantId, 'local')!.coordination!.assignments[0]!;
        peer.planningState = 'claimed';
        peer.coordination!.assignments = [
          {
            ...assignment,
            runId: peer.runId,
            assignmentId: 'younger-assignment',
            designAuthorization: { ...assignment.designAuthorization!, runId: peer.runId },
          },
        ];
        store.putSharedRun(peer);
        store.updateCrewRun({
          ...store.getCrewRun(tenantId, peer.runId)!,
          state: 'planning',
        });
        const overlap = { [field]: [field === 'territory' ? 'src/existing' : 'existing-api'] };
        const input: SharedPlanInput = {
          ...envelope('younger-plan'),
          runId: peer.runId,
          sessionId: h.input.sessionId,
          generation: h.input.generation,
          assignmentId: 'younger-assignment',
          token: h.input.token,
          processInstanceId: h.input.processInstanceId,
          planningAttempt: 0,
          expectedRevision: store.getCrewRevision(tenantId, peer.runId),
          designManifestDigest: h.input.designManifestDigest,
          designReviewReceiptId: h.input.designReviewReceiptId,
          expectedDesignRegistryRevision: h.input.expectedDesignRegistryRevision,
          ...overlap,
          tasks: [
            task('copy', declaration === 'explicit task' ? overlap : {}),
            task('integration', {
              integration: true,
              dependsOn: ['copy'],
              ...(declaration === 'explicit task' ? { territory: [], contracts: [] } : {}),
            }),
          ],
          peerRelations: [
            {
              kind: pactKind,
              targetRunId: 'local',
              ...(declaration === 'explicit task' ? { taskKeys: ['copy'] } : {}),
              gitMode: 'wait_only',
            },
          ],
        };
        h.input.newTasks[0]!.territory = ['src/disjoint-prerequisite'];
        h.input.newTasks[0]!.contracts = [];
        return { h, input, overlap };
      }

      describe.each(['inherited run', 'explicit task'] as const)(
        '%s declarations',
        (declaration) => {
          it.each(['territory', 'contracts'] as const)(
            'preserves initial %s acceptance through an unrelated upstream amendment',
            async (field) => {
              const { h, input } = await planning(declaration, field);
              const planned = await h.service.execute('plan', token, input);
              const peerTaskIds = Object.entries(
                store.getSharedRun(tenantId, input.runId)!.taskLabels,
              )
                .filter(([, label]) => declaration === 'inherited run' || label.key === 'copy')
                .map(([id]) => id)
                .sort();
              expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual([
                expect.objectContaining({
                  kind: pactKind,
                  state: 'accepted',
                  ...(pactKind === 'deduplicate'
                    ? { terms: expect.objectContaining({ taskIds: peerTaskIds }) }
                    : {}),
                }),
              ]);
              const before = h.snapshot();
              expect(await h.service.execute('plan', token, input)).toEqual(planned);
              expect(h.snapshot()).toEqual(before);
              h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');

              const amended = await h.submit();

              expect(store.getTask(tenantId, 'local:affected')?.dependsOn).toEqual([
                nativeId(store, 'prerequisite'),
              ]);
              expect(store.getTask(tenantId, nativeId(store, 'prerequisite'))?.state).toBe('ready');
              expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual(before.pacts);
              expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual(
                before.dependencies,
              );
              expectPeerAmendment(
                store,
                before.metadata.find((run) => run.runId === input.runId)!,
              );
              expect(store.listTasks(input.runId)).toEqual(
                before.tasks.filter((task) => task.crewRunId === input.runId),
              );
              expect(store.listTaskDecisions(tenantId, 'local')).toEqual([]);
              const committed = h.snapshot();
              expect(await h.submit()).toEqual(amended);
              expect(h.snapshot()).toEqual(committed);
            },
          );

          it.each(['territory', 'contracts'] as const)(
            'preserves accepted %s overlap with multiple upstream tasks through an unrelated amendment',
            async (field) => {
              const { h, input, overlap } = await planning(declaration, field);
              const local = store.getSharedRun(tenantId, 'local')!;
              Object.assign(local.taskLabels['local:affected']!, overlap);
              store.putSharedRun(local);
              input.peerRelations![0]!.upstreamTaskId = 'local:existing';

              await h.service.execute('plan', token, input);

              const before = h.snapshot();
              expect(before.pacts).toEqual([
                expect.objectContaining({ kind: pactKind, state: 'accepted' }),
              ]);
              expect(
                before.dependencies.every((row) => row.upstreamTaskId === 'local:existing'),
              ).toBe(true);
              h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');

              const amended = await h.submit();

              expect(store.getTask(tenantId, 'local:affected')?.dependsOn).toEqual([
                nativeId(store, 'prerequisite'),
              ]);
              expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual(before.pacts);
              expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual(
                before.dependencies,
              );
              expectPeerAmendment(
                store,
                before.metadata.find((run) => run.runId === input.runId)!,
              );
              expect(store.listTasks(input.runId)).toEqual(
                before.tasks.filter((task) => task.crewRunId === input.runId),
              );
              const committed = h.snapshot();
              expect(await h.submit()).toEqual(amended);
              expect(h.snapshot()).toEqual(committed);
            },
          );

          describe.each(['territory', 'contracts'] as const)('inherited upstream %s', (field) => {
            it.each(['unchanged', 'disjoint addition', 'expanded overlap', 'new overlap'] as const)(
              'checks %s against the persisted upstream declarations',
              async (scenario) => {
                const { h, input } = await planning(declaration, field);
                const local = store.getSharedRun(tenantId, 'local')! as SharedRunRecord &
                  CrossCrewDeclarations;
                const original = field === 'territory' ? 'src/existing/accepted' : 'existing-api';
                local[field] = [original];
                delete (local.taskLabels['local:affected']! as CrossCrewDeclarations)[field];
                store.putSharedRun(local);
                input.peerRelations![0]!.upstreamTaskId = 'local:existing';
                if (field === 'contracts') {
                  input.contracts!.push('additional-api');
                  if (declaration === 'explicit task')
                    input.tasks[0]!.contracts!.push('additional-api');
                }
                await h.service.execute('plan', token, input);
                h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');
                if (scenario === 'unchanged') h.input[field] = [original];
                else if (scenario === 'disjoint addition')
                  h.input[field] = [
                    original,
                    field === 'territory' ? 'docs/disjoint' : 'disjoint-api',
                  ];
                else if (scenario === 'expanded overlap')
                  h.input[field] =
                    field === 'territory' ? ['src/existing'] : [original, 'additional-api'];
                else
                  h.input[field] = [field === 'territory' ? 'src/existing/new' : 'additional-api'];

                if (scenario === 'expanded overlap' || scenario === 'new overlap') {
                  await rejectsWithoutMutation(h, 'UNSUPPORTED_CAPABILITY');
                } else {
                  const before = h.snapshot();
                  await h.submit();
                  expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual(before.pacts);
                  expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual(
                    before.dependencies,
                  );
                  expect(store.getSharedRun(tenantId, 'local')).toMatchObject({
                    [field]: h.input[field],
                  });
                  expect(store.getTask(tenantId, 'local:affected')?.dependsOn).toEqual([
                    nativeId(store, 'prerequisite'),
                  ]);
                }
              },
            );
          });

          it.each(['territory', 'contracts'] as const)(
            'rejects incomplete initial %s coverage without mutation',
            async (field) => {
              const { h, input, overlap } = await planning(declaration, field);
              input.peerRelations![0]!.taskKeys = ['copy'];
              if (declaration === 'explicit task') Object.assign(input.tasks[1]!, overlap);
              const before = h.snapshot();

              await expect(h.service.execute('plan', token, input)).rejects.toMatchObject({
                code: 'UNSUPPORTED_CAPABILITY',
              });

              expect(h.snapshot()).toEqual(before);
              expect(
                store.getSharedRequest(tenantId, 'planner', 'plan', input.requestId),
              ).toBeUndefined();
            },
          );

          it.each(['territory', 'contracts'] as const)(
            'rejects an upstream amendment after an uncovered peer task gains overlapping %s',
            async (field) => {
              const { h, input, overlap } = await planning(declaration, field);
              if (pactKind === 'sequence' && declaration === 'inherited run')
                input.peerRelations![0]!.taskKeys = ['copy', 'integration'];
              await h.service.execute('plan', token, input);
              const peer = store.getSharedRun(tenantId, input.runId)!;
              const original = store.listTasks(input.runId)[0]!;
              store.insertTask({ ...original, id: 'uncovered-task', dependsOn: [] });
              peer.taskLabels['uncovered-task'] = {
                ...peer.taskLabels[original.id]!,
                key: 'uncovered',
                ...(declaration === 'explicit task' ? overlap : {}),
              };
              store.putSharedRun(peer);
              h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');

              await rejectsWithoutMutation(h, 'UNSUPPORTED_CAPABILITY');
            },
          );

          it.each(['territory', 'contracts'] as const)(
            'rejects amendment overlap outside the accepted upstream task for %s',
            async (field) => {
              const { h, input, overlap } = await planning(declaration, field);
              input.peerRelations![0]!.upstreamTaskId = 'local:existing';
              await h.service.execute('plan', token, input);
              h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');
              Object.assign(h.input.newTasks[0]!, overlap);

              await rejectsWithoutMutation(h, 'UNSUPPORTED_CAPABILITY');
            },
          );
        },
      );
    },
  );

  describe('incoming accepted deduplication', () => {
    async function coordinated(
      upstream: 'whole run' | 'selected upstream task',
      dependent: 'whole run' | 'selected peer task',
    ) {
      const h = await setup();
      const peer = h.seedRun('younger-peer', { taskCount: 2 });
      store.updateCrewRun({
        ...store.getCrewRun(tenantId, 'younger-peer')!,
        createdAt: '2026-12-20T10:01:00.000Z',
      });
      Object.assign(peer.taskLabels['younger-peer:task-0']!, { territory: ['src/existing'] });
      store.putSharedRun(peer);
      const terms = {
        dependentRunId: 'younger-peer',
        ...(dependent === 'selected peer task' ? { dependentTaskId: 'younger-peer:task-0' } : {}),
        upstreamRunId: 'local',
        ...(upstream === 'selected upstream task' ? { upstreamTaskId: 'local:existing' } : {}),
        gitMode: 'wait_only' as const,
      };
      store.putCrossCrewDependency(dependency(terms));
      store.putCrossCrewPact({
        pactId: 'incoming-deduplicate',
        tenantId,
        scopeId: 'scope',
        proposerRunId: 'younger-peer',
        targetRunId: 'local',
        arbiterMode: 'hybrid',
        state: 'accepted',
        round: 1,
        expiresAt: '2026-12-20T09:00:00.000Z',
        createdAt: '2026-12-20T08:00:00.000Z',
        updatedAt: '2026-12-20T08:00:00.000Z',
        kind: 'deduplicate',
        terms: {
          reason: 'Reuse the older run task',
          taskIds: ['younger-peer:task-0'],
          dependencies: [terms],
        },
      });
      h.input.newTasks[0]!.territory = ['src/disjoint-prerequisite'];
      h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');
      return h;
    }

    describe.each(['whole run', 'selected upstream task'] as const)('%s upstream', (upstream) => {
      it.each(['whole run', 'selected peer task'] as const)(
        'amends the older run with incoming deduplication scoped to the %s without rewriting peer work',
        async (dependent) => {
          const h = await coordinated(upstream, dependent);
          const before = {
            pacts: store.listCrossCrewPacts(tenantId, 'scope'),
            dependencies: store.listCrossCrewDependencies(tenantId, 'scope'),
            peer: store.getSharedRun(tenantId, 'younger-peer'),
            peerTasks: store.listTasks('younger-peer'),
            existing: store.getTask(tenantId, 'local:existing'),
          };

          const response = await h.submit();

          expect(store.getTask(tenantId, 'local:affected')?.dependsOn).toEqual([
            nativeId(store, 'prerequisite'),
          ]);
          expect(store.getTask(tenantId, nativeId(store, 'prerequisite'))?.state).toBe('ready');
          expect(store.getTask(tenantId, 'local:existing')).toEqual(before.existing);
          expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual(before.pacts);
          expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual(before.dependencies);
          expectPeerAmendment(store, before.peer!);
          expect(store.listTasks('younger-peer')).toEqual(before.peerTasks);
          expect(store.listTaskDecisions(tenantId, 'local')).toEqual([]);
          const committed = h.snapshot();
          expect(await h.submit()).toEqual(response);
          expect(h.snapshot()).toEqual(committed);
        },
      );
    });

    it.each(['unaccepted peer task', 'peer run summary', 'new upstream task'] as const)(
      'rejects unrelated overlap from a %s without mutation',
      async (overlap) => {
        const h = await coordinated('selected upstream task', 'whole run');
        if (overlap === 'new upstream task') h.input.newTasks[0]!.territory = ['src/existing'];
        else {
          const peer = store.getSharedRun(tenantId, 'younger-peer')!;
          const subject =
            overlap === 'peer run summary' ? peer : peer.taskLabels['younger-peer:task-1']!;
          Object.assign(subject, { territory: ['src/existing'] });
          store.putSharedRun(peer);
        }
        await rejectsWithoutMutation(h, 'UNSUPPORTED_CAPABILITY');
      },
    );
  });

  it.each(['retirement', 'replay persistence'] as const)(
    'rolls back newly blocked tasks and retired invitations on failed %s',
    async (failure) => {
      const h = await setup();
      await h.submit();
      await subsequentAmendment(h);
      h.input.peerRelations = [relation({ taskKeys: undefined })];
      const before = h.snapshot();
      const retire = store.setDeliveryState.bind(store);
      const replay = store.putSharedRequest.bind(store);
      const injected =
        failure === 'retirement'
          ? vi.spyOn(store, 'setDeliveryState').mockImplementation((...args) => {
              retire(...args);
              throw new Error('injected invitation rollback');
            })
          : vi.spyOn(store, 'putSharedRequest').mockImplementation((value) => {
              replay(value);
              throw new Error('injected invitation rollback');
            });
      await expect(h.submit()).rejects.toThrow('injected invitation rollback');
      expect(h.snapshot()).toEqual(before);
      injected.mockRestore();
      await h.submit();
      expect(store.getTask(tenantId, 'local:existing')?.state).toBe('blocked');
      expect(
        store
          .getSharedRun(tenantId, 'local')!
          .coordination!.invitations.filter(
            (invitation) => invitation.kind === 'work' && invitation.state !== 'retired',
          ),
      ).toEqual([]);
    },
  );

  describe('persisted dependency consumer', () => {
    const persistedDependency = (patch: Partial<CrossCrewDependency> = {}) =>
      dependency({
        depId: 'imported-peer-obligation',
        dependentRunId: 'local',
        dependentTaskId: 'local:existing',
        upstreamRunId: 'peer',
        state: 'satisfied',
        satisfiedBranch: 'peer/delivery',
        satisfiedSha: 'c'.repeat(40),
        ...patch,
      });
    const pactOnly = (context: CrossCrewPlanContext) => ({
      ...apply(context, 'existing'),
      dependencies: [],
    });

    it('accepts pact-only terms backed by a matching persisted dependency with an arbitrary ID unchanged', async () => {
      const h = await setup(adapter(pactOnly));
      const persisted = persistedDependency();
      store.putCrossCrewDependency(persisted);
      const writeDependency = vi.spyOn(store, 'putCrossCrewDependency');
      await h.submit();
      expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual([persisted]);
      expect(writeDependency).not.toHaveBeenCalled();
      expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual([
        expect.objectContaining({
          pactId: 'custom-pact',
          state: 'accepted',
          terms: expect.objectContaining({
            dependencies: [
              {
                dependentRunId: 'local',
                dependentTaskId: 'local:existing',
                upstreamRunId: 'peer',
                gitMode: 'wait_only',
              },
            ],
          }),
        }),
      ]);
      expect(store.listTaskDecisions(tenantId, 'local')).toEqual([
        expect.objectContaining({ taskId: 'local:existing', decidedBy: 'cross-crew:team_lead' }),
      ]);
    });

    it.each(['missing', 'cancelled', 'wrong scope', 'wrong tenant'] as const)(
      'rejects pact-only terms backed by a %s dependency without mutation',
      async (scenario) => {
        const h = await setup(adapter(pactOnly));
        const persisted = persistedDependency({
          ...(scenario === 'cancelled' ? { state: 'cancelled' } : {}),
          ...(scenario === 'wrong scope' ? { scopeId: 'elsewhere' } : {}),
          ...(scenario === 'wrong tenant' ? { tenantId: 'shared:elsewhere' } : {}),
        });
        if (scenario !== 'missing') store.putCrossCrewDependency(persisted);
        await rejectsWithoutMutation(h, 'BAD_REQUEST');
        expect(
          store.getCrossCrewDependency(persisted.tenantId, persisted.scopeId, persisted.depId),
        ).toEqual(scenario === 'missing' ? undefined : persisted);
      },
    );

    it('rejects a fresh dependency ID for an already persisted tuple without resetting it', async () => {
      const h = await setup(adapter((context) => apply(context, 'existing')));
      const persisted = persistedDependency();
      store.putCrossCrewDependency(persisted);
      await rejectsWithoutMutation(h, 'CONFLICT');
      expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual([persisted]);
    });
  });

  it('maps new and existing task keys to native IDs across the complete amended graph', async () => {
    const h = await setup();
    h.input.newTasks[0]!.dependsOn = ['local:existing'];
    h.input.newTasks.push(task('second', { dependsOn: ['prerequisite'] }));
    h.input.addDependencies[0]!.dependsOn = ['second', 'local:existing'];
    h.input.newTasks[0]!.peerRelations = [relation({ taskKeys: ['prerequisite', 'existing'] })];
    await h.submit();
    const prerequisiteId = nativeId(store, 'prerequisite');
    const secondId = nativeId(store, 'second');
    expect(store.getTask(tenantId, prerequisiteId)?.dependsOn).toEqual(['local:existing']);
    expect(store.getTask(tenantId, secondId)?.dependsOn).toEqual([prerequisiteId]);
    expect(store.getTask(tenantId, 'local:affected')?.dependsOn).toEqual([
      secondId,
      'local:existing',
    ]);
    expect(
      store
        .listCrossCrewDependencies(tenantId, 'scope')
        .map((row) => row.dependentTaskId)
        .sort(),
    ).toEqual([prerequisiteId, 'local:existing'].sort());
  });

  it('preserves omitted declarations in durable metadata and the arbitration proposal', async () => {
    let received: CrossCrewPlanContext | undefined;
    const h = await setup(
      adapter((context) => {
        received = context;
        return { kind: 'allow' };
      }),
    );
    store.insertTaskDecision({
      id: 'existing-decision',
      tenantId,
      crewRunId: 'local',
      taskId: 'local:existing',
      decisionClass: 'B',
      question: 'Which existing interface should this task preserve?',
      choice: 'Preserve the accepted existing API',
      rationale: 'Other tasks already depend on this interface',
      alternativesRejected: ['Replace the interface'],
      decidedBy: 'planner-user',
      createdAt: h.clock.now().toISOString(),
    });
    h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');
    const decisions = store.listTaskDecisions(tenantId, 'local');
    const before = store.getSharedRun(tenantId, 'local')! as SharedRunRecord &
      CrossCrewDeclarations;
    await h.submit();
    const after = store.getSharedRun(tenantId, 'local')! as SharedRunRecord & CrossCrewDeclarations;
    expect(after.territory).toEqual(before.territory);
    expect(after.contracts).toEqual(before.contracts);
    expect(store.getCrewRun(tenantId, 'local')?.territory).toEqual(before.territory);
    for (const [id, label] of Object.entries(before.taskLabels))
      expect(after.taskLabels[id]).toEqual(label);
    expect(received?.plan).toMatchObject({
      territory: ['src/original'],
      contracts: ['original-api'],
      tasks: expect.arrayContaining([
        expect.objectContaining({
          key: 'existing',
          territory: ['src/existing'],
          contracts: ['existing-api'],
        }),
      ]),
    });
    expect(received?.blackboard.entries.find((run) => run.runId === 'local')).toMatchObject({
      territory: ['src/original'],
      contracts: ['original-api'],
      decisions,
      tasks: expect.arrayContaining([
        expect.objectContaining({ taskId: 'local:existing', key: 'existing', state: 'ready' }),
        expect.objectContaining({
          taskId: nativeId(store, 'prerequisite'),
          key: 'prerequisite',
          state: 'blocked',
        }),
      ]),
    });
  });

  it('honors explicit empty run declarations while preserving existing task declarations', async () => {
    const h = await setup();
    h.input.territory = [];
    h.input.contracts = [];
    await h.submit();
    expect(store.getSharedRun(tenantId, 'local')).toMatchObject({ territory: [], contracts: [] });
    expect(store.getCrewRun(tenantId, 'local')?.territory).toEqual([]);
    expect(store.getSharedRun(tenantId, 'local')!.taskLabels['local:existing']).toMatchObject({
      territory: ['src/existing'],
      contracts: ['existing-api'],
    });
  });

  it.each(['run', 'task', 'relation'] as const)(
    'rejects invalid %s territory before writing amendment state',
    async (location) => {
      const arbiter = adapter(() => ({ kind: 'allow' }));
      const h = await setup(arbiter);
      if (location === 'run') h.input.territory = ['../outside'];
      if (location === 'task') h.input.newTasks[0]!.territory = ['/absolute'];
      if (location === 'relation') h.input.peerRelations = [relation({ territory: ['a/../b'] })];
      await rejectsWithoutMutation(h, 'BAD_REQUEST');
      expect(arbiter.evaluatePlan).not.toHaveBeenCalled();
    },
  );

  it.each(['hybrid', 'team_lead'] as const)(
    'validates new, existing and peer references independently of %s policy',
    async (mode) => {
      const h = await setup(
        mode === 'hybrid' ? new HybridPeerArbiter() : adapter(() => ({ kind: 'allow' })),
      );
      h.seedRun('foreign-scope', { scopeId: 'elsewhere', taskCount: 1 });
      for (const patch of [
        { taskKeys: ['missing-new'] },
        { taskKeys: ['local:existing'] },
        { taskKeys: ['peer:task-0'] },
        { taskKeys: [] },
        { targetRunId: 'local' },
        { targetRunId: 'missing-peer' },
        { targetRunId: 'foreign-scope' },
        { upstreamTaskId: 'local:existing' },
        { upstreamTaskId: 'foreign-scope:task-0' },
      ]) {
        h.input.peerRelations = [relation(patch)];
        await rejectsWithoutMutation(h, 'BAD_REQUEST');
      }
      delete h.input.peerRelations;
      h.input.newTasks[0]!.peerRelations = [relation({ taskKeys: ['missing-nested'] })];
      await rejectsWithoutMutation(h, 'BAD_REQUEST');
    },
  );

  it.each(['hybrid', 'team_lead'] as const)(
    'rejects cross-crew cycles from %s before persisting amendments',
    async (mode) => {
      const h = await setup(mode === 'hybrid' ? new HybridPeerArbiter() : adapter(apply));
      store.putCrossCrewDependency(dependency());
      h.input.peerRelations = [relation()];
      await rejectsWithoutMutation(h, 'CONFLICT');
    },
  );

  it('rejects a pre-existing disconnected cycle even when arbitration allows the amendment', async () => {
    const h = await setup(adapter(() => ({ kind: 'allow' })));
    h.seedRun('old-a', { terminal: true });
    h.seedRun('old-b', { terminal: true });
    store.putCrossCrewDependency(
      dependency({ dependentRunId: 'old-a', upstreamRunId: 'old-b', state: 'satisfied' }),
    );
    store.putCrossCrewDependency(
      dependency({ depId: 'reverse', dependentRunId: 'old-b', upstreamRunId: 'old-a' }),
    );
    await rejectsWithoutMutation(h, 'CONFLICT');
  });

  it('replays the exact response without duplicate coordination or arbitration', async () => {
    const arbiter = new HybridPeerArbiter();
    const evaluate = vi.spyOn(arbiter, 'evaluatePlan');
    const h = await setup(arbiter);
    h.input.peerRelations = [relation()];
    const first = await h.submit();
    const committed = h.snapshot();
    expect(await h.submit()).toEqual(first);
    expect(h.snapshot()).toEqual(committed);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(store.listCrossCrewPacts(tenantId, 'scope')).toHaveLength(1);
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
    'rolls back graph, metadata, change state, ledger and replay when %s fails after writing',
    async (method) => {
      const h = await setup();
      h.input.territory = ['src/amended'];
      h.input.contracts = ['amended-api'];
      h.input.newTasks[0]!.territory = ['src/prerequisite'];
      h.input.peerRelations = [relation()];
      const before = h.snapshot();
      const original = store[method].bind(store) as (value: unknown) => void;
      const injected = vi.spyOn(store, method).mockImplementation((value) => {
        original(value);
        throw new Error('injected amendment rollback');
      });
      await expect(h.submit()).rejects.toThrow('injected amendment rollback');
      expect(h.snapshot()).toEqual(before);
      injected.mockRestore();
      await h.submit();
      expect(store.listCrossCrewPacts(tenantId, 'scope')).toHaveLength(1);
      expect(store.listCrossCrewDependencies(tenantId, 'scope')).toHaveLength(1);
      expect(store.listTaskDecisions(tenantId, 'local')).toHaveLength(1);
    },
  );

  it('coordinates an owner decision only after actual operator approval', async () => {
    const h = await setup(undefined, 'owner_decision');
    h.input.peerRelations = [relation()];
    await rejectsWithoutMutation(h, 'FORBIDDEN');
    await h.service.execute('change_decide', token, {
      ...envelope('approve'),
      runId: 'local',
      changeRequestId: h.input.changeRequestId,
      expectedRevision: store.getCrewRevision(tenantId, 'local'),
      decision: 'approved',
      reason: 'Authorize this bounded prerequisite',
    });
    h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');
    await h.submit();
    expect(
      store
        .listTaskDecisions(tenantId, 'local')
        .map((row) => row.decisionClass)
        .sort(),
    ).toEqual(['B', 'C']);
    expect(store.listCrossCrewPacts(tenantId, 'scope')).toHaveLength(1);
  });

  it.each([
    ['approval', 'FORBIDDEN'],
    ['affected', 'FORBIDDEN'],
    ['missing edge', 'BAD_REQUEST'],
    ['claimed', 'CONFLICT'],
    ['lease', 'STALE_ASSIGNMENT'],
    ['revision', 'STALE_REVISION'],
    ['integration', 'BAD_REQUEST'],
    ['duplicate key', 'BAD_REQUEST'],
    ['local cycle', 'BAD_REQUEST'],
    ['foreign dependency', 'NOT_FOUND'],
  ])('preserves the %s amendment requirement', async (scenario, code) => {
    const arbiter = adapter(() => ({ kind: 'allow' }));
    const h = await setup(arbiter, scenario === 'approval' ? 'owner_decision' : undefined);
    if (scenario === 'affected')
      h.input.addDependencies.push({ taskId: 'local:existing', dependsOn: ['prerequisite'] });
    if (scenario === 'missing edge') h.input.addDependencies = [];
    if (scenario === 'claimed') {
      store.updateTask({ ...store.getTask(tenantId, 'local:affected')!, state: 'claimed' });
      h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');
    }
    if (scenario === 'lease') {
      const metadata = store.getSharedRun(tenantId, 'local')!;
      metadata.coordination!.assignments[0]!.leaseExpiresAt = h.clock.now().toISOString();
      store.putSharedRun(metadata);
    }
    if (scenario === 'revision') h.input.expectedRevision--;
    if (scenario === 'integration') h.input.newTasks[0]!.integration = true;
    if (scenario === 'duplicate key') h.input.newTasks[0]!.key = 'existing';
    if (scenario === 'local cycle') h.input.newTasks[0]!.dependsOn = ['local:affected'];
    if (scenario === 'foreign dependency') h.input.newTasks[0]!.dependsOn = ['peer:task-0'];
    await rejectsWithoutMutation(h, code!);
    expect(arbiter.evaluatePlan).not.toHaveBeenCalled();
  });
});
