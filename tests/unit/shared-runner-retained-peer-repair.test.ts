import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import * as gitGuards from '../../src/adapters/git-guards';
import { SharedRunner, type RunnerConfiguration } from '../../src/adapters/shared-runner';
import type { ProviderDriver } from '../../src/adapters/providers/types';
import type { WorktreeSlotPool } from '../../src/adapters/worktree-slots';

const execute = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  return (
    await execute(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd },
    )
  ).stdout.trim();
}
type Job = Parameters<SharedRunner['startExecution']>[0];
interface Internals {
  session: { sessionId: string; generation: number; roles: string[]; userId: string };
  pool: WorktreeSlotPool;
  jobs: Map<string, Job>;
  turnkeyDrivers: Map<string, ProviderDriver>;
  call: SharedRunner['call'];
  startExecution: SharedRunner['startExecution'];
}
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function fixture(conflict: boolean) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-retained-peer-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const seed = join(root, 'seed');
  const remote = join(root, 'remote.git');
  await mkdir(seed);
  await git(seed, 'init', '-b', 'main');
  await writeFile(join(seed, 'tracked.txt'), 'original\n');
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-m', 'Initial source');
  const baseSha = await git(seed, 'rev-parse', 'HEAD');
  await git(seed, 'clone', '--bare', seed, remote);
  const config: RunnerConfiguration = {
    coordinatorUrl: 'https://coordinator.invalid',
    credentialFile: join(root, 'credential'),
    scopeId: 'scope',
    hostId: 'host',
    agentId: 'agent',
    maxConcurrent: 1,
    capabilities: [],
    artifactOrigins: [],
    workspaces: [{ id: 'workspace', root, repositoryId: '20', isolation: 'isolated' }],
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
  const observed: Array<{
    peer: string;
    tracked: string;
    staged: string;
    untracked: string;
    head: string;
    prompt: string;
    indexedFiles: string;
  }> = [];
  const executeTurn = vi.fn<ProviderDriver['executeTurn']>(async (turn) => {
    observed.push({
      peer: await readFile(join(turn.cwd, 'peer.txt'), 'utf8'),
      tracked: await readFile(join(turn.cwd, 'tracked.txt'), 'utf8'),
      staged: await git(turn.cwd, 'show', ':tracked.txt'),
      untracked: await readFile(join(turn.cwd, 'untracked.txt'), 'utf8'),
      head: await git(turn.cwd, 'rev-parse', 'HEAD'),
      prompt: turn.prompt,
      indexedFiles: await git(turn.cwd, 'ls-files'),
    });
    job.controller.abort();
    return { kind: 'completed', outcome: {}, sessionId: null };
  });
  const driver: ProviderDriver = {
    id: 'codex',
    detect: async () => process.execPath,
    executeTurn,
    classifyQuotaError: () => null,
  };
  const runner = new SharedRunner(config, {
    turnkey: {
      driver,
      postboxHome: join(root, 'pool'),
      repoScope: 'owner/repo',
      remoteUrl: remote,
      loadCharter: async () => null,
      publishArtifacts: vi.fn(),
      workerChecks: { prepare: async () => {}, verify: async () => {} },
      quota: { memoryProbe: () => 8192 },
    },
  });
  cleanup.push(() => runner.stop());
  const internal = runner as unknown as Internals;
  internal.session = { sessionId: 'session', generation: 1, roles: ['worker'], userId: 'user' };
  internal.turnkeyDrivers.set(driver.id, driver);
  const run = { tenantId: 'scope', runId: 'run' };
  await internal.pool.prepareRun({
    ...run,
    repoScope: 'owner/repo',
    remoteUrl: remote,
    baseBranch: 'main',
  });
  const slot = await internal.pool.claimWork({ ...run, taskId: 'task', attempt: 0 });
  await writeFile(join(slot.path, 'tracked.txt'), 'staged repair\n');
  await git(slot.path, 'add', 'tracked.txt');
  await writeFile(join(slot.path, 'tracked.txt'), 'working repair\n');
  await writeFile(join(slot.path, 'untracked.txt'), 'untracked repair\n');
  await writeFile(join(seed, 'peer.txt'), 'new peer\n');
  if (conflict) await writeFile(join(seed, 'tracked.txt'), 'peer version\n');
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-m', 'Peer change');
  const peerSha = await git(seed, 'rev-parse', 'HEAD');
  await git(seed, 'push', remote, 'main');
  const integrated = await internal.pool.preparePeerIntegration({
    ...run,
    satisfiedSha: peerSha,
    expectedIntegrationSha: baseSha,
  });
  expect(integrated.kind).toBe('integrated');
  await internal.pool.publishPeerIntegration(
    { ...run, integratedSha: integrated.integrationSha },
    async () => {},
  );
  const job: Job = {
    assignment: {
      assignmentId: 'assignment',
      kind: 'work',
      runId: 'run',
      taskId: 'task',
      attempt: 0,
      memberId: 'member',
      sessionId: 'session',
      generation: 1,
      workspaceId: 'workspace',
      processInstanceId: 'process',
      leaseExpiresAt: '2099-01-01T00:00:00.000Z',
      renewBy: '2099-01-01T00:00:00.000Z',
      noProgressDeadlineAt: '2099-01-01T00:00:00.000Z',
      continuousDeadlineAt: '2099-01-01T00:00:00.000Z',
      leaseRevision: 0,
      token: 't'.repeat(43),
      progressSequence: 0,
      context: 'Repair the failing test.',
      requiredChecks: ['test'],
      artifacts: [],
    },
    invitation: {
      messageId: 'message',
      correlationId: 'correlation',
      scopeId: 'scope',
      runId: 'run',
      kind: 'work_available',
    },
    profile: config.profiles[0]!,
    workspace: config.workspaces[0]!,
    starting: false,
    live: false,
    waiting: false,
    fenced: false,
    done: false,
    acknowledged: true,
    renewSequence: 0,
    controller: new AbortController(),
    guardRetry: { code: 'WORKER_CHECK_FAILED', slot, feedback: 'Fix the failing assertion.' },
  };
  internal.jobs.set('message', job);
  const call = vi.spyOn(internal, 'call').mockImplementation(async (operation) => {
    if (operation === 'status')
      return {
        runId: 'run',
        scopeId: 'scope',
        state: 'executing',
        tasks: [{ taskId: 'task', attempt: 0 }],
        leases: [{ ...job.assignment, state: 'active' }],
      };
    if (operation === 'git_state')
      return {
        run: {
          baseBranch: 'main',
          baseSha,
          integrationBranch: 'postbox/run-run',
          integrationSha: peerSha,
        },
        preparationRequirements: [
          {
            depId: 'peer',
            upstreamRunId: 'upstream',
            state: 'confirmed',
            satisfiedSha: peerSha,
            expectedIntegrationSha: baseSha,
            integratedSha: peerSha,
          },
        ],
        previousReviewedSha: null,
        previousEvidence: null,
      };
    throw new Error(`unexpected operation: ${operation}`);
  });
  return { runner, internal, job, slot, peerSha, executeTurn, call, observed };
}

