import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import type { CrossCrewDependency, CrossCrewPact } from '../../src/domain/cross-crew';
import type {
  DeliveryPullRequest,
  SharedAssignmentRecord,
  SharedBulletinBatchIdentity,
  SharedConfiguration,
  SharedCredential,
  SharedOperation,
  SharedPlanInput,
  SharedPlanTask,
  SharedRunRecord,
  SharedScopeRecord,
} from '../../src/domain/shared';
import type { CrewRun, Task } from '../../src/domain/types';
import type { PeerGitPreparation } from '../../src/domain/wave1-types';
import { buildServices } from '../../src/services/container';
import { PoolInvitesService } from '../../src/services/pool-invites';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import {
  blockingCrossCrewDependencies,
  pendingPeerPreparations,
} from '../../src/services/shared/shared-cross-crew-dependencies';
import { SharedCrossCrewRuntime } from '../../src/services/shared/shared-cross-crew-runtime';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

interface RefreshFacade {
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  prerequisites(metadata: SharedRunRecord, scope: SharedScopeRecord, task: Task): boolean;
  refreshReady(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ): void;
}

const tenantId = 'shared:refresh-ready';
const token = 'refresh-ready-credential';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const envelope = (requestId: string) => ({
  contractVersion: '1.0' as const,
  correlationId: 'refresh-ready',
  requestId,
});
const workspace = { id: 'workspace', repositoryId: '20', isolation: 'isolated' as const };
const identity = { installationId: '10', repositoryId: '20', owner: 'owner', repository: 'repo' };
const taskTerritories = {
  selected: ['src/services/shared/shared-cross-crew-runtime.ts'],
  unrelated: ['tests/unit/shared-refresh-ready-cross-crew.test.ts'],
  integration: ['src/services/shared.ts'],
};
const task = (
  key: keyof typeof taskTerritories,
  patch: Partial<SharedPlanTask> = {},
): SharedPlanTask => ({
  key,
  title: key,
  description: 'Implement ' + key,
  dependsOn: [],
  substantial: false,
  integration: false,
  role: 'worker',
  capabilities: [],
  reviewCapabilities: [],
  territory: taskTerritories[key],
  ...patch,
});

