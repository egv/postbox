import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import type { SharedCredential, SharedGitHubAdapter } from '../../src/domain/shared';
import { BusService } from '../../src/services/bus';
import {
  BULLETIN_MAX_BYTES,
  CrossCrewBulletins,
  type CrossCrewMilestone,
} from '../../src/services/cross-crew-bulletins';
import { SharedDelivery } from '../../src/services/shared/shared-delivery';
import { WakeupRegistry } from '../../src/services/wakeup';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import {
  authorized,
  now,
  scopeId,
  seedRun,
  seedTask,
  tenantId,
} from '../helpers/cross-crew-bulletins';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { tenant, tokens } from '../helpers/shared-026';

describe.each(['memory', 'sqlite'] as const)('%s delivery merge milestones', (kind) => {
  let store: Store;
  let clock: FakeClock;
  let bulletins: CrossCrewBulletins;
  let delivery: SharedDelivery;
  let getPullRequestStatus: ReturnType<typeof vi.fn>;
  let publishMilestone: ReturnType<typeof vi.fn>;
  const config: { github?: SharedGitHubAdapter; autoMergePullRequests: boolean } = {
    autoMergePullRequests: false,
  };
  const credential: SharedCredential = {
    id: 'operator',
    audience: 'shared-v1',
    tokenHash: 'operator-hash',
    userId: 'operator',
    poolId: null,
    scopeIds: [scopeId],
    permissions: ['operator', 'reconcile'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 3,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const metadata = (runId = 'source') => store.getSharedRun(tenantId, runId)!;
  const authorize = () => {
    const current = metadata();
    return {
      metadata: current,
      coordination: current.coordination!,
      scope: store.getSharedScope(tenantId, scopeId)!,
      run: store.getCrewRun(tenantId, 'source')!,
      credential,
    };
  };
  const reconcile = () => delivery.reconcileDeliveryPullRequest(authorize, 'observe-merge');
  const entries = (runId: string) => metadata(runId).bulletins?.entries ?? [];
  const recipients = ['territory', 'contract', 'pact', 'dependency'];

  function connect() {
    const bus = new BusService(store, clock, new WakeupRegistry(), 65_536);
    bulletins = new CrossCrewBulletins(store, clock, bus, tenantId);
    const collaborators = {
      github: () => config.github!,
      accepted: () => true,
      held: () => false,
      fenceAssignment: vi.fn(),
      outcomeFor: () => undefined,
      decisionsDigest: () => [],
      effectiveQaStage: () => 'off' as const,
      supersedePriorQaVerificationJobsInTx: () => false,
      resolveAuthoritativeStageSnapshot: async () => {
        throw new Error('Merge observation does not require stage verification');
      },
      publishInvitation: vi.fn(),
      satisfyDownstreamCrossCrewDependenciesInTx: vi.fn(() => false),
      notifyTelemetryInvalidated: vi.fn(),
      notify: vi.fn(),
      publishMilestone,
    };
    delivery = new SharedDelivery(store, clock, config, tenantId, collaborators);
  }

  beforeEach(() => {
    store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
    clock = new FakeClock(new Date(now));
    const source = seedRun(store, 'source', {
      state: 'done',
      territory: ['src/common'],
      contracts: ['API'],
    });
    source.deliveryPr = {
      runId: 'source',
      prNumber: 42,
      prUrl: 'https://github.com/owner/repo/pull/42',
      headBranch: 'postbox/run-source',
      headSha: 'a'.repeat(40),
      baseBranch: 'main',
      updatedAt: now,
    };
    store.putSharedRun(source);
    seedTask(store, 'source', 'work');
    seedRun(store, 'territory', { territory: ['src/common/consumer.ts'] });
    seedRun(store, 'contract', { territory: ['src/elsewhere'], contracts: ['API'] });
    seedRun(store, 'pact', { territory: ['src/pact'], contracts: ['PactApi'] });
    seedRun(store, 'dependency', { territory: ['src/dependency'], contracts: ['DependencyApi'] });
    store.putCrossCrewPact({
      pactId: 'merge-pact',
      tenantId,
      scopeId,
      proposerRunId: 'source',
      targetRunId: 'pact',
      kind: 'shared_contract',
      terms: { reason: 'Existing shared agreement', contracts: ['SeparateApi'] },
      state: 'accepted',
      arbiterMode: 'hybrid',
      round: 1,
      expiresAt: '2026-12-21T10:00:00.000Z',
      createdAt: now,
      updatedAt: now,
    });
    store.putCrossCrewDependency({
      depId: 'merge-dependency',
      tenantId,
      scopeId,
      upstreamRunId: 'source',
      dependentRunId: 'dependency',
      state: 'satisfied',
      gitMode: 'wait_only',
      createdAt: now,
      updatedAt: now,
    });
    seedRun(store, 'unrelated', { territory: ['src/unrelated'] });
    seedRun(store, 'foreign-scope', { scopeId: 'elsewhere' });
    seedRun(store, 'foreign-tenant', { tenantId: 'shared:foreign' });
    getPullRequestStatus = vi.fn(async () => ({
      number: 42,
      headSha: 'a'.repeat(40),
      state: 'closed',
      merged: true,
      mergeCommitSha: 'b'.repeat(40),
    }));
    config.autoMergePullRequests = false;
    config.github = { getPullRequestStatus } as unknown as SharedGitHubAdapter;
    publishMilestone = vi.fn((input: CrossCrewMilestone) =>
      authorized(() => bulletins.publish(input)),
    );
    connect();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
  });

  it.each([false, true])(
    'publishes the first persisted merge through every relevance route without waiters (auto-merge %s)',
    async (autoMerge) => {
      config.autoMergePullRequests = autoMerge;
      expect(store.listCrossCrewDependencies(tenantId, scopeId, { state: 'waiting' })).toEqual([]);
      await reconcile();
      expect(metadata().deliveryPr).toMatchObject({
        mergedAt: now,
        mergeCommitSha: 'b'.repeat(40),
      });
      for (const runId of recipients) {
        expect(entries(runId)).toEqual([
          expect.objectContaining({
            kind: 'peer_pr_merged',
            sourceRunId: 'source',
            targetRunId: runId,
          }),
        ]);
        expect(store.listPendingInbox(tenantId, `coordinator:${runId}`, 100)).toHaveLength(1);
      }
      for (const runId of ['source', 'unrelated', 'foreign-scope'])
        expect(entries(runId)).toEqual([]);
      expect(store.getSharedRun('shared:foreign', 'foreign-tenant')!.bulletins).toBeUndefined();
    },
  );

  it('coalesces concurrent observations and never replays a persisted merge after restart', async () => {
    config.autoMergePullRequests = true;
    await Promise.all([reconcile(), reconcile()]);
    expect(publishMilestone).toHaveBeenCalledOnce();
    const original = recipients.map(entries);
    for (const events of original) expect(events).toHaveLength(1);
    seedRun(store, 'late-peer');
    connect();
    clock.advanceMs(1000);
    await reconcile();
    await reconcile();
    expect(recipients.map(entries)).toEqual(original);
    expect(entries('late-peer')).toEqual([]);
    expect(publishMilestone).toHaveBeenCalledOnce();
  });

  it('rolls back merge persistence if bulletin publication fails and retries the same transition', async () => {
    config.autoMergePullRequests = true;
    publishMilestone.mockImplementationOnce(() => {
      throw new Error('bulletin persistence unavailable');
    });
    await expect(reconcile()).rejects.toThrow('bulletin persistence unavailable');
    expect(metadata().deliveryPr!.mergedAt).toBeUndefined();
    for (const runId of recipients) expect(entries(runId)).toEqual([]);
    await reconcile();
    for (const runId of recipients) expect(entries(runId)).toHaveLength(1);
    expect(metadata().deliveryPr!.mergedAt).toBe(now);
  });

  it('does not publish unmerged or superseded observations', async () => {
    config.autoMergePullRequests = true;
    getPullRequestStatus.mockResolvedValueOnce({ merged: false, state: 'open' });
    await reconcile();
    for (const runId of recipients) expect(entries(runId)).toEqual([]);
    getPullRequestStatus.mockImplementationOnce(async () => {
      const current = metadata();
      current.deliveryPr!.headSha = 'c'.repeat(40);
      store.putSharedRun(current);
      return { merged: true, mergeCommitSha: 'b'.repeat(40) };
    });
    await reconcile();
    expect(metadata().deliveryPr!.mergedAt).toBeUndefined();
    expect(publishMilestone).not.toHaveBeenCalled();
  });
});

describe.each(['memory', 'sqlite'] as const)('%s merge milestone facade wiring', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  afterEach(async () => h?.close());

  it.each([false, true])(
    'delivers one planner invitation after a merge observation through the shared facade (large territory %s)',
    async (large) => {
      h = await pactHarness(kind);
      const source = h.store.getSharedRun(tenant, h.newer)!;
      const paths = Array.from(
        { length: 125 },
        (_, index) => `src/common/${String(index).padStart(3, '0')}/${'component'.repeat(10)}.ts`,
      );
      if (large) for (const label of Object.values(source.taskLabels)) label.territory = paths;
      source.deliveryPr = {
        runId: h.newer,
        prNumber: 42,
        prUrl: 'https://github.com/owner/repo/pull/42',
        headBranch: `postbox/run-${h.newer}`,
        headSha: 'a'.repeat(40),
        baseBranch: 'main',
        updatedAt: h.clock.now().toISOString(),
      };
      h.store.putSharedRun(source);
      h.config.github!.getPullRequestStatus = async () => ({
        number: 42,
        url: source.deliveryPr!.prUrl,
        headBranch: source.deliveryPr!.headBranch,
        headSha: source.deliveryPr!.headSha,
        baseBranch: 'main',
        state: 'closed',
        merged: true,
        mergeCommitSha: 'b'.repeat(40),
      });
      const before = h.store.getSharedRun(tenant, h.older)!.coordination!.assignments;
      const merge = () =>
        (
          h.service as unknown as { delivery: SharedDelivery }
        ).delivery.reconcileDeliveryPullRequest(() => {
          const current = h.store.getSharedRun(tenant, h.newer)!;
          return {
            metadata: current,
            coordination: current.coordination!,
            scope: h.store.getSharedScope(tenant, 'scope')!,
            run: h.store.getCrewRun(tenant, h.newer)!,
            credential: h.config.credentials.find((entry) => entry.id === 'operator')!,
          };
        }, 'facade-merge');
      await merge();
      h.restart();
      await merge();
      const result = await h.service.execute('inbox', tokens.contributor, {
        contractVersion: '1.0',
        correlationId: 'merged-peer-inbox',
        scopeId: 'scope',
        ...h.session,
        role: 'planner',
        waitMs: 0,
        limit: 100,
      });
      expect(result).toMatchObject({
        deliveries: expect.arrayContaining([
          expect.objectContaining({
            runId: h.older,
            kind: 'coordination_request',
            coordinationKind: 'bulletin',
          }),
        ]),
      });
      const target = h.store.getSharedRun(tenant, h.older)!;
      expect(target.bulletins?.entries).toEqual([
        expect.objectContaining({ kind: 'peer_pr_merged', sourceRunId: h.newer }),
      ]);
      expect(Buffer.byteLength(JSON.stringify(target.bulletins))).toBeLessThanOrEqual(
        BULLETIN_MAX_BYTES,
      );
      if (large) {
        const event = target.bulletins!.entries[0]!;
        expect(event.paths.length).toBeLessThan(paths.length);
        expect(event.paths.every((path) => paths.includes(path))).toBe(true);
        expect(event.summary).toContain(`${paths.length - event.paths.length} paths omitted`);
        expect(h.store.getSharedRun(tenant, h.newer)!.taskLabels).toEqual(source.taskLabels);
      }
      expect(target.coordination!.assignments).toEqual(before);
      expect(
        target.coordination!.invitations.filter(
          (entry) => entry.kind === 'coordination' && entry.state !== 'retired',
        ),
      ).toHaveLength(1);
    },
  );
});
