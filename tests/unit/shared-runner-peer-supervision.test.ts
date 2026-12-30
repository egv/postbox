import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProviderDriver } from '../../src/adapters/providers/types';
import { SharedRunner, type RunnerConfiguration } from '../../src/adapters/shared-runner';
import type { WorktreeSlotPool } from '../../src/adapters/worktree-slots';
import type { PoolPeerPreparationRequirement } from '../../src/contracts/runner-pool';

type Job = Parameters<SharedRunner['startExecution']>[0];
interface Internals {
  initialized: boolean;
  heartbeatAt: number;
  session: { sessionId: string; generation: number; roles: string[] };
  jobs: Map<string, Job>;
  pool: WorktreeSlotPool;
  turnkeyDrivers: Map<string, ProviderDriver>;
  call: SharedRunner['call'];
  prepareTurnkeyRun: SharedRunner['prepareTurnkeyRun'];
}
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function fixture(blocked: 'get' | 'fetch' | 'confirm_peer') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-peer-supervision-')));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  let now = Date.parse('2026-12-24T00:00:00.000Z');
  const time = (offset: number) => new Date(now + offset).toISOString();
  const baseSha = 'a'.repeat(40);
  const mergedSha = 'c'.repeat(40);
  const config: RunnerConfiguration = {
    coordinatorUrl: 'https://coordinator.invalid',
    credentialFile: join(root, 'credential'),
    scopeId: 'scope',
    hostId: 'host',
    agentId: 'agent',
    maxConcurrent: 2,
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
  const driver: ProviderDriver = {
    id: 'codex',
    detect: async () => process.execPath,
    executeTurn: vi.fn(),
    classifyQuotaError: () => null,
  };
  const runner = new SharedRunner(config, {
    now: () => now,
    turnkey: {
      driver,
      postboxHome: join(root, 'pool'),
      repoScope: 'owner/repo',
      remoteUrl: join(root, 'remote.git'),
      publishArtifacts: vi.fn(),
      quota: { memoryProbe: () => 8192 },
    },
  });
  cleanups.push(() => runner.stop());
  const internal = runner as unknown as Internals;
  internal.initialized = true;
  internal.heartbeatAt = now;
  internal.session = { sessionId: 'session', generation: 1, roles: ['worker'] };
  internal.turnkeyDrivers.set(driver.id, driver);
  const job: Job = {
    assignment: {
      assignmentId: 'active-worker',
      kind: 'work',
      runId: 'existing-run',
      taskId: 'existing-task',
      attempt: 0,
      memberId: 'member',
      sessionId: 'session',
      generation: 1,
      workspaceId: 'workspace',
      processInstanceId: 'process',
      leaseExpiresAt: time(60_000),
      renewBy: time(20_000),
      noProgressDeadlineAt: time(300_000),
      continuousDeadlineAt: time(600_000),
      leaseRevision: 0,
      token: 't'.repeat(43),
      progressSequence: 0,
      context: 'Active work',
      artifacts: [],
    },
    invitation: {
      messageId: 'existing',
      correlationId: 'existing',
      scopeId: 'scope',
      runId: 'existing-run',
      kind: 'work_available',
    },
    profile: config.profiles[0]!,
    workspace: config.workspaces[0]!,
    starting: false,
    live: true,
    waiting: false,
    fenced: false,
    done: false,
    acknowledged: true,
    renewSequence: 0,
    controller: new AbortController(),
  };
  internal.jobs.set('existing', job);
  const invitation = {
    messageId: 'dependent',
    correlationId: 'dependent',
    scopeId: 'scope',
    runId: 'downstream',
    taskId: 'task',
    attempt: 0,
    kind: 'work_available',
  };
  const requirement: PoolPeerPreparationRequirement = {
    depId: 'dependency',
    upstreamRunId: 'upstream',
    dependentTaskId: 'task',
    satisfiedSha: 'b'.repeat(40),
    expectedIntegrationSha: baseSha,
    state: 'required',
  };
  let release!: () => void;
  let enter!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  cleanups.push(async () => {
    release();
  });
  let paused = false;
  const pause = async (stage: string) => {
    if (stage === blocked && !paused) {
      paused = true;
      enter();
      await gate;
    }
  };
  const pin = {
    baseBranch: 'main',
    baseSha,
    integrationBranch: 'postbox/run-downstream',
    integrationSha: baseSha,
  };
  const queue = internal.pool as unknown as {
    serial<T>(operation: () => Promise<T>): Promise<T>;
  };
  vi.spyOn(internal, 'prepareTurnkeyRun').mockImplementation(async () => {
    await queue.serial(() => pause('fetch'));
    return { ...pin, crewRunId: 'downstream', tenantId: 'scope', updatedAt: time(0) };
  });
  const prepare = vi
    .spyOn(internal.pool, 'preparePeerIntegration')
    .mockResolvedValue({ kind: 'integrated', integrationSha: mergedSha });
  vi.spyOn(internal.pool, 'publishPeerIntegration').mockImplementation(async (_input, authorize) =>
    authorize(),
  );
  const calls = vi.spyOn(internal, 'call').mockImplementation(async (operation, input) => {
    if (operation === 'inbox') return { deliveries: [invitation] };
    if (operation === 'heartbeat') return {};
    if (operation === 'lease_renew')
      return {
        assignmentId: job.assignment.assignmentId,
        kind: 'work',
        processInstanceId: job.assignment.processInstanceId,
        leaseRevision: Number(input.expectedLeaseRevision) + 1,
        renewSequence: input.renewSequence,
        progressSequence: input.progressSequence,
        leaseExpiresAt: time(60_000),
        sessionExpiresAt: time(60_000),
        renewBy: time(20_000),
        noProgressDeadlineAt: time(300_000),
        continuousDeadlineAt: time(600_000),
        state: 'active',
      };
    if (operation === 'git_state') {
      await pause(String(input.action));
      if (input.action === 'prepare_peer') requirement.state = 'prepared';
      if (input.action === 'confirm_peer') {
        requirement.state = 'confirmed';
        requirement.integratedSha = mergedSha;
        pin.integrationSha = mergedSha;
      }
      return {
        run: { ...pin },
        preparationRequirements: [{ ...requirement }],
        previousReviewedSha: null,
        previousEvidence: null,
      };
    }
    if (operation === 'claim') throw new Error('claim boundary');
    throw new Error(`unexpected operation: ${operation}`);
  });
  return {
    runner,
    internal,
    job,
    calls,
    prepare,
    entered,
    release,
    queue,
    advance: () => {
      now += 20_000;
    },
  };
}

