import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as gitGuards from '../../src/adapters/git-guards';
import type { ProviderDriver } from '../../src/adapters/providers/types';
import {
  SharedRunner,
  type RunnerConfiguration,
  type RunnerOptions,
} from '../../src/adapters/shared-runner';
import { WorktreeSlotPool, type WorktreeSlot } from '../../src/adapters/worktree-slots';
import {
  QA_FULL_SUITE_COMMANDS,
  QA_FULL_SUITE_FAILED_STAGE,
} from '../../src/adapters/worker-checks';
import { compileCharter } from '../../src/services/charter';
import { tenant } from '../helpers/shared-026';
import { coordinationHarness } from '../helpers/shared-026.coordination';

const baseSha = 'a'.repeat(40);
const reviewedSha = 'b'.repeat(40);
const roots: string[] = [];
const runners: SharedRunner[] = [];
type TestJob = Parameters<SharedRunner['startExecution']>[0];
interface RunnerInternals {
  initialized: boolean;
  heartbeatAt: number;
  session: { sessionId: string; generation: number; roles: string[] };
  jobs: Map<string, TestJob>;
  pool: WorktreeSlotPool;
  turnkeyDrivers: Map<string, ProviderDriver>;
  call(operation: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
  prepareTurnkeyRun(runId: string): Promise<{ baseSha: string }>;
  reconcilePublications(): Promise<boolean>;
  startExecution: SharedRunner['startExecution'];
  turnkeyPrompt: SharedRunner['turnkeyPrompt'];
  postPublication: SharedRunner['postPublication'];
}

async function fixture(
  overnight?: RunnerOptions['overnight'],
  turnkeyOverrides: Partial<NonNullable<RunnerOptions['turnkey']>> = {},
) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'postbox-dogfood-unit-'));
  roots.push(root);
  let now = Date.parse('2026-12-24T00:00:00.000Z');
  const config: RunnerConfiguration = {
    coordinatorUrl: 'https://coordinator.invalid',
    credentialFile: join(root, 'credential'),
    scopeId: 'scope-1',
    hostId: 'host-1',
    agentId: 'agent-1',
    maxConcurrent: 1,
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
  const executeTurn = vi.fn<ProviderDriver['executeTurn']>(async () => {
    throw new Error('ordinary provider failure');
  });
  const driver: ProviderDriver = {
    id: 'codex',
    detect: async () => process.execPath,
    executeTurn,
    classifyQuotaError: () => null,
  };
  const runner = new SharedRunner(config, {
    now: () => now,
    ...(overnight === undefined
      ? {}
      : {
          overnight: {
            ...overnight,
            archivePath: join(root, 'overnight.json'),
            env: { POSTBOX_OVERNIGHT_ARCHIVE_KEY: Buffer.alloc(32, 7).toString('hex') },
          },
        }),
    turnkey: {
      driver,
      postboxHome: join(root, 'pool'),
      repoScope: 'owner/repo',
      remoteUrl: join(root, 'remote.git'),
      loadCharter: async () => null,
      publishArtifacts: async () => {
        throw new Error('failed provider must not publish');
      },
      workerChecks: { prepare: async () => {}, verify: async () => {} },
      ...turnkeyOverrides,
    },
  });
  runners.push(runner);
  const internal = runner as unknown as RunnerInternals;
  internal.turnkeyDrivers.set(driver.id, driver);
  internal.initialized = true;
  internal.heartbeatAt = now;
  internal.session = { sessionId: 'session-1', generation: 1, roles: ['worker'] };
  const job: TestJob = {
    assignment: {
      assignmentId: 'assignment-1',
      kind: 'work',
      runId: 'run-1',
      taskId: 'task-1',
      attempt: 0,
      planningAttempt: 0,
      memberId: 'member-1',
      sessionId: 'session-1',
      generation: 1,
      workspaceId: 'workspace-1',
      processInstanceId: 'process-1',
      leaseExpiresAt: '2026-12-24T01:00:00.000Z',
      renewBy: '2026-12-24T00:30:00.000Z',
      noProgressDeadlineAt: '2026-12-24T01:00:00.000Z',
      continuousDeadlineAt: '2026-12-24T01:00:00.000Z',
      leaseRevision: 0,
      token: 'fixture-token',
      progressSequence: 0,
      context: 'Implement the requested fix and regression tests.',
      requiredChecks: ['test'],
      artifacts: [],
    },
    invitation: {
      messageId: 'message-1',
      correlationId: 'correlation-1',
      scopeId: config.scopeId,
      runId: 'run-1',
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
  };
  const slot: WorktreeSlot = {
    tenantId: config.scopeId,
    runId: job.assignment.runId,
    taskId: job.assignment.taskId!,
    attempt: 0,
    leaseId: 'slot-lease',
    path: root,
    repositoryPath: root,
    role: 'worker',
    branch: 'fixture',
    baseSha,
    reviewedSha,
  };
  // Keep the real provider execution/rejection and supervisor paths, replacing only I/O.
  vi.spyOn(internal.pool, 'claimWork').mockResolvedValue(slot);
  vi.spyOn(internal.pool, 'verifySlot').mockResolvedValue(undefined);
  vi.spyOn(internal.pool, 'release').mockResolvedValue(null);
  vi.spyOn(internal, 'prepareTurnkeyRun').mockResolvedValue({ baseSha });
  vi.spyOn(internal, 'reconcilePublications').mockResolvedValue(true);
  let leaseState = 'active';
  let statusUnavailable = false;
  const call = vi.spyOn(internal, 'call').mockImplementation(async (operation) => {
    if (operation === 'status') {
      if (statusUnavailable) throw new Error('coordinator unavailable');
      return {
        runId: job.assignment.runId,
        scopeId: config.scopeId,
        state: 'executing',
        tasks: [{ taskId: job.assignment.taskId, attempt: 0 }],
        leases: [{ ...job.assignment, state: leaseState }],
      };
    }
    if (operation === 'inbox') return { deliveries: [] };
    if (operation === 'heartbeat') return {};
    if (operation === 'git_state')
      return {
        run: { baseBranch: 'fixture', baseSha, integrationSha: baseSha },
        preparationRequirements: [],
        previousReviewedSha: null,
        previousEvidence: null,
      };
    throw new Error(`unexpected coordinator operation: ${operation}`);
  });
  return {
    runner,
    internal,
    job,
    slot,
    call,
    executeTurn,
    setLeaseState: (state: string) => {
      leaseState = state;
    },
    setStatusUnavailable: (value: boolean) => {
      statusUnavailable = value;
    },
    advance: (ms: number) => {
      now += ms;
    },
    rejectProvider: async () => {
      internal.jobs.set(job.assignment.assignmentId, job);
      internal.startExecution(job);
      await runner.settle();
      expect(executeTurn).toHaveBeenCalledOnce();
      expect(runner.events).toContainEqual(
        expect.objectContaining({
          event: 'provider_result_rejected',
          assignmentId: job.assignment.assignmentId,
          reason: 'ordinary provider failure',
        }),
      );
      expect(job).toMatchObject({ live: false, starting: false, fenced: false, done: false });
    },
  };
}

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.stop()));
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function delayedAwareness(f: Awaited<ReturnType<typeof fixture>>) {
  const entered = deferred<void>();
  const released = deferred<void>();
  const target = {
    runId: 'published-run',
    taskId: 'published-task',
    attempt: 0,
    sourceDigest: 'c'.repeat(64),
    baseSha,
    reviewedSha,
  };
  const fallback = f.call.getMockImplementation()!;
  f.call.mockImplementation(async (operation, body) => {
    if (operation === 'pool_publication')
      return { ...target, integratedSha: reviewedSha, state: 'published' };
    if (operation === 'blackboard') {
      entered.resolve();
      await released.promise;
      return { scopeId: 'scope-1', entries: [{ runId: 'peer', state: 'executing' }] };
    }
    return fallback(operation, body);
  });
  const git = vi.spyOn(gitGuards, 'runGit').mockRejectedValue(new Error('Git unavailable'));
  const publishing = f.internal.postPublication(
    target,
    { kind: 'integrated', integrationSha: reviewedSha },
    f.slot.repositoryPath,
  );
  await entered.promise;
  return { publishing, release: () => released.resolve(), git };
}

