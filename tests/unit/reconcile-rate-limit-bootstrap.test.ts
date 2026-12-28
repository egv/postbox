import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedRunRecord,
  SharedScopeRecord,
} from '../../src/domain/shared';
import { SharedReconciler } from '../../src/services/shared-reconcile';
import { ISSUE_METADATA_TTL_MS } from '../../src/services/issue-metadata';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

describe('SqliteStore prepared statement cache & SharedReconciler idle rate-limit skip', () => {
  it('caches prepared statements across repeated SqliteStore calls and clears on close()', () => {
    const prepareCounts = new Map<string, number>();
    let totalPrepares = 0;

    const store = new SqliteStore(':memory:', (path) => {
      const db = new Database(path);
      const originalPrepare = db.prepare.bind(db);
      db.prepare = ((sql: string) => {
        totalPrepares++;
        prepareCounts.set(sql, (prepareCounts.get(sql) ?? 0) + 1);
        return originalPrepare(sql);
      }) as typeof db.prepare;
      return db;
    });

    // Reset counters after one-time schema/bootstrap initialization.
    prepareCounts.clear();
    totalPrepares = 0;

    const tenantId = 'shared:stmt-cache-test';
    const now = '2026-04-20T00:00:00.000Z';

    const scope: SharedScopeRecord = {
      tenantId,
      scopeId: 'scope-1',
      revision: 1,
      integrationId: 'integration-1',
      installationId: '10',
      repositoryId: '20',
      owner: 'owner',
      repository: 'repo',
      eligibleLabel: 'crew',
      allowedPoolIds: ['pool-a'],
      plannerPoolIds: ['pool-a'],
      requiredChecks: ['test'],
      maxConcurrent: 4,
      enabled: true,
      acceptedDesignReceiptId: 'design-1',
      createdAt: now,
      updatedAt: now,
    };
    store.putSharedScope(scope);

    for (let i = 0; i < 25; i++) {
      const runId = `run-${i}`;
      store.getSharedScope(tenantId, 'scope-1');
      store.listSharedScopes(tenantId);
      store.putSharedReconcileLease({
        tenantId,
        integrationId: 'integration-1',
        holder: `holder-${i}`,
        generation: i + 1,
        expiresAt: now,
        retries: 0,
      });
      store.getSharedReconcileLease(tenantId, 'integration-1');
      store.listSharedWebhooks(tenantId, 'integration-1');

      store.transaction(() => {
        store.insertCrewRun({
          id: runId,
          tenantId,
          brief: `Objective ${i}`,
          workingContext: { repoPath: '/tmp/repo', isolation: 'worktree' },
          config: {
            mode: 'autonomous',
            workerConcurrency: 2,
            reviewIterationCap: 3,
            models: {},
          },
          state: 'done',
          summary: null,
          createdAt: now,
          updatedAt: now,
        });
        store.insertTask({
          id: `task-${i}`,
          tenantId,
          crewRunId: runId,
          description: `Task ${i}`,
          dependsOn: [],
          state: 'completed',
          claimedBy: null,
          attempt: 1,
          createdAt: now,
          updatedAt: now,
        });
      });

      store.getCrewRun(tenantId, runId);
      store.listTasks(runId);
      store.getCrewRevision(tenantId, runId);
      store.putSharedRun({
        tenantId,
        runId,
        scopeId: 'scope-1',
        parentIssueId: String(1000 + i),
        planningAttempt: 0,
        planningState: 'planned',
        projectionState: 'confirmed',
        taskLabels: {},
        memberIdentities: [],
      });
      store.getSharedRun(tenantId, runId);
      store.listSharedRuns(tenantId);
    }

    const statementMap = Reflect.get(store as object, 'statements') as Map<string, unknown>;
    expect(statementMap.size).toBeGreaterThan(0);
    expect(totalPrepares).toBe(prepareCounts.size);
    for (const [sql, count] of prepareCounts.entries()) {
      expect(count, `SQL prepared more than once: ${sql}`).toBe(1);
    }

    store.close();
    expect(statementMap.size).toBe(0);
  });

  it('makes 0 GitHub calls on back-to-back 1s ticks with 20 settled done runs, and wakes on webhook or discoveryScanIntervalMs', async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(join(realpathSync(tmpdir()), 'reconcile-rate-limit-'));
    const store = new SqliteStore(join(root, 'state.db'));
    let reconciler: SharedReconciler | undefined;

    try {
      const clock = new FakeClock();
      const token = 'automation-secret-token';
      const webhookSecret = 'webhook-signing-secret';
      const credentialFile = join(root, 'automation.token');
      await writeFile(credentialFile, token, { mode: 0o600 });

      const collaborationId = 'collab';
      const tenantId = `shared:${collaborationId}`;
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
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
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
        tokenHash: sha256(token),
        userId: 'automation-user',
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

      // Populate 20 settled terminal runs (done + deliveryPr.mergedAt set + projection confirmed).
      for (let i = 1; i <= 20; i++) {
        const runId = `run-${i}`;
        store.transaction(() => {
          store.insertCrewRun({
            id: runId,
            tenantId,
            brief: `Settled objective ${i}`,
            workingContext: { repoPath: '/tmp/repo', isolation: 'worktree' },
            config: {
              mode: 'autonomous',
              workerConcurrency: 2,
              reviewIterationCap: 3,
              models: {},
            },
            state: 'done',
            summary: null,
            createdAt: now,
            updatedAt: now,
          });
        });
        const revision = store.getCrewRevision(tenantId, runId);
        const sharedRun: SharedRunRecord = {
          tenantId,
          runId,
          scopeId: scope.scopeId,
          parentIssueId: String(100 + i),
          planningAttempt: 0,
          planningState: 'planned',
          projectionState: 'confirmed',
          taskLabels: {},
          memberIdentities: [],
          deliveryPr: {
            runId,
            prNumber: 500 + i,
            prUrl: `https://github.com/owner/repo/pull/${500 + i}`,
            headBranch: `bb/run-${i}`,
            headSha: 'a'.repeat(40),
            baseBranch: 'main',
            updatedAt: now,
            mergedAt: now,
          },
          projection: {
            parentIssueNumber: i,
            tasks: {},
            intents: [
              {
                key: 'dashboard',
                kind: 'dashboard',
                marker: `shared:v1:dashboard:${collaborationId}:${runId}`,
                state: 'confirmed',
                generation: 1,
                retries: 0,
                desiredRevision: revision,
                payloadHash: sha256(`dashboard-${i}`),
                remoteId: String(2000 + i),
              },
            ],
          },
        };
        store.putSharedRun(sharedRun);
        // Settled runs with fresh display metadata remain idle between TTL deadlines.
        store.putIssueMetadata({
          tenantId,
          integrationId: scope.integrationId,
          installationId: scope.installationId,
          repositoryId: scope.repositoryId,
          issueNumber: i,
          issueId: sharedRun.parentIssueId,
          title: `Issue ${i}`,
          state: 'closed',
          htmlUrl: `https://github.com/owner/repo/issues/${i}`,
          labels: ['crew'],
          bodyExcerpt: 'Body',
          fetchedAt: now,
          nextRefreshAt: new Date(clock.now().getTime() + ISSUE_METADATA_TTL_MS).toISOString(),
        });
      }

      let githubCalls = 0;
      let verifyCalls = 0;
      let scanEligibleCalls = 0;
      let scanIssuesCalls = 0;
      let getIssueCalls = 0;

      const github = {
        async verifyRepository() {
          githubCalls++;
          verifyCalls++;
          return {
            installationId: scope.installationId,
            repositoryId: scope.repositoryId,
            owner: scope.owner,
            repository: scope.repository,
          };
        },
        async scanEligibleIssues() {
          githubCalls++;
          scanEligibleCalls++;
          return { issues: [] };
        },
        async scanIssues() {
          githubCalls++;
          scanIssuesCalls++;
          return { issues: [] };
        },
        async getIssue(_scope: SharedScopeRecord, issueNumber: number) {
          githubCalls++;
          getIssueCalls++;
          return {
            id: String(100 + issueNumber),
            number: issueNumber,
            title: `Issue ${issueNumber}`,
            body: 'Body',
            state: 'closed' as const,
            labels: ['crew'],
            pullRequest: false,
          };
        },
      };

      const projectedRuns: string[] = [];
      const config: SharedConfiguration = {
        collaborationId,
        keyId: 'key-1',
        replayKey: Buffer.alloc(32, 9),
        credentials: [credential],
        automationCredentialFile: credentialFile,
        webhookSecret: Buffer.from(webhookSecret, 'utf8'),
        discoveryScanIntervalMs: 60_000,
        github: github as unknown as NonNullable<SharedConfiguration['github']>,
        verifyRepository: () => github.verifyRepository(),
      };

      reconciler = new SharedReconciler(store, clock, config, {
        observe() {},
        sweepVerificationRecovery() {},
        authorize(bearer, scopeId) {
          expect(bearer).toBe(token);
          expect(scopeId).toBe(scope.scopeId);
          return { credential, scope };
        },
        async admit() {
          throw new Error('unexpected admit call');
        },
        async project(_bearer, runId) {
          githubCalls++;
          projectedRuns.push(runId);
        },
      });

      reconciler.start();

      // 1. Initial startup tick performs 1 discovery scan and skips all 20 settled done runs.
      await reconciler.runOnce();
      expect(verifyCalls).toBe(1);
      expect(scanEligibleCalls).toBe(1);
      expect(scanIssuesCalls).toBe(0);
      expect(getIssueCalls).toBe(0);
      expect(projectedRuns).toEqual([]);

      const watchAfterInitial = store.getSharedReconcileLease(tenantId, 'integration')?.watch?.[
        scope.scopeId
      ];
      expect(watchAfterInitial?.scanComplete).toBe(true);
      expect(watchAfterInitial?.nextScanAt).toBe(
        new Date(clock.now().getTime() + 60_000).toISOString(),
      );

      // 2. Back-to-back 1s ticks before discoveryScanIntervalMs make 0 GitHub calls & 0 projections.
      githubCalls = 0;
      for (let tick = 0; tick < 10; tick++) {
        clock.advanceMs(1_000);
        await reconciler.runOnce();
      }
      expect(githubCalls).toBe(0);
      expect(projectedRuns).toEqual([]);

      // 3. A signed webhook immediately wakes discovery & projects only the targeted run.
      const webhookPayload = Buffer.from(
        JSON.stringify({
          action: 'created',
          installation: { id: 10 },
          repository: { id: 20, full_name: 'owner/repo' },
          issue: { id: 105, number: 5, user: { login: 'alice', type: 'User' }, labels: [] },
          comment: {
            id: 9001,
            body: 'Checking settled issue',
            user: { login: 'alice', type: 'User' },
            author_association: 'MEMBER',
            created_at: clock.now().toISOString(),
          },
          sender: { login: 'alice', type: 'User' },
        }),
      );
      const signature =
        'sha256=' + createHmac('sha256', webhookSecret).update(webhookPayload).digest('hex');
      const ingested = reconciler.ingest(
        'integration',
        'delivery-1',
        'issue_comment',
        signature,
        webhookPayload,
      );
      expect(ingested.state).toBe('queued');

      clock.advanceMs(1_000);
      await reconciler.runOnce();
      expect(scanEligibleCalls).toBe(2);
      expect(projectedRuns).toEqual(['run-5']);
      expect(store.getSharedWebhook(tenantId, 'integration', 'delivery-1')?.state).toBe(
        'processed',
      );

      // Next 1s tick returns immediately to 0 GitHub calls.
      githubCalls = 0;
      projectedRuns.length = 0;
      clock.advanceMs(1_000);
      await reconciler.runOnce();
      expect(githubCalls).toBe(0);
      expect(projectedRuns).toEqual([]);

      // 4. Advancing clock by discoveryScanIntervalMs wakes scheduled discovery once, still skipping settled runs.
      clock.advanceMs(60_000);
      await reconciler.runOnce();
      expect(scanEligibleCalls).toBe(3);
      expect(projectedRuns).toEqual([]);

      githubCalls = 0;
      clock.advanceMs(1_000);
      await reconciler.runOnce();
      expect(githubCalls).toBe(0);

      // 5. An unmerged deliveryPr on a done run is NOT skipped until mergedAt is recorded.
      const unmergedRun = store.getSharedRun(tenantId, 'run-1')!;
      const openDeliveryPr = { ...unmergedRun.deliveryPr! };
      delete openDeliveryPr.mergedAt;
      store.putSharedRun({
        ...unmergedRun,
        deliveryPr: openDeliveryPr,
      });

      clock.advanceMs(1_000);
      await reconciler.runOnce();
      expect(projectedRuns).toEqual(['run-1']);

      // Once mergedAt is set, subsequent 1s ticks make 0 calls again.
      store.putSharedRun(unmergedRun);
      githubCalls = 0;
      projectedRuns.length = 0;
      clock.advanceMs(1_000);
      await reconciler.runOnce();
      expect(githubCalls).toBe(0);
      expect(projectedRuns).toEqual([]);

      // Closure without a merge also settles the delivery poll on repeated ticks.
      store.putSharedRun({
        ...unmergedRun,
        deliveryPr: { ...openDeliveryPr, closedAt: clock.now().toISOString() },
      });
      clock.advanceMs(1_000);
      await reconciler.runOnce();
      clock.advanceMs(1_000);
      await reconciler.runOnce();
      expect(githubCalls).toBe(0);
      expect(projectedRuns).toEqual([]);
    } finally {
      await reconciler?.stop();
      store.close();
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });
});
