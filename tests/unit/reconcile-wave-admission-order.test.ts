import { createHash, createHmac } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GitHubClient,
  GitHubFailure,
  GitHubIssueUnavailable,
  type GitHubIssue,
} from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import type {
  SharedAdmitInput,
  SharedConfiguration,
  SharedCredential,
  SharedReconcileLease,
  SharedRunRecord,
  SharedScopeRecord,
} from '../../src/domain/shared';
import type { CrewRunState } from '../../src/domain/types';
import { SharedReconciler } from '../../src/services/shared-reconcile';
import { MemoryStore } from '../../src/store/memory';

const tenantId = 'shared:wave-admission';
const scanIntervalMs = 30_000;
const secret = Buffer.alloc(32, 7);
type Progress = NonNullable<SharedReconcileLease['watch']>[string];
type Discover = (
  bearer: string,
  scope: SharedScopeRecord,
  credential: SharedCredential,
  fence: () => void,
  budget: number,
) => Promise<{ attempted: number; complete: boolean }>;
function issue(number: number, body = '', state = 'open'): GitHubIssue {
  return {
    id: String(90_000 + number),
    number,
    title: `Issue ${number}`,
    body,
    state,
    labels: ['crew'],
    pullRequest: false,
    appCreator: false,
  };
}
function input(number: number, scopeId = 'scope'): SharedAdmitInput {
  return {
    contractVersion: '1.0',
    scopeId,
    parentIssueId: issue(number).id,
    parentIssueNumber: number,
    requestId: `request-${scopeId}-${number}`,
    correlationId: `correlation-${number}`,
  };
}
const cleanups: Array<() => Promise<void>> = [];
async function harness(discovered: GitHubIssue[], options: { reconcile?: boolean } = {}) {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'reconcile-wave-'));
  const token = 'wave-automation-token';
  const credentialFile = join(root, 'automation.token');
  await writeFile(credentialFile, token, { mode: 0o600 });
  const store = new MemoryStore();
  const clock = new FakeClock();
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
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    createdAt: now,
    updatedAt: now,
  };
  store.putSharedScope(scope);
  const credential: SharedCredential = {
    id: 'automation',
    audience: 'shared-v1',
    tokenHash: createHash('sha256').update(token).digest('hex'),
    userId: 'automation',
    poolId: null,
    scopeIds: [scope.scopeId],
    permissions: ['watch'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 2,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const issues = new Map(discovered.map((candidate) => [candidate.number, candidate]));
  const nativeDependencies = new Map<number, string[]>();
  const deniedScopeIds = new Set<string>();
  const github = {
    verifyRepository: vi.fn(async () => scope),
    scanEligibleIssues: vi.fn(
      async (
        _scope: SharedScopeRecord,
        _label: string,
        _firstPage = 1,
        _authorize?: () => void,
      ): Promise<{ issues: GitHubIssue[]; nextPage?: number }> => ({ issues: discovered }),
    ),
    scanIssues: vi.fn(
      async (
        _scope: SharedScopeRecord,
        _firstPage = 1,
        _authorize?: () => void,
      ): Promise<{ issues: GitHubIssue[]; nextPage?: number }> => ({
        issues: [...issues.values()],
      }),
    ),
    getIssue: vi.fn(async (_scope: SharedScopeRecord, number: number) => {
      const found = issues.get(number);
      if (!found) throw new GitHubIssueUnavailable();
      return found;
    }),
    findIssue: vi.fn(async (_scope: SharedScopeRecord, id: string) => {
      const found = [...issues.values()].find((candidate) => candidate.id === id);
      if (!found) throw new GitHubFailure('FORBIDDEN', true);
      return found;
    }),
    relation: vi.fn(async (_scope: SharedScopeRecord, number: number, kind: string) => {
      expect(kind).toBe('dependency');
      return nativeDependencies.get(number) ?? [];
    }),
  };
  const config: SharedConfiguration = {
    collaborationId: 'wave-admission',
    keyId: 'key',
    replayKey: Buffer.alloc(32, 9),
    credentials: [credential],
    automationCredentialFile: credentialFile,
    webhookSecret: secret,
    discoveryScanIntervalMs: scanIntervalMs,
    github: github as unknown as NonNullable<SharedConfiguration['github']>,
    verifyRepository: () => github.verifyRepository(),
  };
  const admit = vi.fn(async (_bearer: string, _input: SharedAdmitInput) => ({}));
  const project = vi.fn(async (_bearer: string, _runId: string) => {});
  const createReconciler = () =>
    new SharedReconciler(store, clock, config, {
      observe() {},
      authorize(_bearer, scopeId, permission) {
        if (deniedScopeIds.has(scopeId)) throw new PostboxError('FORBIDDEN', 'scope not delegated');
        if (permission !== 'watch' && !options.reconcile)
          throw new PostboxError('FORBIDDEN', 'watch only');
        return { credential, scope: store.getSharedScope(tenantId, scopeId)! };
      },
      admit,
      project,
    });
  const reconciler = createReconciler();
  store.putSharedReconcileLease({
    tenantId,
    integrationId: scope.integrationId,
    holder: 'test-holder',
    generation: 1,
    expiresAt: now,
    retries: 0,
  });
  cleanups.push(async () => {
    await reconciler.stop();
    await rm(root, { recursive: true, force: true });
  });
  const progress = (scopeId = scope.scopeId) =>
    store.getSharedReconcileLease(tenantId, scope.integrationId)!.watch![scopeId]!;
  const setProgress = (pending: Progress['pending'], policy = scope) => {
    const lease = store.getSharedReconcileLease(tenantId, scope.integrationId)!;
    (lease.watch ??= {})[policy.scopeId] = {
      scopeRevision: policy.revision,
      credentialId: credential.id,
      installationId: policy.installationId,
      repositoryId: policy.repositoryId,
      scanComplete: true,
      nextScanAt: new Date(clock.now().getTime() + scanIntervalMs).toISOString(),
      pending,
    };
    store.putSharedReconcileLease(lease);
  };
  const discover = (budget = 2) =>
    (Reflect.get(reconciler, 'discover') as Discover).call(
      reconciler,
      token,
      scope,
      credential,
      () => {},
      budget,
    );
  const putRun = (
    blocker: GitHubIssue,
    state: CrewRunState = 'executing',
    overrides: Partial<SharedRunRecord> = {},
  ) => {
    const run: SharedRunRecord = {
      tenantId,
      runId: `run-${blocker.number}`,
      scopeId: scope.scopeId,
      parentIssueId: blocker.id,
      planningAttempt: 0,
      planningState: 'planned',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
      projection: { parentIssueNumber: blocker.number, tasks: {}, intents: [] },
      ...overrides,
    };
    store.insertCrewRun({
      id: run.runId,
      tenantId,
      brief: blocker.title,
      workingContext: { repoPath: root, isolation: 'worktree' },
      config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
      state,
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    store.putSharedRun(run);
    return run;
  };
  const ingest = (
    event: string,
    action: string,
    policy = scope,
    number = 119,
    deliveryId = `delivery-${event}-${action}-${policy.scopeId}`,
  ) => {
    const raw = Buffer.from(
      JSON.stringify({
        action,
        installation: { id: Number(policy.installationId) },
        repository: {
          id: Number(policy.repositoryId),
          full_name: `${policy.owner}/${policy.repository}`,
        },
        issue: { id: Number(issue(number).id), number },
      }),
    );
    return reconciler.ingest(
      scope.integrationId,
      deliveryId,
      event,
      'sha256=' + createHmac('sha256', secret).update(raw).digest('hex'),
      raw,
    );
  };
  return {
    store,
    clock,
    scope,
    issues,
    github,
    nativeDependencies,
    deniedScopeIds,
    reconciler,
    createReconciler() {
      const restarted = createReconciler();
      cleanups.push(() => restarted.stop());
      return restarted;
    },
    admit,
    project,
    progress,
    setProgress,
    discover,
    putRun,
    ingest,
    admissions: () => admit.mock.calls.map((call) => call[1].parentIssueNumber),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});

describe('dependency-aware wave admission', () => {
  it('admits #119 then #120 from newest-first discovery under a two-admission budget', async () => {
    const h = await harness([issue(125), issue(120), issue(119)]);
    expect(await h.discover(2)).toEqual({ attempted: 2, complete: false });
    expect(h.admissions()).toEqual([119, 120]);
    expect(h.progress().pending.map((candidate) => candidate.input.parentIssueNumber)).toEqual([
      125,
    ]);
  });

  it('sorts already pending candidates before evaluating admissions', async () => {
    const h = await harness([]);
    h.setProgress([125, 120, 119].map((number) => ({ input: input(number) })));
    for (const number of [119, 120, 125]) h.issues.set(number, issue(number));
    await h.discover(0);
    expect(h.progress().pending.map((candidate) => candidate.input.parentIssueNumber)).toEqual([
      119, 120, 125,
    ]);
    await h.discover(2);
    expect(h.admissions()).toEqual([119, 120]);
    expect(h.github.scanEligibleIssues).not.toHaveBeenCalled();
  });

  it.each([
    ['body', 'mergedAt'],
    ['native', 'mergedAt'],
    ['body', 'closedAt'],
    ['native', 'closedAt'],
  ] as const)(
    'automatically admits a %s-dependent #125 only after #119 closes, finishes, and records %s',
    async (source, terminalPrField) => {
      const h = await harness([issue(125, source === 'body' ? 'Blocked-by: #119' : '')]);
      const blocker = issue(119);
      h.issues.set(119, blocker);
      if (source === 'native') h.nativeDependencies.set(125, [blocker.id, blocker.id]);
      const run = h.putRun(blocker);
      run.deliveryPr = {
        runId: run.runId,
        prNumber: 700,
        prUrl: 'https://github.com/owner/repo/pull/700',
        headBranch: 'wave-119',
        headSha: 'a'.repeat(40),
        baseBranch: 'main',
        updatedAt: h.clock.now().toISOString(),
      };
      h.store.putSharedRun(run);
      h.reconciler.start();
      await h.reconciler.runOnce();
      const pending = h.progress().pending[0]!;
      expect(h.admissions()).toEqual([]);
      expect(pending.retryAt).toBe(
        new Date(h.clock.now().getTime() + scanIntervalMs).toISOString(),
      );
      expect(pending.admissionStarted).toBeUndefined();
      expect(pending.lastError).toBeUndefined();
      expect(h.progress().unavailable).toBeUndefined();
      blocker.state = 'closed';
      h.clock.advanceMs(scanIntervalMs);
      await h.reconciler.runOnce();
      expect(h.admissions()).toEqual([]);
      const crew = h.store.getCrewRun(tenantId, run.runId)!;
      h.store.updateCrewRun({ ...crew, state: 'done' });
      h.clock.advanceMs(scanIntervalMs);
      await h.reconciler.runOnce();
      expect(h.admissions()).toEqual([]);
      run.deliveryPr[terminalPrField] = h.clock.now().toISOString();
      h.store.putSharedRun(run);
      h.clock.advanceMs(scanIntervalMs);
      await h.reconciler.runOnce();
      expect(h.admissions()).toEqual([125]);
      expect(h.progress().pending).toEqual([]);
      expect(h.github.getIssue.mock.calls.every((call) => call[1] !== Number(blocker.id))).toBe(
        true,
      );
      expect(h.github.findIssue).not.toHaveBeenCalled();
    },
  );

  it('resolves native remote issue IDs without a local run and waits for their closed state', async () => {
    const h = await harness([issue(125)]);
    const blocker = issue(119);
    h.issues.set(119, blocker);
    h.nativeDependencies.set(125, [blocker.id, blocker.id]);
    expect((await h.discover()).attempted).toBe(0);
    expect(h.admissions()).toEqual([]);
    expect(h.github.scanIssues).toHaveBeenCalledTimes(1);
    expect(h.github.findIssue).not.toHaveBeenCalled();
    blocker.state = 'closed';
    h.clock.advanceMs(scanIntervalMs);
    expect((await h.discover()).attempted).toBe(1);
    expect(h.admissions()).toEqual([125]);
    expect(h.github.getIssue.mock.calls.some((call) => call[1] === Number(blocker.id))).toBe(false);
  });

  it.each(['open', 'closed'])(
    'resolves a native %s blocker from an adapter chunk even when repository history exceeds its page limit',
    async (state) => {
      const h = await harness([issue(130), issue(125)], { reconcile: true });
      const blocker = issue(119, '', state);
      h.nativeDependencies.set(125, [blocker.id, blocker.id]);
      const projected = h.putRun(issue(110));
      const page = [
        blocker,
        ...Array.from({ length: 99 }, (_, index) => issue(2_000 + index, '', 'closed')),
      ];
      // Exercise the real adapter pagination without creating a client credential or listener.
      const adapter = Object.create(GitHubClient.prototype) as GitHubClient;
      const request = vi.fn(async (_path: string) => ({ value: page, next: true }));
      Reflect.set(adapter, 'maxPages', 1);
      Reflect.set(adapter, 'request', request);
      Reflect.set(
        adapter,
        'withIssuesToken',
        async (_scope: SharedScopeRecord, read: (token: string) => Promise<unknown>) =>
          read('token'),
      );
      Reflect.set(adapter, 'issue', async (value: GitHubIssue) => value);
      await expect(adapter.findIssue(h.scope, blocker.id)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      request.mockClear();
      h.github.scanIssues.mockImplementation((...args) => adapter.scanIssues(...args));
      h.github.findIssue.mockImplementation((...args) => adapter.findIssue(...args));
      h.reconciler.start();
      await h.reconciler.runOnce();
      expect(h.admissions()).toEqual(state === 'open' ? [130] : [125, 130]);
      expect(h.project).toHaveBeenCalledWith(
        expect.any(String),
        projected.runId,
        expect.any(Function),
      );
      expect(h.github.findIssue).not.toHaveBeenCalled();
      expect(h.github.scanIssues).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0]?.[0]).toBe(
        '/repos/owner/repo/issues?state=all&per_page=100&page=1',
      );
      expect(h.progress().lastError).toBeUndefined();
      if (state === 'open') {
        expect(h.progress().pending[0]?.input.parentIssueNumber).toBe(125);
        expect(h.progress().pending[0]?.retryAt).toBeDefined();
      } else expect(h.progress().pending).toEqual([]);
    },
  );

  it('deduplicates mixed-case declarations and native dependencies outside matching code fences', async () => {
    const body = [
      '```text',
      'Blocked-by: #110',
      '~~~',
      'Depends on: #111',
      '```',
      '~~~~',
      'Blocked-by: #112',
      '~~~',
      'Depends on: #113',
      '~~~~',
      'bLoCkEd-By: #119, #119',
      'dEpEnDs On: #118, #119',
    ].join('\n');
    const h = await harness([issue(125, body)]);
    const blocker = issue(119, '', 'closed');
    h.issues.set(119, blocker);
    h.issues.set(118, issue(118, '', 'closed'));
    h.nativeDependencies.set(125, [blocker.id, blocker.id]);
    expect((await h.discover()).attempted).toBe(1);
    expect(h.admissions()).toEqual([125]);
    expect(h.github.getIssue.mock.calls.map((call) => call[1])).toEqual([125, 119, 118]);
    expect(h.github.findIssue).not.toHaveBeenCalled();
    expect(h.github.scanIssues).not.toHaveBeenCalled();
  });

  it.each(['late', 'missing'] as const)(
    'bounds native dependency scans and resumes a %s blocker lookup across passes',
    async (location) => {
      const h = await harness([issue(130), issue(126), issue(125)], { reconcile: true });
      const blocker = issue(119, '', 'closed');
      h.issues.set(119, blocker);
      h.nativeDependencies.set(125, [blocker.id]);
      h.nativeDependencies.set(126, [blocker.id]);
      const projected = h.putRun(issue(110));
      const adapter = Object.create(GitHubClient.prototype) as GitHubClient;
      const request = vi.fn(async (path: string) => {
        const page = Number(/&page=(\d+)$/.exec(path)![1]);
        return {
          value:
            page === 3
              ? location === 'late'
                ? [blocker]
                : []
              : Array.from({ length: 100 }, (_, index) =>
                  issue(2_000 + page * 100 + index, '', 'closed'),
                ),
          next: page < 3,
        };
      });
      Reflect.set(adapter, 'maxPages', 1);
      Reflect.set(adapter, 'request', request);
      Reflect.set(
        adapter,
        'withIssuesToken',
        async (_scope: SharedScopeRecord, read: (token: string) => Promise<unknown>) =>
          read('token'),
      );
      Reflect.set(adapter, 'issue', async (value: GitHubIssue) => value);
      h.github.scanIssues.mockImplementation((...args) => adapter.scanIssues(...args));
      h.reconciler.start();
      await h.reconciler.runOnce();
      expect(request).toHaveBeenCalledTimes(1);
      expect(h.admissions()).toEqual([130]);
      expect(h.project).toHaveBeenCalledWith(
        expect.any(String),
        projected.runId,
        expect.any(Function),
      );
      expect(h.progress().pending[0]).toMatchObject({
        input: { parentIssueNumber: 125 },
        retryAt: new Date(h.clock.now().getTime() + scanIntervalMs).toISOString(),
      });
      expect(h.progress().unavailable).toBeUndefined();
      h.github.scanEligibleIssues.mockResolvedValue({ issues: [] });
      h.clock.advanceMs(1_000);
      await h.reconciler.runOnce();
      expect(request).toHaveBeenCalledTimes(1);
      await h.reconciler.stop();
      const restarted = h.createReconciler();
      restarted.start();
      for (let page = 2; page <= 3; page++) {
        h.clock.advanceMs(scanIntervalMs);
        await restarted.runOnce();
        expect(request).toHaveBeenCalledTimes(page);
        expect(request.mock.calls[page - 1]?.[0]).toBe(
          `/repos/owner/repo/issues?state=all&per_page=100&page=${page}`,
        );
      }
      expect(h.admissions()).toEqual(location === 'late' ? [130, 125, 126] : [130]);
      expect(h.progress().pending.map((candidate) => candidate.input.parentIssueNumber)).toEqual(
        location === 'late' ? [] : [125, 126],
      );
      expect(h.github.findIssue).not.toHaveBeenCalled();
      expect(h.progress().unavailable).toBeUndefined();
    },
  );

  it('keeps blocked candidates pending without spending the budget for independent candidates', async () => {
    const h = await harness([
      issue(130),
      issue(125, 'Depends on: #110'),
      issue(120, 'Blocked-by: #110'),
      issue(119),
    ]);
    h.issues.set(110, issue(110));
    expect(await h.discover(2)).toEqual({ attempted: 2, complete: false });
    expect(h.admissions()).toEqual([119, 130]);
    expect(h.progress().pending.map((candidate) => candidate.input.parentIssueNumber)).toEqual([
      120, 125,
    ]);
    expect(h.progress().pending.every((candidate) => candidate.retryAt)).toBe(true);
    expect(h.progress().unavailable).toBeUndefined();
    expect(h.progress().pending.every((candidate) => !candidate.admissionStarted)).toBe(true);
    h.clock.advanceMs(1_000);
    const reads = h.github.getIssue.mock.calls.length;
    expect((await h.discover(2)).attempted).toBe(0);
    expect(h.github.getIssue).toHaveBeenCalledTimes(reads);
  });

  it('revalidates resolved native blockers while continuing the remaining dependency lookup', async () => {
    const h = await harness([issue(125)]);
    const first = issue(119, '', 'closed');
    const second = issue(118, '', 'closed');
    h.issues.set(first.number, first);
    h.issues.set(second.number, second);
    h.nativeDependencies.set(125, [first.id, second.id]);
    h.github.scanIssues
      .mockResolvedValueOnce({ issues: [{ ...first }], nextPage: 2 })
      .mockResolvedValueOnce({ issues: [{ ...second }] });
    expect((await h.discover()).attempted).toBe(0);
    expect(h.admissions()).toEqual([]);
    first.state = 'open';
    h.clock.advanceMs(scanIntervalMs);
    expect((await h.discover()).attempted).toBe(0);
    expect(h.admissions()).toEqual([]);
    expect(h.github.scanIssues.mock.calls.map((call) => call[1])).toEqual([1, 2]);
    expect(h.github.getIssue.mock.calls.map((call) => call[1])).toEqual([125, 125, 119]);
    first.state = 'closed';
    h.clock.advanceMs(scanIntervalMs);
    expect((await h.discover()).attempted).toBe(1);
    expect(h.admissions()).toEqual([125]);
    expect(h.github.scanIssues).toHaveBeenCalledTimes(2);
    expect(h.github.getIssue.mock.calls.slice(-3).map((call) => call[1])).toEqual([125, 119, 118]);
  });

  it('shares native lookup results with candidates whose retry deadlines are staggered', async () => {
    const h = await harness([issue(125)]);
    const blocker = issue(119, '', 'closed');
    h.issues.set(119, blocker);
    h.nativeDependencies.set(125, [issue(117).id]);
    h.github.scanIssues.mockImplementation(async (_scope, firstPage = 1) =>
      firstPage === 1 ? { issues: [{ ...blocker }], nextPage: 2 } : { issues: [] },
    );
    expect((await h.discover()).attempted).toBe(0);
    h.clock.advanceMs(1_000);
    h.issues.set(126, issue(126));
    h.nativeDependencies.set(126, [blocker.id]);
    const lease = h.store.getSharedReconcileLease(tenantId, h.scope.integrationId)!;
    lease.watch![h.scope.scopeId]!.pending.push({ input: input(126) });
    h.store.putSharedReconcileLease(lease);
    expect((await h.discover()).attempted).toBe(0);
    expect(h.github.scanIssues.mock.calls.map((call) => call[1])).toEqual([1, 2]);
    const retryAt = h.progress().pending[1]!.retryAt;
    h.github.scanEligibleIssues.mockResolvedValue({ issues: [] });
    h.clock.advanceMs(scanIntervalMs - 1_000);
    expect((await h.discover()).attempted).toBe(0);
    expect(h.admissions()).toEqual([]);
    expect(h.progress().pending[1]!.retryAt).toBe(retryAt);
    expect(h.github.scanIssues.mock.calls.map((call) => call[1])).toEqual([1, 2, 1]);
    h.clock.advanceMs(1_000);
    expect((await h.discover()).attempted).toBe(1);
    expect(h.admissions()).toEqual([126]);
    expect(h.github.getIssue.mock.calls.slice(-2).map((call) => call[1])).toEqual([126, 119]);
    expect(h.github.scanIssues).toHaveBeenCalledTimes(3);
    expect(h.progress().pending.map((candidate) => candidate.input.parentIssueNumber)).toEqual([
      125,
    ]);
  });

  it.each(['parentIssueId', 'projection'] as const)(
    'matches every same-scope blocker run by %s and ignores another scope in the same repository',
    async (match) => {
      const h = await harness([issue(125, 'Blocked-by: #119')]);
      const blocker = issue(119, '', 'closed');
      h.issues.set(119, blocker);
      h.putRun(
        blocker,
        'done',
        match === 'projection' ? { parentIssueId: '99999' } : { projection: undefined },
      );
      const other = { ...h.scope, scopeId: 'another-scope' };
      h.store.putSharedScope(other);
      h.putRun(blocker, 'executing', { runId: 'other-scope-run', scopeId: other.scopeId });
      const unfinished = h.putRun(blocker, 'failed', {
        runId: 'second-matching-run',
        ...(match === 'projection' ? { parentIssueId: '99998' } : { projection: undefined }),
      });
      expect((await h.discover()).attempted).toBe(0);
      expect(h.admissions()).toEqual([]);
      const crew = h.store.getCrewRun(tenantId, unfinished.runId)!;
      h.store.updateCrewRun({ ...crew, state: 'done' });
      h.clock.advanceMs(scanIntervalMs);
      expect((await h.discover()).attempted).toBe(1);
      expect(h.admissions()).toEqual([125]);
    },
  );

  it.each(['absent', 'UNSUPPORTED_CAPABILITY', 'NOT_FOUND'] as const)(
    'still enforces body blockers when relation is %s',
    async (capability) => {
      const h = await harness([issue(125, 'Blocked-by: #119')]);
      const blocker = issue(119);
      h.issues.set(119, blocker);
      if (capability === 'absent') Reflect.deleteProperty(h.github, 'relation');
      else
        h.github.relation.mockRejectedValue(new PostboxError(capability, 'relation unavailable'));
      expect((await h.discover()).attempted).toBe(0);
      expect(h.admissions()).toEqual([]);
      blocker.state = 'closed';
      h.clock.advanceMs(scanIntervalMs);
      expect((await h.discover()).attempted).toBe(1);
      expect(h.admissions()).toEqual([125]);
      expect(h.progress().unavailable).toBeUndefined();
    },
  );

  it('preserves integration backoff for relation rate limits', async () => {
    const h = await harness([issue(125)]);
    const retryAt = new Date(h.clock.now().getTime() + 90_000).toISOString();
    h.github.relation.mockRejectedValue(new GitHubFailure('RATE_LIMITED', false, retryAt));
    h.reconciler.start();
    await h.reconciler.runOnce();
    expect(h.admissions()).toEqual([]);
    expect(h.store.getSharedReconcileLease(tenantId, h.scope.integrationId)).toMatchObject({
      lastError: 'RATE_LIMITED',
      nextAttemptAt: retryAt,
    });
    expect(h.progress().pending[0]?.lastError).toBe('RATE_LIMITED');
    expect(h.progress().unavailable).toBeUndefined();
  });

  it('does not mark a parent unavailable when a referenced blocker cannot be fetched', async () => {
    const h = await harness([issue(125, 'Blocked-by: #119'), issue(130)]);
    expect((await h.discover()).attempted).toBe(1);
    expect(h.admissions()).toEqual([130]);
    expect(h.progress().pending[0]).toMatchObject({ input: { parentIssueNumber: 125 } });
    expect(h.progress().pending[0]?.retryAt).toBeDefined();
    expect(h.progress().unavailable).toBeUndefined();
  });

  it('consumes webhook hints while a blocker is pending without rescanning every tick', async () => {
    const h = await harness([issue(125, 'Blocked-by: #119')]);
    const blocker = issue(119);
    h.issues.set(119, blocker);
    h.putRun(blocker, 'done');
    const hint = h.ingest('issues', 'edited', h.scope, 125);
    await h.reconciler.runOnce();
    expect(h.admissions()).toEqual([]);
    const retryAt = h.progress().pending[0]!.retryAt!;
    expect(h.store.getSharedWebhook(tenantId, h.scope.integrationId, hint.deliveryId)?.state).toBe(
      'processed',
    );
    const issueReads = h.github.getIssue.mock.calls.length;
    const relations = h.github.relation.mock.calls.length;
    for (let tick = 0; tick < 3; tick++) {
      h.clock.advanceMs(1_000);
      await h.reconciler.runOnce();
    }
    expect(h.github.verifyRepository).toHaveBeenCalledTimes(1);
    expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(1);
    expect(h.github.getIssue).toHaveBeenCalledTimes(issueReads);
    expect(h.github.relation).toHaveBeenCalledTimes(relations);
    expect(h.progress().pending[0]?.retryAt).toBe(retryAt);
    blocker.state = 'closed';
    const wake = h.ingest('issues', 'closed');
    h.clock.advanceMs(1_000);
    await h.reconciler.runOnce();
    expect(h.clock.now().getTime()).toBeLessThan(Date.parse(retryAt));
    expect(h.admissions()).toEqual([125]);
    expect(h.store.getSharedWebhook(tenantId, h.scope.integrationId, wake.deliveryId)?.state).toBe(
      'processed',
    );
  });

  it('preserves a concurrent webhook wakeup while discovery awaits an independent parent', async () => {
    const h = await harness([issue(125, 'Blocked-by: #119')]);
    const blocker = issue(119);
    h.issues.set(119, blocker);
    h.putRun(blocker, 'done');
    await h.discover();
    const retryAt = h.progress().pending[0]!.retryAt!;
    const independent = issue(130);
    h.issues.set(130, independent);
    h.setProgress([...h.progress().pending, { input: input(130) }]);
    let entered!: () => void;
    let resume!: () => void;
    const awaitingParent = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const parentReady = new Promise<void>((resolve) => {
      resume = resolve;
    });
    h.github.getIssue.mockImplementationOnce(async (_scope, number) => {
      expect(number).toBe(130);
      entered();
      await parentReady;
      return independent;
    });
    h.reconciler.start();
    const running = h.reconciler.runOnce();
    await awaitingParent;
    blocker.state = 'closed';
    const wake = h.ingest('issues', 'closed');
    expect(h.progress().pending[0]?.retryAt).toBeUndefined();
    resume();
    await running;
    expect(h.admissions()).toEqual([130]);
    expect(h.progress().pending[0]?.retryAt).toBeUndefined();
    expect(h.store.getSharedWebhook(tenantId, h.scope.integrationId, wake.deliveryId)?.state).toBe(
      'queued',
    );
    h.clock.advanceMs(1_000);
    await h.reconciler.runOnce();
    expect(h.clock.now().getTime()).toBeLessThan(Date.parse(retryAt));
    expect(h.admissions()).toEqual([130, 125]);
    expect(h.progress().pending).toEqual([]);
  });

  it.each([false, true])(
    'retains a partial discovery hint until its scan completes (blocked: %s)',
    async (blocked) => {
      const parent = issue(125, blocked ? 'Blocked-by: #119' : '');
      const h = await harness([parent]);
      h.issues.set(119, issue(119));
      h.github.scanEligibleIssues
        .mockResolvedValueOnce({ issues: [], nextPage: 2 })
        .mockResolvedValue({ issues: [] });
      const hint = h.ingest('issues', 'edited', h.scope, 125);
      h.reconciler.start();
      await h.reconciler.runOnce();
      expect(h.progress()).toMatchObject({ scanComplete: false, nextPage: 2 });
      expect(h.admissions()).toEqual(blocked ? [] : [125]);
      expect(
        h.store.getSharedWebhook(tenantId, h.scope.integrationId, hint.deliveryId)?.state,
      ).toBe('queued');
      if (!blocked) h.putRun(parent);
      const issueReads = h.github.getIssue.mock.calls.length;
      h.clock.advanceMs(1_000);
      await h.reconciler.runOnce();
      expect(h.github.scanEligibleIssues.mock.calls.map((call) => call[2])).toEqual([1, 2]);
      expect(h.progress().scanComplete).toBe(true);
      expect(h.admissions()).toEqual(blocked ? [] : [125]);
      expect(h.github.getIssue).toHaveBeenCalledTimes(issueReads);
      expect(
        h.store.getSharedWebhook(tenantId, h.scope.integrationId, hint.deliveryId)?.state,
      ).toBe('processed');
      expect(h.progress().pending.map((candidate) => candidate.input.parentIssueNumber)).toEqual(
        blocked ? [125] : [],
      );
    },
  );

  it.each([
    ['issues', 'closed'],
    ['issue_dependencies', 'added'],
    ['issue_dependencies', 'removed'],
  ])('applies a retained %s.%s wakeup once per authorized scope', async (event, action) => {
    const h = await harness([issue(125, 'Blocked-by: #119')]);
    const blocker = issue(119);
    h.issues.set(119, blocker);
    h.putRun(blocker, 'done');
    const unauthorized = { ...h.scope, scopeId: 'without-watch' };
    h.store.putSharedScope(unauthorized);
    h.deniedScopeIds.add(unauthorized.scopeId);
    const hint = h.ingest(event, action);
    h.reconciler.start();
    await h.reconciler.runOnce();
    const retryAt = h.progress().pending[0]!.retryAt!;
    expect(h.admissions()).toEqual([]);
    expect(h.github.getIssue.mock.calls.map((call) => call[1])).toEqual([125, 119]);
    expect(h.store.getSharedWebhook(tenantId, h.scope.integrationId, hint.deliveryId)?.state).toBe(
      'queued',
    );
    await h.reconciler.stop();
    const restarted = h.createReconciler();
    restarted.start();
    for (let tick = 0; tick < 2; tick++) {
      h.clock.advanceMs(1_000);
      await restarted.runOnce();
      expect(h.github.getIssue.mock.calls.map((call) => call[1])).toEqual([125, 119]);
      expect(h.progress().pending[0]?.retryAt).toBe(retryAt);
    }
    blocker.state = 'closed';
    const nextHint = h.ingest(event, action, h.scope, 119, `new-${event}-${action}`);
    h.clock.advanceMs(1_000);
    await restarted.runOnce();
    expect(h.clock.now().getTime()).toBeLessThan(Date.parse(retryAt));
    expect(h.admissions()).toEqual([125]);
    expect(h.progress().pending).toEqual([]);
    expect(
      h.store.getSharedWebhook(tenantId, h.scope.integrationId, nextHint.deliveryId)?.state,
    ).toBe('queued');
  });

  it('replays a webhook wakeup that arrives before the first blocker retry is saved', async () => {
    const h = await harness([issue(125, 'Blocked-by: #119')]);
    const blocker = issue(119);
    h.issues.set(119, blocker);
    h.putRun(blocker, 'done');
    let entered!: () => void;
    let resume!: () => void;
    const awaitingBlocker = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blockerReady = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const getIssue = h.github.getIssue.getMockImplementation()!;
    h.github.getIssue.mockImplementation(async (scope, number) => {
      const current = await getIssue(scope, number);
      if (number === 119 && current.state === 'open') {
        const observed = { ...current };
        entered();
        await blockerReady;
        return observed;
      }
      return current;
    });
    h.reconciler.start();
    const running = h.reconciler.runOnce();
    await awaitingBlocker;
    blocker.state = 'closed';
    const wake = h.ingest('issues', 'closed');
    resume();
    await running;
    expect(h.admissions()).toEqual([]);
    expect(h.store.getSharedWebhook(tenantId, h.scope.integrationId, wake.deliveryId)?.state).toBe(
      'queued',
    );
    h.clock.advanceMs(1_000);
    await h.reconciler.runOnce();
    expect(h.admissions()).toEqual([125]);
    expect(h.progress().pending).toEqual([]);
  });

  it.each([
    ['issues', 'closed'],
    ['issue_dependencies', 'added'],
    ['issue_dependencies', 'removed'],
  ])('wakes pending work only in the matching repository on %s.%s', async (event, action) => {
    const h = await harness([issue(125, 'Blocked-by: #119')]);
    const blocker = issue(119);
    h.issues.set(119, blocker);
    h.putRun(blocker, 'done');
    await h.discover();
    const retryAt = h.progress().pending[0]!.retryAt!;
    const otherRepository = {
      ...h.scope,
      scopeId: 'other-repo',
      repositoryId: '21',
      repository: 'other',
    };
    const otherInstallation = { ...h.scope, scopeId: 'other-installation', installationId: '11' };
    for (const policy of [otherRepository, otherInstallation]) {
      h.store.putSharedScope(policy);
      h.setProgress([{ input: input(126, policy.scopeId), retryAt }], policy);
    }
    const lease = h.store.getSharedReconcileLease(tenantId, h.scope.integrationId)!;
    lease.nextAttemptAt = new Date(h.clock.now().getTime() + 90_000).toISOString();
    lease.lastError = 'RATE_LIMITED';
    h.store.putSharedReconcileLease(lease);
    h.ingest('issues', 'edited');
    expect(h.progress().pending[0]?.retryAt).toBe(retryAt);
    blocker.state = 'closed';
    h.ingest(event, action);
    expect(h.progress().pending[0]?.retryAt).toBeUndefined();
    expect(h.progress(otherRepository.scopeId).pending[0]?.retryAt).toBe(retryAt);
    expect(h.progress(otherInstallation.scopeId).pending[0]?.retryAt).toBe(retryAt);
    expect(h.store.getSharedReconcileLease(tenantId, h.scope.integrationId)?.nextAttemptAt).toBe(
      lease.nextAttemptAt,
    );
    expect(h.clock.now().getTime()).toBeLessThan(Date.parse(retryAt));
    await h.discover();
    expect(h.admissions()).toEqual([125]);
  });
});