describe('shared runner publication awareness lifecycle', () => {
  it('keeps overnight supervision alive until awareness finishes, then starts idle grace', async () => {
    const f = await fixture({ enabled: true, idleGraceMs: 100 });
    const scan = await delayedAwareness(f);
    try {
      await f.runner.step();
      f.advance(100);
      await f.runner.step();
      expect(await f.runner.finishOvernight()).toBe(false);
      scan.release();
      await scan.publishing;
      await f.runner.settle();
      await f.runner.step();
      expect(await f.runner.finishOvernight()).toBe(false);
      f.advance(100);
      await f.runner.step();
      expect(await f.runner.finishOvernight()).toBe(true);
    } finally {
      scan.release();
      await scan.publishing;
    }
  });

  it('drains awareness on stop without starting more Git work after shutdown', async () => {
    const f = await fixture();
    const scan = await delayedAwareness(f);
    let stopped = false;
    const stopping = f.runner.stop().then(() => {
      stopped = true;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      scan.release();
      await Promise.all([stopping, scan.publishing]);
      expect(stopped).toBe(true);
      expect(scan.git).not.toHaveBeenCalled();
      expect(f.call.mock.calls.filter(([operation]) => operation === 'conflict_report')).toEqual(
        [],
      );
    } finally {
      scan.release();
      await Promise.all([stopping, scan.publishing]);
    }
  });

  it('does not rebind delayed awareness to a replacement session', async () => {
    const f = await fixture();
    const scan = await delayedAwareness(f);
    try {
      f.internal.session = { sessionId: 'replacement', generation: 2, roles: ['worker'] };
      scan.release();
      await scan.publishing;
      await f.runner.settle();
      expect(scan.git).not.toHaveBeenCalled();
      expect(f.call.mock.calls.filter(([operation]) => operation === 'conflict_report')).toEqual(
        [],
      );
    } finally {
      scan.release();
      await scan.publishing;
    }
  });

  it('reconnects a stale session without waiting for its pending awareness', async () => {
    const f = await fixture();
    // Obtain the actual coordinator error through the runner's HTTP parser,
    // while keeping the coordinator response entirely in process.
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 'STALE_ASSIGNMENT',
          message: 'Session superseded',
          correlationId: 'stale-session',
        }),
        { status: 409 },
      ),
    );
    const actualCall = (SharedRunner.prototype as unknown as Pick<RunnerInternals, 'call'>).call;
    const stale = await actualCall.call(f.runner, 'heartbeat', {}).catch((error: unknown) => error);
    fetch.mockRestore();
    expect(stale).toMatchObject({ code: 'STALE_ASSIGNMENT' });
    const scan = await delayedAwareness(f);
    const fallback = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (operation, body) => {
      if (operation === 'heartbeat') throw stale;
      if (operation === 'host_register')
        return {
          sessionId: 'replacement',
          generation: 2,
          scopeId: f.runner.config.scopeId,
          hostId: f.runner.config.hostId,
          agentId: f.runner.config.agentId,
          roles: ['worker'],
        };
      return fallback(operation, body);
    });
    f.advance(15_000);
    let reconnected = false;
    const stepping = f.runner.step().then(() => {
      reconnected = true;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(reconnected).toBe(true);
      expect(f.internal.session.sessionId).toBe('replacement');
      expect(f.runner.events).toContainEqual(
        expect.objectContaining({ event: 'reconnecting', sessionId: 'session-1' }),
      );
      scan.release();
      await scan.publishing;
      await f.runner.settle();
      expect(scan.git).not.toHaveBeenCalled();
    } finally {
      scan.release();
      await Promise.all([stepping, scan.publishing]);
    }
  });

  it('settles awareness that begins after an in-flight execution completes', async () => {
    const f = await fixture();
    const executionReady = deferred<void>();
    const scanReady = deferred<Awaited<ReturnType<typeof delayedAwareness>>>();
    f.job.execution = (async () => {
      await executionReady.promise;
      const scan = await delayedAwareness(f);
      scanReady.resolve(scan);
      await scan.publishing;
    })();
    f.internal.jobs.set(f.job.assignment.assignmentId, f.job);
    let settled = false;
    const settling = f.runner.settle().then(() => {
      settled = true;
    });
    executionReady.resolve();
    const scan = await scanReady.promise;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      scan.release();
      await settling;
      expect(scan.git).toHaveBeenCalled();
      expect(settled).toBe(true);
    } finally {
      scan.release();
      await settling;
    }
  });
});