it.each(['get', 'fetch', 'confirm_peer'] as const)(
  'renews unrelated work while peer %s is blocked beyond its original lease',
  async (stage) => {
    const f = await fixture(stage);
    const first = f.runner.step();
    await f.entered;
    try {
      expect(await Promise.race([first.then(() => true), delay(200).then(() => false)])).toBe(true);
      for (let turn = 0; turn < 6; turn++) {
        f.advance();
        await f.runner.step();
        expect(f.job.fenced).toBe(false);
      }
      expect(
        f.calls.mock.calls.filter(([operation]) => operation === 'heartbeat').length,
      ).toBeGreaterThan(1);
      expect(f.calls.mock.calls.filter(([operation]) => operation === 'lease_renew')).toHaveLength(
        6,
      );
      expect(f.calls.mock.calls.filter(([operation]) => operation === 'claim')).toEqual([]);
      expect(f.prepare.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      f.release();
      await first.catch(() => {});
      await f.runner.settle();
    }
    await expect(f.runner.step()).rejects.toThrow('claim boundary');
    const operations = f.calls.mock.calls.map(([operation, input]) => input.action ?? operation);
    expect(operations.indexOf('confirm_peer')).toBeLessThan(operations.indexOf('claim'));
  },
);

it('renews unrelated work while a pending review queues behind peer preparation', async () => {
  const f = await fixture('fetch');
  f.runner.config.maxConcurrent = 3;
  await f.runner.step();
  await f.entered;
  const reviewer: Job = {
    ...f.job,
    assignment: {
      ...f.job.assignment,
      assignmentId: 'publishing-reviewer',
      kind: 'review',
      taskId: 'reviewed-task',
      sourceDigest: 'd'.repeat(64),
      renewBy: '2026-12-24T00:00:00.000Z',
    },
    invitation: { ...f.job.invitation, messageId: 'reviewer' },
    profile: { ...f.job.profile, role: 'reviewer' },
    live: true,
    controller: new AbortController(),
    pending: { operation: 'review', body: {} },
    stagedReview: {
      slot: {
        tenantId: 'scope',
        runId: 'existing-run',
        taskId: 'reviewed-task',
        attempt: 0,
        leaseId: 'reviewer-slot',
        path: f.job.workspace.root,
        repositoryPath: f.job.workspace.root,
        role: 'reviewer',
        branch: null,
        baseSha: 'a'.repeat(40),
        reviewedSha: 'd'.repeat(40),
      },
      recorded: false,
      submitted: false,
    },
  };
  f.internal.jobs.set('reviewer', reviewer);
  const publish = vi.spyOn(f.internal.pool, 'completeReview').mockImplementation(() =>
    f.queue.serial(async () => {
      throw new Error('publication fixture finished');
    }),
  );
  const supervisor = f.runner.step();
  try {
    expect(await Promise.race([supervisor.then(() => true), delay(200).then(() => false)])).toBe(
      true,
    );
    for (let turn = 0; turn < 6; turn++) {
      f.advance();
      await f.runner.step();
      expect(f.job.fenced).toBe(false);
    }
    expect(publish).toHaveBeenCalledOnce();
    expect(reviewer.fenced).toBe(false);
    expect(
      f.calls.mock.calls.filter(
        ([operation, input]) =>
          operation === 'lease_renew' && input.assignmentId === 'publishing-reviewer',
      ),
    ).toEqual([]);
    expect(f.calls.mock.calls.filter(([operation]) => operation === 'lease_renew')).toHaveLength(6);
    expect(
      f.calls.mock.calls.filter(([operation]) => operation === 'heartbeat').length,
    ).toBeGreaterThan(1);
    expect(f.calls.mock.calls.filter(([operation]) => operation === 'claim')).toEqual([]);
  } finally {
    f.release();
    await supervisor;
    await f.runner.settle();
    reviewer.stagedReview = undefined;
    reviewer.pending = undefined;
    reviewer.done = true;
  }
});

it('keeps supervising while fenced repair cleanup waits behind preparation, then drains cleanup', async () => {
  const f = await fixture('fetch');
  f.runner.config.maxConcurrent = 3;
  await f.runner.step();
  await f.entered;
  const retained: Job = {
    ...f.job,
    assignment: { ...f.job.assignment, assignmentId: 'fenced-repair', taskId: 'repair-task' },
    invitation: { ...f.job.invitation, messageId: 'repair' },
    live: false,
    controller: new AbortController(),
    guardRetry: {
      code: 'WORKER_CHECK_FAILED',
      slot: {
        tenantId: 'scope',
        runId: 'existing-run',
        taskId: 'repair-task',
        attempt: 0,
        leaseId: 'repair-slot',
        path: f.job.workspace.root,
        repositoryPath: f.job.workspace.root,
        role: 'worker',
        branch: 'repair-task',
        baseSha: 'a'.repeat(40),
        reviewedSha: null,
      },
    },
  };
  f.internal.jobs.set('repair', retained);
  const call = f.calls.getMockImplementation()!;
  f.calls.mockImplementation(async (operation, input) => {
    if (operation === 'lease_renew' && input.assignmentId === 'fenced-repair')
      throw new Error('repair lease rejected');
    return call(operation, input);
  });
  let releaseCleanup!: () => void;
  let cleanupEntered!: () => void;
  const cleanupGate = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  const enteredCleanup = new Promise<void>((resolve) => {
    cleanupEntered = resolve;
  });
  const release = vi.spyOn(f.internal.pool, 'release').mockImplementation(() =>
    f.queue.serial(async () => {
      cleanupEntered();
      await cleanupGate;
      return null;
    }),
  );
  f.advance();
  const supervisor = f.runner.step();
  try {
    expect(await Promise.race([supervisor.then(() => true), delay(200).then(() => false)])).toBe(
      true,
    );
    expect(retained.fenced).toBe(true);
    expect(retained.controller.signal.aborted).toBe(true);
    for (let turn = 1; turn < 6; turn++) {
      f.advance();
      await f.runner.step();
      expect(f.job.fenced).toBe(false);
    }
    expect(release).toHaveBeenCalledOnce();
    expect(
      f.calls.mock.calls.filter(
        ([operation, input]) =>
          operation === 'lease_renew' && input.assignmentId === 'active-worker',
      ),
    ).toHaveLength(6);
    expect(f.calls.mock.calls.filter(([operation]) => operation === 'claim')).toEqual([]);
    const settled = f.runner.settle().then(() => true);
    f.release();
    await enteredCleanup;
    const stopped = f.runner.stop().then(() => true);
    expect(await Promise.race([settled, delay(20).then(() => false)])).toBe(false);
    expect(await Promise.race([stopped, delay(20).then(() => false)])).toBe(false);
    releaseCleanup();
    await Promise.all([settled, stopped]);
  } finally {
    f.release();
    releaseCleanup();
    await supervisor;
    await f.runner.settle();
  }
});

it('rechecks admission after background preparation finishes', async () => {
  const f = await fixture('fetch');
  await f.runner.step();
  await f.entered;
  f.runner.setPaused(true);
  f.release();
  await f.runner.settle();
  await f.runner.step();
  expect(f.calls.mock.calls.filter(([operation]) => operation === 'claim')).toEqual([]);
  f.runner.setPaused(false);
  await expect(f.runner.step()).rejects.toThrow('claim boundary');
});

it.each(['stop', 'session replacement'] as const)(
  'does not publish or claim after %s invalidates an in-flight preparation',
  async (change) => {
    const f = await fixture('fetch');
    await f.runner.step();
    await f.entered;
    const stopped = change === 'stop' ? f.runner.stop() : undefined;
    if (change === 'session replacement')
      f.internal.session = { ...f.internal.session, generation: 2 };
    f.release();
    await stopped;
    await f.runner.settle();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(
      f.calls.mock.calls.filter(
        ([operation, input]) => operation === 'claim' || input.action === 'confirm_peer',
      ),
    ).toEqual([]);
  },
);

it('bounds preparations to spare capacity and gives independent work a turn after a failed peer', async () => {
  const f = await fixture('get');
  const call = f.calls.getMockImplementation()!;
  let failed = false;
  f.calls.mockImplementation(async (operation, input) => {
    if (operation === 'inbox') {
      const result = await call(operation, input);
      const invitations = result.deliveries as Array<Record<string, unknown>>;
      return {
        deliveries: [
          ...invitations,
          { ...invitations[0], messageId: 'independent', taskId: 'independent' },
        ],
      };
    }
    if (operation === 'git_state' && input.taskId === 'independent')
      return {
        run: null,
        preparationRequirements: [],
        previousReviewedSha: null,
        previousEvidence: null,
      };
    const result = await call(operation, input);
    if (operation === 'git_state' && input.action === 'get' && !failed) {
      failed = true;
      throw new Error('peer discovery unavailable');
    }
    return result;
  });
  await f.runner.step();
  await f.entered;
  expect(
    f.calls.mock.calls.filter(
      ([operation, input]) => operation === 'git_state' && input.taskId === 'independent',
    ),
  ).toEqual([]);
  f.release();
  await f.runner.settle();
  await f.runner.step();
  await f.runner.settle();
  await expect(f.runner.step()).rejects.toThrow('claim boundary');
  expect(f.calls.mock.calls.filter(([operation]) => operation === 'claim')).toEqual([
    ['claim', expect.objectContaining({ taskId: 'independent' })],
  ]);
});
