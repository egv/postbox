import { createHash, generateKeyPairSync } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitCommandError, runGit } from '../../src/adapters/git-guards';
import { GitHubClient, GitHubFailure, type GitHubIssue } from '../../src/adapters/github';
import { SharedRunner } from '../../src/adapters/shared-runner';
import { MemoryWorktreeStateStore, WorktreeSlotPool } from '../../src/adapters/worktree-slots';
import { FakeClock } from '../../src/domain/clock';
import type {
  SharedAdmitInput,
  SharedConfiguration,
  SharedCredential,
  SharedRunRecord,
  SharedScopeRecord,
} from '../../src/domain/shared';
import { buildApp } from '../../src/http/app';
import { registerPoolJoinRoutes } from '../../src/http/routes/pool-join';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { SharedReconciler } from '../../src/services/shared-reconcile';
import { MemoryStore } from '../../src/store/memory';
import { tenant, tokens } from '../helpers/shared-026';
import { coordinationHarness, type Assignment } from '../helpers/shared-026.coordination';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const raw = await mkdtemp(join(realpathSync(tmpdir()), prefix));
  const canonical = realpathSync(raw);
  tempDirs.push(canonical);
  return canonical;
}

describe('progress-aware git transfer timeouts and atomic bare repository sync', () => {
  it('keeps an actively streaming git child alive past a single idle window and SIGKILLs an idle hung child tree', async () => {
    const dir = await makeTempDir('postbox-git-idle-');
    let progressCallbacks = 0;
    let totalBytes = 0;
    const streamScript =
      'let n=0;const t=setInterval(()=>{console.error("receiving pack chunk "+n);if(++n===4){clearInterval(t);process.stdout.write("stream-ok");}},60);';
    const result = await runGit(dir, ['-c', `alias.stream=!node -e '${streamScript}'`, 'stream'], {
      timeoutMs: 3_000,
      idleTimeoutMs: 150,
      onProgress: (bytes) => {
        progressCallbacks++;
        totalBytes += bytes;
      },
    });
    expect(result.stdout).toBe('stream-ok');
    expect(progressCallbacks).toBeGreaterThanOrEqual(4);
    expect(totalBytes).toBeGreaterThan(20);

    const hangStart = Date.now();
    await expect(
      runGit(dir, ['-c', `alias.hang=!node -e 'setTimeout(()=>{},4000)'`, 'hang'], {
        timeoutMs: 4_000,
        idleTimeoutMs: 100,
      }),
    ).rejects.toMatchObject({
      exitCode: 'SIGKILL',
    });
    expect(Date.now() - hangStart).toBeLessThan(1_500);
  });

  it('recovers from an interrupted empty bare clone without weakening mismatched repository validation', async () => {
    const root = await makeTempDir('postbox-atomic-clone-');
    const sourceRepo = join(root, 'source');
    const remoteRepo = join(root, 'remote.git');
    const postboxHome = join(root, 'home');
    await mkdir(sourceRepo, { recursive: true });
    await runGit(sourceRepo, ['init', '-b', 'main']);
    await writeFile(join(sourceRepo, 'README.md'), 'hello fleetos\n', 'utf8');
    await runGit(sourceRepo, ['add', 'README.md']);
    await runGit(sourceRepo, ['commit', '-m', 'init']);
    const expectedSha = (await runGit(sourceRepo, ['rev-parse', 'HEAD'])).stdout.trim();
    await runGit(root, ['clone', '--bare', sourceRepo, remoteRepo]);

    // Simulate a legacy poisoned empty bare clone left behind by an earlier killed clone/fetch.
    const cachedBarePath = join(postboxHome, 'repos', 'egv', 'fleetos');
    await mkdir(cachedBarePath, { recursive: true });
    await runGit(cachedBarePath, ['init', '--bare']);
    await runGit(cachedBarePath, ['remote', 'add', 'origin', remoteRepo]);
    await writeFile(join(cachedBarePath, 'objects', 'pack', 'tmp_pack_interrupted'), 'partial');

    const pool = new WorktreeSlotPool({
      postboxHome,
      store: new MemoryWorktreeStateStore(),
    });
    let progressFired = 0;
    const resolved = await pool.resolveRemoteBase(
      {
        tenantId: 'egv/fleetos',
        runId: '01MB8V3ZNWF60JQJVFY1WV0W4D',
        repoScope: 'egv/fleetos',
        remoteUrl: remoteRepo,
      },
      () => {
        progressFired++;
      },
    );
    expect(resolved).toEqual({ baseBranch: 'main', baseSha: expectedSha });
    expect(progressFired).toBeGreaterThan(0);

    // A bare repository pointing to a different origin must still be rejected.
    const mismatchedHome = join(root, 'mismatched-home');
    const mismatchedBare = join(mismatchedHome, 'repos', 'egv', 'fleetos');
    await mkdir(mismatchedBare, { recursive: true });
    await runGit(mismatchedBare, ['init', '--bare']);
    await runGit(mismatchedBare, ['remote', 'add', 'origin', join(root, 'other.git')]);
    const mismatchedPool = new WorktreeSlotPool({
      postboxHome: mismatchedHome,
      store: new MemoryWorktreeStateStore(),
    });
    await expect(
      mismatchedPool.resolveRemoteBase({
        tenantId: 'egv/fleetos',
        runId: '01MB8V3ZNWF60JQJVFY1WV0W4D',
        repoScope: 'egv/fleetos',
        remoteUrl: remoteRepo,
      }),
    ).rejects.toThrow('Repository cache does not match the assigned bare repository');
  });
});