describe('shared runner inactive lease reconciliation', () => {
  it.each([
    { overnight: undefined, state: 'suspect' },
    { overnight: undefined, state: 'fenced' },
    { overnight: { enabled: false }, state: 'suspect' },
    { overnight: { enabled: false }, state: 'fenced' },
  ])(
    'reclaims a rejected provider slot with overnight=$overnight and lease=$state',
    async ({ overnight, state }) => {
      const f = await fixture(overnight);
      await f.rejectProvider();
      await f.runner.step();
      expect(f.runner.contributorStatus().busySlots).toBe(1);
      expect(f.job.controller.signal.aborted).toBe(false);
      f.setLeaseState(state);
      f.setStatusUnavailable(true);
      await f.runner.step();
      expect(f.runner.contributorStatus().busySlots).toBe(1);
      expect(f.job.fenced).toBe(false);
      f.setStatusUnavailable(false);
      await f.runner.step();
      expect(f.runner.contributorStatus().busySlots).toBe(0);
      expect(f.job.controller.signal.aborted).toBe(true);
      expect(f.runner.events).toContainEqual(
        expect.objectContaining({
          event: 'overnight_lease_inactive',
          assignmentId: 'assignment-1',
          state,
        }),
      );
      expect(f.executeTurn).toHaveBeenCalledOnce();
      expect(
        f.call.mock.calls.every(([operation]) =>
          ['status', 'inbox', 'heartbeat', 'git_state'].includes(operation),
        ),
      ).toBe(true);
      expect(await f.runner.finishOvernight()).toBe(false);
    },
  );

  it('preserves overnight drain grace after an authoritative inactive lease and uncertain status', async () => {
    const f = await fixture({ enabled: true, idleGraceMs: 100 });
    await f.rejectProvider();
    await f.runner.step();
    expect(await f.runner.finishOvernight()).toBe(false);
    f.setLeaseState('suspect');
    f.setStatusUnavailable(true);
    f.advance(100);
    await f.runner.step();
    expect(f.runner.contributorStatus().busySlots).toBe(1);
    expect(await f.runner.finishOvernight()).toBe(false);
    f.setStatusUnavailable(false);
    await f.runner.step();
    expect(f.runner.contributorStatus().busySlots).toBe(0);
    expect(await f.runner.finishOvernight()).toBe(false);
    f.advance(99);
    await f.runner.step();
    expect(await f.runner.finishOvernight()).toBe(false);
    f.advance(1);
    await f.runner.step();
    expect(await f.runner.finishOvernight()).toBe(true);
    expect(f.runner.events.map(({ event }) => event)).toEqual(
      expect.arrayContaining(['overnight_lease_inactive', 'overnight_drained']),
    );
  });
});

