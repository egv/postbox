import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PipelineGitHubClient, type GitHubClient } from '../../src/adapters/github';
import { CodexDriver } from '../../src/adapters/providers/codex';
import type { ProviderDriver } from '../../src/adapters/providers/types';
import { SharedRunner, type RunnerConfiguration } from '../../src/adapters/shared-runner';
import type { WorktreeSlot, WorktreeSlotPool } from '../../src/adapters/worktree-slots';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import type {
  SharedCoordinationState,
  SharedCredential,
  SharedGitHubExtendedApi,
  SharedRepositoryIdentity,
  SharedRunRecord,
  SharedScopeRecord,
} from '../../src/domain/shared';
import type { CrewRun } from '../../src/domain/types';
import type { SharedReconcileContext } from '../../src/services/shared/shared-context';
import { SharedDelivery } from '../../src/services/shared/shared-delivery';
import { renderDeliveryPrBody } from '../../src/services/shared-qa-pr';
import { MemoryStore } from '../../src/store/memory';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const defaultScope: SharedRepositoryIdentity = {
  installationId: '10',
  repositoryId: '20',
  owner: 'owner',
  repository: 'repo',
};

const roots: string[] = [];
const runners: SharedRunner[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(runners.splice(0).map((runner) => runner.stop().catch(() => undefined)));
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
});