it('refreshes a retained repair checkout with newly required peers while preserving staged, unstaged and untracked edits', async () => {
  const f = await fixture(false);
  f.internal.startExecution(f.job);
  await f.runner.settle();
  expect(f.executeTurn, JSON.stringify(f.runner.events)).toHaveBeenCalledOnce();
  expect(f.observed[0]).toMatchObject({
    peer: 'new peer\n',
    tracked: 'working repair\n',
    staged: 'staged repair',
    untracked: 'untracked repair\n',
    head: f.peerSha,
  });
  expect(f.observed[0]!.indexedFiles).not.toContain('untracked.txt');
  expect(
    f.call.mock.calls.some(([operation]) =>
      ['complete', 'record_attempt', 'assignment_failure'].includes(operation),
    ),
  ).toBe(false);
});

it('gives the repair provider explicit conflict recovery with both original repair snapshots preserved', async () => {
  const f = await fixture(true);
  f.internal.startExecution(f.job);
  await f.runner.settle();
  expect(f.executeTurn, JSON.stringify(f.runner.events)).toHaveBeenCalledOnce();
  expect(f.observed[0]).toMatchObject({
    peer: 'new peer\n',
    untracked: 'untracked repair\n',
    head: f.peerSha,
  });
  expect(f.observed[0]!.tracked).toContain('working repair');
  expect(f.observed[0]!.tracked).toContain('peer version');
  expect(f.observed[0]!.prompt).toContain('tracked.txt');
  expect(f.observed[0]!.prompt).toContain('refs/postbox/rescue/');
  const recovery = f.job.peerRepairRecovery!;
  expect(await git(f.slot.repositoryPath, 'show', `${recovery.rescueRef}:tracked.txt`)).toBe(
    'working repair',
  );
  expect(await git(f.slot.repositoryPath, 'show', `${recovery.indexRescueRef}:tracked.txt`)).toBe(
    'staged repair',
  );
  expect(await git(f.slot.repositoryPath, 'show', `${recovery.rescueRef}:untracked.txt`)).toBe(
    'untracked repair',
  );
  expect(
    f.call.mock.calls.some(([operation]) =>
      ['complete', 'record_attempt', 'assignment_failure'].includes(operation),
    ),
  ).toBe(false);
});