async function harness(store: Store) {
  const clock = new FakeClock(new Date('2026-12-20T10:00:00.000Z'));
  const now = clock.now().toISOString();
  const deadline = '2026-12-20T11:00:00.000Z';
  const manifestDigest = hash('accepted design');
  const config: SharedConfiguration = {
    collaborationId: 'refresh-ready',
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
    coordinationMode: 'hybrid',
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
    } = {},
  ) {
    const owner = options.tenantId ?? tenantId;
    const createdAt = runId === 'local' ? now : '2026-12-19T10:00:00.000Z';
    store.insertCrewRun({
      id: runId,
      tenantId: owner,
      brief: 'Run ' + runId,
      workingContext: { repoPath: '/tmp/refresh-ready', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 3, reviewIterationCap: 3, models: {} },
      state: runId === 'local' ? 'planning' : options.terminal ? 'done' : 'executing',
      summary: null,
      createdAt,
      updatedAt: createdAt,
    });
    const metadata: SharedRunRecord = {
      tenantId: owner,
      runId,
      scopeId: options.scopeId ?? 'scope',
      parentIssueId: 'parent-' + runId,
      planningAttempt: 0,
      planningState: runId === 'local' ? 'claimed' : 'planned',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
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
        state: 'blocked',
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
  const internal = service as unknown as RefreshFacade;
  const credential = config.credentials[0]!;
  const refresh = (runId = 'dependent') =>
    store.transaction(() => {
      const context = internal.boundRun(credential, runId);
      internal.refreshReady(credential, context, 'refresh-regression', 'reconcile');
      store.putSharedRun(context.metadata);
    });
  return { store, clock, config, service, internal, input, submit, seedRun, refresh };
}

type Harness = Awaited<ReturnType<typeof harness>>;
const initialUpdatedAt = '2026-12-19T10:00:00.000Z';
const dependency = (patch: Partial<CrossCrewDependency> = {}): CrossCrewDependency => ({
  depId: 'dependency',
  tenantId,
  scopeId: 'scope',
  dependentRunId: 'dependent',
  upstreamRunId: 'peer',
  gitMode: 'wait_only',
  state: 'waiting',
  createdAt: initialUpdatedAt,
  updatedAt: initialUpdatedAt,
  ...patch,
});
const deliveryPr = (patch: Partial<DeliveryPullRequest> = {}): DeliveryPullRequest => ({
  runId: 'peer',
  prNumber: 42,
  prUrl: 'https://github.com/owner/repo/pull/42',
  headBranch: 'postbox/peer',
  headSha: 'a'.repeat(40),
  baseBranch: 'main',
  updatedAt: initialUpdatedAt,
  mergedAt: initialUpdatedAt,
  mergeCommitSha: 'b'.repeat(40),
  ...patch,
});
function setUpstream(h: Harness, state: CrewRun['state'], patch: Partial<SharedRunRecord> = {}) {
  h.store.updateCrewRun({ ...h.store.getCrewRun(tenantId, 'peer')!, state });
  h.store.putSharedRun({ ...h.store.getSharedRun(tenantId, 'peer')!, ...patch });
}
function prepareDependent(h: Harness) {
  const metadata = h.seedRun('dependent', { taskCount: 1 });
  h.store.putSharedRun({ ...metadata, waitReason: 'waiting_on_peer_run' });
  h.store.putCrossCrewDependency(dependency());
}
function assertReady(h: Harness, runId = 'dependent', taskId = 'dependent:task-0') {
  expect(h.store.getTask(tenantId, taskId)?.state).toBe('ready');
  const persisted = h.store.getSharedRun(tenantId, runId)!;
  expect(persisted.waitReason).toBe('none');
  const invitations = persisted.coordination!.invitations.filter((row) => row.kind === 'work');
  expect(invitations).toEqual([expect.objectContaining({ kind: 'work', taskId, state: 'active' })]);
  const invitation = invitations[0]!;
  expect(h.store.getMessage(tenantId, invitation.messageId)?.body).toMatchObject({
    kind: 'work_available',
    runId,
    taskId,
  });
}

it('keeps all ten extracted subsystems under src/services/shared/', () => {
  for (const subsystem of [
    'context',
    'cross-crew-runtime',
    'delivery',
    'invitations',
    'leases',
    'qa',
    'verification-authority',
    'verification-errors',
    'verification-jobs',
    'verification-proofs',
  ]) {
    const filename = `shared-${subsystem}.ts`;
    expect(
      existsSync(new URL(`../../src/services/shared/${filename}`, import.meta.url)),
      filename,
    ).toBe(true);
    expect(existsSync(new URL(`../../src/services/${filename}`, import.meta.url)), filename).toBe(
      false,
    );
  }
});

describe.each(['memory', 'sqlite'] as const)(
  'refreshReady cross-crew dependencies (%s)',
  (kind) => {
    let store: Store;
    afterEach(() => {
      vi.restoreAllMocks();
      store?.close();
    });
    const setup = async () => {
      store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
      return harness(store);
    };

    function pendingPact(h: Harness): CrossCrewPact {
      return {
        pactId: 'pending-pact',
        tenantId,
        scopeId: 'scope',
        proposerRunId: 'dependent',
        targetRunId: 'peer',
        arbiterMode: 'hybrid',
        state: 'proposed',
        round: 1,
        createdAt: h.clock.now().toISOString(),
        updatedAt: h.clock.now().toISOString(),
        expiresAt: '2026-12-20T10:10:00.000Z',
        kind: 'shared_contract',
        terms: {
          reason: 'Agree on a shared API',
          contracts: ['API.v2'],
          participants: ['peer', 'dependent'].map((runId) => ({
            runId,
            createdAt: store.getCrewRun(tenantId, runId)!.createdAt,
            tasks: [{ taskId: runId + ':task-0', territory: [], contracts: [] }],
          })),
        },
      };
    }

    function completedDelivery(h: Harness) {
      const local = store.getSharedRun(tenantId, 'local')!;
      const priorPlanner: SharedAssignmentRecord = {
        ...local.coordination!.assignments[0]!,
        assignmentId: 'completed-planner',
        runId: 'dependent',
        state: 'completed',
      };
      store.putSharedRun({ ...local, coordination: { ...local.coordination!, assignments: [] } });
      const metadata = h.seedRun('dependent', { taskCount: 1, terminal: true });
      metadata.planningState = 'complete';
      metadata.stage = 'delivered';
      metadata.waitReason = 'none';
      metadata.coordination!.assignments = [priorPlanner];
      metadata.deliveryPr = deliveryPr({
        runId: 'dependent',
        headBranch: 'postbox/run-dependent',
        mergedAt: undefined,
        mergeCommitSha: undefined,
      });
      store.putSharedRun(metadata);
      store.updateTask({ ...store.getTask(tenantId, 'dependent:task-0')!, state: 'completed' });
      store.upsertRunGitState({
        tenantId,
        crewRunId: 'dependent',
        baseBranch: 'main',
        baseSha: '0'.repeat(40),
        integrationBranch: 'postbox/run-dependent',
        integrationSha: 'a'.repeat(40),
        updatedAt: h.clock.now().toISOString(),
      });
      const inbox = () =>
        h.service.execute('inbox', token, {
          contractVersion: '1.0',
          correlationId: 'late-delivery-preparation',
          scopeId: 'scope',
          sessionId: h.input.sessionId,
          generation: h.input.generation,
          role: 'planner',
          waitMs: 0,
          limit: 100,
        }) as Promise<{
          deliveries: Array<{
            runId: string;
            kind: string;
            messageId: string;
            bulletinBatch: SharedBulletinBatchIdentity;
          }>;
        }>;
      return {
        priorPlanner,
        tasks: store.listTasks('dependent'),
        read: () => store.getSharedRun(tenantId, 'dependent')!,
        inbox,
      };
    }

    it('schedules preparation for a completed open delivery when its late upstream is already done', async () => {
      const h = await setup();
      const f = completedDelivery(h);
      setUpstream(h, 'done', { deliveryPr: deliveryPr() });
      store.putCrossCrewDependency(dependency({ gitMode: 'rebase_onto_peer' }));
      h.refresh();
      expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')).toMatchObject({
        state: 'satisfied',
        satisfiedBranch: 'main',
        satisfiedSha: 'b'.repeat(40),
      });
      expect(store.getCrewRun(tenantId, 'dependent')?.state).toBe('executing');
      expect(f.read()).toMatchObject({
        planningState: 'complete',
        waitReason: 'waiting_on_peer_run',
        pendingBulletins: [
          expect.objectContaining({ sourceRunId: 'peer', targetRunId: 'dependent' }),
        ],
        coordination: {
          invitations: [expect.objectContaining({ kind: 'coordination', state: 'active' })],
          assignments: [f.priorPlanner],
        },
      });
      const bulletin = f.read().pendingBulletins![0]!;
      expect(bulletin.summary).toContain('dependency');
      expect(bulletin.summary).toContain('b'.repeat(40));
      const invitations = f.read().coordination!.invitations;
      h.refresh();
      h.refresh();
      expect(f.read().pendingBulletins).toEqual([bulletin]);
      expect(f.read().coordination!.invitations).toEqual(invitations);
      expect(store.listTasks('dependent')).toEqual(f.tasks);
      expect(
        blockingCrossCrewDependencies(store, f.read(), store.getSharedScope(tenantId, 'scope')!),
      ).toHaveLength(1);
      expect((await f.inbox()).deliveries).toContainEqual(
        expect.objectContaining({ runId: 'dependent', kind: 'coordination_request' }),
      );
    });

    it.each([
      'wait_only',
      'absent PR',
      'merged PR',
      'closed PR',
      'paused',
      'failed',
      'stopped',
      'quarantined',
    ] as const)('does not reopen completed preparation coordination for %s', async (guard) => {
      const h = await setup();
      const f = completedDelivery(h);
      const metadata = f.read();
      if (guard === 'absent PR') delete metadata.deliveryPr;
      if (guard === 'merged PR') metadata.deliveryPr!.mergedAt = initialUpdatedAt;
      if (guard === 'closed PR') metadata.deliveryPr!.closedAt = initialUpdatedAt;
      if (guard === 'quarantined')
        metadata.reconciliation = { blocked: 'repository_revoked', decisions: {} };
      store.putSharedRun(metadata);
      if (guard === 'paused' || guard === 'failed' || guard === 'stopped')
        store.updateCrewRun({ ...store.getCrewRun(tenantId, 'dependent')!, state: guard });
      store.putCrossCrewDependency(
        dependency({
          gitMode: guard === 'wait_only' ? 'wait_only' : 'rebase_onto_peer',
          state: 'satisfied',
          satisfiedSha: 'b'.repeat(40),
        }),
      );
      const run = store.getCrewRun(tenantId, 'dependent');
      h.refresh();
      expect(store.getCrewRun(tenantId, 'dependent')).toEqual(run);
      expect(f.read()).toEqual(metadata);
      expect(store.listTasks('dependent')).toEqual(f.tasks);
      expect(f.read().pendingBulletins).toBeUndefined();
      expect(f.read().coordination!.invitations).toEqual([]);
    });

    it.each(['done', 'executing', 'reviewing'] as const)(
      'recovers a satisfied preparation in the %s planner inbox and renews its trigger after no action',
      async (state) => {
        const h = await setup();
        const f = completedDelivery(h);
        if (state !== 'done') {
          const metadata = f.read();
          delete metadata.deliveryPr;
          metadata.stage = state === 'reviewing' ? 'in_review' : 'in_dev';
          store.putSharedRun(metadata);
          store.updateCrewRun({ ...store.getCrewRun(tenantId, 'dependent')!, state });
        }
        store.putCrossCrewDependency(
          dependency({
            gitMode: 'rebase_onto_peer',
            state: 'satisfied',
            satisfiedSha: 'b'.repeat(40),
          }),
        );
        const first = (await f.inbox()).deliveries.find((row) => row.runId === 'dependent')!;
        expect(first).toMatchObject({ kind: 'coordination_request' });
        expect(store.getCrewRun(tenantId, 'dependent')?.state).toBe(
          state === 'done' ? 'executing' : state,
        );
        const bulletin = f.read().pendingBulletins![0]!;
        expect((await f.inbox()).deliveries.find((row) => row.runId === 'dependent')).toEqual(
          first,
        );
        expect(f.read().pendingBulletins).toEqual([bulletin]);
        const session = {
          runId: 'dependent',
          sessionId: h.input.sessionId,
          generation: h.input.generation,
        };
        const assignment = (await h.service.execute('claim', token, {
          ...envelope('late-preparation-claim'),
          ...session,
          kind: 'coordination',
          coordinationKind: 'bulletin',
          bulletinBatch: first.bulletinBatch,
          invitationMessageId: first.messageId,
          processInstanceId: 'late-preparation-planner',
        })) as {
          assignmentId: string;
          token: string;
          processInstanceId: string;
          bulletinBatch: SharedBulletinBatchIdentity;
        };
        await f.inbox();
        expect(f.read().pendingBulletins).toEqual([]);
        expect(
          f.read().coordination!.invitations.filter((row) => row.state !== 'retired'),
        ).toHaveLength(1);
        await h.service.execute('coordination_complete', token, {
          ...envelope('preparation-no-action'),
          ...session,
          assignmentId: assignment.assignmentId,
          token: assignment.token,
          processInstanceId: assignment.processInstanceId,
          bulletinBatch: assignment.bulletinBatch,
          coordinationKind: 'bulletin',
          action: 'no_action',
        });
        const next = (await f.inbox()).deliveries.find((row) => row.runId === 'dependent')!;
        expect(next).toMatchObject({ kind: 'coordination_request' });
        expect(next.messageId).not.toBe(first.messageId);
        expect(f.read().pendingBulletins).toEqual([bulletin]);
        expect(
          f.read().coordination!.invitations.filter((row) => row.state !== 'retired'),
        ).toHaveLength(1);
        expect(
          f
            .read()
            .coordination!.assignments.find((row) => row.assignmentId === 'completed-planner'),
        ).toEqual(f.priorPlanner);
        expect(store.listTasks('dependent')).toEqual(f.tasks);
        expect(store.getRunGitState(tenantId, 'dependent')?.peerPreparations).toBeUndefined();
        expect(
          blockingCrossCrewDependencies(store, f.read(), store.getSharedScope(tenantId, 'scope')!),
        ).toHaveLength(1);
      },
    );

    it('honors durable pending pacts without a cached hold map while unrelated work stays ready', async () => {
      const h = await setup();
      h.seedRun('dependent', { taskCount: 2 });
      store.putCrossCrewPact(pendingPact(h));
      h.refresh();
      expect(store.getTask(tenantId, 'dependent:task-0')?.state).toBe('blocked');
      expect(store.getTask(tenantId, 'dependent:task-1')?.state).toBe('ready');
      expect(store.getSharedRun(tenantId, 'dependent')).toMatchObject({
        waitReason: 'waiting_on_peer_pact',
        ownerNeeded: false,
        coordination: {
          invitations: [
            expect.objectContaining({ kind: 'work', taskId: 'dependent:task-1', state: 'active' }),
          ],
        },
      });
      h.refresh();
      expect(store.getTask(tenantId, 'dependent:task-0')?.state).toBe('blocked');
      expect(store.getSharedRun(tenantId, 'dependent')!.coordination!.invitations).toHaveLength(1);
    });

    it('keeps task-specific dependencies after pact resolution and clears the peer wait only when ready', async () => {
      const h = await setup();
      prepareDependent(h);
      store.putCrossCrewPact(pendingPact(h));
      h.refresh();
      const record = store.getCrossCrewPact(tenantId, 'scope', 'pending-pact')!;
      store.putCrossCrewPact({ ...record, state: 'accepted' });
      h.refresh();
      expect(store.getTask(tenantId, 'dependent:task-0')?.state).toBe('blocked');
      expect(store.getSharedRun(tenantId, 'dependent')?.waitReason).toBe('waiting_on_peer_run');
      setUpstream(h, 'done');
      h.refresh();
      assertReady(h);
    });

    it('satisfies a late dependency without PR metadata before evaluating task prerequisites', async () => {
      const h = await setup();
      setUpstream(h, 'done');
      // Declaring the dependency after completion leaves no upstream completion event to satisfy it.
      prepareDependent(h);
      const put = vi.spyOn(store, 'putCrossCrewDependency');
      const updateTask = vi.spyOn(store, 'updateTask');
      h.refresh();
      expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')).toEqual({
        ...dependency(),
        state: 'satisfied',
        updatedAt: h.clock.now().toISOString(),
      });
      assertReady(h);
      expect(put.mock.invocationCallOrder[0]).toBeLessThan(updateTask.mock.invocationCallOrder[0]!);
    });

    it('uses the completed upstream Git pin to prepare a late rebase dependency without a PR', async () => {
      const h = await setup();
      setUpstream(h, 'done');
      const local = store.getSharedRun(tenantId, 'local')!;
      store.putSharedRun({ ...local, coordination: { ...local.coordination!, assignments: [] } });
      const peerSha = 'b'.repeat(40);
      const downstreamSha = 'c'.repeat(40);
      const now = h.clock.now().toISOString();
      store.upsertRunGitState({
        tenantId,
        crewRunId: 'peer',
        baseBranch: 'main',
        baseSha: 'a'.repeat(40),
        integrationBranch: 'postbox/run-peer',
        integrationSha: peerSha,
        updatedAt: now,
      });
      prepareDependent(h);
      store.upsertRunGitState({
        tenantId,
        crewRunId: 'dependent',
        baseBranch: 'main',
        baseSha: 'a'.repeat(40),
        integrationBranch: 'postbox/run-dependent',
        integrationSha: downstreamSha,
        updatedAt: now,
      });
      store.putCrossCrewDependency(dependency({ gitMode: 'rebase_onto_peer' }));

      h.refresh();

      expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')).toEqual({
        ...dependency({ gitMode: 'rebase_onto_peer' }),
        state: 'satisfied',
        satisfiedBranch: 'postbox/run-peer',
        satisfiedSha: peerSha,
        updatedAt: now,
      });
      assertReady(h);
      const invitation = store
        .getSharedRun(tenantId, 'dependent')!
        .coordination!.invitations.find((row) => row.kind === 'work')!;
      const claim = (requestId: string) =>
        h.service.execute('claim', token, {
          ...envelope(requestId),
          runId: 'dependent',
          sessionId: h.input.sessionId,
          generation: h.input.generation,
          kind: 'work',
          taskId: 'dependent:task-0',
          expectedAttempt: 0,
          invitationMessageId: invitation.messageId,
          processInstanceId: 'late-peer-worker',
        });
      await expect(claim('late-peer-before-preparation')).rejects.toMatchObject({
        code: 'DEPENDENCY_BLOCKED',
      });
      const pool = new PoolInvitesService({
        coordinatorUrl: 'https://coordinator.example',
        binaryBaseUrl: 'https://artifacts.example/releases',
        verifyGitHubIdentity: async () => null,
        shared: h.config,
        clock: h.clock,
        store,
      });
      await expect(
        pool.gitState(token, {
          scopeId: 'scope',
          runId: 'dependent',
          sessionId: h.input.sessionId,
          generation: h.input.generation,
          action: 'prepare_peer',
          depId: 'dependency',
          satisfiedSha: peerSha,
          expectedIntegrationSha: downstreamSha,
        }),
      ).resolves.toMatchObject({
        preparationRequirements: [
          {
            depId: 'dependency',
            satisfiedBranch: 'postbox/run-peer',
            satisfiedSha: peerSha,
            expectedIntegrationSha: downstreamSha,
            state: 'prepared',
          },
        ],
      });
      await expect(claim('late-peer-awaiting-confirmation')).rejects.toMatchObject({
        code: 'DEPENDENCY_BLOCKED',
      });
    });

    it('persists the current dependency before prerequisites without refreshing sibling runs', async () => {
      const h = await setup();
      setUpstream(h, 'done', { deliveryPr: deliveryPr() });
      prepareDependent(h);
      const sibling = h.seedRun('sibling', { taskCount: 1 });
      store.putSharedRun({ ...sibling, waitReason: 'waiting_on_peer_run' });
      const siblingDependency = dependency({
        depId: 'sibling-dependency',
        dependentRunId: 'sibling',
      });
      store.putCrossCrewDependency(siblingDependency);
      const prerequisites = h.internal.prerequisites.bind(h.internal);
      const prerequisiteReads = vi
        .spyOn(h.internal, 'prerequisites')
        .mockImplementation((metadata, scope, task) => {
          expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')).toEqual({
            ...dependency(),
            state: 'satisfied',
            updatedAt: h.clock.now().toISOString(),
            satisfiedBranch: 'main',
            satisfiedSha: 'b'.repeat(40),
          });
          expect(store.getCrossCrewDependency(tenantId, 'scope', siblingDependency.depId)).toEqual(
            siblingDependency,
          );
          return prerequisites(metadata, scope, task);
        });

      h.refresh();

      expect(prerequisiteReads).toHaveBeenCalledOnce();
      assertReady(h);
      expect(store.getTask(tenantId, 'sibling:task-0')?.state).toBe('blocked');
      expect(store.getSharedRun(tenantId, 'sibling')).toMatchObject({
        waitReason: 'waiting_on_peer_run',
        coordination: { invitations: [] },
      });
    });

    it('satisfies a completed native upstream even when shared metadata is absent', async () => {
      const h = await setup();
      prepareDependent(h);
      store.insertCrewRun({
        ...store.getCrewRun(tenantId, 'peer')!,
        id: 'native-only',
        state: 'done',
      });
      store.putCrossCrewDependency(
        dependency({ depId: 'native-dependency', upstreamRunId: 'native-only' }),
      );
      setUpstream(h, 'done');
      h.refresh();
      expect(store.getSharedRun(tenantId, 'native-only')).toBeUndefined();
      expect(store.getCrossCrewDependency(tenantId, 'scope', 'native-dependency')).toMatchObject({
        state: 'satisfied',
        updatedAt: h.clock.now().toISOString(),
      });
      assertReady(h);
    });

    it.each([
      ['merge commit', deliveryPr(), 'b'.repeat(40)],
      ['head SHA fallback', deliveryPr({ mergeCommitSha: undefined }), 'a'.repeat(40)],
      ['merged and closed PR', deliveryPr({ closedAt: initialUpdatedAt }), 'b'.repeat(40)],
    ] as const)('persists merged PR coordinates using %s', async (_label, pr, sha) => {
      const h = await setup();
      setUpstream(h, 'done', { deliveryPr: pr });
      prepareDependent(h);
      h.refresh();
      expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')).toEqual({
        ...dependency(),
        state: 'satisfied',
        satisfiedBranch: 'main',
        satisfiedSha: sha,
        updatedAt: h.clock.now().toISOString(),
      });
      assertReady(h);
    });

    it.each(['wait_only', 'rebase_onto_peer'] as const)(
      'recovers a persisted waiting %s dependency after PR closure exactly once',
      async (gitMode) => {
        const h = await setup();
        setUpstream(h, 'done', {
          deliveryPr: deliveryPr({
            mergedAt: undefined,
            mergeCommitSha: undefined,
            closedAt: initialUpdatedAt,
          }),
        });
        prepareDependent(h);
        store.putCrossCrewDependency(dependency({ gitMode }));
        const put = vi.spyOn(store, 'putCrossCrewDependency');

        h.refresh();

        const expected = {
          ...dependency({ gitMode }),
          state: gitMode === 'wait_only' ? 'cancelled' : 'upstream_failed',
          updatedAt: h.clock.now().toISOString(),
        };
        expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')).toEqual(expected);
        if (gitMode === 'wait_only') assertReady(h);
        else {
          expect(store.getTask(tenantId, 'dependent:task-0')?.state).toBe('blocked');
          expect(store.getSharedRun(tenantId, 'dependent')).toMatchObject({
            waitReason: 'waiting_on_operator_triage',
            coordination: { invitations: [] },
          });
        }
        const invitations = store.getSharedRun(tenantId, 'dependent')!.coordination!.invitations;
        h.clock.advanceMs(1000);
        h.refresh();
        h.refresh();
        expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')).toEqual(expected);
        expect(put).toHaveBeenCalledOnce();
        expect(store.getSharedRun(tenantId, 'dependent')!.coordination!.invitations).toEqual(
          invitations,
        );
      },
    );

    it.each(['failed', 'stopped', 'blocked'] as const)(
      'preserves %s upstream failure precedence over closed PR cancellation',
      async (failure) => {
        const h = await setup();
        setUpstream(h, failure === 'blocked' ? 'done' : failure, {
          deliveryPr: deliveryPr({ mergedAt: undefined, closedAt: initialUpdatedAt }),
          ...(failure === 'blocked'
            ? { reconciliation: { blocked: 'opted_out' as const, decisions: {} } }
            : {}),
        });
        prepareDependent(h);
        h.refresh();
        expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')).toEqual({
          ...dependency(),
          state: 'upstream_failed',
          updatedAt: h.clock.now().toISOString(),
        });
        expect(store.getSharedRun(tenantId, 'dependent')).toMatchObject({
          waitReason: 'waiting_on_operator_triage',
          coordination: { invitations: [] },
        });
      },
    );

    it.each(
      (['done', 'stopped', 'failed', 'paused', 'question', 'reconciliation'] as const).flatMap(
        (guard) =>
          (['wait_only', 'rebase_onto_peer'] as const).map((gitMode) => ({ guard, gitMode })),
      ),
    )(
      'recovers late $gitMode closure dependencies for a $guard run without reopening work',
      async ({ guard, gitMode }) => {
        const h = await setup();
        setUpstream(h, 'done', {
          deliveryPr: deliveryPr({ mergedAt: undefined, closedAt: initialUpdatedAt }),
        });
        prepareDependent(h);
        const dependent = store.getCrewRun(tenantId, 'dependent')!;
        if (guard !== 'question' && guard !== 'reconciliation')
          store.updateCrewRun({ ...dependent, state: guard });
        store.putSharedRun({
          ...store.getSharedRun(tenantId, 'dependent')!,
          // A done run remains terminal when delivery is closed. Open deliveries
          // with pending preparation are covered by the recovery tests above.
          deliveryPr: deliveryPr({
            runId: 'dependent',
            mergedAt: undefined,
            closedAt: guard === 'done' ? initialUpdatedAt : undefined,
          }),
          ...(guard === 'question'
            ? {
                questions: [
                  {
                    questionId: 'pending-question',
                    runId: 'dependent',
                    githubIssueNumber: 1,
                    question: 'Which behavior should this run implement?',
                    reasonCategory: 'user_behavior_scope' as const,
                    impactedBoundary: 'User behavior',
                    askedAt: initialUpdatedAt,
                    status: 'open' as const,
                  },
                ],
              }
            : {}),
          ...(guard === 'reconciliation'
            ? { reconciliation: { blocked: 'opted_out' as const, decisions: {} } }
            : {}),
        });
        const closedRows = [dependency({ gitMode })];
        store.putCrossCrewDependency(closedRows[0]!);
        for (const failure of ['failed', 'stopped', 'blocked'] as const) {
          const upstreamRunId = 'closed-' + failure;
          const upstream = h.seedRun(upstreamRunId);
          store.updateCrewRun({
            ...store.getCrewRun(tenantId, upstreamRunId)!,
            state: failure === 'blocked' ? 'done' : failure,
          });
          store.putSharedRun({
            ...upstream,
            deliveryPr: deliveryPr({
              runId: upstreamRunId,
              mergedAt: undefined,
              closedAt: initialUpdatedAt,
            }),
            ...(failure === 'blocked'
              ? { reconciliation: { blocked: 'opted_out' as const, decisions: {} } }
              : {}),
          });
          const row = dependency({ depId: upstreamRunId, upstreamRunId, gitMode });
          closedRows.push(row);
          store.putCrossCrewDependency(row);
        }
        const unrelatedRows = (['open', 'merged', 'no-pr'] as const).map((status) => {
          const upstreamRunId = status + '-peer';
          const upstream = h.seedRun(upstreamRunId, { terminal: true });
          store.putSharedRun({
            ...upstream,
            deliveryPr:
              status === 'no-pr'
                ? undefined
                : deliveryPr({
                    runId: upstreamRunId,
                    mergedAt: status === 'merged' ? initialUpdatedAt : undefined,
                  }),
          });
          const row = dependency({ depId: upstreamRunId, upstreamRunId, gitMode });
          store.putCrossCrewDependency(row);
          return row;
        });
        const metadata = store.getSharedRun(tenantId, 'dependent');
        const run = store.getCrewRun(tenantId, 'dependent');
        const tasks = store.listTasks('dependent');
        const put = vi.spyOn(store, 'putCrossCrewDependency');
        const updateTask = vi.spyOn(store, 'updateTask');

        h.refresh();

        for (const row of closedRows)
          expect(store.getCrossCrewDependency(tenantId, 'scope', row.depId)).toEqual({
            ...row,
            state:
              row.upstreamRunId === 'peer' && gitMode === 'wait_only'
                ? 'cancelled'
                : 'upstream_failed',
            updatedAt: h.clock.now().toISOString(),
          });
        const resolved = store.listCrossCrewDependencies(tenantId, 'scope', {
          dependentRunId: 'dependent',
        });
        h.clock.advanceMs(1000);
        h.refresh();
        h.refresh();
        expect(
          store.listCrossCrewDependencies(tenantId, 'scope', { dependentRunId: 'dependent' }),
        ).toEqual(resolved);
        for (const row of unrelatedRows)
          expect(store.getCrossCrewDependency(tenantId, 'scope', row.depId)).toEqual(row);
        expect(put).toHaveBeenCalledTimes(closedRows.length);
        expect(updateTask).not.toHaveBeenCalled();
        expect(store.listTasks('dependent')).toEqual(tasks);
        expect(store.getSharedRun(tenantId, 'dependent')).toEqual(metadata);
        expect(store.getCrewRun(tenantId, 'dependent')).toEqual(run);
      },
    );

    it.each([
      ['unmerged PR', 'done', deliveryPr({ mergedAt: undefined })],
      ['empty merged timestamp', 'done', deliveryPr({ mergedAt: '' })],
      ['active upstream', 'executing', undefined],
      ['active upstream with merged PR', 'executing', deliveryPr()],
      ['paused upstream', 'paused', undefined],
    ] as const)('keeps waiting for %s', async (_label, state, pr) => {
      const h = await setup();
      setUpstream(h, state, { deliveryPr: pr });
      prepareDependent(h);
      h.refresh();
      expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')).toEqual(dependency());
      expect(store.getTask(tenantId, 'dependent:task-0')?.state).toBe('blocked');
      expect(store.getSharedRun(tenantId, 'dependent')).toMatchObject({
        waitReason: 'waiting_on_peer_run',
        coordination: { invitations: [] },
      });
    });

    it.each([false, true])(
      'keeps a missing upstream waiting (merged PR metadata: %s)',
      async (withMetadata) => {
        const h = await setup();
        prepareDependent(h);
        if (withMetadata)
          store.putSharedRun({
            ...store.getSharedRun(tenantId, 'peer')!,
            runId: 'missing',
            deliveryPr: deliveryPr({ runId: 'missing' }),
          });
        store.putCrossCrewDependency(
          dependency({ depId: 'missing-dependency', upstreamRunId: 'missing' }),
        );
        setUpstream(h, 'done');
        h.refresh();
        expect(store.getCrossCrewDependency(tenantId, 'scope', 'missing-dependency')).toEqual(
          dependency({ depId: 'missing-dependency', upstreamRunId: 'missing' }),
        );
        expect(store.getTask(tenantId, 'dependent:task-0')?.state).toBe('blocked');
        expect(store.getSharedRun(tenantId, 'dependent')?.waitReason).toBe('waiting_on_peer_run');
      },
    );

    it.each([
      ['failed', undefined],
      ['stopped', undefined],
      ['done', 'opted_out'],
      ['done', 'repository_revoked'],
    ] as const)('preserves upstream-failure precedence for %s / %s', async (state, blocked) => {
      const h = await setup();
      setUpstream(h, state, {
        deliveryPr: deliveryPr(),
        ...(blocked ? { reconciliation: { blocked, decisions: {} } } : {}),
      });
      prepareDependent(h);
      h.refresh();
      expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')).toEqual({
        ...dependency(),
        state: 'upstream_failed',
        updatedAt: h.clock.now().toISOString(),
      });
      expect(store.getTask(tenantId, 'dependent:task-0')?.state).toBe('blocked');
      expect(store.getSharedRun(tenantId, 'dependent')).toMatchObject({
        waitReason: 'waiting_on_operator_triage',
        coordination: { invitations: [] },
      });
    });

    it('only updates waiting dependencies in the current tenant, scope and dependent run', async () => {
      const h = await setup();
      setUpstream(h, 'done');
      prepareDependent(h);
      const untouched = [
        dependency({ depId: 'other-tenant', tenantId: 'shared:other' }),
        dependency({ depId: 'other-scope', scopeId: 'other-scope' }),
        dependency({ depId: 'other-run', dependentRunId: 'other-dependent' }),
        dependency({ depId: 'cancelled', state: 'cancelled' }),
        dependency({
          depId: 'already-satisfied',
          state: 'satisfied',
          satisfiedBranch: 'original',
          satisfiedSha: 'c'.repeat(40),
        }),
        dependency({
          depId: 'failed-dependency',
          state: 'upstream_failed',
          dependentTaskId: 'another-task',
        }),
      ];
      for (const row of untouched) store.putCrossCrewDependency(row);
      h.refresh();
      expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')?.state).toBe(
        'satisfied',
      );
      for (const row of untouched)
        expect(store.getCrossCrewDependency(row.tenantId, row.scopeId, row.depId)).toEqual(row);
      assertReady(h);
    });

    it('keeps a task-specific waiting dependency from blocking unrelated ready work', async () => {
      const h = await setup();
      const metadata = h.seedRun('dependent', { taskCount: 2 });
      store.putSharedRun({ ...metadata, waitReason: 'waiting_on_peer_run' });
      store.putCrossCrewDependency(dependency({ dependentTaskId: 'dependent:task-0' }));
      h.refresh();
      expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')?.state).toBe('waiting');
      expect(store.getTask(tenantId, 'dependent:task-0')?.state).toBe('blocked');
      assertReady(h, 'dependent', 'dependent:task-1');
    });

    it.each([undefined, 'b'.repeat(40)])(
      'retains the preparation invitation but rejects work on an unprepared satisfied peer (SHA: %s)',
      async (satisfiedSha) => {
        const h = await setup();
        const local = store.getSharedRun(tenantId, 'local')!;
        store.putSharedRun({
          ...local,
          coordination: { ...local.coordination!, assignments: [] },
        });
        prepareDependent(h);
        store.putCrossCrewDependency(
          dependency({
            gitMode: 'rebase_onto_peer',
            state: 'satisfied',
            satisfiedSha,
          }),
        );
        h.refresh();
        assertReady(h);
        const invitation = store
          .getSharedRun(tenantId, 'dependent')!
          .coordination!.invitations.find((row) => row.kind === 'work')!;

        await expect(
          h.service.execute('claim', token, {
            ...envelope('unprepared-peer-claim'),
            runId: 'dependent',
            sessionId: h.input.sessionId,
            generation: h.input.generation,
            kind: 'work',
            taskId: 'dependent:task-0',
            expectedAttempt: 0,
            invitationMessageId: invitation.messageId,
            processInstanceId: 'preparation-worker',
          }),
        ).rejects.toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
      },
    );

    it('keeps independent work claimable while exposing peer preparation invitations in the inbox', async () => {
      const h = await setup();
      const local = store.getSharedRun(tenantId, 'local')!;
      store.putSharedRun({ ...local, coordination: { ...local.coordination!, assignments: [] } });
      h.seedRun('dependent', { taskCount: 2 });
      store.putCrossCrewDependency(
        dependency({
          dependentTaskId: 'dependent:task-0',
          gitMode: 'rebase_onto_peer',
          state: 'satisfied',
          satisfiedSha: 'b'.repeat(40),
        }),
      );
      h.refresh();
      const inbox = (await h.service.execute('inbox', token, {
        contractVersion: '1.0',
        correlationId: 'peer-preparation-inbox',
        scopeId: 'scope',
        sessionId: h.input.sessionId,
        generation: h.input.generation,
        role: 'worker',
        waitMs: 0,
        limit: 100,
      })) as { deliveries: Array<{ taskId: string; messageId: string }> };
      expect(inbox.deliveries.map((entry) => entry.taskId)).toEqual(
        expect.arrayContaining(['dependent:task-0', 'dependent:task-1']),
      );
      const claim = (taskId: string, requestId: string) =>
        h.service.execute('claim', token, {
          ...envelope(requestId),
          runId: 'dependent',
          sessionId: h.input.sessionId,
          generation: h.input.generation,
          kind: 'work',
          taskId,
          expectedAttempt: 0,
          invitationMessageId: inbox.deliveries.find((entry) => entry.taskId === taskId)!.messageId,
          processInstanceId: 'preparation-worker',
        });
      await expect(claim('dependent:task-0', 'blocked-peer')).rejects.toMatchObject({
        code: 'DEPENDENCY_BLOCKED',
      });
      await expect(claim('dependent:task-1', 'independent-work')).resolves.toMatchObject({
        kind: 'work',
        taskId: 'dependent:task-1',
      });
    });

    it('authorizes dependent work only for an exact confirmed peer revision', async () => {
      const h = await setup();
      const local = store.getSharedRun(tenantId, 'local')!;
      store.putSharedRun({ ...local, coordination: { ...local.coordination!, assignments: [] } });
      prepareDependent(h);
      const peer = dependency({
        gitMode: 'rebase_onto_peer',
        state: 'satisfied',
        satisfiedSha: 'b'.repeat(40),
      });
      store.putCrossCrewDependency(peer);
      h.refresh();
      const invitation = store
        .getSharedRun(tenantId, 'dependent')!
        .coordination!.invitations.find((row) => row.kind === 'work')!;
      const claim = (requestId: string) =>
        h.service.execute('claim', token, {
          ...envelope(requestId),
          runId: 'dependent',
          sessionId: h.input.sessionId,
          generation: h.input.generation,
          kind: 'work',
          taskId: 'dependent:task-0',
          expectedAttempt: 0,
          invitationMessageId: invitation.messageId,
          processInstanceId: 'preparation-worker',
        });
      const record: PeerGitPreparation = {
        depId: peer.depId,
        satisfiedSha: peer.satisfiedSha!,
        expectedIntegrationSha: 'a'.repeat(40),
        integratedSha: 'c'.repeat(40),
        state: 'confirmed',
        updatedAt: h.clock.now().toISOString(),
      };
      const pin = (preparation: PeerGitPreparation) =>
        store.upsertRunGitState({
          tenantId,
          crewRunId: 'dependent',
          baseBranch: 'main',
          baseSha: 'a'.repeat(40),
          integrationBranch: 'postbox/run-dependent',
          // Later verified publications may advance the run after preparation.
          integrationSha: 'd'.repeat(40),
          peerPreparations: [preparation],
          updatedAt: h.clock.now().toISOString(),
        });
      for (const [label, patch] of [
        ['prepared', { state: 'prepared' }],
        ['conflict', { state: 'conflict' }],
        ['wrong-dependency', { depId: 'other' }],
        ['wrong-sha', { satisfiedSha: 'e'.repeat(40) }],
      ] as const) {
        pin({ ...record, ...patch });
        await expect(claim(label)).rejects.toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
      }
      pin(record);
      await expect(claim('confirmed-peer')).resolves.toMatchObject({
        kind: 'work',
        taskId: 'dependent:task-0',
      });
    });

    it('applies preparation to accepted ancestors and integration tasks without holding independent tasks', async () => {
      const h = await setup();
      const metadata = h.seedRun('dependent', { taskCount: 4 });
      metadata.taskLabels['dependent:task-3']!.integration = true;
      store.putSharedRun(metadata);
      const scope = store.getSharedScope(tenantId, 'scope')!;
      store.updateTask({ ...store.getTask(tenantId, 'dependent:task-0')!, state: 'completed' });
      store.updateTask({
        ...store.getTask(tenantId, 'dependent:task-1')!,
        dependsOn: ['dependent:task-0'],
      });
      store.putCrossCrewDependency(
        dependency({
          dependentTaskId: 'dependent:task-0',
          gitMode: 'rebase_onto_peer',
          state: 'satisfied',
          satisfiedSha: 'b'.repeat(40),
        }),
      );
      for (const index of [0, 1, 3]) {
        const dependent = store.getTask(tenantId, 'dependent:task-' + index)!;
        expect(pendingPeerPreparations(store, metadata, scope, dependent)).toHaveLength(1);
      }
      expect(
        pendingPeerPreparations(
          store,
          metadata,
          scope,
          store.getTask(tenantId, 'dependent:task-2')!,
        ),
      ).toEqual([]);
      expect(blockingCrossCrewDependencies(store, metadata, scope)).toHaveLength(1);
      store.putCrossCrewDependency(
        dependency({
          dependentTaskId: 'dependent:task-0',
          gitMode: 'rebase_onto_peer',
          state: 'satisfied',
        }),
      );
      expect(blockingCrossCrewDependencies(store, metadata, scope)).toHaveLength(1);
      store.putCrossCrewDependency(
        dependency({
          dependentTaskId: 'dependent:task-0',
          gitMode: 'rebase_onto_peer',
          state: 'cancelled',
        }),
      );
      store.putCrossCrewDependency(dependency({ depId: 'wait-only', state: 'satisfied' }));
      expect(blockingCrossCrewDependencies(store, metadata, scope)).toEqual([]);
    });

    it('does not refresh satisfaction timestamps or duplicate invitations on repeated refreshes', async () => {
      const h = await setup();
      setUpstream(h, 'done', { deliveryPr: deliveryPr() });
      prepareDependent(h);
      h.refresh();
      assertReady(h);
      const row = store.getCrossCrewDependency(tenantId, 'scope', 'dependency');
      const invitations = store.getSharedRun(tenantId, 'dependent')!.coordination!.invitations;
      h.clock.advanceMs(1000);
      setUpstream(h, 'executing', { deliveryPr: undefined });
      h.refresh();
      h.refresh();
      expect(store.getCrossCrewDependency(tenantId, 'scope', 'dependency')).toEqual(row);
      expect(store.getSharedRun(tenantId, 'dependent')!.coordination!.invitations).toEqual(
        invitations,
      );
      assertReady(h);
    });

    it('schedules a late task-scoped sequence while another task keeps waiting through repeated facade refreshes', async () => {
      const h = await setup();
      setUpstream(h, 'done', { deliveryPr: deliveryPr() });
      h.seedRun('active-peer', { taskCount: 1 });
      store.putSharedRun({
        ...store.getSharedRun(tenantId, 'local')!,
        waitReason: 'waiting_on_peer_run',
      });
      h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');
      h.input.peerRelations = [
        { kind: 'sequence', targetRunId: 'peer', taskKeys: ['selected'], gitMode: 'wait_only' },
        {
          kind: 'sequence',
          targetRunId: 'active-peer',
          taskKeys: ['unrelated'],
          gitMode: 'wait_only',
        },
      ];

      await h.submit();

      const metadata = store.getSharedRun(tenantId, 'local')!;
      const taskId = (key: string) =>
        Object.entries(metadata.taskLabels).find(([, label]) => label.key === key)![0];
      const dependencies = store.listCrossCrewDependencies(tenantId, 'scope', {
        dependentRunId: 'local',
      });
      expect(dependencies).toHaveLength(2);
      expect(dependencies).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            dependentTaskId: taskId('selected'),
            upstreamRunId: 'peer',
            state: 'satisfied',
            updatedAt: h.clock.now().toISOString(),
            satisfiedBranch: 'main',
            satisfiedSha: 'b'.repeat(40),
          }),
          expect.objectContaining({
            dependentTaskId: taskId('unrelated'),
            upstreamRunId: 'active-peer',
            state: 'waiting',
          }),
        ]),
      );
      assertReady(h, 'local', taskId('selected'));
      expect(store.getTask(tenantId, taskId('unrelated'))?.state).toBe('blocked');
      expect(store.getTask(tenantId, taskId('integration'))?.state).toBe('blocked');

      h.clock.advanceMs(1000);
      h.refresh('local');
      h.refresh('local');

      expect(
        store.listCrossCrewDependencies(tenantId, 'scope', { dependentRunId: 'local' }),
      ).toEqual(dependencies);
      expect(store.getSharedRun(tenantId, 'local')!.coordination!.invitations).toEqual(
        metadata.coordination!.invitations,
      );
      assertReady(h, 'local', taskId('selected'));
      expect(store.getTask(tenantId, taskId('unrelated'))?.state).toBe('blocked');
      expect(store.getTask(tenantId, taskId('integration'))?.state).toBe('blocked');
    });

    it.each([
      ['no PR metadata', undefined],
      ['merged PR', deliveryPr()],
      ['head SHA fallback', deliveryPr({ mergeCommitSha: undefined })],
    ] as const)(
      'immediately schedules a late sequence through the facade with %s',
      async (_label, pr) => {
        const h = await setup();
        setUpstream(h, 'done', { deliveryPr: pr });
        store.putSharedRun({
          ...store.getSharedRun(tenantId, 'local')!,
          waitReason: 'waiting_on_peer_run',
        });
        h.input.expectedRevision = store.getCrewRevision(tenantId, 'local');
        h.input.tasks = [
          task('selected'),
          task('integration', { integration: true, dependsOn: ['selected'] }),
        ];
        h.input.peerRelations = [{ kind: 'sequence', targetRunId: 'peer', gitMode: 'wait_only' }];
        const refreshReady = vi.spyOn(SharedCrossCrewRuntime.prototype, 'refreshReady');
        await h.submit();
        expect(refreshReady).toHaveBeenCalledWith(
          h.config.credentials[0],
          expect.objectContaining({ run: expect.objectContaining({ id: 'local' }) }),
          h.input.correlationId,
          'plan',
        );
        const dependencies = store.listCrossCrewDependencies(tenantId, 'scope', {
          dependentRunId: 'local',
        });
        expect(dependencies).toEqual([
          expect.objectContaining({
            upstreamRunId: 'peer',
            state: 'satisfied',
            updatedAt: h.clock.now().toISOString(),
          }),
        ]);
        expect(dependencies[0]?.satisfiedBranch).toBe(pr?.baseBranch);
        expect(dependencies[0]?.satisfiedSha).toBe(pr?.mergeCommitSha ?? pr?.headSha);
        expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual([
          expect.objectContaining({ kind: 'sequence', state: 'accepted' }),
        ]);
        const metadata = store.getSharedRun(tenantId, 'local')!;
        for (const planned of h.input.tasks) {
          expect(
            Object.values(metadata.taskLabels).find((label) => label.key === planned.key),
          ).toMatchObject({
            capabilities: [],
            reviewCapabilities: [],
            territory: planned.territory,
          });
        }
        const selected = Object.entries(metadata.taskLabels).find(
          ([, label]) => label.key === 'selected',
        )![0];
        assertReady(h, 'local', selected);
        expect(store.listTasks('local').find((entry) => entry.id !== selected)?.state).toBe(
          'blocked',
        );
      },
    );
  },
);