describe('3A.1 projected child subtask issue auto-closing on delivery PR', () => {
  it('appends sorted deduplicated Closes #<child> lines in renderDeliveryPrBody without duplicating parent', () => {
    const withoutChildren = renderDeliveryPrBody({
      summary: 'Ship swarm hardening',
      parentIssueNumber: 125,
      decisions: [],
      followUpIssues: [],
    });
    expect(withoutChildren.match(/^Closes #\d+$/gm)).toEqual(['Closes #125']);

    const withChildren = renderDeliveryPrBody({
      summary: 'Ship swarm hardening',
      parentIssueNumber: 125,
      childIssueNumbers: [145, 142, 125, 145, 0, -3, 143],
      decisions: [],
      followUpIssues: [],
    });
    expect(withChildren.match(/^Closes #\d+$/gm)).toEqual([
      'Closes #125',
      'Closes #142',
      'Closes #143',
      'Closes #145',
    ]);
  });

  it('closes confirmed projected child issues on delivery PR merge and tolerates non-fatal PostboxError on child closure', async () => {
    const store = new MemoryStore();
    const clock = new FakeClock(new Date('2026-12-24T06:00:00.000Z'));
    const tenantId = 'shared:test';
    const runId = '01MAJYXV5W8RP7ZHY9HF74SWQH';
    const headSha = 'a'.repeat(40);
    const mergeSha = 'c'.repeat(40);

    const run = {
      id: runId,
      tenantId,
      brief: 'Split shared service',
      state: 'done',
      summary: null,
      createdAt: clock.now().toISOString(),
      updatedAt: clock.now().toISOString(),
    } as unknown as CrewRun;

    const scopeRecord: SharedScopeRecord = {
      tenantId,
      scopeId: 'owner/repo',
      installationId: '10',
      repositoryId: '20',
      owner: 'owner',
      repository: 'repo',
      integrationId: 'github-app:1',
      eligibleLabel: 'postbox',
      allowedPoolIds: ['pool-1'],
      plannerPoolIds: ['pool-1'],
      requiredChecks: ['test'],
      maxConcurrent: 4,
      enabled: true,
      acceptedDesignReceiptId: 'design-1',
      revision: 1,
      createdAt: clock.now().toISOString(),
      updatedAt: clock.now().toISOString(),
    };

    const coordination: SharedCoordinationState = {
      coordinatorActorId: 'coord-1',
      invitations: [],
      assignments: [],
      outcomes: [],
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
      invitationGeneration: 0,
    };

    const metadata: SharedRunRecord = {
      tenantId,
      runId,
      scopeId: scopeRecord.scopeId,
      parentIssueId: '100',
      planningAttempt: 0,
      planningState: 'complete',
      projectionState: 'confirmed',
      projection: {
        parentIssueNumber: 125,
        tasks: {
          t1: { substantial: true, marker: 'm1', issueId: '201', issueNumber: 144 },
          t2: { substantial: true, marker: 'm2', issueId: '202', issueNumber: 142 },
          t3: { substantial: false, marker: 'm3' },
          tDup: { substantial: true, marker: 'm4', issueId: '202', issueNumber: 142 },
        },
        intents: [],
      },
      taskLabels: {},
      stage: 'delivered',
      deliveryPr: {
        runId,
        prNumber: 155,
        prUrl: 'https://github.com/owner/repo/pull/155',
        headBranch: `postbox/run-${runId}`,
        headSha,
        baseBranch: 'main',
        updatedAt: clock.now().toISOString(),
      },
      coordination,
      memberIdentities: [],
    };
    store.putSharedRun(metadata);

    const updateIssue = vi.fn<GitHubClient['updateIssue']>(async (_s, num) => {
      if (num === 142) throw new PostboxError('NOT_FOUND', 'already deleted');
      return {
        id: String(num),
        number: num,
        title: `Child ${num}`,
        body: '',
        labels: [],
        state: 'closed',
        pullRequest: false,
        appCreator: true,
      };
    });
    const mergePullRequestIfReady = vi.fn(async () => ({ merged: true as const, sha: mergeSha }));
    const satisfySpy = vi.fn(() => false);
    const notifySpy = vi.fn();

    const githubStub = {
      updateIssue,
      mergePullRequestIfReady,
    } as unknown as GitHubClient & SharedGitHubExtendedApi;

    const delivery = new SharedDelivery(
      store,
      clock,
      { github: githubStub, autoMergePullRequests: true },
      tenantId,
      {
        github: () => githubStub,
        accepted: () => true,
        held: () => false,
        fenceAssignment: vi.fn(),
        outcomeFor: () => undefined,
        decisionsDigest: () => [],
        effectiveQaStage: () => 'off',
        supersedePriorQaVerificationJobsInTx: () => false,
        resolveAuthoritativeStageSnapshot: async () => {
          throw new Error('unused');
        },
        publishInvitation: () => {},
        satisfyDownstreamCrossCrewDependenciesInTx: satisfySpy,
        notifyTelemetryInvalidated: () => {},
        notify: notifySpy,
      },
    );

    const credential = { id: 'cred-1' } as unknown as SharedCredential;
    const authorize = (): SharedReconcileContext => ({
      scope: scopeRecord,
      run,
      metadata: store.getSharedRun(tenantId, runId)!,
      coordination: store.getSharedRun(tenantId, runId)!.coordination!,
      credential,
    });

    await delivery.reconcileDeliveryPullRequest(authorize, 'corr-merge');

    const updated = store.getSharedRun(tenantId, runId)!;
    expect(updated.deliveryPr?.mergedAt).toBe('2026-12-24T06:00:00.000Z');
    expect(updated.deliveryPr?.mergeCommitSha).toBe(mergeSha);
    expect(satisfySpy).toHaveBeenCalledOnce();
    expect(updateIssue).toHaveBeenCalledTimes(2);
    expect(updateIssue.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      [142, { state: 'closed' }],
      [144, { state: 'closed' }],
    ]);
  });
});

describe('3A.2 SharedRunner reconcilePublications() under idle planning lease', () => {
  type TestJob = Parameters<SharedRunner['startExecution']>[0];
  interface RunnerInternals {
    initialized: boolean;
    heartbeatAt: number;
    session: { sessionId: string; generation: number; roles: string[] };
    jobs: Map<string, TestJob>;
    pool: WorktreeSlotPool;
    turnkeyDrivers: Map<string, ProviderDriver>;
    call(operation: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
    reconcilePublications(): Promise<boolean>;
    turnkeyPrompt: SharedRunner['turnkeyPrompt'];
  }

  async function makeRunnerFixture() {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'postbox-3a-runner-'));
    roots.push(root);
    const now = Date.parse('2026-12-24T06:00:00.000Z');
    const config: RunnerConfiguration = {
      coordinatorUrl: 'https://coordinator.invalid',
      credentialFile: join(root, 'credential'),
      scopeId: 'scope-1',
      hostId: 'host-1',
      agentId: 'agent-1',
      maxConcurrent: 4,
      capabilities: [],
      artifactOrigins: [],
      workspaces: [{ id: 'workspace-1', root, repositoryId: '20', isolation: 'isolated' }],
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
    };
    const driver: ProviderDriver = {
      id: 'codex',
      detect: async () => process.execPath,
      executeTurn: async () => {
        throw new Error('unused');
      },
      classifyQuotaError: () => null,
    };
    const runner = new SharedRunner(config, {
      now: () => now,
      turnkey: {
        driver,
        postboxHome: join(root, 'pool'),
        repoScope: 'owner/repo',
        remoteUrl: join(root, 'remote.git'),
        loadCharter: async () => null,
        publishArtifacts: async () => {
          throw new Error('unused');
        },
        workerChecks: { prepare: async () => {}, verify: async () => {} },
      },
    });
    runners.push(runner);
    const internal = runner as unknown as RunnerInternals;
    internal.turnkeyDrivers.set(driver.id, driver);
    internal.initialized = true;
    internal.heartbeatAt = now;
    internal.session = {
      sessionId: 'session-1',
      generation: 1,
      roles: ['pm', 'worker', 'reviewer'],
    };
    vi.spyOn(internal, 'call').mockImplementation(async (operation) => {
      if (operation === 'inbox') return { deliveries: [] };
      if (operation === 'heartbeat') return {};
      if (operation === 'lease_renew') return { leaseRevision: 1 };
      throw new Error(`unexpected coordinator operation: ${operation}`);
    });
    const reconcileSpy = vi.spyOn(internal, 'reconcilePublications').mockResolvedValue(true);

    const makeJob = (
      patch: Partial<TestJob> & { kind: 'planning' | 'work' | 'review' },
    ): TestJob => ({
      assignment: {
        assignmentId: `assign-${patch.kind}`,
        kind: patch.kind,
        runId: 'run-1',
        ...(patch.kind === 'planning' ? {} : { taskId: 'task-1', attempt: 0 }),
        planningAttempt: 0,
        memberId: 'member-1',
        sessionId: 'session-1',
        generation: 1,
        workspaceId: 'workspace-1',
        processInstanceId: 'proc-1',
        leaseExpiresAt: '2026-12-24T07:00:00.000Z',
        renewBy: '2026-12-24T06:30:00.000Z',
        noProgressDeadlineAt: '2026-12-24T07:00:00.000Z',
        continuousDeadlineAt: '2026-12-24T07:00:00.000Z',
        leaseRevision: 0,
        token: 'tok',
        progressSequence: 0,
        context: 'ctx',
        requiredChecks: ['test'],
        artifacts: [],
      },
      invitation: {
        messageId: `msg-${patch.kind}`,
        correlationId: 'corr-1',
        scopeId: 'scope-1',
        runId: 'run-1',
        kind: 'work_available',
      },
      profile: config.profiles[0]!,
      workspace: config.workspaces[0]!,
      starting: false,
      live: false,
      waiting: patch.kind === 'planning',
      fenced: false,
      done: false,
      acknowledged: true,
      renewSequence: 0,
      controller: new AbortController(),
      ...patch,
    });

    return { runner, internal, reconcileSpy, makeJob, root };
  }

  it('sweeps pending publications when only idle waiting planning leases are held, but skips during live planning or non-planning jobs', async () => {
    const f = await makeRunnerFixture();
    const idlePlanning = f.makeJob({
      kind: 'planning',
      waiting: true,
      live: false,
      starting: false,
    });
    f.internal.jobs.set('msg-planning', idlePlanning);

    await f.runner.step();
    expect(f.reconcileSpy).toHaveBeenCalledTimes(1);

    // Live planning turn blocks reconcilePublications()
    idlePlanning.waiting = false;
    idlePlanning.live = true;
    await f.runner.step();
    expect(f.reconcileSpy).toHaveBeenCalledTimes(1);

    // Back to idle planning, plus an active work job -> still blocked
    idlePlanning.live = false;
    idlePlanning.waiting = true;
    const workJob = f.makeJob({ kind: 'work', waiting: true, live: false });
    f.internal.jobs.set('msg-work', workJob);
    await f.runner.step();
    expect(f.reconcileSpy).toHaveBeenCalledTimes(1);

    // Work job completes -> idle planning alone allows reconcilePublications() again
    workJob.done = true;
    await f.runner.step();
    expect(f.reconcileSpy).toHaveBeenCalledTimes(2);
  });

  it('instructs QA turns to exclude exploratory rg/grep/diff exit-1 probes from commandEvidence', async () => {
    const f = await makeRunnerFixture();
    const qaJob = f.makeJob({ kind: 'work' });
    qaJob.assignment.kind = 'qa';
    const slot: WorktreeSlot = {
      tenantId: 'scope-1',
      runId: 'run-1',
      taskId: 'qa',
      attempt: 0,
      leaseId: 'slot-1',
      path: f.root,
      repositoryPath: f.root,
      role: 'reviewer',
      branch: 'fixture',
      baseSha: 'a'.repeat(40),
      reviewedSha: 'b'.repeat(40),
    };
    const runnerPrompt = f.internal.turnkeyPrompt(qaJob, slot);
    expect(runnerPrompt).toContain(
      'Record only authoritative verification commands (runner-supplied checks and read-only criteria/Git verification checks) in commandEvidence',
    );
    expect(runnerPrompt).toContain('rg/grep/diff');

    const codex = new CodexDriver();
    const options = (
      codex as unknown as {
        protocol: { prompt: (t: { role: string; prompt: string }) => string };
      }
    ).protocol;
    const wrapped = options.prompt({ role: 'qa', prompt: runnerPrompt });
    expect(wrapped).toContain(
      'Record only authoritative verification commands in commandEvidence (exclude ad hoc exploratory rg/grep/diff probes',
    );
  });
});