describe('workspace_unavailable auto-continuation for work and initial planning turns', () => {
  it('releases a pre-provider work assignment with retryCost 0 and rejects release once git progress exists', async () => {
    const h = await coordinationHarness('sqlite', false, { inProcess: true });
    const app = buildApp(h.services);
    const service = new PoolInvitesService({
      coordinatorUrl: 'https://coordinator.example',
      binaryBaseUrl: 'https://artifacts.example/postbox',
      clock: h.clock,
      shared: h.shared,
      bus: h.services.bus,
      wakeup: h.services.wakeup,
      store: h.store,
      verifyGitHubIdentity: async () => null,
    });
    registerPoolJoinRoutes(app, service);
    cleanups.push(async () => {
      await app.close();
      await h.close();
    });

    const [workInvitation] = await h.inbox('b', 'worker');
    const claim = await h.claim('b', workInvitation!);
    expect(claim.status).toBe(200);
    const assigned = claim.body as unknown as Assignment;

    // Non-workspace failure classes on work are rejected.
    const rejectedClass = await app.inject({
      method: 'POST',
      url: '/v1/shared/assignment-failure',
      headers: { authorization: `Bearer ${tokens.other}` },
      payload: {
        requestId: 'work-bad-class',
        scopeId: 'scope',
        runId: h.runId,
        sessionId: assigned.sessionId,
        generation: assigned.generation,
        assignmentId: assigned.assignmentId,
        processInstanceId: assigned.processInstanceId,
        token: assigned.token,
        kind: 'work',
        taskId: assigned.taskId!,
        attempt: assigned.attempt!,
        localCessationConfirmed: true,
        failureClass: 'execution_rejected',
      },
    });
    expect(rejectedClass.statusCode).toBe(409);

    // Pre-provider workspace_unavailable releases cleanly with retryCost 0 and emits a replacement invitation.
    const released = await app.inject({
      method: 'POST',
      url: '/v1/shared/assignment-failure',
      headers: { authorization: `Bearer ${tokens.other}` },
      payload: {
        requestId: 'work-ws-unavailable',
        scopeId: 'scope',
        runId: h.runId,
        sessionId: assigned.sessionId,
        generation: assigned.generation,
        assignmentId: assigned.assignmentId,
        processInstanceId: assigned.processInstanceId,
        token: assigned.token,
        kind: 'work',
        taskId: assigned.taskId!,
        attempt: assigned.attempt!,
        localCessationConfirmed: true,
        failureClass: 'workspace_unavailable',
      },
    });
    expect(released.statusCode, released.body).toBe(200);
    const body = released.json() as {
      replacementInvitationMessageId: string;
      retryCost: number;
      failureClass: string;
      attempt: number;
    };
    expect(body.retryCost).toBe(0);
    expect(body.failureClass).toBe('workspace_unavailable');
    expect(body.attempt).toBe(0);

    // Healthy peer pool 'a' sees the replacement work invitation immediately at attempt 0.
    const peerInbox = await h.inbox('a', 'worker');
    expect(peerInbox.map((m) => m.messageId)).toContain(body.replacementInvitationMessageId);
    const peerClaim = await h.claim(
      'a',
      peerInbox.find((m) => m.messageId === body.replacementInvitationMessageId)!,
    );
    expect(peerClaim.status).toBe(200);
    const peerAssigned = peerClaim.body as unknown as Assignment;

    // Once task_attempt_git has been recorded for the attempt, workspace_unavailable is rejected.
    h.store.upsertTaskAttemptGit({
      tenantId: tenant,
      crewRunId: h.runId,
      taskId: peerAssigned.taskId!,
      attempt: peerAssigned.attempt!,
      baseSha: 'a'.repeat(40),
      reviewedSha: 'b'.repeat(40),
      integratedSha: null,
      rescueRef: null,
      updatedAt: h.clock.now().toISOString(),
    });
    const afterGit = await app.inject({
      method: 'POST',
      url: '/v1/shared/assignment-failure',
      headers: { authorization: `Bearer ${tokens.contributor}` },
      payload: {
        requestId: 'work-after-git',
        scopeId: 'scope',
        runId: h.runId,
        sessionId: peerAssigned.sessionId,
        generation: peerAssigned.generation,
        assignmentId: peerAssigned.assignmentId,
        processInstanceId: peerAssigned.processInstanceId,
        token: peerAssigned.token,
        kind: 'work',
        taskId: peerAssigned.taskId!,
        attempt: peerAssigned.attempt!,
        localCessationConfirmed: true,
        failureClass: 'workspace_unavailable',
      },
    });
    expect(afterGit.statusCode).toBe(409);
  });

  it('releases an initial planning assignment on workspace_unavailable and re-queues planning', async () => {
    const h = await coordinationHarness('memory', true, { inProcess: true });
    const app = buildApp(h.services);
    const service = new PoolInvitesService({
      coordinatorUrl: 'https://coordinator.example',
      binaryBaseUrl: 'https://artifacts.example/postbox',
      clock: h.clock,
      shared: h.shared,
      bus: h.services.bus,
      wakeup: h.services.wakeup,
      store: h.store,
      verifyGitHubIdentity: async () => null,
    });
    registerPoolJoinRoutes(app, service);
    cleanups.push(async () => {
      await app.close();
      await h.close();
    });

    const [planInvite] = await h.inbox('a', 'planner');
    const claim = await h.claim('a', planInvite!, 'claim-plan');
    expect(claim.status).toBe(200);
    const assigned = claim.body as unknown as Assignment;

    const released = await app.inject({
      method: 'POST',
      url: '/v1/shared/assignment-failure',
      headers: { authorization: `Bearer ${tokens.contributor}` },
      payload: {
        requestId: 'plan-ws-unavailable',
        scopeId: 'scope',
        runId: h.runId,
        sessionId: assigned.sessionId,
        generation: assigned.generation,
        assignmentId: assigned.assignmentId,
        processInstanceId: assigned.processInstanceId,
        token: assigned.token,
        kind: 'planning',
        planningAttempt: assigned.planningAttempt!,
        localCessationConfirmed: true,
        failureClass: 'workspace_unavailable',
      },
    });
    expect(released.statusCode, released.body).toBe(200);
    expect(h.store.getSharedRun(tenant, h.runId)?.planningState).toBe('queued');
    const replacementId = (released.json() as { replacementInvitationMessageId: string })
      .replacementInvitationMessageId;
    const nextInbox = await h.inbox('a', 'planner');
    expect(nextInbox.map((m) => m.messageId)).toContain(replacementId);
  });

  it('has SharedRunner report workspace_unavailable on pre-provider git sync failure and back off the replacement invite for 10s', async () => {
    const seed = await coordinationHarness('memory', false, { inProcess: true });
    cleanups.push(() => seed.close());
    const [seedInvite] = await seed.inbox('b', 'worker');
    const seedClaim = (await seed.claim('b', seedInvite!)).body as unknown as Assignment;
    const root = await makeTempDir('postbox-runner-ws-backoff-');
    const workspaceRoot = join(root, 'workspace');
    const credentialFile = join(root, 'runner.token');
    await mkdir(workspaceRoot, { recursive: true });
    await runGit(workspaceRoot, ['init', '-b', 'main']);
    await runGit(workspaceRoot, ['config', 'postbox.repositoryId', '20']);
    await writeFile(credentialFile, 'runner-secret-token', { mode: 0o600 });

    let nowMs = Date.parse('2026-12-31T17:00:00.000Z');
    const calls: Array<{ operation: string; body: Record<string, unknown> }> = [];
    const replacementMessageId = 'msg-replacement-work-1';
    let claimedInitial = false;
    let claimedReplacement = false;

    const runner = new SharedRunner(
      {
        coordinatorUrl: 'https://coordinator.example',
        scopeId: 'scope',
        hostId: 'mbp-host',
        agentId: 'mbp-worker',
        credentialFile,
        maxConcurrent: 1,
        capabilities: [],
        artifactOrigins: [],
        workspaces: [
          {
            id: seedClaim.workspaceId,
            root: workspaceRoot,
            repositoryId: '20',
            isolation: 'isolated',
          },
        ],
        profiles: [
          {
            role: 'worker',
            provider: 'codex',
            transport: 'cli',
            executable: process.execPath,
            args: [],
            allowedEnvKeys: [],
          },
        ],
      },
      {
        now: () => nowMs,
        turnkey: {
          postboxHome: join(root, 'postbox-home'),
          repoScope: 'egv/fleetos',
          remoteUrl: 'https://github.com/egv/fleetos.git',
          publishArtifacts: async () => ({
            sourceUri: 'https://artifacts.example/source',
            evidenceUri: 'https://artifacts.example/evidence',
          }),
          driver: {
            id: 'codex',
            detect: async () => process.execPath,
            classifyQuotaError: () => null,
            executeTurn: async () => {
              throw new Error('provider must not start when git sync fails');
            },
          },
        },
      },
    );
    cleanups.push(() => runner.stop());

    const internal = runner as unknown as {
      call: (op: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
      pool: WorktreeSlotPool;
      peerClaimReady: () => boolean;
      workspaceBackoffByMessage: Map<string, number>;
    };
    vi.spyOn(internal, 'peerClaimReady').mockReturnValue(true);
    vi.spyOn(internal.pool, 'prepareRun').mockRejectedValue(
      new GitCommandError('fetch', 'SIGKILL'),
    );
    vi.spyOn(internal, 'call').mockImplementation(async (operation, body) => {
      calls.push({ operation, body });
      if (operation === 'host_register') {
        return {
          sessionId: seedClaim.sessionId,
          generation: seedClaim.generation,
          scopeId: 'scope',
          hostId: 'mbp-host',
          agentId: 'mbp-worker',
          leaseExpiresAt: '2026-12-31T18:00:00.000Z',
          roles: ['worker'],
          capabilities: [],
          workspaceIds: [seedClaim.workspaceId],
        };
      }
      if (operation === 'heartbeat') {
        return {
          sessionId: seedClaim.sessionId,
          generation: seedClaim.generation,
          leaseExpiresAt: '2026-12-31T18:00:00.000Z',
        };
      }
      if (operation === 'inbox') {
        if (!claimedInitial) {
          return {
            deliveries: [
              {
                ...seedInvite!,
                scopeId: 'scope',
                messageId: 'msg-initial-work-1',
              },
            ],
          };
        }
        if (!claimedReplacement) {
          return {
            deliveries: [
              {
                ...seedInvite!,
                scopeId: 'scope',
                messageId: replacementMessageId,
              },
            ],
          };
        }
        return { deliveries: [] };
      }
      if (operation === 'claim') {
        if (body.invitationMessageId === 'msg-initial-work-1') {
          claimedInitial = true;
          return {
            ...seedClaim,
            processInstanceId: String(body.processInstanceId),
          } as unknown as Record<string, unknown>;
        }
        claimedReplacement = true;
        throw new Error('replacement claim reached after backoff');
      }
      if (operation === 'status') {
        return {
          scopeId: 'scope',
          runId: seedClaim.runId,
          state: 'executing',
          tasks: [{ taskId: seedClaim.taskId!, attempt: seedClaim.attempt!, state: 'in_progress' }],
          leases: [
            {
              assignmentId: seedClaim.assignmentId,
              kind: 'work',
              taskId: seedClaim.taskId!,
              attempt: seedClaim.attempt!,
              memberId: seedClaim.memberId,
              sessionId: seedClaim.sessionId,
              generation: seedClaim.generation,
              workspaceId: seedClaim.workspaceId,
              processInstanceId: calls.find((c) => c.operation === 'claim')?.body.processInstanceId,
              state: 'active',
            },
          ],
        };
      }
      if (operation === 'run_charter') {
        return { runId: seedClaim.runId, charter: null };
      }
      if (operation === 'git_state') {
        return {
          run: {
            tenantId: 'scope',
            crewRunId: seedClaim.runId,
            baseBranch: 'main',
            baseSha: 'a'.repeat(40),
            integrationBranch: `postbox/run-${seedClaim.runId}`,
            integrationSha: 'a'.repeat(40),
            updatedAt: '2026-12-31T17:00:00.000Z',
          },
        };
      }
      if (operation === 'assignment_failure') {
        return {
          assignmentId: seedClaim.assignmentId,
          requestId: body.requestId,
          replacementInvitationMessageId: replacementMessageId,
          retryCost: 0,
          failureClass: 'workspace_unavailable',
          kind: 'work',
          taskId: seedClaim.taskId!,
          attempt: seedClaim.attempt!,
        };
      }
      throw new Error(`unexpected operation ${operation}`);
    });

    await runner.step();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const failureCall = calls.find((c) => c.operation === 'assignment_failure');
    expect(failureCall?.body).toMatchObject({
      assignmentId: seedClaim.assignmentId,
      kind: 'work',
      taskId: seedClaim.taskId!,
      attempt: seedClaim.attempt!,
      failureClass: 'workspace_unavailable',
      localCessationConfirmed: true,
    });
    expect(internal.workspaceBackoffByMessage.get(replacementMessageId)).toBe(nowMs + 10_000);

    // At +5s (inside the 10s local backoff), this runner skips claiming the replacement invitation.
    nowMs += 5_000;
    await runner.step();
    expect(claimedReplacement).toBe(false);

    // At +10s (backoff elapsed), this runner is allowed to attempt claiming the replacement again.
    nowMs += 5_000;
    await expect(runner.step()).rejects.toThrow('replacement claim reached after backoff');
    expect(claimedReplacement).toBe(true);
  });
});

describe('quarantine dashboard reporting, listAppIssues filtering, and reconciler per-run isolation', () => {
  it('renders quarantined assignments under Operator triage instead of a misleading Delivery PR notice', async () => {
    const h = await coordinationHarness('memory', false, { inProcess: true });
    cleanups.push(() => h.close());

    const [workInvitation] = await h.inbox('b', 'worker');
    const claim = await h.claim('b', workInvitation!);
    expect(claim.status).toBe(200);
    const assigned = claim.body as unknown as Assignment;

    const meta = h.store.getSharedRun(tenant, h.runId)!;
    const coordAssignment = meta.coordination!.assignments.find(
      (entry) => entry.assignmentId === assigned.assignmentId,
    )!;
    coordAssignment.state = 'fenced';
    meta.coordination!.quarantines.push({
      assignmentId: assigned.assignmentId,
      scopeId: 'scope',
      poolId: 'pool-b',
      hostId: 'mbp',
      workspaceId: assigned.workspaceId,
      reason: 'lease expired before assignment completed',
    });
    meta.waitReason = 'waiting_on_operator_triage';
    meta.projection = { parentIssueNumber: 5807, tasks: {}, intents: [] };
    h.store.putSharedRun(meta);

    const scope = h.store.getSharedScope(tenant, 'scope')!;
    const dashboardComment = (
      h.services.shared as unknown as {
        dashboard(metadata: SharedRunRecord, scope: SharedScopeRecord): string;
      }
    ).dashboard(meta, scope);
    expect(dashboardComment).toContain('Operator triage');
    expect(dashboardComment).toContain('Quarantined work');
    expect(dashboardComment).toContain('lease expired before assignment completed');
    expect(dashboardComment).not.toContain(
      'Delivery is waiting on GitHub integration verification or PR support.',
    );
  });

  it('queries creator=<appSlug>[bot] in GitHubClient.listAppIssues and invokes authorize around paging', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const urls: string[] = [];
    let authCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/app')) {
        return new Response(JSON.stringify({ id: 99, slug: 'postbox-factory' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/app/installations/10')) {
        return new Response(
          JSON.stringify({
            id: 10,
            app_id: 99,
            suspended_at: null,
            permissions: { issues: 'write', metadata: 'read' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/app/installations/10/access_tokens')) {
        return new Response(
          JSON.stringify({
            token: 'ghs_test_token',
            expires_at: '2099-01-01T00:00:00.000Z',
            permissions: { issues: 'write', metadata: 'read' },
            repositories: [{ id: 20 }],
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/repos/egv/fleetos/issues?')) {
        return new Response(
          JSON.stringify([
            {
              id: 5001,
              number: 5807,
              title: '[Postbox] Task 1',
              body: '<!-- postbox:task:1 -->',
              state: 'open',
              labels: [],
              repository_url: 'https://api.github.example/repos/egv/fleetos',
              user: { id: 777, login: 'postbox-factory[bot]', type: 'Bot' },
              performed_via_github_app: { id: 99, slug: 'postbox-factory' },
            },
            {
              id: 5002,
              number: 5808,
              title: 'Human issue',
              body: 'body',
              state: 'open',
              labels: [],
              repository_url: 'https://api.github.example/repos/egv/fleetos',
              user: { id: 888, login: 'egv', type: 'User' },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch URL: ${url}`);
    }) as typeof fetch);

    const client = new GitHubClient(
      {
        baseUrl: 'https://api.github.example',
        appId: '99',
        appSlug: 'postbox-factory',
        privateKey: pem,
      },
      new FakeClock(),
    );

    const issues = await client.listAppIssues(
      {
        installationId: '10',
        repositoryId: '20',
        owner: 'egv',
        repository: 'fleetos',
      },
      () => {
        authCalls++;
      },
    );
    expect(urls.some((u) => u.includes('creator=postbox-factory%5Bbot%5D'))).toBe(true);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.number).toBe(5807);
    expect(issues[0]?.appCreator).toBe(true);
    expect(authCalls).toBeGreaterThanOrEqual(4);
  });

  it('projects active runs before terminal runs and isolates per-run UNCERTAIN projection errors in SharedReconciler', async () => {
    const root = await makeTempDir('postbox-reconcile-isolation-');
    const token = 'reconcile-automation-token';
    const credentialFile = join(root, 'automation.token');
    await writeFile(credentialFile, token, { mode: 0o600 });

    const tenantId = 'shared:reconcile-isolation';
    const store = new MemoryStore();
    const clock = new FakeClock();
    const now = clock.now().toISOString();
    store.insertTenant({ id: tenantId, name: tenantId, createdAt: now });

    const scope: SharedScopeRecord = {
      tenantId,
      scopeId: 'egv/fleetos',
      revision: 1,
      integrationId: 'integration',
      installationId: '10',
      repositoryId: '20',
      owner: 'egv',
      repository: 'fleetos',
      eligibleLabel: 'postbox',
      allowedPoolIds: ['pool'],
      plannerPoolIds: ['pool'],
      requiredChecks: ['test'],
      maxConcurrent: 2,
      enabled: true,
      acceptedDesignReceiptId: 'design',
      createdAt: now,
      updatedAt: now,
    };
    store.putSharedScope(scope);

    const seedRun = (runId: string, state: 'done' | 'executing') => {
      store.insertCrewRun({
        id: runId,
        tenantId,
        brief: 'brief',
        workingContext: { repoPath: '/tmp/repo', isolation: 'shared' },
        config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
        state,
        summary: null,
        createdAt: now,
        updatedAt: now,
      });
      const sharedRun: SharedRunRecord = {
        tenantId,
        scopeId: scope.scopeId,
        runId,
        parentIssueId: runId === '01OLD_TERMINAL_RUN' ? '1001' : '5807',
        planningAttempt: 1,
        planningState: 'planned',
        projectionState: 'uncertain',
        taskLabels: {},
        memberIdentities: [],
        projection: {
          parentIssueNumber: runId === '01OLD_TERMINAL_RUN' ? 1001 : 5807,
          tasks: {},
          intents: [
            {
              key: `dashboard:${runId}`,
              kind: 'dashboard',
              marker: `<!-- postbox:dashboard:${runId} -->`,
              payloadHash: 'a'.repeat(64),
              state: 'uncertain',
              generation: 1,
              retries: 1,
              desiredRevision: 1,
            },
          ],
        },
      };
      store.putSharedRun(sharedRun);
    };
    seedRun('01OLD_TERMINAL_RUN', 'done');
    seedRun('01NEW_ACTIVE_RUN', 'executing');

    const credential: SharedCredential = {
      id: 'automation',
      audience: 'shared-v1',
      tokenHash: createHash('sha256').update(token).digest('hex'),
      userId: 'automation',
      poolId: null,
      scopeIds: [scope.scopeId],
      permissions: ['watch', 'reconcile'],
      repositories: [{ installationId: '10', repositoryId: '20' }],
      roles: [],
      capabilities: [],
      workspaces: [],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    };
    const github = {
      verifyRepository: vi.fn(async () => scope),
      scanEligibleIssues: vi.fn(async (): Promise<{ issues: GitHubIssue[] }> => ({ issues: [] })),
      scanIssues: vi.fn(async (): Promise<{ issues: GitHubIssue[] }> => ({ issues: [] })),
      getIssue: vi.fn(),
      findIssue: vi.fn(),
      relation: vi.fn(async () => []),
    };
    const config: SharedConfiguration = {
      collaborationId: 'reconcile-isolation',
      keyId: 'key',
      replayKey: Buffer.alloc(32, 9),
      credentials: [credential],
      automationCredentialFile: credentialFile,
      webhookSecret: Buffer.alloc(32, 7),
      discoveryScanIntervalMs: 30_000,
      github: github as unknown as NonNullable<SharedConfiguration['github']>,
      verifyRepository: () => github.verifyRepository(),
    };
    const projectedOrder: string[] = [];
    const reconciler = new SharedReconciler(store, clock, config, {
      observe() {},
      authorize() {
        return { credential, scope };
      },
      admit: async (_bearer: string, _input: SharedAdmitInput) => ({}),
      project: async (_bearer: string, runId: string) => {
        projectedOrder.push(runId);
        if (runId === '01OLD_TERMINAL_RUN') {
          throw new GitHubFailure('UNCERTAIN', false);
        }
      },
    });

    cleanups.push(() => reconciler.stop());
    reconciler.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(projectedOrder).toEqual(['01NEW_ACTIVE_RUN', '01OLD_TERMINAL_RUN']);
  });
});