describe('shared runner worker verification prompts', () => {
  it.each([undefined, '## Verification commands\n\nRun the package-specific checks.'])(
    'uses available repository guidance without weakening required checks (charter=%s)',
    async (charter) => {
      const f = await fixture(undefined, { workerChecks: undefined });
      f.job.assignment.requiredChecks = ['test', 'lint'];
      const prompt = f.internal.turnkeyPrompt(f.job, f.slot, charter);

      expect(prompt).toContain(
        charter
          ? 'Use the pinned charter below for repository-specific verification guidance.'
          : 'No pinned charter is available. Inspect repository documentation and package scripts for verification guidance.',
      );
      if (charter) expect(prompt.endsWith(charter)).toBe(true);
      expect(prompt).toContain('Choose the smallest relevant checks for the diff.');
      expect(prompt).toContain('Required checks: test, lint');
      expect(prompt).toContain('Explicit required checks remain mandatory');
      expect(prompt).toContain('narrower checks do not replace them');
      expect(prompt).toContain(
        'Use available tooling; do not install dependencies or attempt checks that need unavailable build, network, listener, or container prerequisites.',
      );
      expect(prompt).toContain(
        'If a required check is unavailable, return failure and name the check and blocker in the note; never fabricate pass evidence or mark an unrun check as passed.',
      );
      expect(prompt).toContain(
        'On success return ONLY {"outcome":"completed","delivery":"runner","checks":[{"name":"<required-check>","status":"pass"}]}.',
      );
      expect(prompt).toContain('On failure return ONLY {"outcome":"failed","note":"..."}.');
      expect(prompt).not.toContain('The runner performs typecheck');
      expect(prompt).not.toContain('Dependencies are preinstalled');
    },
  );

  it.each([undefined, '## Verification commands\n\nRun the package-specific checks.'])(
    'limits cleanup to temporary artifacts from this attempt (charter=%s)',
    async (charter) => {
      const f = await fixture(undefined, { workerChecks: undefined });
      const prompt = f.internal.turnkeyPrompt(f.job, f.slot, charter);
      expect(prompt).toContain('remove only temporary artifacts created during this attempt');
      expect(prompt).toContain('Python bytecode (__pycache__ directories and .pyc files)');
      expect(prompt).toContain('preserve pre-existing files and task deliverables');
      expect(prompt).toContain(
        'Edit only task files. Do not stage, commit, or push. The runner commits your edits.',
      );
    },
  );

  it('delivers the actual repository verification charter through the pinned run path', async () => {
    const charter = compileCharter(process.cwd(), ['typescript']);
    const f = await fixture(undefined, { workerChecks: undefined, loadCharter: undefined });
    const fallback = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (operation, body) =>
      operation === 'run_charter'
        ? { runId: f.job.assignment.runId, charter }
        : fallback(operation, body),
    );

    await f.rejectProvider();
    expect(f.call).toHaveBeenCalledWith(
      'run_charter',
      expect.objectContaining({ runId: f.job.assignment.runId, taskId: 'task-1', attempt: 0 }),
    );
    const prompt = f.executeTurn.mock.calls[0]![0].prompt;
    expect(prompt).toContain('Use the pinned charter below');
    expect(prompt.endsWith(charter.renderedMarkdown)).toBe(true);
    expect(prompt).toContain('For docs-only diffs, review prose for accuracy');
    expect(prompt).toContain('local links and anchors');
    expect(prompt).toContain('`git diff --check`');
    expect(prompt).toContain('For code changes, run targeted tests for the affected package');
    expect(prompt).toContain(
      '`./node_modules/.bin/vitest run <files> --maxWorkers=4 --minWorkers=1`',
    );
    expect(prompt).toContain('`npm run typecheck` and `npm run lint`');
    expect(prompt).toContain('`./node_modules/.bin/tsc --noEmit` from that package');
    expect(prompt).toContain('Do not install dependencies or require unavailable builds');
    expect(prompt).toContain('network access, listeners, or containers');
    expect(prompt).toContain('Report unavailable checks and their blockers honestly');
    expect(prompt).toContain('never fabricate pass evidence');
    expect(prompt).not.toContain('Use `npm test');
    expect(prompt).not.toContain('Run the repository’s documented build, test, and lint checks.');
  });

  it('rejects a mismatched pinned charter before delivering a worker prompt', async () => {
    const charter = compileCharter(process.cwd());
    const f = await fixture(undefined, {
      workerChecks: undefined,
      loadCharter: async () => ({ ...charter, renderedMarkdown: 'Unpinned guidance' }),
    });
    f.internal.jobs.set(f.job.assignment.assignmentId, f.job);
    f.internal.startExecution(f.job);
    await f.runner.settle();
    expect(f.executeTurn).not.toHaveBeenCalled();
    expect(f.runner.events).toContainEqual(
      expect.objectContaining({ event: 'charter_rejected', assignmentId: 'assignment-1' }),
    );
  });

  it.each([undefined, '## Verification commands\n\nRun the package-specific checks.'])(
    'preserves managed-check instructions and outcome protocol (charter=%s)',
    async (charter) => {
      const f = await fixture();
      const prompt = f.internal.turnkeyPrompt(f.job, f.slot, charter);
      expect(prompt.split('\n\n')[0]).toBe(
        'Edit only task files. Do not stage, commit, or push. The runner commits your edits. ' +
          'Dependencies are preinstalled. The runner performs typecheck, lint and isolated tests after your turn. Do not install dependencies or run network/listener tests. Run focused sandbox-compatible tests only. On implementation success return ONLY {"outcome":"completed","delivery":"runner"}. ' +
          'On failure return ONLY {"outcome":"failed","note":"..."}.',
      );
      expect(prompt).toContain('Required checks: test');
      expect(prompt).not.toContain('"checks":');
      expect(prompt).not.toContain('Choose the smallest relevant checks');
      if (charter) expect(prompt.endsWith(charter)).toBe(true);
    },
  );
});

