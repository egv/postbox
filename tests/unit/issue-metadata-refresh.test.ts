import { createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubFailure, GitHubIssueUnavailable, type GitHubIssue } from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import type { IssueMetadataKey, IssueMetadataRecord } from '../../src/domain/issue-metadata';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedRunRecord,
  SharedScopeRecord,
} from '../../src/domain/shared';
import { SharedReconciler } from '../../src/services/shared-reconcile';
import {
  captureIssueMetadataObservation,
  issueMetadataIdentity,
  observeIssueMetadata,
} from '../../src/services/issue-metadata';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const ttlMs = 5 * 60_000;
const requestBudget = 4;
const secret = 'metadata-webhook-secret';

/** Flush awaiting operations without advancing the reconciler's scheduled timer. */
async function untilReadStarted(check: () => boolean) {
  for (let turn = 0; turn < 50 && !check(); turn++) await Promise.resolve();
  expect(check()).toBe(true);
}

async function fixture() {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'issue-metadata-refresh-'));
  const path = join(root, 'state.db');
  let store = new SqliteStore(path);
  const clock = new FakeClock();
  const credentialFile = join(root, 'automation.token');
  await writeFile(credentialFile, 'automation-token', { mode: 0o600 });
  const tenantId = 'shared:metadata-refresh';
  const now = clock.now().toISOString();
  const scope: SharedScopeRecord = {
    tenantId,
    scopeId: 'scope',
    revision: 1,
    integrationId: 'integration',
    installationId: '10',
    repositoryId: '20',
    owner: 'owner',
    repository: 'repo',
    eligibleLabel: 'crew',
    allowedPoolIds: ['pool'],
    plannerPoolIds: ['pool'],
    requiredChecks: ['test'],
    maxConcurrent: 3,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    createdAt: now,
    updatedAt: now,
  };
  store.putSharedScope(scope);
  const credential: SharedCredential = {
    id: 'automation',
    audience: 'shared-v1',
    tokenHash: 'unused-by-test-authorizer',
    userId: 'automation',
    poolId: null,
    scopeIds: ['scope'],
    permissions: ['watch', 'reconcile'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 1,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  function issue(number: number): GitHubIssue {
    return {
      id: String(100 + number),
      number,
      title: `Issue ${number}`,
      body: `Body ${number}`,
      state: 'closed',
      labels: ['crew'],
      pullRequest: false,
      appCreator: false,
      htmlUrl: `https://github.com/owner/repo/issues/${number}`,
    };
  }
  const getIssue = vi.fn(async (_scope: SharedScopeRecord, number: number) => issue(number));
  const verifyRepository = vi.fn(async (identity: SharedScopeRecord) => ({
    installationId: identity.installationId,
    repositoryId: identity.repositoryId,
    owner: identity.owner,
    repository: identity.repository,
  }));
  const scanEligibleIssues = vi.fn(async () => ({ issues: [] as GitHubIssue[] }));
  const project = vi.fn(async () => {});
  let revoked = false;
  const config: SharedConfiguration = {
    collaborationId: 'metadata-refresh',
    keyId: 'key',
    replayKey: Buffer.alloc(32, 7),
    credentials: [credential],
    automationCredentialFile: credentialFile,
    webhookSecret: Buffer.from(secret),
    discoveryScanIntervalMs: 60 * 60_000,
    github: {
      getIssue,
      verifyRepository,
      scanEligibleIssues,
    } as unknown as NonNullable<SharedConfiguration['github']>,
    verifyRepository,
  };
  function createReconciler() {
    const result = new SharedReconciler(store, clock, config, {
      observe() {},
      authorize(bearer, scopeId) {
        expect(bearer).toBe('automation-token');
        if (revoked) throw new PostboxError('FORBIDDEN', 'revoked');
        const current = store.getSharedScope(tenantId, scopeId)!;
        if (!current.enabled) throw new PostboxError('FORBIDDEN', 'disabled');
        return { credential, scope: current };
      },
      admit: vi.fn(async () => {
        throw new Error('unexpected admission');
      }),
      project,
    });
    result.start();
    return result;
  }
  let reconciler = createReconciler();
  function key(number: number, policy = scope): IssueMetadataKey {
    return {
      tenantId,
      integrationId: policy.integrationId,
      installationId: policy.installationId,
      repositoryId: policy.repositoryId,
      issueNumber: number,
    };
  }
  function seed(number: number, overrides: Partial<IssueMetadataRecord> = {}, policy = scope) {
    const record: IssueMetadataRecord = {
      ...key(number, policy),
      issueId: issue(number).id,
      title: `Previous ${number}`,
      state: 'open',
      htmlUrl: `https://github.com/${policy.owner}/${policy.repository}/issues/${number}`,
      labels: ['old'],
      bodyExcerpt: 'Previous body',
      fetchedAt: now,
      nextRefreshAt: new Date(clock.now().getTime() + ttlMs).toISOString(),
      ...overrides,
    };
    store.putIssueMetadata(record);
    return record;
  }
  function run(number: number, children: number[] = [], policy = scope) {
    const runId = `${policy.scopeId}-run-${number}`;
    store.insertCrewRun({
      id: runId,
      tenantId,
      brief: 'Historical completed work',
      workingContext: { repoPath: '/tmp/repo', isolation: 'worktree' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
      state: 'done',
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    const metadata: SharedRunRecord = {
      tenantId,
      runId,
      scopeId: policy.scopeId,
      parentIssueId: issue(number).id,
      planningAttempt: 0,
      planningState: 'planned',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
      projection: {
        parentIssueNumber: number,
        tasks: Object.fromEntries(
          children.map((child, index) => [
            `task-${index}`,
            {
              substantial: true,
              marker: `task-${index}`,
              issueNumber: child,
              issueId: issue(child).id,
            },
          ]),
        ),
        intents: [],
      },
    };
    store.putSharedRun(metadata);
    return metadata;
  }
  function webhook(number: number, deliveryId = `delivery-${number}`) {
    const payload = Buffer.from(
      JSON.stringify({
        action: 'edited',
        installation: { id: 10 },
        repository: { id: 20, full_name: 'owner/repo' },
        issue: { id: 100 + number, number, title: 'Older webhook title', body: 'Old body' },
      }),
    );
    const signature = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
    return { payload, signature, deliveryId };
  }
  return {
    get store() {
      return store;
    },
    get reconciler() {
      return reconciler;
    },
    scope,
    clock,
    key,
    run,
    seed,
    issue,
    observe(number: number, overrides: Partial<GitHubIssue> = {}) {
      const observation = captureIssueMetadataObservation(store, tenantId, scope, number);
      return observeIssueMetadata(
        store,
        clock,
        scope,
        { ...issue(number), ...overrides },
        observation,
      );
    },
    webhook,
    getIssue,
    project,
    scanEligibleIssues,
    revoke() {
      revoked = true;
    },
    async restart() {
      await reconciler.stop();
      store.close();
      store = new SqliteStore(path);
      reconciler = createReconciler();
    },
    async close() {
      await reconciler.stop();
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe('bounded issue metadata refresh', () => {
  let harness: Awaited<ReturnType<typeof fixture>>;
  beforeEach(async () => {
    vi.useFakeTimers();
    harness = await fixture();
  });
  afterEach(async () => {
    await harness?.close();
    vi.useRealTimers();
  });

  it('refreshes at the inclusive TTL boundary, and advances fetchedAt on unchanged reads', async () => {
    const h = harness;
    h.run(1);
    const old = h.seed(1);
    await h.reconciler.runOnce();
    h.clock.advanceMs(ttlMs - 1);
    await h.reconciler.runOnce();
    expect(h.getIssue).not.toHaveBeenCalled();
    // The integration polling deadline also applies; allow its last 1 ms to elapse.
    const lease = h.store.getSharedReconcileLease(h.scope.tenantId, h.scope.integrationId)!;
    h.store.putSharedReconcileLease({ ...lease, nextAttemptAt: old.nextRefreshAt });
    h.clock.advanceMs(1);
    h.getIssue.mockResolvedValueOnce({ ...h.issue(1), title: old.title, body: old.bodyExcerpt });
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(1);
    expect(h.store.getIssueMetadata(h.key(1))).toMatchObject({
      title: old.title,
      fetchedAt: old.nextRefreshAt,
      nextRefreshAt: new Date(h.clock.now().getTime() + ttlMs).toISOString(),
    });
    expect(h.project).not.toHaveBeenCalled();
  });

  it('bounds requests and deduplicates historical parent and child references without projection', async () => {
    const h = harness;
    h.run(1, [1, 2, 2, 3, 4, 5, 6]);
    h.run(2, [1, 3]);
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(requestBudget);
    const first = h.getIssue.mock.calls.map(([, number]) => number);
    expect(new Set(first).size).toBe(requestBudget);
    expect(h.project).not.toHaveBeenCalled();
    h.clock.advanceMs(1000);
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(6);
    expect(new Set(h.getIssue.mock.calls.map(([, number]) => number)).size).toBe(6);
    for (let number = 1; number <= 6; number++)
      expect(h.store.getIssueMetadata(h.key(number))).toMatchObject({ issueNumber: number });
    expect(h.project).not.toHaveBeenCalled();
  });

  it('refreshes oldest due references first across scopes and leaves unreferenced entries alone', async () => {
    const h = harness;
    const otherScope = { ...h.scope, scopeId: 'other-scope', repositoryId: '21' };
    h.store.putSharedScope(otherScope);
    h.run(1, [2, 3]);
    h.run(4, [5, 6], otherScope);
    const base = h.clock.now().getTime();
    for (let number = 1; number <= 6; number++)
      h.seed(
        number,
        { nextRefreshAt: new Date(base - number * 1000).toISOString() },
        number <= 3 ? h.scope : otherScope,
      );
    h.seed(99, { nextRefreshAt: new Date(base - 100_000).toISOString() });
    await h.reconciler.runOnce();
    expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual([6, 5, 4, 3]);
  });

  it('persists refresh deadlines across process restart', async () => {
    const h = harness;
    h.run(1);
    await h.reconciler.runOnce();
    const observed = h.store.getIssueMetadata(h.key(1));
    expect(observed).toBeDefined();
    await h.restart();
    h.clock.advanceMs(1000);
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(1);
    expect(h.store.getIssueMetadata(h.key(1))).toEqual(observed);
    h.clock.advanceMs(ttlMs - 1000);
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(2);
    expect(h.project).not.toHaveBeenCalled();
  });

  it('deduplicates within a repository while retaining identical issue numbers in other repositories', async () => {
    const h = harness;
    const otherScope = { ...h.scope, scopeId: 'other-scope', repositoryId: '21' };
    h.store.putSharedScope(otherScope);
    h.run(1, [1]);
    h.run(1, [1], otherScope);
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(2);
    expect(h.store.getIssueMetadata(h.key(1))).toBeDefined();
    expect(h.store.getIssueMetadata(h.key(1, otherScope))).toBeDefined();
  });

  it('shares the small per-pass request budget across integrations', async () => {
    const h = harness;
    const otherScope = {
      ...h.scope,
      scopeId: 'other-scope',
      repositoryId: '21',
      integrationId: 'other-integration',
    };
    h.store.putSharedScope(otherScope);
    h.run(1, [2, 3]);
    h.run(4, [5, 6], otherScope);
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(requestBudget);
    expect(h.project).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'the later integration is older', order: [8, 7, 6, 5, 4, 3, 2, 1] },
    { name: 'integration deadlines interleave', order: [8, 4, 7, 3, 6, 2, 5, 1] },
  ])('allocates the shared budget by oldest deadline when $name', async ({ order }) => {
    const h = harness;
    const otherScope = {
      ...h.scope,
      scopeId: 'z-other-scope',
      repositoryId: '21',
      integrationId: 'other-integration',
    };
    h.store.putSharedScope(otherScope);
    h.run(1, [2, 3, 4]);
    h.run(5, [6, 7, 8], otherScope);
    const base = h.clock.now().getTime();
    for (const [rank, number] of order.entries())
      h.seed(
        number,
        { nextRefreshAt: new Date(base - (order.length - rank) * 1000).toISOString() },
        number <= 4 ? h.scope : otherScope,
      );
    h.getIssue.mockImplementation(async (scope, number) => {
      const lease = h.store.getSharedReconcileLease(scope.tenantId, scope.integrationId);
      expect(lease).toBeDefined();
      expect(Date.parse(lease!.expiresAt)).toBeGreaterThan(h.clock.now().getTime());
      return h.issue(number);
    });

    await h.reconciler.runOnce();
    expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual(
      order.slice(0, requestBudget),
    );
    expect(h.project).not.toHaveBeenCalled();
    h.clock.advanceMs(1000);
    await h.reconciler.runOnce();
    expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual(order);
    expect(h.project).not.toHaveBeenCalled();
  });

  it('uses the remaining global budget for other integrations after the oldest refresh is rate limited', async () => {
    const h = harness;
    const otherScope = {
      ...h.scope,
      scopeId: 'z-other-scope',
      repositoryId: '21',
      integrationId: 'other-integration',
    };
    h.store.putSharedScope(otherScope);
    h.run(1, [2, 3, 4]);
    h.run(5, [6, 7, 8], otherScope);
    const base = h.clock.now().getTime();
    for (let number = 1; number <= 8; number++)
      h.seed(
        number,
        { nextRefreshAt: new Date(base - number * 1000).toISOString() },
        number <= 4 ? h.scope : otherScope,
      );
    const retryAt = new Date(base + 60_000).toISOString();
    h.getIssue.mockImplementation(async (scope, number) => {
      if (scope.integrationId === otherScope.integrationId)
        throw new GitHubFailure('RATE_LIMITED', false, retryAt);
      return h.issue(number);
    });

    await h.reconciler.runOnce();
    expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual([8, 4, 3, 2]);
    expect(
      h.store.getSharedReconcileLease(h.scope.tenantId, otherScope.integrationId),
    ).toMatchObject({
      lastError: 'RATE_LIMITED',
      nextAttemptAt: retryAt,
    });
    h.clock.advanceMs(1000);
    await h.reconciler.runOnce();
    expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual([8, 4, 3, 2, 1]);
    expect(h.project).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'revised'] as const)(
    'rechecks an earlier scope that is %s during a later integration workflow',
    async (change) => {
      const h = harness;
      const otherScope = {
        ...h.scope,
        scopeId: 'z-other-scope',
        repositoryId: '21',
        integrationId: 'other-integration',
      };
      h.store.putSharedScope(otherScope);
      h.run(1, [2, 3, 4]);
      h.run(5, [6, 7, 8], otherScope);
      const base = h.clock.now().getTime();
      for (let number = 1; number <= 8; number++)
        h.seed(
          number,
          { nextRefreshAt: new Date(base - (9 - number) * 1000).toISOString() },
          number <= 4 ? h.scope : otherScope,
        );
      h.scanEligibleIssues.mockResolvedValueOnce({ issues: [] });
      h.scanEligibleIssues.mockImplementationOnce(async () => {
        h.store.putSharedScope({
          ...h.scope,
          ...(change === 'disabled' ? { enabled: false } : { revision: h.scope.revision + 1 }),
        });
        return { issues: [] };
      });

      await h.reconciler.runOnce();
      expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual([5, 6, 7, 8]);
      expect(h.store.getIssueMetadata(h.key(1))?.title).toBe('Previous 1');
      expect(h.project).not.toHaveBeenCalled();
    },
  );

  it('skips an integration taken over while an earlier request waits without consuming its budget', async () => {
    const h = harness;
    const otherScope = {
      ...h.scope,
      scopeId: 'z-other-scope',
      repositoryId: '21',
      integrationId: 'other-integration',
    };
    h.store.putSharedScope(otherScope);
    h.run(1, [2, 3, 4]);
    h.run(5, [6, 7, 8], otherScope);
    const base = h.clock.now().getTime();
    const order = [1, 5, 6, 7, 8, 2, 3, 4];
    for (const [rank, number] of order.entries())
      h.seed(
        number,
        { nextRefreshAt: new Date(base - (order.length - rank) * 1000).toISOString() },
        number <= 4 ? h.scope : otherScope,
      );
    let complete!: (issue: GitHubIssue) => void;
    h.getIssue.mockImplementationOnce(
      () =>
        new Promise<GitHubIssue>((resolve) => {
          complete = resolve;
        }),
    );
    const pending = h.reconciler.runOnce();
    await untilReadStarted(() => h.getIssue.mock.calls.length === 1);
    const previous = h.store.getSharedReconcileLease(h.scope.tenantId, otherScope.integrationId)!;
    const takeover = {
      ...previous,
      holder: 'another-leader',
      generation: previous.generation + 1,
      expiresAt: new Date(base + 30_000).toISOString(),
    };
    h.store.putSharedReconcileLease(takeover);
    complete(h.issue(1));
    await pending;

    expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual([1, 2, 3, 4]);
    expect(h.store.getIssueMetadata(h.key(5, otherScope))?.title).toBe('Previous 5');
    expect(h.store.getSharedReconcileLease(h.scope.tenantId, otherScope.integrationId)).toEqual(
      takeover,
    );
    expect(h.project).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'preserves exponential backoff across consecutive metadata failures and restart (missing=%s)',
    async (missing) => {
      const h = harness;
      h.run(1, [2, 3, 4]);
      if (!missing)
        for (let number = 1; number <= 4; number++)
          h.seed(number, { nextRefreshAt: h.clock.now().toISOString() });
      h.getIssue.mockRejectedValue(new GitHubFailure('EXTERNAL_UNAVAILABLE', false));

      for (let attempt = 1; attempt <= 3; attempt++) {
        const failedAt = h.clock.now().getTime();
        const delay = 1000 * 2 ** attempt;
        await h.reconciler.runOnce();
        expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual(
          Array.from({ length: attempt }, (_, index) => index + 1),
        );
        expect(
          h.store.getSharedReconcileLease(h.scope.tenantId, h.scope.integrationId),
        ).toMatchObject({
          retries: attempt,
          lastError: 'EXTERNAL_UNAVAILABLE',
          nextAttemptAt: new Date(failedAt + delay).toISOString(),
        });
        if (attempt === 2) await h.restart();
        h.clock.advanceMs(delay - 1);
        await h.reconciler.runOnce();
        expect(h.getIssue).toHaveBeenCalledTimes(attempt);
        h.clock.advanceMs(1);
      }
      expect(h.project).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'retains retry history through no-request passes until the single issue retry deadline (missing=%s)',
    async (missing) => {
      const h = harness;
      h.run(1);
      if (!missing) h.seed(1, { nextRefreshAt: h.clock.now().toISOString() });
      const failedAt = h.clock.now().getTime();
      h.getIssue.mockRejectedValue(new GitHubFailure('EXTERNAL_UNAVAILABLE', false));
      await h.reconciler.runOnce();
      h.clock.advanceMs(2000);
      await h.reconciler.runOnce();
      expect(h.getIssue).toHaveBeenCalledTimes(1);
      expect(
        h.store.getSharedReconcileLease(h.scope.tenantId, h.scope.integrationId),
      ).toMatchObject({
        retries: 1,
        lastError: 'EXTERNAL_UNAVAILABLE',
        nextAttemptAt: new Date(failedAt + 2000).toISOString(),
      });
      await h.restart();
      h.clock.advanceMs(57_999);
      await h.reconciler.runOnce();
      expect(h.getIssue).toHaveBeenCalledTimes(1);
      expect(
        h.store.getSharedReconcileLease(h.scope.tenantId, h.scope.integrationId)?.retries,
      ).toBe(1);
      h.clock.advanceMs(1);
      await h.reconciler.runOnce();
      expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual([1, 1]);
      expect(
        h.store.getSharedReconcileLease(h.scope.tenantId, h.scope.integrationId),
      ).toMatchObject({
        retries: 2,
        lastError: 'EXTERNAL_UNAVAILABLE',
        nextAttemptAt: new Date(failedAt + 64_000).toISOString(),
      });
    },
  );

  it('clears retry history only after metadata succeeds and restarts the delay for a later failure', async () => {
    const h = harness;
    h.run(1, [2, 3, 4, 5, 6]);
    for (let number = 1; number <= 6; number++)
      h.seed(number, { nextRefreshAt: h.clock.now().toISOString() });
    h.getIssue.mockRejectedValueOnce(new GitHubFailure('EXTERNAL_UNAVAILABLE', false));
    await h.reconciler.runOnce();
    h.clock.advanceMs(2000);
    h.getIssue.mockRejectedValueOnce(new GitHubFailure('EXTERNAL_UNAVAILABLE', false));
    await h.reconciler.runOnce();
    h.clock.advanceMs(4000);

    let complete!: (issue: GitHubIssue) => void;
    h.getIssue.mockImplementationOnce(
      () =>
        new Promise<GitHubIssue>((resolve) => {
          complete = resolve;
        }),
    );
    const pending = h.reconciler.runOnce();
    await untilReadStarted(() => h.getIssue.mock.calls.length === 3);
    const retriesDuringRead = h.store.getSharedReconcileLease(
      h.scope.tenantId,
      h.scope.integrationId,
    )?.retries;
    complete(h.issue(3));
    await pending;
    expect(retriesDuringRead).toBe(2);
    expect(h.store.getSharedReconcileLease(h.scope.tenantId, h.scope.integrationId)?.retries).toBe(
      0,
    );
    expect(
      h.store.getSharedReconcileLease(h.scope.tenantId, h.scope.integrationId)?.lastError,
    ).toBeUndefined();

    h.run(7);
    h.seed(7, { nextRefreshAt: h.clock.now().toISOString() });
    h.clock.advanceMs(1000);
    const failedAt = h.clock.now().getTime();
    h.getIssue.mockRejectedValueOnce(new GitHubFailure('EXTERNAL_UNAVAILABLE', false));
    await h.reconciler.runOnce();
    expect(h.getIssue.mock.calls.at(-1)?.[1]).toBe(7);
    expect(h.store.getSharedReconcileLease(h.scope.tenantId, h.scope.integrationId)).toMatchObject({
      retries: 1,
      nextAttemptAt: new Date(failedAt + 2000).toISOString(),
    });
  });

  it('retains prior retry history when a successful metadata read is followed by another failure in the pass', async () => {
    const h = harness;
    h.run(1, [2, 3, 4]);
    const now = h.clock.now().toISOString();
    for (let number = 1; number <= 4; number++) h.seed(number, { nextRefreshAt: now });
    h.store.putSharedReconcileLease({
      tenantId: h.scope.tenantId,
      integrationId: h.scope.integrationId,
      holder: 'previous-leader',
      generation: 1,
      expiresAt: now,
      retries: 2,
      lastError: 'EXTERNAL_UNAVAILABLE',
      nextAttemptAt: now,
    });
    h.getIssue.mockResolvedValueOnce(h.issue(1));
    h.getIssue.mockRejectedValueOnce(new GitHubFailure('EXTERNAL_UNAVAILABLE', false));
    await h.reconciler.runOnce();
    expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual([1, 2]);
    expect(h.store.getSharedReconcileLease(h.scope.tenantId, h.scope.integrationId)).toMatchObject({
      retries: 3,
      lastError: 'EXTERNAL_UNAVAILABLE',
      nextAttemptAt: new Date(h.clock.now().getTime() + 8000).toISOString(),
    });
  });

  it('retains retry history when older integrations consume the entire metadata budget', async () => {
    const h = harness;
    const otherScope = {
      ...h.scope,
      scopeId: 'z-other-scope',
      repositoryId: '21',
      integrationId: 'other-integration',
    };
    h.store.putSharedScope(otherScope);
    h.run(1, [2, 3, 4]);
    h.run(5, [6, 7, 8], otherScope);
    const now = h.clock.now().toISOString();
    for (let number = 1; number <= 8; number++)
      h.seed(
        number,
        {
          nextRefreshAt: new Date(h.clock.now().getTime() - (number <= 4 ? 1000 : 0)).toISOString(),
        },
        number <= 4 ? h.scope : otherScope,
      );
    h.store.putSharedReconcileLease({
      tenantId: h.scope.tenantId,
      integrationId: otherScope.integrationId,
      holder: 'previous-leader',
      generation: 1,
      expiresAt: now,
      retries: 3,
      lastError: 'EXTERNAL_UNAVAILABLE',
      nextAttemptAt: now,
    });
    await h.reconciler.runOnce();
    expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual([1, 2, 3, 4]);
    expect(
      h.store.getSharedReconcileLease(h.scope.tenantId, otherScope.integrationId),
    ).toMatchObject({
      retries: 3,
      lastError: 'EXTERNAL_UNAVAILABLE',
    });
  });

  it('retains failed payloads and persists retry deadlines across restart', async () => {
    const h = harness;
    h.run(1);
    const old = h.seed(1, { nextRefreshAt: h.clock.now().toISOString() });
    const retryAt = new Date(h.clock.now().getTime() + 60_000).toISOString();
    h.getIssue.mockRejectedValueOnce(new GitHubFailure('EXTERNAL_UNAVAILABLE', false, retryAt));
    await h.reconciler.runOnce();
    expect(h.store.getIssueMetadata(h.key(1))).toMatchObject({
      title: old.title,
      bodyExcerpt: old.bodyExcerpt,
      fetchedAt: old.fetchedAt,
      nextRefreshAt: retryAt,
    });
    h.clock.advanceMs(1000);
    const hook = h.webhook(1);
    h.reconciler.ingest('integration', hook.deliveryId, 'issues', hook.signature, hook.payload);
    await h.restart();
    h.clock.advanceMs(58_999);
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(1);
    h.clock.advanceMs(1);
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(2);
  });

  it('persists retry deadlines for missing historical metadata without fabricating a payload', async () => {
    const h = harness;
    h.run(1);
    const retryAt = new Date(h.clock.now().getTime() + 60_000).toISOString();
    h.getIssue.mockRejectedValueOnce(new GitHubFailure('EXTERNAL_UNAVAILABLE', false, retryAt));
    await h.reconciler.runOnce();
    expect(h.store.getIssueMetadata(h.key(1))).toBeUndefined();
    await h.restart();
    h.clock.advanceMs(59_999);
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(1);
    h.clock.advanceMs(1);
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(2);
    expect(h.store.getIssueMetadata(h.key(1))?.title).toBe('Issue 1');
    expect(h.project).not.toHaveBeenCalled();
  });

  it('invalidates only matching metadata after verified webhooks, without copying webhook payloads', async () => {
    const h = harness;
    h.run(1);
    const first = h.seed(1, { title: 'Newest API observation' });
    const second = h.seed(2);
    h.clock.advanceMs(1000);
    const hook = h.webhook(1);
    expect(() =>
      h.reconciler.ingest(
        'integration',
        hook.deliveryId,
        'issues',
        'sha256=' + '0'.repeat(64),
        hook.payload,
      ),
    ).toThrow(expect.objectContaining({ code: 'UNAUTHENTICATED' }));
    expect(h.store.getIssueMetadata(h.key(1))).toEqual(first);
    h.reconciler.ingest('integration', hook.deliveryId, 'issues', hook.signature, hook.payload);
    expect(h.store.getIssueMetadata(h.key(1))).toMatchObject({
      title: first.title,
      fetchedAt: first.fetchedAt,
      nextRefreshAt: h.clock.now().toISOString(),
    });
    expect(h.store.getIssueMetadata(h.key(2))).toEqual(second);
    const newer = h.seed(1, {
      title: 'Even newer observation',
      fetchedAt: h.clock.now().toISOString(),
    });
    expect(
      h.reconciler.ingest('integration', hook.deliveryId, 'issues', hook.signature, hook.payload)
        .state,
    ).toBe('duplicate');
    expect(h.store.getIssueMetadata(h.key(1))).toEqual(newer);
  });

  it.each([false, true])(
    'fences in-flight refreshes against same-tick webhook invalidation (missing=%s)',
    async (missing) => {
      const h = harness;
      h.run(1);
      const old = missing ? undefined : h.seed(1, { nextRefreshAt: h.clock.now().toISOString() });
      let complete!: (issue: GitHubIssue) => void;
      h.getIssue.mockImplementationOnce(
        () =>
          new Promise<GitHubIssue>((resolve) => {
            complete = resolve;
          }),
      );
      const pending = h.reconciler.runOnce();
      await untilReadStarted(() => h.getIssue.mock.calls.length === 1);
      const hook = h.webhook(1);
      h.reconciler.ingest('integration', hook.deliveryId, 'issues', hook.signature, hook.payload);
      complete({ ...h.issue(1), title: 'Stale in-flight response' });
      await pending;
      expect(h.store.getIssueMetadata(h.key(1))?.title).toBe(old?.title);
      h.clock.advanceMs(1000);
      await h.reconciler.runOnce();
      expect(h.store.getIssueMetadata(h.key(1))?.title).toBe('Issue 1');
    },
  );

  it('does not restore retry scheduling when an older read fails after a newer successful observation', async () => {
    const h = harness;
    h.run(1);
    h.seed(1, { nextRefreshAt: h.clock.now().toISOString() });
    let rejectRead!: (error: Error) => void;
    h.getIssue.mockImplementationOnce(
      () =>
        new Promise<GitHubIssue>((_resolve, reject) => {
          rejectRead = reject;
        }),
    );
    const pending = h.reconciler.runOnce();
    await untilReadStarted(() => h.getIssue.mock.calls.length === 1);
    expect(h.observe(1, { title: 'Newer successful observation' })).toBe(true);
    const newer = h.store.getIssueMetadata(h.key(1));
    rejectRead(new GitHubIssueUnavailable());
    await pending;
    expect(h.store.getIssueMetadata(h.key(1))).toEqual(newer);
    expect(
      h.store.getSharedReconcileLease(h.scope.tenantId, 'integration')?.issueMetadataRetryAt?.[
        issueMetadataIdentity(h.key(1))
      ],
    ).toBeUndefined();
  });

  it('skips a later due candidate refreshed by another authorized read while an earlier request waits', async () => {
    const h = harness;
    h.run(1, [2]);
    for (const number of [1, 2]) h.seed(number, { nextRefreshAt: h.clock.now().toISOString() });
    let complete!: (issue: GitHubIssue) => void;
    h.getIssue.mockImplementationOnce(
      () =>
        new Promise<GitHubIssue>((resolve) => {
          complete = resolve;
        }),
    );
    const pending = h.reconciler.runOnce();
    await untilReadStarted(() => h.getIssue.mock.calls.length === 1);
    expect(h.observe(2, { title: 'Already refreshed' })).toBe(true);
    complete(h.issue(1));
    await pending;
    expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual([1]);
    expect(h.store.getIssueMetadata(h.key(2))?.title).toBe('Already refreshed');
  });

  it('retains the previous payload and persists a retry deadline for malformed issue state', async () => {
    const h = harness;
    h.run(1);
    const old = h.seed(1, { nextRefreshAt: h.clock.now().toISOString() });
    h.getIssue.mockResolvedValueOnce({ ...h.issue(1), state: 'unexpected' });
    await h.reconciler.runOnce();
    const deferred = h.store.getIssueMetadata(h.key(1));
    expect(deferred).toEqual({
      ...old,
      nextRefreshAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
    });
    await h.restart();
    h.clock.advanceMs(1000);
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(1);
    expect(h.store.getIssueMetadata(h.key(1))).toEqual(deferred);
  });

  it('counts unavailable issue requests toward the budget and continues refreshing other references', async () => {
    const h = harness;
    h.run(1, [2, 3, 4, 5]);
    const old = h.seed(1, { nextRefreshAt: h.clock.now().toISOString() });
    h.getIssue.mockRejectedValueOnce(new GitHubIssueUnavailable());
    await h.reconciler.runOnce();
    expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual([1, 2, 3, 4]);
    expect(h.store.getIssueMetadata(h.key(1))?.title).toBe(old.title);
    for (const number of [2, 3, 4])
      expect(h.store.getIssueMetadata(h.key(number))?.title).toBe(`Issue ${number}`);
    expect(h.store.getIssueMetadata(h.key(5))).toBeUndefined();
    h.clock.advanceMs(1000);
    await h.reconciler.runOnce();
    expect(h.getIssue.mock.calls.map(([, number]) => number)).toEqual([1, 2, 3, 4, 5]);
  });

  it('observes discovery issue reads without issuing duplicate metadata-only requests', async () => {
    const h = harness;
    h.run(1);
    h.scanEligibleIssues.mockResolvedValueOnce({ issues: [h.issue(1)] });
    await h.reconciler.runOnce();
    expect(h.store.getIssueMetadata(h.key(1))).toMatchObject({
      title: 'Issue 1',
      state: 'closed',
      fetchedAt: h.clock.now().toISOString(),
    });
    expect(h.getIssue).not.toHaveBeenCalled();
    expect(h.project).not.toHaveBeenCalled();
  });

  it('suppresses metadata reads during the integration rate-limit deadline, including after a webhook', async () => {
    const h = harness;
    h.run(1, [2, 3]);
    for (let number = 1; number <= 3; number++)
      h.seed(number, { nextRefreshAt: h.clock.now().toISOString() });
    const retryAt = new Date(h.clock.now().getTime() + 60_000).toISOString();
    h.getIssue.mockRejectedValueOnce(new GitHubFailure('RATE_LIMITED', false, retryAt));
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(1);
    expect(h.store.getSharedReconcileLease(h.scope.tenantId, 'integration')).toMatchObject({
      lastError: 'RATE_LIMITED',
      nextAttemptAt: retryAt,
    });
    const hook = h.webhook(1);
    h.reconciler.ingest('integration', hook.deliveryId, 'issues', hook.signature, hook.payload);
    await h.restart();
    h.clock.advanceMs(59_999);
    await h.reconciler.runOnce();
    expect(h.getIssue).toHaveBeenCalledTimes(1);
    h.clock.advanceMs(1);
    await h.reconciler.runOnce();
    expect(h.getIssue.mock.calls.length).toBeGreaterThan(1);
    expect(h.store.getSharedReconcileLease(h.scope.tenantId, 'integration')?.retries).toBe(0);
    expect(
      h.store.getSharedReconcileLease(h.scope.tenantId, 'integration')?.lastError,
    ).toBeUndefined();
    expect(h.store.getIssueMetadata(h.key(1))?.fetchedAt).toBe(retryAt);
    expect(h.store.getSharedReconcileLease(h.scope.tenantId, 'integration')?.nextAttemptAt).toBe(
      new Date(h.clock.now().getTime() + 1000).toISOString(),
    );
  });

  it('honors a rate-limit deadline persisted by projection earlier in the same pass', async () => {
    const h = harness;
    const run = h.run(1);
    h.store.putSharedRun({ ...run, projectionState: 'pending' });
    const old = h.seed(1, { nextRefreshAt: h.clock.now().toISOString() });
    const retryAt = new Date(h.clock.now().getTime() + 60_000).toISOString();
    h.project.mockImplementationOnce(async () => {
      const lease = h.store.getSharedReconcileLease(h.scope.tenantId, 'integration')!;
      h.store.putSharedReconcileLease({
        ...lease,
        lastError: 'RATE_LIMITED',
        nextAttemptAt: retryAt,
      });
    });
    await h.reconciler.runOnce();
    expect(h.project).toHaveBeenCalledTimes(1);
    expect(h.getIssue).not.toHaveBeenCalled();
    expect(h.store.getIssueMetadata(h.key(1))).toEqual(old);
    expect(h.store.getSharedReconcileLease(h.scope.tenantId, 'integration')?.nextAttemptAt).toBe(
      retryAt,
    );
  });

  it('rechecks authority before accepting an in-flight metadata observation', async () => {
    const h = harness;
    h.run(1);
    const old = h.seed(1, { nextRefreshAt: h.clock.now().toISOString() });
    h.getIssue.mockImplementationOnce(async () => {
      h.revoke();
      return h.issue(1);
    });
    await h.reconciler.runOnce();
    expect(h.store.getIssueMetadata(h.key(1))?.title).toBe(old.title);
    expect(h.store.getIssueMetadata(h.key(1))?.fetchedAt).toBe(old.fetchedAt);
  });
});