it('restores the original retained checkout after a failed refresh and retries without losing edits', async () => {
  const f = await fixture(false);
  const head = await git(f.slot.path, 'rev-parse', 'HEAD');
  const runGit = gitGuards.runGit;
  let interrupted = false;
  vi.spyOn(gitGuards, 'runGit').mockImplementation(async (cwd, args, settings) => {
    if (!interrupted && args[0] === 'read-tree' && args.length === 2) {
      interrupted = true;
      throw new Error('index update interrupted');
    }
    return runGit(cwd, args, settings);
  });
  f.internal.startExecution(f.job);
  await f.runner.settle();
  expect(f.executeTurn).not.toHaveBeenCalled();
  expect(f.job.admissionDeferred).toBe(true);
  expect(f.job.guardRetry?.slot).toEqual(f.slot);
  expect(f.runner.events).toContainEqual(
    expect.objectContaining({ event: 'retained_repair_refresh_deferred' }),
  );
  expect(await git(f.slot.path, 'rev-parse', 'HEAD')).toBe(head);
  expect(await readFile(join(f.slot.path, 'tracked.txt'), 'utf8')).toBe('working repair\n');
  expect(await git(f.slot.path, 'show', ':tracked.txt')).toBe('staged repair');
  expect(await readFile(join(f.slot.path, 'untracked.txt'), 'utf8')).toBe('untracked repair\n');
  await f.internal.pool.verifySlot(f.slot);
  f.internal.startExecution(f.job);
  await f.runner.settle();
  expect(f.executeTurn, JSON.stringify(f.runner.events)).toHaveBeenCalledOnce();
  expect(f.observed[0]!.head).toBe(f.peerSha);
});

it('quarantines an incompletely restored repair checkout and exposes its original snapshots for explicit recovery', async () => {
  const f = await fixture(false);
  const runGit = gitGuards.runGit;
  let interrupted = false;
  vi.spyOn(gitGuards, 'runGit').mockImplementation(async (cwd, args, settings) => {
    if (args[0] === 'read-tree' && (interrupted || args.length === 2)) {
      interrupted = true;
      throw new Error('index and rollback unavailable');
    }
    return runGit(cwd, args, settings);
  });
  f.internal.startExecution(f.job);
  await f.runner.settle();
  expect(f.executeTurn).not.toHaveBeenCalled();
  expect(f.job.fenced).toBe(true);
  expect(f.job.admissionDeferred).toBe(false);
  expect(f.job.guardRetry).toBeUndefined();
  const recovery = f.runner.events.find(
    ({ event }) => event === 'retained_repair_recovery_required',
  )!;
  expect(recovery).toBeDefined();
  expect(await git(f.slot.repositoryPath, 'show', `${recovery.rescueRef}:tracked.txt`)).toBe(
    'working repair',
  );
  expect(await git(f.slot.repositoryPath, 'show', `${recovery.indexRescueRef}:tracked.txt`)).toBe(
    'staged repair',
  );
  await expect(f.internal.pool.verifySlot(f.slot)).rejects.toThrow('explicit recovery');
  expect(
    f.call.mock.calls.some(([operation]) =>
      ['complete', 'record_attempt', 'assignment_failure'].includes(operation),
    ),
  ).toBe(false);
});