describe('3A.3 PipelineGitHubClient ETag 304 caching on getIntegrationRevision and listPullRequests', () => {
  it('reuses cached integration revisions and PR lists on HTTP 304 and invalidates on PR upsert or merge', async () => {
    const clock = new FakeClock(new Date('2026-12-24T06:00:00.000Z'));
    const calls: Array<{ method: string; path: string; search: string; ifNoneMatch?: string }> = [];
    let commitEtag = '"commit-etag-1"';
    let pullsEtag = '"pulls-etag-1"';
    let headSha = 'a'.repeat(40);
    const treeSha = 'b'.repeat(40);

    const prPayload = () => ({
      number: 55,
      state: 'open',
      merged: false,
      mergeable: true,
      mergeable_state: 'clean',
      html_url: 'https://github.com/owner/repo/pull/55',
      head: { ref: 'postbox/run-1', sha: headSha, repo: { id: 20 } },
      base: { ref: 'main', repo: { id: 20 } },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const ifNoneMatch = req.headers.get('if-none-match') ?? undefined;
      calls.push({ method: req.method, path: url.pathname, search: url.search, ifNoneMatch });

      if (url.pathname === '/app') {
        return new Response(JSON.stringify({ id: 1, slug: 'fixture-app' }), { status: 200 });
      }
      if (url.pathname === '/app/installations/10') {
        return new Response(
          JSON.stringify({
            id: 10,
            app_id: 1,
            suspended_at: null,
            permissions: {
              issues: 'write',
              metadata: 'read',
              contents: 'write',
              pull_requests: 'write',
              statuses: 'read',
            },
          }),
          { status: 200 },
        );
      }
      if (url.pathname === '/app/installations/10/access_tokens') {
        return new Response(
          JSON.stringify({
            token: 'ghs_pipeline_tok',
            expires_at: new Date(clock.now().getTime() + 3600_000).toISOString(),
            permissions: {
              issues: 'write',
              metadata: 'read',
              contents: 'write',
              pull_requests: 'write',
              statuses: 'read',
            },
          }),
          { status: 201 },
        );
      }
      if (url.pathname === '/repos/owner/repo/commits/heads/postbox/run-1') {
        if (ifNoneMatch && ifNoneMatch === commitEtag) {
          return new Response(null, { status: 304, headers: { etag: commitEtag } });
        }
        return new Response(JSON.stringify({ sha: headSha, commit: { tree: { sha: treeSha } } }), {
          status: 200,
          headers: { etag: commitEtag },
        });
      }
      if (url.pathname === '/repos/owner/repo/pulls' && req.method === 'GET') {
        if (ifNoneMatch && ifNoneMatch === pullsEtag) {
          return new Response(null, { status: 304, headers: { etag: pullsEtag } });
        }
        return new Response(JSON.stringify([prPayload()]), {
          status: 200,
          headers: { etag: pullsEtag },
        });
      }
      if (url.pathname === '/repos/owner/repo/pulls/55' && req.method === 'PATCH') {
        pullsEtag = '"pulls-etag-2"';
        return new Response(JSON.stringify(prPayload()), { status: 200 });
      }
      if (url.pathname === '/repos/owner/repo/pulls/55' && req.method === 'GET') {
        return new Response(JSON.stringify(prPayload()), { status: 200 });
      }
      if (url.pathname.endsWith('/status')) {
        return new Response(JSON.stringify({ state: 'success', total_count: 1 }), { status: 200 });
      }
      if (url.pathname.endsWith('/check-runs')) {
        return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
      }
      if (url.pathname === '/repos/owner/repo/pulls/55/merge' && req.method === 'PUT') {
        headSha = 'd'.repeat(40);
        commitEtag = '"commit-etag-2"';
        pullsEtag = '"pulls-etag-3"';
        return new Response(JSON.stringify({ merged: true, sha: 'e'.repeat(40) }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    });

    const client = new PipelineGitHubClient(
      {
        baseUrl: 'https://github.example.test',
        appId: '1',
        appSlug: 'fixture-app',
        privateKey: pem,
      },
      clock,
    );

    // 1. getIntegrationRevision: 200 -> 304
    const rev1 = await client.getIntegrationRevision(defaultScope, 'postbox/run-1');
    expect(rev1).toEqual({ headSha: 'a'.repeat(40), treeSha });
    const rev2 = await client.getIntegrationRevision(defaultScope, 'postbox/run-1');
    expect(rev2).toEqual(rev1);

    const commitCalls = () =>
      calls.filter((c) => c.path === '/repos/owner/repo/commits/heads/postbox/run-1');
    expect(commitCalls()).toHaveLength(2);
    expect(commitCalls()[0]!.ifNoneMatch).toBeUndefined();
    expect(commitCalls()[1]!.ifNoneMatch).toBe('"commit-etag-1"');

    // 2. listPullRequests: 200 -> 304
    const prs1 = await client.listPullRequests(defaultScope, 'postbox/run-1', 'main');
    expect(prs1).toHaveLength(1);
    const prs2 = await client.listPullRequests(defaultScope, 'postbox/run-1', 'main');
    expect(prs2).toEqual(prs1);

    const pullGetCalls = () =>
      calls.filter((c) => c.path === '/repos/owner/repo/pulls' && c.method === 'GET');
    expect(pullGetCalls()).toHaveLength(2);
    expect(pullGetCalls()[0]!.ifNoneMatch).toBeUndefined();
    expect(pullGetCalls()[1]!.ifNoneMatch).toBe('"pulls-etag-1"');

    // 3. upsertPullRequest invalidates listPullRequests ETag cache
    await client.upsertPullRequest(defaultScope, {
      number: 55,
      title: 'Updated title',
      body: 'Body',
      headBranch: 'postbox/run-1',
      headSha: 'a'.repeat(40),
      baseBranch: 'main',
    });
    await client.listPullRequests(defaultScope, 'postbox/run-1', 'main');
    expect(pullGetCalls()[2]!.ifNoneMatch).toBeUndefined();

    // 4. mergePullRequestIfReady invalidates both listPullRequests and getIntegrationRevision ETag caches
    await client.mergePullRequestIfReady(defaultScope, {
      prNumber: 55,
      expectedHeadSha: 'a'.repeat(40),
    });
    const rev3 = await client.getIntegrationRevision(defaultScope, 'postbox/run-1');
    expect(commitCalls()[2]!.ifNoneMatch).toBeUndefined();
    expect(rev3.headSha).toBe('d'.repeat(40));
  });
});
