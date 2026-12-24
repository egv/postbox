import { createHash, createHmac } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubFailure, GitHubIssueUnavailable, type GitHubIssue } from '../../src/adapters/github';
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
async function harness(discovered: GitHubIssue[]) {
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
  const github = {
    verifyRepository: vi.fn(async () => scope),
    scanEligibleIssues: vi.fn(async () => ({ issues: discovered })),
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
  const reconciler = new SharedReconciler(store, clock, config, {
    observe() {},
    authorize(_bearer, scopeId, permission) {
      if (permission !== 'watch') throw new PostboxError('FORBIDDEN', 'watch only');
      return { credential, scope: store.getSharedScope(tenantId, scopeId)! };
    },
    admit,
    async project() {},
  });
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
  const ingest = (event: string, action: string, policy = scope, number = 119) => {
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
      `delivery-${event}-${action}-${policy.scopeId}`,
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
    reconciler,
    admit,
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

  it.each(['body', 'native'] as const)(
    'automatically admits a %s-dependent #125 only after #119 closes, finishes, and merges',
    async (source) => {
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
      run.deliveryPr.mergedAt = h.clock.now().toISOString();
      h.store.putSharedRun(run);
      h.clock.advanceMs(scanIntervalMs);
      await h.reconciler.runOnce();
      expect(h.admissions()).toEqual([125]);
      expect(h.progress().pending).toEqual([]);
      expect(h.github.getIssue.mock.calls.every((call) => call[1] !== Number(blocker.id))).toBe(
        true,
      );
      if (source === 'native') expect(h.github.findIssue).toHaveBeenCalledWith(h.scope, blocker.id);
    },
  );

  it('resolves native remote issue IDs without a local run and waits for their closed state', async () => {
    const h = await harness([issue(125)]);
    const blocker = issue(119);
    h.issues.set(119, blocker);
    h.nativeDependencies.set(125, [blocker.id, blocker.id]);
    expect((await h.discover()).attempted).toBe(0);
    expect(h.admissions()).toEqual([]);
    expect(h.github.findIssue).toHaveBeenCalledTimes(1);
    expect(h.github.findIssue).toHaveBeenCalledWith(h.scope, blocker.id);
    blocker.state = 'closed';
    h.clock.advanceMs(scanIntervalMs);
    expect((await h.discover()).attempted).toBe(1);
    expect(h.admissions()).toEqual([125]);
    expect(h.github.getIssue.mock.calls.some((call) => call[1] === Number(blocker.id))).toBe(false);
  });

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
  });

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