describe('shared runner planning and read-only QA prompts', () => {
  it.each([false, true])(
    'requires explicit pool capability IDs for planning (change=%s)',
    async (change) => {
      const f = await fixture();
      f.job.assignment.kind = 'planning';
      if (change)
        f.job.change = { requestId: 'change-1', affectedTaskIds: ['task-1'], blocker: {} };
      const prompt = f.internal.turnkeyPrompt(f.job, f.slot);
      expect(prompt).toContain(
        'capabilities and reviewCapabilities are strict runner pool capability IDs',
      );
      expect(prompt).toContain(
        'never free-form language/skill tags such as "typescript" or "unit-testing"',
      );
      expect(prompt).toContain(
        'Both fields MUST be [] unless required pool capability IDs are explicitly specified.',
      );
      expect(prompt).toContain('"capabilities":[],"reviewCapabilities":[]');
      expect(prompt).toContain('1..20 tasks');
      expect(prompt).toContain('description: 1..8192 Unicode code points');
      expect(prompt).toContain('title: 1..200');
      expect(prompt).toContain('key and each dependency/capability ID: 1..128');
      expect(prompt).toContain('dependsOn: at most 100 unique IDs');
      expect(prompt).toContain('capabilities and reviewCapabilities: at most 32 unique IDs each');
      expect(prompt).toContain('repository-relative path prefixes using forward slashes');
      expect(prompt).toContain('absolute paths, drive prefixes, backslashes, NUL, .. segments');
      expect(prompt).toContain('glob characters (*, ?, [, ])');
      expect(prompt).toContain('./src//feature/ is allowed and becomes src/feature');
      expect(prompt).toContain('territory: at most 32 entries, each 1..1024 Unicode code points');
      expect(prompt).toContain('contracts: at most 32 nonblank strings, each 1..256');
      expect(prompt).toContain('including inside peerRelations');
      expect(prompt).toContain('before normalization or deduplication');
      expect(prompt).toContain('targetRunId and upstreamTaskId: 1..128');
      expect(prompt).toContain('taskKeys: at most 100 unique IDs, each 1..128');
      expect(prompt).toContain('reason: a nonblank string of 1..2048');
      expect(prompt).toContain('All string limits count Unicode code points');
    },
  );

  it('uses runner command evidence and read-only inspection for QA without full-suite evidence', async () => {
    const f = await fixture();
    f.job.assignment.kind = 'qa';
    const prompt = f.internal.turnkeyPrompt(f.job, f.slot);
    expect(prompt).toContain(`Independent runner verification passed on ${reviewedSha}`);
    expect(prompt).toContain(
      'npm run typecheck, npm run lint, Vitest shared claims integration and changed/task-named test files',
    );
    expect(prompt).toContain(
      'Cite the runner verification commands as runner evidence in commandEvidence and do not rerun them in this read-only checkout.',
    );
    expect(prompt).toContain(
      'Do not launch supplemental ad hoc runtime scripts, heredocs, or extra tests in the read-only checkout.',
    );
    expect(prompt).toContain('Inspect the exact diff and requirements independently.');
    expect(prompt).toContain(
      'QA_PASS requires non-empty criteriaChecks and non-empty commandEvidence',
    );
    expect(prompt).toContain(
      'Preserve real failures including nonzero command results; never suppress failures, invent commands or evidence, or coerce a verdict.',
    );
    expect(prompt).not.toContain('full-suite QA verification');
    expect(prompt).not.toContain('Each listed runner command exited 0');
  });

  it('preserves accurate reviewer guidance without requesting QA-only commandEvidence', async () => {
    const f = await fixture();
    f.job.assignment.kind = 'review';
    const prompt = f.internal.turnkeyPrompt(f.job, f.slot);
    expect(prompt).toContain(
      `Review ${baseSha}...${reviewedSha} without changing files or Git state.`,
    );
    expect(prompt).toContain('"decision":"SHIP"|"NEEDS_WORK"|"MAJOR_RETHINK"');
    expect(prompt).toContain(`Independent runner verification passed on ${reviewedSha}`);
    expect(prompt).toContain('Inspect the exact diff and requirements independently.');
    expect(prompt).toContain(
      'Do not write to this checkout or rerun listener tests in the read-only sandbox.',
    );
    expect(prompt).not.toContain('commandEvidence');
    expect(prompt).not.toContain('QA_PASS');
    expect(prompt).not.toContain('full-suite QA verification');
  });

  it('preserves full-suite pass evidence, SHA binding and independent QA verdict guidance', async () => {
    const f = await fixture();
    f.job.assignment.kind = 'qa';
    const evidence = {
      status: 'pass' as const,
      reviewedIntegrationSha: reviewedSha,
      commands: QA_FULL_SUITE_COMMANDS,
    };
    const prompt = f.internal.turnkeyPrompt(f.job, f.slot, undefined, undefined, evidence);
    expect(prompt).toContain(
      `Independent runner full-suite QA verification passed on ${reviewedSha}: ${QA_FULL_SUITE_COMMANDS.join(' && ')}`,
    );
    expect(prompt).toContain(
      `Each listed runner command exited 0 at ${reviewedSha}; cite those commands as runner evidence in commandEvidence and do not rerun them in this read-only checkout.`,
    );
    expect(prompt).toContain(
      'Do not launch supplemental ad hoc runtime scripts, heredocs, or extra tests in the read-only checkout.',
    );
    expect(prompt).toContain('passing runner checks never mandate QA_PASS or suppress failures');
    expect(prompt).not.toContain('changed/task-named test files');
    expect(() =>
      f.internal.turnkeyPrompt(f.job, f.slot, undefined, undefined, {
        ...evidence,
        reviewedIntegrationSha: baseSha,
      }),
    ).toThrow('QA full-suite evidence SHA mismatch');
  });

  it('preserves full-suite failures and requires failed paths in criteria or findings', async () => {
    const f = await fixture();
    f.job.assignment.kind = 'qa';
    const failingTest = 'tests/unit/required-behavior.test.ts';
    const prompt = f.internal.turnkeyPrompt(f.job, f.slot, undefined, undefined, {
      status: 'test_failure',
      reviewedIntegrationSha: reviewedSha,
      failedStage: QA_FULL_SUITE_FAILED_STAGE,
      failingTests: [failingTest],
    });
    expect(prompt).toContain(
      `Independent runner full-suite QA verification recorded completed Vitest assertion failures on ${reviewedSha}`,
    );
    expect(prompt).toContain(
      `failed stage ${QA_FULL_SUITE_FAILED_STAGE}; failing test files: ${failingTest}`,
    );
    expect(prompt).toContain(
      'if returning QA_FAIL, include the runner-provided failing relative test path(s) in a failed criterion name or finding detail (not only in evidence or commandEvidence)',
    );
    expect(prompt).toContain('Preserve real failures including nonzero command results');
    expect(prompt).not.toContain('Independent runner verification passed');
  });

  it('instructs QA to emit file-level blocking findings on QA_FAIL and run targeted brief verification commands', async () => {
    const f = await fixture();
    f.job.assignment.kind = 'qa';
    const prompt = f.internal.turnkeyPrompt(f.job, f.slot);
    expect(prompt).toContain(
      'When returning QA_FAIL, also include a blocking finding (severity "P1", or "P2" with inDiff: true; each finding requires id, severity, filePath, line, inDiff, title, detail) in findings for each failed criterion naming the exact filePath (or null) and concrete actionable detail so rework workers receive file-level guidance.',
    );
    expect(prompt).toContain(
      'When running verification commands directly, run the targeted verification commands specified by the issue/task brief and touched packages rather than launching an entire unrelated monorepo test suite (such as an unscoped monorepo make test) when explicit verification commands are defined in the brief.',
    );
  });

  it('forwards trimmed failed criteriaChecks evidence and finding filePath in QA_FAIL integration rework guidance', async () => {
    const h = await coordinationHarness('memory', false, { inProcess: true });
    try {
      const targetRunId = 'run-qa-rework';
      const taskId = h.publishFixtureWork('integrate', ['typescript'], targetRunId);
      const metadata = h.store.getSharedRun(tenant, targetRunId)!;
      metadata.taskLabels[taskId]!.integration = true;
      metadata.qaReports = [
        {
          runId: targetRunId,
          attempt: 0,
          reviewedIntegrationSha: reviewedSha,
          verdict: 'QA_FAIL',
          criteriaChecks: [
            {
              criterion: 'Restrict changes to explicitly owned paths',
              passed: false,
              evidence:
                '  The integrated diff adds PR_SUMMARY.md at the repository root, outside the strict owned-file list.  ',
            },
            {
              criterion: 'No stray artifacts without evidence',
              passed: false,
              evidence: '   ',
            },
            {
              criterion: 'Passing criterion excluded from rework guidance',
              passed: true,
              evidence: 'Verified clean',
            },
          ],
          commandEvidence: [],
          findings: [
            {
              id: 'unowned-file',
              severity: 'P1',
              filePath: 'PR_SUMMARY.md',
              line: 1,
              inDiff: true,
              title: 'Unowned root file committed',
              detail: 'Remove PR_SUMMARY.md from the integrated diff.',
            },
          ],
        },
      ];
      h.store.putSharedRun(metadata);

      const invite = (await h.inbox('a', 'worker')).find((entry) => entry.runId === targetRunId)!;
      const claimed = await h.claim('a', invite, 'claim-qa-rework');
      expect(claimed.status).toBe(200);
      const context = String(claimed.body.context ?? '');
      expect(context).toContain(
        [
          'Resolve the failed QA checks on the integrated revision.',
          'Restrict changes to explicitly owned paths: The integrated diff adds PR_SUMMARY.md at the repository root, outside the strict owned-file list.',
          'No stray artifacts without evidence',
          'P1: PR_SUMMARY.md: 1: Unowned root file committed: Remove PR_SUMMARY.md from the integrated diff.',
        ].join('\n'),
      );
      expect(context).not.toContain('Passing criterion excluded from rework guidance');
    } finally {
      await h.close();
    }
  });
});
