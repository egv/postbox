import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeCommittedSourceDigest } from '../../src/adapters/candidate-preservation';
import * as gitGuards from '../../src/adapters/git-guards';
import type { ProviderDriver } from '../../src/adapters/providers/types';
import {
  SharedRunner,
  type RunnerConfiguration,
  type TurnkeyRunnerOptions,
} from '../../src/adapters/shared-runner';
import {
  ReleasedWorktreeSlotError,
  UnsettledWorktreeSlotError,
  type WorktreeSlot,
  type WorktreeSlotPool,
} from '../../src/adapters/worktree-slots';
import {
  QA_FULL_SUITE_COMMANDS,
  QA_FULL_SUITE_FAILED_STAGE,
  WorkerCheckError,
  type WorkerChecks,
} from '../../src/adapters/worker-checks';
import { encodeC3WorkChecksHeader } from '../../src/domain/c3-headers';

const execute = promisify(execFile);
const roots: string[] = [];
const runners: SharedRunner[] = [];
type TestJob = Parameters<SharedRunner['startExecution']>[0];
interface RunnerInternals {
  initialized: boolean;
  heartbeatAt: number;
  session: {
    sessionId: string;
    generation: number;
    roles: string[];
    userId: string;
    protocolCapabilities?: string[];
  };
  jobs: Map<string, TestJob>;
  pool: WorktreeSlotPool;
  turnkeyDrivers: Map<string, ProviderDriver>;
  call: SharedRunner['call'];
  prepareTurnkeyRun: SharedRunner['prepareTurnkeyRun'];
  prepareInvitationGit: SharedRunner['prepareInvitationGit'];
  reconcilePreparations: SharedRunner['reconcilePreparations'];
  postPublication: SharedRunner['postPublication'];
  reportPublication: SharedRunner['reportPublication'];
  probePublicationPeers: SharedRunner['probePublicationPeers'];
  reconcilePublications: SharedRunner['reconcilePublications'];
  executeTurnkey: SharedRunner['executeTurnkey'];
  startExecution: SharedRunner['startExecution'];
  turnkeyReviewEvidence: SharedRunner['turnkeyReviewEvidence'];
  turnkeyReworkBase: SharedRunner['turnkeyReworkBase'];
  submitPending: SharedRunner['submitPending'];
  verifyArtifacts: SharedRunner['verifyArtifacts'];
  currentReadinessOffers: SharedRunner['currentReadinessOffers'];
  register: SharedRunner['register'];
  cancel: SharedRunner['cancel'];
}

async function git(root: string, ...args: string[]) {
  const { stdout } = await execute('git', args, { cwd: root, shell: false });
  return stdout.trim();
}

async function fixture(kind: 'work' | 'review' | 'qa' = 'work', readiness = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-auto-repair-')));
  roots.push(root);
  const repository = join(root, 'repo');
  await mkdir(repository);
  await mkdir(join(root, 'pool'), { mode: 0o700 });
  await git(repository, 'init', '-b', 'fixture');
  await git(repository, 'config', 'user.name', 'Fixture');
  await git(repository, 'config', 'user.email', 'fixture@example.test');
  await git(repository, 'config', 'commit.gpgSign', 'false');
  await writeFile(join(repository, 'tracked.txt'), 'original\n');
  await git(repository, 'add', '.');
  await git(repository, 'commit', '-m', 'Initial fixture');
  const baseSha = await git(repository, 'rev-parse', 'HEAD');
  const now = Date.parse('2026-12-24T00:00:00.000Z');
  const role = kind === 'qa' ? 'qa' : kind === 'review' ? 'reviewer' : 'worker';
  const config: RunnerConfiguration = {
    coordinatorUrl: 'https://coordinator.invalid',
    credentialFile: join(root, 'credential'),
    scopeId: 'scope-1',
    hostId: 'host-1',
    agentId: 'agent-1',
    maxConcurrent: 1,
    capabilities: [],
    artifactOrigins: [],
    workspaces: [
      { id: 'workspace-1', root: repository, repositoryId: '20', isolation: 'isolated' },
    ],
    profiles: [
      {
        role,
        provider: 'codex',
        transport: 'cli',
        executable: process.execPath,
        args: [],
        allowedEnvKeys: [],
      },
    ],
  };
  const executeTurn = vi.fn<ProviderDriver['executeTurn']>(async () => {
    if (kind === 'work') {
      await writeFile(join(repository, 'tracked.txt'), 'candidate\n');
      await writeFile(join(repository, 'added.txt'), 'new file\n');
    }
    return {
      kind: 'completed',
      sessionId: null,
      outcome:
        kind === 'work'
          ? { outcome: 'completed', delivery: 'runner' }
          : kind === 'review'
            ? { decision: 'NEEDS_WORK', feedback: 'Required behavior missing', findings: [] }
            : {
                verdict: 'QA_PASS',
                criteriaChecks: [{ criterion: 'Required behavior', passed: true, evidence: 'OK' }],
                commandEvidence: [{ command: 'npm test', exitCode: 0, evidence: 'Runner checks' }],
                findings: [],
              },
    };
  });
  const driver: ProviderDriver = {
    id: 'codex',
    detect: async () => process.execPath,
    executeTurn,
    classifyQuotaError: () => null,
  };
  const prepare = vi.fn<WorkerChecks['prepare']>(async () => {});
  const verify = vi.fn<WorkerChecks['verify']>(async () => {});
  const verifyQaFullSuite = vi.fn<NonNullable<WorkerChecks['verifyQaFullSuite']>>(
    async (_slot, sha) => ({
      status: 'pass',
      reviewedIntegrationSha: sha,
      commands: QA_FULL_SUITE_COMMANDS,
    }),
  );
  const publishArtifacts = vi.fn<NonNullable<TurnkeyRunnerOptions['publishArtifacts']>>(
    async () => ({
      sourceUri: 'https://artifacts.invalid/manifest.json',
      evidenceUri: 'https://artifacts.invalid/evidence.json',
    }),
  );
  const options: TurnkeyRunnerOptions = {
    driver,
    postboxHome: join(root, 'pool'),
    repoScope: 'owner/repo',
    remoteUrl: join(root, 'remote.git'),
    loadCharter: async () => null,
    publishArtifacts,
    gitRefOnlyArtifacts: true,
    workerChecks: { prepare, verify, verifyQaFullSuite },
  };
  const runner = new SharedRunner(config, {
    now: () => now,
    turnkey: options,
    ...(readiness
      ? {
          verificationReadiness: {
            catalog: new Map(),
            registry: { probes: {}, executors: new Set<string>(), sandboxBoundaries: {} },
          },
        }
      : {}),
  });
  runners.push(runner);
  const internal = runner as unknown as RunnerInternals;
  internal.turnkeyDrivers.set(driver.id, driver);
  internal.initialized = true;
  internal.heartbeatAt = now;
  internal.session = { sessionId: 'session-1', generation: 1, roles: [role], userId: 'user-1' };
  const job: TestJob = {
    assignment: {
      assignmentId: 'assignment-1',
      kind,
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
      token: 't'.repeat(43),
      progressSequence: 0,
      context: 'Implement the requested fix and regression tests.',
      requiredChecks: ['test'],
      artifacts: [],
      ...(kind === 'qa' ? { reviewedIntegrationSha: baseSha } : {}),
      ...(kind === 'review' ? { sourceDigest: 'a'.repeat(64) } : {}),
    },
    invitation: {
      messageId: 'message-1',
      correlationId: 'correlation-1',
      scopeId: config.scopeId,
      runId: 'run-1',
      kind:
        kind === 'qa' ? 'qa_available' : kind === 'review' ? 'review_available' : 'work_available',
      ...(kind === 'review' ? { checksDigest: 'b'.repeat(64) } : {}),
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
  internal.jobs.set(job.assignment.assignmentId, job);
  const slot: WorktreeSlot = {
    tenantId: config.scopeId,
    runId: job.assignment.runId,
    taskId: kind === 'qa' ? 'qa-run-1' : job.assignment.taskId!,
    attempt: 0,
    leaseId: 'slot-lease',
    path: repository,
    repositoryPath: repository,
    role: kind === 'work' ? 'worker' : 'reviewer',
    branch: 'fixture',
    baseSha,
    reviewedSha: kind === 'work' ? null : baseSha,
  };
  // Keep real runner commits and immutable candidate receipts; replace lease storage and I/O.
  const heldPool = internal.pool as unknown as { held: WorktreeSlotPool['held'] };
  vi.spyOn(heldPool, 'held').mockResolvedValue({ slot } as Awaited<
    ReturnType<WorktreeSlotPool['held']>
  >);
  const claimWork = vi.spyOn(internal.pool, 'claimWork').mockResolvedValue(slot);
  const claimReview = vi.spyOn(internal.pool, 'claimReview').mockResolvedValue(slot);
  const release = vi.spyOn(internal.pool, 'release').mockResolvedValue(null);
  const preserveCandidate = vi.spyOn(internal.pool, 'preserveCandidate');
  const completeWork = vi
    .spyOn(internal.pool, 'completeWork')
    .mockImplementation(async (_slot, observe) => {
      const record = {
        tenantId: config.scopeId,
        crewRunId: slot.runId,
        taskId: slot.taskId,
        attempt: slot.attempt,
        baseSha,
        reviewedSha: await git(repository, 'rev-parse', 'HEAD'),
        integratedSha: null,
        rescueRef: null,
        updatedAt: new Date(now).toISOString(),
      };
      await observe?.(record);
      return record;
    });
  vi.spyOn(internal, 'prepareTurnkeyRun').mockResolvedValue({
    crewRunId: slot.runId,
    tenantId: slot.tenantId,
    baseBranch: 'fixture',
    baseSha,
    integrationBranch: 'fixture',
    integrationSha: baseSha,
    updatedAt: new Date(now).toISOString(),
  });
  vi.spyOn(internal, 'reconcilePublications').mockResolvedValue(true);
  vi.spyOn(internal, 'verifyArtifacts').mockResolvedValue(undefined);
  vi.spyOn(internal, 'turnkeyReviewEvidence').mockResolvedValue({
    baseSha,
    reviewedSha: baseSha,
  });
  const submissions: Array<NonNullable<TestJob['pending']>> = [];
  const submitPending = vi
    .spyOn(internal, 'submitPending')
    .mockImplementation(async (pendingJob) => {
      submissions.push(pendingJob.pending!);
      pendingJob.pending = undefined;
      pendingJob.done = true;
    });
  let leaseState = 'active';
  const call = vi.spyOn(internal, 'call').mockImplementation(async (operation) => {
    if (operation === 'status')
      return {
        runId: job.assignment.runId,
        scopeId: config.scopeId,
        state: kind === 'qa' ? 'reviewing' : 'executing',
        tasks: [
          { taskId: job.assignment.taskId, attempt: 0, sourceDigest: job.assignment.sourceDigest },
        ],
        leases: [{ ...job.assignment, state: leaseState }],
        ...(kind === 'qa'
          ? { qaState: 'in_qa', qaAttempt: 0, reviewedIntegrationSha: baseSha }
          : {}),
      };
    if (operation === 'inbox') return { deliveries: [] };
    if (operation === 'heartbeat' || operation === 'git_state') return {};
    throw new Error(`unexpected coordinator operation: ${operation}`);
  });
  const realRunGit = gitGuards.runGit;
  vi.spyOn(gitGuards, 'runGit').mockImplementation(async (cwd, args, settings) => {
    if (args[0] === 'push') return { stdout: '', code: 0 };
    return realRunGit(cwd, args, settings);
  });
  return {
    runner,
    internal,
    options,
    job,
    slot,
    repository,
    baseSha,
    prepare,
    verify,
    verifyQaFullSuite,
    executeTurn,
    publishArtifacts,
    claimWork,
    claimReview,
    release,
    preserveCandidate,
    completeWork,
    submissions,
    submitPending,
    call,
    setLeaseState: (state: string) => {
      leaseState = state;
    },
    runTurn: () => internal.executeTurnkey(job, options),
    runSupervisor: async () => {
      internal.startExecution(job);
      await runner.settle();
    },
    retryTurn: async () => {
      await runner.step();
      await runner.settle();
    },
  };
}

async function coordinatorRejection(f: Awaited<ReturnType<typeof fixture>>, code: string) {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(
      JSON.stringify({
        code,
        message: 'Coordinator response',
        correlationId: 'failure-response',
      }),
      { status: 409 },
    ),
  );
  try {
    const actualCall = (SharedRunner.prototype as unknown as Pick<RunnerInternals, 'call'>).call;
    const rejection = await actualCall
      .call(f.runner, 'heartbeat', {})
      .catch((error: unknown) => error);
    expect(rejection).toMatchObject({ code });
    return rejection;
  } finally {
    fetch.mockRestore();
  }
}

async function ambiguousReviewFixture(sourceAttempt?: number) {
  const f = await fixture('review');
  f.submitPending.mockRestore();
  if (sourceAttempt !== undefined) {
    f.job.assignment.attempt = sourceAttempt + 1;
    f.job.assignment.sourceAttempt = sourceAttempt;
    f.slot = { ...f.slot, attempt: sourceAttempt + 1, sourceAttempt };
    f.claimReview.mockResolvedValue(f.slot);
  }
  f.executeTurn.mockResolvedValue({
    kind: 'completed',
    sessionId: null,
    outcome: { decision: 'SHIP', feedback: 'Verified', findings: [] },
  });
  const completeReview = vi
    .spyOn(f.internal.pool, 'completeReview')
    .mockImplementation(async (_slot, _decision, authorizePush) => {
      await authorizePush!();
      throw new Error('expected ambiguous publication');
    });
  const coordinator = f.call.getMockImplementation()!;
  f.call.mockImplementation(async (operation, body, signal) => {
    if (operation === 'pool_publication') throw new Error('publication reply lost');
    const result = await coordinator(operation, body, signal);
    if (operation === 'status' && sourceAttempt !== undefined)
      result.tasks = [
        {
          taskId: f.job.assignment.taskId,
          attempt: f.job.assignment.attempt,
          sourceDigest: f.job.assignment.sourceDigest,
        },
      ];
    return result;
  });
  await f.runSupervisor();
  const pending = f.job.pending;
  const staged = f.job.stagedReview;
  expect(pending?.operation).toBe('review');
  expect(staged?.publicationStarted).toBe(true);
  return { ...f, completeReview, pending, staged };
}

function enablePathOnlyChecks(f: Awaited<ReturnType<typeof fixture>>) {
  f.internal.session.protocolCapabilities = ['verification-jobs-v1'];
  f.job.assignment.context = `${encodeC3WorkChecksHeader({
    checkIds: [],
    policyDigest: 'a'.repeat(64),
    pathRules: [{ paths: ['gated.txt'], checkIds: ['gated.check'] }],
  })}\n\n${f.job.assignment.context}`;
  const coordinator = f.call.getMockImplementation()!;
  f.call.mockImplementation(async (operation, body, signal) => {
    if (operation === 'verification_bundle_upload') {
      return {
        baseSha: body.baseSha,
        commitSha: body.commitSha,
        treeSha: body.treeSha,
        sourceDigest: body.sourceDigest,
        transferKey: 'candidate-transfer',
        bundleDigest: 'b'.repeat(64),
      };
    }
    return coordinator(operation, body, signal);
  });
}

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.stop()));
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('shared runner dependency preparation before claims', () => {
  it('rediscovers unfinished preparation after a transient failure without work invitations', async () => {
    const f = await fixture();
    f.call.mockImplementation(async (_operation, body) =>
      body.action === 'pending_preparations'
        ? { run: null, preparationRunIds: ['run-1'] }
        : {
            run: { baseBranch: 'fixture', baseSha: f.baseSha },
            preparations: [
              {
                dependencyId: 'dependency',
                satisfiedSha: 'a'.repeat(40),
                expectedIntegrationSha: f.baseSha,
                state: 'preparing',
                affectedTaskIds: [],
              },
            ],
          },
    );
    vi.spyOn(f.internal.pool, 'prepareDependency')
      .mockRejectedValueOnce(new Error('transient Git read failure'))
      .mockResolvedValue({ kind: 'integrated', integrationSha: 'c'.repeat(40) });
    await expect(f.internal.reconcilePreparations()).resolves.toBe(false);
    await expect(f.internal.reconcilePreparations()).resolves.toBe(true);
    expect(f.call).toHaveBeenLastCalledWith(
      'git_state',
      expect.objectContaining({ action: 'confirm_dependency' }),
    );
  });
  it.each(['integrated', 'integration_conflict'] as const)(
    'processes every dependency when preparation is %s',
    async (result) => {
      const f = await fixture();
      const preparations = ['first', 'second'].map((dependencyId) => ({
        dependencyId,
        satisfiedSha: 'a'.repeat(40),
        expectedIntegrationSha: f.baseSha,
        state: 'required',
        affectedTaskIds: ['task-1'],
      }));
      f.call.mockImplementation(async (_operation, body) => {
        if (body.action === 'confirm_dependency') {
          preparations.find((entry) => entry.dependencyId === body.dependencyId)!.state =
            'confirmed';
          for (const entry of preparations) entry.expectedIntegrationSha = 'c'.repeat(40);
        }
        return {
          run: { baseBranch: 'fixture', baseSha: f.baseSha },
          preparations: structuredClone(preparations),
        };
      });
      const prepare = vi
        .spyOn(f.internal.pool, 'prepareDependency')
        .mockResolvedValue(
          result === 'integrated'
            ? { kind: 'integrated', integrationSha: 'c'.repeat(40) }
            : { kind: 'integration_conflict', integrationSha: f.baseSha, paths: ['src/change.ts'] },
        );
      await expect(
        f.internal.prepareInvitationGit({ ...f.job.invitation, taskId: 'task-1' }, f.job.profile),
      ).resolves.toBe(result === 'integrated');
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(prepare.mock.calls[1]![0].expectedIntegrationSha).toBe(
        result === 'integrated' ? 'c'.repeat(40) : f.baseSha,
      );
      expect(
        f.call.mock.calls.filter(
          ([, body]) =>
            body.action ===
            (result === 'integrated' ? 'confirm_dependency' : 'conflict_dependency'),
        ),
      ).toHaveLength(2);
    },
  );

  it('confirms dependency preparation after the last repair publication without another invitation', async () => {
    const f = await fixture('review');
    f.call.mockResolvedValue({
      run: { baseBranch: 'fixture', baseSha: f.baseSha },
      preparations: [
        {
          dependencyId: 'dependency',
          satisfiedSha: 'a'.repeat(40),
          expectedIntegrationSha: f.baseSha,
          state: 'conflict',
          affectedTaskIds: ['task-1'],
          recoveryTaskId: 'task-1',
        },
      ],
    });
    vi.spyOn(f.internal, 'reportPublication').mockResolvedValue(undefined);
    vi.spyOn(f.internal, 'probePublicationPeers').mockResolvedValue(undefined);
    vi.spyOn(f.internal.pool, 'prepareDependency').mockResolvedValue({
      kind: 'integrated',
      integrationSha: 'c'.repeat(40),
    });
    await f.internal.postPublication(
      {
        runId: 'run-1',
        taskId: 'task-1',
        attempt: 0,
        sourceDigest: 'a'.repeat(64),
        baseSha: f.baseSha,
        reviewedSha: 'b'.repeat(40),
      },
      { kind: 'integrated', integrationSha: f.baseSha },
      f.repository,
    );
    expect(f.call).toHaveBeenLastCalledWith(
      'git_state',
      expect.objectContaining({
        action: 'confirm_dependency',
        dependencyId: 'dependency',
        preparedSha: 'c'.repeat(40),
      }),
    );
  });

  it.each(['work', 'review', 'qa'] as const)(
    'prepares and confirms the exact peer revision before %s execution',
    async (kind) => {
      const f = await fixture(kind);
      const requirement = {
        dependencyId: 'dependency',
        satisfiedSha: 'a'.repeat(40),
        expectedIntegrationSha: f.baseSha,
        state: 'required',
        affectedTaskIds: ['task-1'],
      };
      f.call.mockResolvedValue({
        run: { baseBranch: 'fixture', baseSha: f.baseSha },
        preparations: [requirement],
      });
      const prepareDependency = vi
        .spyOn(f.internal.pool, 'prepareDependency')
        .mockImplementation(async (_target, authorize) => {
          await authorize();
          return { kind: 'integrated', integrationSha: 'c'.repeat(40) };
        });
      await expect(
        f.internal.prepareInvitationGit(
          { ...f.job.invitation, ...(kind === 'qa' ? {} : { taskId: 'task-1' }) },
          f.job.profile,
        ),
      ).resolves.toBe(true);
      expect(prepareDependency).toHaveBeenCalledOnce();
      const calls = f.call.mock.calls
        .filter(([operation]) => operation === 'git_state')
        .map(([, body]) => body);
      expect(calls.map((body) => body.action)).toEqual([
        'get',
        'prepare_dependency',
        'prepare_dependency',
        'confirm_dependency',
      ]);
      expect(calls.at(-1)).toMatchObject({
        dependencyId: requirement.dependencyId,
        satisfiedSha: requirement.satisfiedSha,
        expectedIntegrationSha: f.baseSha,
        preparedSha: 'c'.repeat(40),
      });
    },
  );

  it('reports conflicts, keeps dependent claims pending, and allows recovery and independent work', async () => {
    const f = await fixture();
    f.call.mockResolvedValue({
      run: { baseBranch: 'fixture', baseSha: f.baseSha },
      preparations: [
        {
          dependencyId: 'dependency',
          satisfiedSha: 'a'.repeat(40),
          expectedIntegrationSha: f.baseSha,
          state: 'conflict',
          affectedTaskIds: ['task-1'],
          recoveryTaskId: 'recovery',
        },
      ],
    });
    const prepareDependency = vi.spyOn(f.internal.pool, 'prepareDependency').mockResolvedValue({
      kind: 'integration_conflict',
      integrationSha: f.baseSha,
      paths: ['src/change.ts'],
    });
    await expect(
      f.internal.prepareInvitationGit({ ...f.job.invitation, taskId: 'task-1' }, f.job.profile),
    ).resolves.toBe(false);
    expect(f.call).toHaveBeenLastCalledWith(
      'git_state',
      expect.objectContaining({
        action: 'conflict_dependency',
        conflictingPaths: ['src/change.ts'],
      }),
    );
    for (const taskId of ['recovery', 'independent'])
      await expect(
        f.internal.prepareInvitationGit({ ...f.job.invitation, taskId }, f.job.profile),
      ).resolves.toBe(true);
    expect(prepareDependency).toHaveBeenCalledOnce();
  });
});

describe('shared runner rework source coordinates', () => {
  it.each([null, -1, 0.5, 3, 4, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid source coordinate %s before retrieving evidence or claiming work',
    async (previousAttempt) => {
      const f = await fixture();
      const coordinator = f.call.getMockImplementation()!;
      f.call.mockImplementation(async (operation, body, signal) => {
        if (operation === 'git_state')
          return {
            previousAttempt,
            previousReviewedSha: null,
            previousEvidence: { sourceDigest: 'a'.repeat(64), artifacts: [] },
          };
        return coordinator(operation, body, signal);
      });
      await expect(
        f.internal.turnkeyReworkBase(f.job, {
          runId: f.job.assignment.runId,
          taskId: f.job.assignment.taskId!,
          attempt: 3,
        }),
      ).rejects.toThrow('invalid rework source attempt');
      expect(f.internal.turnkeyReviewEvidence).not.toHaveBeenCalled();
      expect(f.claimWork).not.toHaveBeenCalled();
      expect(f.executeTurn).not.toHaveBeenCalled();
    },
  );

  it('keeps adjacent compatibility for a coordinator that omits the source coordinate', async () => {
    const f = await fixture();
    const coordinator = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (operation, body, signal) => {
      if (operation === 'git_state') return { previousReviewedSha: f.baseSha };
      return coordinator(operation, body, signal);
    });
    await expect(
      f.internal.turnkeyReworkBase(f.job, {
        runId: f.job.assignment.runId,
        taskId: f.job.assignment.taskId!,
        attempt: 1,
      }),
    ).resolves.toEqual({ previousAttempt: 0, previousReviewedSha: f.baseSha });
  });
});

describe('shared runner managed check repairs', () => {
  it.each([1, 2])(
    'defers the repaired candidate when repair %i activates an initially unmatched C3 path rule',
    async (activationRepair) => {
      const f = await fixture();
      enablePathOnlyChecks(f);
      f.verify.mockRejectedValue(new WorkerCheckError('verification tests failed'));
      const candidateIdentity = {
        scopeId: 'scope-1',
        runId: 'run-1',
        taskId: 'task-1',
        workAttempt: 0,
      };
      await f.runTurn();
      for (let repair = 1; repair <= activationRepair; repair++) {
        expect(f.job.workerCheckRepairs).toBe(repair);
        expect(f.job.guardRetry).toMatchObject({ code: 'WORKER_CHECK_FAILED', slot: f.slot });
        expect(f.release).not.toHaveBeenCalled();
        expect(f.preserveCandidate).not.toHaveBeenCalled();
        expect(await f.internal.pool.readPreservedCandidate(candidateIdentity)).toBeNull();
        expect(await git(f.repository, 'rev-parse', 'HEAD')).toBe(f.baseSha);
        f.executeTurn.mockImplementationOnce(async ({ cwd }) => {
          await writeFile(join(cwd, 'tracked.txt'), `repair ${repair}\n`);
          if (repair === activationRepair)
            await writeFile(join(cwd, 'gated.txt'), 'gated repair\n');
          return {
            kind: 'completed',
            sessionId: null,
            outcome: { outcome: 'completed', delivery: 'runner' },
          };
        });
        await f.retryTurn();
      }
      const sha = await git(f.repository, 'rev-parse', 'HEAD');
      const receipt = await f.internal.pool.readPreservedCandidate(candidateIdentity);
      expect(receipt?.candidate).toMatchObject({
        ...candidateIdentity,
        commitSha: sha,
        baseSha: f.baseSha,
        sourceDigest: await computeCommittedSourceDigest(f.repository, '20', f.baseSha, sha),
      });
      expect(f.preserveCandidate).toHaveBeenCalledOnce();
      expect(f.verify).toHaveBeenCalledTimes(activationRepair);
      expect(f.executeTurn).toHaveBeenCalledTimes(activationRepair + 1);
      expect(f.claimWork).toHaveBeenCalledOnce();
      expect(f.prepare).toHaveBeenCalledOnce();
      expect(f.slot.leaseId).toBe('slot-lease');
      expect(f.job.assignment.attempt).toBe(0);
      expect(f.job.guardRetry).toBeUndefined();
      expect(f.completeWork).not.toHaveBeenCalled();
      expect(f.publishArtifacts).not.toHaveBeenCalled();
      expect(f.release).toHaveBeenCalledOnce();
      expect(f.release).toHaveBeenCalledWith(f.slot, { interrupted: true });
      const uploads = f.call.mock.calls.filter(
        ([operation]) => operation === 'verification_bundle_upload',
      );
      expect(uploads).toHaveLength(1);
      expect(uploads[0]![1]).toMatchObject({
        assignmentId: 'assignment-1',
        attempt: 0,
        commitSha: sha,
        sourceDigest: receipt!.candidate.sourceDigest,
        files: expect.arrayContaining([
          {
            path: 'gated.txt',
            bytes: Buffer.from('gated repair\n').toString('base64'),
            mode: 'file',
          },
          {
            path: 'tracked.txt',
            bytes: Buffer.from(`repair ${activationRepair}\n`).toString('base64'),
            mode: 'file',
          },
        ]),
      });
      expect(f.submissions).toEqual([
        {
          operation: 'outcome',
          body: expect.objectContaining({
            assignmentId: 'assignment-1',
            attempt: 0,
            outcome: 'deferred_verification',
            commitSha: sha,
            sourceDigest: receipt!.candidate.sourceDigest,
            unavailableCheckIds: ['gated.check'],
          }),
        },
      ]);
      expect(f.runner.events).toContainEqual(
        expect.objectContaining({
          event: 'verification_deferred',
          assignmentId: 'assignment-1',
          commitSha: sha,
          unavailableCheckIds: ['gated.check'],
        }),
      );
    },
  );

  it.each([0, 1])(
    'preserves an unmatched C3 candidate only after successful verification with %i repair(s)',
    async (repairs) => {
      const f = await fixture();
      enablePathOnlyChecks(f);
      if (repairs)
        f.verify.mockRejectedValueOnce(new WorkerCheckError('verification tests failed'));
      f.verify.mockImplementation(async () => {
        expect(f.preserveCandidate).not.toHaveBeenCalled();
      });
      await f.runTurn();
      if (repairs) {
        expect(f.preserveCandidate).not.toHaveBeenCalled();
        await f.retryTurn();
      }
      const sha = await git(f.repository, 'rev-parse', 'HEAD');
      const receipt = await f.internal.pool.readPreservedCandidate({
        scopeId: 'scope-1',
        runId: 'run-1',
        taskId: 'task-1',
        workAttempt: 0,
      });
      expect(receipt?.candidate.commitSha).toBe(sha);
      expect(f.preserveCandidate).toHaveBeenCalledOnce();
      expect(f.verify).toHaveBeenCalledTimes(repairs + 1);
      expect(f.submissions[0]?.body.outcome).toBe('completed');
      expect(f.publishArtifacts.mock.calls[0]![0].reviewedSha).toBe(sha);
      expect(f.publishArtifacts.mock.calls[0]![0].files.size).toBe(0);
      expect(
        f.call.mock.calls.some(([operation]) => operation === 'verification_bundle_upload'),
      ).toBe(false);
    },
  );

  it('does not repair a delayed C3 candidate preservation failure', async () => {
    const f = await fixture();
    enablePathOnlyChecks(f);
    f.preserveCandidate.mockRejectedValue(new WorkerCheckError('candidate preservation failed'));
    await f.runTurn();
    expect(f.verify).toHaveBeenCalledOnce();
    expect(f.preserveCandidate).toHaveBeenCalledOnce();
    expect(f.job.guardRetry).toBeUndefined();
    expect(f.job.workerCheckRepairs ?? 0).toBe(0);
    expect(f.release).toHaveBeenCalledWith(f.slot, { interrupted: true });
    expect(f.submissions[0]?.body.outcome).toBe('failed');
    expect(f.publishArtifacts).not.toHaveBeenCalled();
  });

  it('repairs preserved edits on the second turn in the same lease and coordinator attempt', async () => {
    const f = await fixture();
    const diagnostic = `typecheck failed: /private/source.ts SECRET_TOKEN\n${'raw source '.repeat(1000)}`;
    f.verify.mockRejectedValueOnce(new WorkerCheckError(diagnostic));
    await f.runTurn();
    expect(await git(f.repository, 'rev-parse', 'HEAD')).toBe(f.baseSha);
    expect(await readFile(join(f.repository, 'tracked.txt'), 'utf8')).toBe('candidate\n');
    expect(await readFile(join(f.repository, 'added.txt'), 'utf8')).toBe('new file\n');
    expect(await git(f.repository, 'diff', '--cached', '--name-only')).toBe('');
    expect(await git(f.repository, 'ls-files', '--others', '--exclude-standard')).toBe('added.txt');
    expect(f.job.guardRetry).toMatchObject({ code: 'WORKER_CHECK_FAILED', slot: f.slot });
    expect(f.job.workerCheckRepairs).toBe(1);
    expect(f.release).not.toHaveBeenCalled();
    expect(f.submissions).toEqual([]);
    const receipt = await f.internal.pool.readPreservedCandidate({
      scopeId: 'scope-1',
      runId: 'run-1',
      taskId: 'task-1',
      workAttempt: 0,
    });
    expect(receipt).not.toBeNull();
    const repairEvent = f.runner.events.find(
      ({ event }) => event === 'worker_check_repair_scheduled',
    );
    expect(repairEvent).toMatchObject({
      assignmentId: f.job.assignment.assignmentId,
      repairAttempt: 1,
      reason: 'typecheck failed',
    });
    expect(String(repairEvent?.reason).length).toBeLessThanOrEqual(512);
    f.executeTurn.mockImplementationOnce(async ({ cwd, prompt }) => {
      expect(cwd).toBe(f.slot.path);
      expect(await git(cwd, 'rev-parse', 'HEAD')).toBe(f.baseSha);
      expect(await readFile(join(cwd, 'tracked.txt'), 'utf8')).toBe('candidate\n');
      expect(prompt).toContain('WORKER_CHECK_FAILED');
      expect(prompt).toContain('typecheck failed');
      expect(prompt).toMatch(/inspect/i);
      expect(prompt).toMatch(/repair/i);
      expect(prompt).toContain('uncommitted edits');
      expect(prompt).toContain('Do not stage, commit, or push');
      expect(prompt).toContain('{"outcome":"completed","delivery":"runner"}');
      expect(prompt).not.toContain('/private/source.ts');
      expect(prompt).not.toContain('SECRET_TOKEN');
      expect(prompt).not.toContain('raw source');
      await writeFile(join(cwd, 'tracked.txt'), 'repaired\n');
      return {
        kind: 'completed',
        sessionId: null,
        outcome: { outcome: 'completed', delivery: 'runner' },
      };
    });
    await f.retryTurn();
    expect(f.executeTurn).toHaveBeenCalledTimes(2);
    expect(f.verify).toHaveBeenCalledTimes(2);
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.claimWork).toHaveBeenCalledOnce();
    expect(f.job.guardRetry).toBeUndefined();
    expect(f.job.assignment.attempt).toBe(0);
    expect(f.slot.leaseId).toBe('slot-lease');
    expect(f.completeWork).toHaveBeenCalledOnce();
    expect(f.submissions).toEqual([
      {
        operation: 'outcome',
        body: expect.objectContaining({
          assignmentId: 'assignment-1',
          attempt: 0,
          outcome: 'completed',
        }),
      },
    ]);
    expect(await readFile(join(f.repository, 'tracked.txt'), 'utf8')).toBe('repaired\n');
    expect(f.publishArtifacts.mock.calls[0]![0].files.size).toBe(0);
    expect(f.publishArtifacts.mock.calls[0]![0].reviewedSha).not.toBe(receipt!.candidate.commitSha);
    expect(await f.internal.pool.readPreservedCandidate(receipt!.candidate)).toEqual(receipt);
    expect(JSON.stringify(f.runner.events)).not.toContain('SECRET_TOKEN');
  });

  it('exhausts two repairs after three checks and releases the slot before reporting failure', async () => {
    const f = await fixture();
    f.verify.mockRejectedValue(new WorkerCheckError('verification tests failed: secret detail'));
    await f.runTurn();
    await f.retryTurn();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.submissions).toEqual([]);
    await f.retryTurn();
    expect(f.executeTurn).toHaveBeenCalledTimes(3);
    expect(f.verify).toHaveBeenCalledTimes(3);
    expect(f.job.workerCheckRepairs).toBe(2);
    expect(f.claimWork).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledWith(f.slot, { interrupted: true });
    expect(f.completeWork).not.toHaveBeenCalled();
    expect(f.submissions).toEqual([
      {
        operation: 'outcome',
        body: expect.objectContaining({
          assignmentId: 'assignment-1',
          attempt: 0,
          outcome: 'failed',
          note: 'tests failed; isolated verification failed',
        }),
      },
    ]);
    expect(
      f.runner.events
        .filter(({ event }) => event === 'worker_check_repair_scheduled')
        .map((event) => event.repairAttempt),
    ).toEqual([1, 2]);
    await f.retryTurn();
    expect(f.verify).toHaveBeenCalledTimes(3);
  });

  it('rejects repaired working files that differ from their committed normalized contents', async () => {
    const f = await fixture();
    f.verify.mockRejectedValueOnce(new WorkerCheckError('verification tests failed'));
    await f.runTurn();
    f.executeTurn.mockImplementationOnce(async ({ cwd }) => {
      await writeFile(join(cwd, '.gitattributes'), 'tracked.txt text eol=lf\n');
      await writeFile(join(cwd, 'tracked.txt'), 'repaired\r\n');
      return {
        kind: 'completed',
        sessionId: null,
        outcome: { outcome: 'completed', delivery: 'runner' },
      };
    });
    await f.retryTurn();
    expect(await git(f.repository, 'show', 'HEAD:tracked.txt')).toBe('repaired');
    expect(await readFile(join(f.repository, 'tracked.txt'), 'utf8')).toBe('repaired\r\n');
    expect(f.verify).toHaveBeenCalledOnce();
    expect(f.job.workerCheckRepairs).toBe(1);
    expect(f.job.guardRetry).toBeUndefined();
    expect(f.publishArtifacts).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.submissions[0]?.body.outcome).toBe('failed');
  });

  it.each(['preparation', 'rescue', 'preservation', 'ordinary error'] as const)(
    'does not repair a failure from %s',
    async (failure) => {
      const f = await fixture();
      const error = new WorkerCheckError('verification failed');
      if (failure === 'preparation') f.prepare.mockRejectedValue(error);
      if (failure === 'rescue') {
        f.options.rescueSha = f.baseSha;
        vi.spyOn(f.internal.pool, 'restoreRescue').mockRejectedValue(error);
      }
      if (failure === 'preservation') f.preserveCandidate.mockRejectedValue(error);
      if (failure === 'ordinary error')
        f.verify.mockRejectedValue(new Error('verification failed'));
      await f.runTurn();
      expect(f.job.guardRetry).toBeUndefined();
      expect(f.job.workerCheckRepairs ?? 0).toBe(0);
      expect(f.release).toHaveBeenCalledOnce();
      expect(f.release).toHaveBeenCalledWith(f.slot, { interrupted: true });
      expect(f.submissions[0]?.body.outcome).toBe('failed');
      expect(f.runner.events.some(({ event }) => event === 'worker_check_repair_scheduled')).toBe(
        false,
      );
    },
  );
});

describe('shared runner QA precheck retry', () => {
  it('retries one transient infrastructure failure in the same lease after tree and authority checks', async () => {
    const f = await fixture('qa');
    const reviewerTree = vi.spyOn(gitGuards, 'verifyReviewerTree');
    f.verifyQaFullSuite.mockRejectedValueOnce(new WorkerCheckError('full-suite QA timed out'));
    f.verifyQaFullSuite.mockImplementationOnce(async (slot, sha, signal, options) => {
      expect(slot).toBe(f.slot);
      expect(signal.aborted).toBe(false);
      expect(reviewerTree).toHaveBeenCalledWith(f.slot.path, f.baseSha);
      expect(f.call.mock.calls.at(-1)?.[0]).toBe('status');
      expect(f.runner.events).toContainEqual(
        expect.objectContaining({
          event: 'qa_precheck_retried',
          assignmentId: 'assignment-1',
          retry: 1,
        }),
      );
      options?.onOutputDigest?.('retry-output-digest');
      return { status: 'pass', reviewedIntegrationSha: sha, commands: QA_FULL_SUITE_COMMANDS };
    });
    await f.runTurn();
    expect(f.verifyQaFullSuite).toHaveBeenCalledTimes(2);
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.claimReview).toHaveBeenCalledOnce();
    expect(f.executeTurn).toHaveBeenCalledOnce();
    expect(f.executeTurn.mock.calls[0]![0].prompt).toContain(
      'Independent runner full-suite QA verification passed',
    );
    expect(f.job.outputDigest).toBe('retry-output-digest');
    expect(f.submissions[0]).toMatchObject({
      operation: 'qa_submit',
      body: { assignmentId: 'assignment-1', attempt: 0, verdict: 'QA_PASS' },
    });
  });

  it('submits a repeated infrastructure failure after its bounded retry without starting a provider', async () => {
    const f = await fixture('qa');
    const error = new WorkerCheckError('full-suite QA timed out');
    f.verifyQaFullSuite.mockRejectedValue(error);
    await f.runSupervisor();
    expect(f.verifyQaFullSuite).toHaveBeenCalledTimes(2);
    expect(f.executeTurn).not.toHaveBeenCalled();
    expect(f.submissions).toMatchObject([
      { operation: 'assignment_failure', body: { kind: 'qa', localCessationConfirmed: true } },
    ]);
    expect(f.job.done).toBe(true);
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledWith(f.slot, { interrupted: true });
    expect(f.runner.events.filter(({ event }) => event === 'qa_precheck_retried')).toHaveLength(1);
  });

  it('rejects mismatched-SHA evidence immediately without retrying', async () => {
    const f = await fixture('qa');
    f.verifyQaFullSuite.mockResolvedValue({
      status: 'pass',
      reviewedIntegrationSha: 'b'.repeat(40),
      commands: QA_FULL_SUITE_COMMANDS,
    });
    await f.runSupervisor();
    expect(f.submissions).toMatchObject([
      { operation: 'assignment_failure', body: { kind: 'qa', localCessationConfirmed: true } },
    ]);
    expect(f.job.done).toBe(true);
    expect(f.verifyQaFullSuite).toHaveBeenCalledOnce();
    expect(f.executeTurn).not.toHaveBeenCalled();
    expect(f.runner.events.some(({ event }) => event === 'qa_precheck_retried')).toBe(false);
  });

  it('passes completed test failures directly to QA without an infrastructure retry', async () => {
    const f = await fixture('qa');
    f.verifyQaFullSuite.mockResolvedValue({
      status: 'test_failure',
      reviewedIntegrationSha: f.baseSha,
      failedStage: QA_FULL_SUITE_FAILED_STAGE,
      failingTests: ['tests/unit/required-behavior.test.ts'],
    });
    f.executeTurn.mockResolvedValue({
      kind: 'completed',
      sessionId: null,
      outcome: {
        verdict: 'QA_FAIL',
        criteriaChecks: [
          { criterion: 'Required behavior', passed: false, evidence: 'Tests failed' },
        ],
        commandEvidence: [
          { command: QA_FULL_SUITE_FAILED_STAGE, exitCode: 1, evidence: 'Runner checks' },
        ],
        findings: [],
      },
    });
    await f.runTurn();
    expect(f.verifyQaFullSuite).toHaveBeenCalledOnce();
    expect(f.executeTurn).toHaveBeenCalledOnce();
    expect(f.executeTurn.mock.calls[0]![0].prompt).toContain('completed Vitest assertion failures');
    expect(f.submissions[0]?.body.verdict).toBe('QA_FAIL');
    expect(f.runner.events.some(({ event }) => event === 'qa_precheck_retried')).toBe(false);
  });

  it.each(['aborted', 'fenced', 'dirty tree'] as const)(
    'does not retry infrastructure failure with %s',
    async (state) => {
      const f = await fixture('qa');
      const error = new WorkerCheckError('full-suite QA timed out');
      f.verifyQaFullSuite.mockImplementation(async () => {
        if (state === 'aborted') f.job.controller.abort();
        if (state === 'fenced') f.setLeaseState('fenced');
        if (state === 'dirty tree') await writeFile(join(f.repository, 'tracked.txt'), 'changed\n');
        throw error;
      });
      // Fencing can end execution normally; the original abort or tree failure may propagate.
      await f.runTurn().catch(() => {});
      expect(f.verifyQaFullSuite).toHaveBeenCalledOnce();
      expect(f.executeTurn).not.toHaveBeenCalled();
      expect(f.submissions).toEqual([]);
      expect(f.runner.events.some(({ event }) => event === 'qa_precheck_retried')).toBe(false);
    },
  );
});

describe('shared runner supervisor rejection settlement', () => {
  it('submits rejected QA evidence through the supervisor after slot settlement', async () => {
    const f = await fixture('qa');
    f.verifyQaFullSuite.mockResolvedValue({
      status: 'test_failure',
      reviewedIntegrationSha: f.baseSha,
      failedStage: QA_FULL_SUITE_FAILED_STAGE,
      failingTests: ['tests/unit/required-behavior.test.ts'],
    });
    await f.runSupervisor();
    expect(f.executeTurn).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.runner.events).toContainEqual(
      expect.objectContaining({
        event: 'provider_result_rejected',
        reason: 'QA_PASS rejected after full-suite assertion failure',
      }),
    );
    expect(f.submissions).toMatchObject([
      {
        operation: 'assignment_failure',
        body: {
          assignmentId: 'assignment-1',
          kind: 'qa',
          qaAttempt: 0,
          reviewedIntegrationSha: f.baseSha,
          localCessationConfirmed: true,
        },
      },
    ]);
    expect(f.job.done).toBe(true);
  });

  it('submits reviewer verification-precheck failure through the supervisor', async () => {
    const f = await fixture('review');
    f.verify.mockRejectedValue(new WorkerCheckError('review verification failed'));
    await f.runSupervisor();
    expect(f.verify).toHaveBeenCalledOnce();
    expect(f.executeTurn).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.runner.events).toContainEqual(
      expect.objectContaining({
        event: 'provider_result_rejected',
        reason: 'review verification failed',
      }),
    );
    expect(f.submissions).toMatchObject([
      {
        operation: 'assignment_failure',
        body: {
          assignmentId: 'assignment-1',
          kind: 'review',
          taskId: 'task-1',
          attempt: 0,
          sourceDigest: 'a'.repeat(64),
          checksDigest: 'b'.repeat(64),
          localCessationConfirmed: true,
        },
      },
    ]);
    expect(f.job.done).toBe(true);
  });
});

describe('shared runner rejected assignment ownership', () => {
  it.each(['qa', 'review'] as const)(
    'retains the same %s failure request across lost replies and mismatched receipts',
    async (kind) => {
      const f = await fixture(kind);
      f.submitPending.mockRestore();
      if (kind === 'qa')
        f.verifyQaFullSuite.mockRejectedValue(new WorkerCheckError('verification unavailable'));
      else f.verify.mockRejectedValue(new WorkerCheckError('verification unavailable'));
      const coordinator = f.call.getMockImplementation()!;
      const requests: Record<string, unknown>[] = [];
      const mismatches = [
        { requestId: 'another-request' },
        { assignmentId: 'another-assignment' },
        { failureClass: 'invalid_result' },
        { retryCost: 1 },
        kind === 'qa'
          ? { reviewedIntegrationSha: 'c'.repeat(40) }
          : { checksDigest: 'c'.repeat(64) },
      ];
      f.call.mockImplementation(async (operation, body, signal) => {
        if (operation !== 'assignment_failure') return coordinator(operation, body, signal);
        requests.push(structuredClone(body));
        if (requests.length === 1) throw new Error('reply lost after write');
        return {
          assignmentId: body.assignmentId,
          requestId: body.requestId,
          failureClass: body.failureClass,
          replacementInvitationMessageId: 'replacement-1',
          retryCost: 0,
          ...(kind === 'qa'
            ? {
                kind,
                qaAttempt: body.qaAttempt,
                reviewedIntegrationSha: body.reviewedIntegrationSha,
              }
            : {
                kind,
                taskId: body.taskId,
                attempt: body.attempt,
                sourceDigest: body.sourceDigest,
                checksDigest: body.checksDigest,
              }),
          ...(mismatches[requests.length - 2] ?? {}),
        };
      });
      await f.runSupervisor();
      const pending = f.job.pending;
      expect(pending?.operation).toBe('assignment_failure');
      expect(f.job.done).toBe(false);
      for (let retry = 0; retry < mismatches.length; retry++) {
        await f.retryTurn();
        expect(f.job.pending).toBe(pending);
        expect(f.job.done).toBe(false);
        expect(f.job.fenced).toBe(false);
      }
      await f.retryTurn();
      expect(f.job.pending).toBeUndefined();
      expect(f.job.done).toBe(true);
      expect(requests).toHaveLength(mismatches.length + 2);
      for (const request of requests) expect(request).toEqual(requests[0]);
      expect(f.claimReview).toHaveBeenCalledOnce();
      expect(f.release).toHaveBeenCalledOnce();
      expect(f.executeTurn).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: 'qa', fallback: false },
    { kind: 'qa', fallback: true },
    { kind: 'review', fallback: false },
    { kind: 'review', fallback: true },
  ] as const)(
    'replays the same $kind rejection after heartbeat timeout with readiness fallback=$fallback',
    async ({ kind, fallback }) => {
      const f = await fixture(kind, fallback);
      f.submitPending.mockRestore();
      if (kind === 'qa')
        f.verifyQaFullSuite.mockRejectedValue(new WorkerCheckError('verification unavailable'));
      else f.verify.mockRejectedValue(new WorkerCheckError('verification unavailable'));
      const staleReadiness = await coordinatorRejection(f, 'BAD_REQUEST');
      if (fallback)
        vi.spyOn(f.internal, 'currentReadinessOffers').mockReturnValue([
          {
            scopeId: 'scope-1',
            checkId: 'test',
            profileVersion: '1',
            profileDigest: 'a'.repeat(64),
            inputsDigest: 'b'.repeat(64),
            requiredCapabilities: [],
            probedAt: '2026-12-24T00:00:00.000Z',
            expiresAt: '2026-12-24T00:01:00.000Z',
            probeDigest: 'c'.repeat(64),
          },
        ]);
      let connected = false;
      const requests: Record<string, unknown>[] = [];
      const heartbeatRequests: Record<string, unknown>[] = [];
      const coordinator = f.call.getMockImplementation()!;
      f.call.mockImplementation(async (operation, body, signal) => {
        if (operation === 'heartbeat') {
          heartbeatRequests.push(structuredClone(body));
          if (!connected) {
            if (fallback && Array.isArray(body.readiness) && body.readiness.length > 0)
              throw staleReadiness;
            throw new Error('heartbeat transport timed out');
          }
        }
        if (operation !== 'assignment_failure') return coordinator(operation, body, signal);
        requests.push(structuredClone(body));
        if (!connected) throw new Error('failure receipt lost after acceptance');
        return {
          assignmentId: body.assignmentId,
          requestId: body.requestId,
          failureClass: body.failureClass,
          replacementInvitationMessageId: 'replacement-1',
          retryCost: 0,
          ...(kind === 'qa'
            ? {
                kind,
                qaAttempt: body.qaAttempt,
                reviewedIntegrationSha: body.reviewedIntegrationSha,
              }
            : {
                kind,
                taskId: body.taskId,
                attempt: body.attempt,
                sourceDigest: body.sourceDigest,
                checksDigest: body.checksDigest,
              }),
        };
      });
      await f.runSupervisor();
      const pending = f.job.pending;
      expect(pending?.operation).toBe('assignment_failure');
      expect(f.job.done).toBe(false);
      f.internal.heartbeatAt = 0;
      await expect(f.runner.step()).rejects.toThrow('heartbeat transport timed out');
      expect(heartbeatRequests).toHaveLength(fallback ? 2 : 1);
      if (fallback) expect(heartbeatRequests[1]?.readiness).toEqual([]);
      expect(f.job.pending).toBe(pending);
      const afterTimeout = { fenced: f.job.fenced, aborted: f.job.controller.signal.aborted };
      connected = true;
      await f.retryTurn();
      expect(afterTimeout).toEqual({ fenced: false, aborted: false });
      expect(requests).toEqual([requests[0], requests[0]]);
      expect(f.job.pending).toBeUndefined();
      expect(f.job.done).toBe(true);
      expect(f.job.fenced).toBe(false);
      expect(f.claimReview).toHaveBeenCalledOnce();
      expect(f.release).toHaveBeenCalledOnce();
      expect(f.executeTurn).not.toHaveBeenCalled();
    },
  );

  it.each(['STALE_ASSIGNMENT', 'FORBIDDEN', 'UNAUTHENTICATED'] as const)(
    'fences a pending failure after authoritative heartbeat %s',
    async (code) => {
      const f = await fixture('qa');
      const rejection = await coordinatorRejection(f, code);
      f.submitPending.mockRestore();
      f.verifyQaFullSuite.mockRejectedValue(new WorkerCheckError('verification unavailable'));
      const coordinator = f.call.getMockImplementation()!;
      f.call.mockImplementation(async (operation, body, signal) => {
        if (operation === 'assignment_failure') throw new Error('failure receipt lost');
        if (operation === 'heartbeat') throw rejection;
        return coordinator(operation, body, signal);
      });
      await f.runSupervisor();
      const pending = f.job.pending;
      expect(pending?.operation).toBe('assignment_failure');
      // A stale-session response reconnects; isolate that registration from this lease's fence.
      vi.spyOn(f.internal, 'register').mockResolvedValue();
      f.internal.heartbeatAt = 0;
      if (code === 'STALE_ASSIGNMENT') await f.runner.step();
      else await expect(f.runner.step()).rejects.toBe(rejection);
      expect(f.job.fenced).toBe(true);
      expect(f.job.controller.signal.aborted).toBe(true);
      expect(f.job.pending).toBe(pending);
      expect(f.job.done).toBe(false);
      expect(
        f.call.mock.calls.filter(([operation]) => operation === 'assignment_failure'),
      ).toHaveLength(1);
    },
  );

  it.each([
    ['BAD_REQUEST', false],
    ['CONFLICT', false],
    ['NOT_FOUND', false],
    ['INTERNAL', false],
    ['UNCERTAIN', false],
    ['STALE_ASSIGNMENT', true],
    ['FORBIDDEN', true],
    ['UNAUTHENTICATED', true],
  ] as const)(
    'handles %s failure responses only as authoritative when fenced=%s',
    async (code, fenced) => {
      const f = await fixture('qa');
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            code,
            message: 'Failure not accepted',
            correlationId: 'failure-response',
          }),
          { status: 409 },
        ),
      );
      const actualCall = (SharedRunner.prototype as unknown as Pick<RunnerInternals, 'call'>).call;
      const rejection = await actualCall
        .call(f.runner, 'heartbeat', {})
        .catch((error: unknown) => error);
      fetch.mockRestore();
      expect(rejection).toMatchObject({ code });
      f.submitPending.mockRestore();
      f.verifyQaFullSuite.mockRejectedValue(new WorkerCheckError('verification unavailable'));
      const coordinator = f.call.getMockImplementation()!;
      f.call.mockImplementation(async (operation, body, signal) => {
        if (operation === 'assignment_failure') throw rejection;
        return coordinator(operation, body, signal);
      });
      await f.runSupervisor();
      const pending = f.job.pending;
      expect(pending?.operation).toBe('assignment_failure');
      expect(f.job.fenced).toBe(fenced);
      expect(f.job.controller.signal.aborted).toBe(fenced);
      await f.retryTurn();
      expect(f.job.pending).toBe(pending);
      expect(f.job.done).toBe(false);
      expect(
        f.call.mock.calls.filter(([operation]) => operation === 'assignment_failure'),
      ).toHaveLength(fenced ? 1 : 2);
      expect(f.claimReview).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['quarantined', new Error('cleanup failed')],
    ['stale', new gitGuards.GitGuardError('STALE_WORKTREE_SLOT', 'ownership uncertain')],
    ['unsettled', new UnsettledWorktreeSlotError()],
  ] as const)('withholds failure submission when slot cleanup is %s', async (_label, error) => {
    const f = await fixture('qa');
    f.verifyQaFullSuite.mockRejectedValue(new WorkerCheckError('verification unavailable'));
    f.release.mockRejectedValue(error);
    await f.runSupervisor();
    await f.retryTurn();
    expect(f.submissions).toEqual([]);
    expect(f.job.pending).toBeUndefined();
    expect(f.job.done).toBe(false);
    expect(f.claimReview).toHaveBeenCalledOnce();
    expect(f.executeTurn).not.toHaveBeenCalled();
  });

  it('waits for completed provider execution and successful cleanup before submitting failure', async () => {
    const f = await fixture('qa');
    let cleanupStarted!: () => void;
    let finishCleanup!: () => void;
    const cleaning = new Promise<void>((resolve) => {
      cleanupStarted = resolve;
    });
    const cleaned = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    let providerTerminated = false;
    f.executeTurn.mockImplementation(async () => {
      providerTerminated = true;
      return { kind: 'completed', sessionId: null, outcome: { verdict: 'invalid' } };
    });
    f.release.mockImplementation(async () => {
      expect(providerTerminated).toBe(true);
      cleanupStarted();
      await cleaned;
      return null;
    });
    const execution = f.runSupervisor();
    await cleaning;
    expect(f.submissions).toEqual([]);
    expect(f.job.pending).toBeUndefined();
    expect(f.job.done).toBe(false);
    finishCleanup();
    await execution;
    expect(f.submissions).toMatchObject([
      { operation: 'assignment_failure', body: { localCessationConfirmed: true } },
    ]);
  });

  it('does not start a local correction after dirty-tree cleanup fails', async () => {
    const f = await fixture('qa');
    f.executeTurn.mockImplementation(async ({ cwd }) => {
      await writeFile(join(cwd, 'tracked.txt'), 'unexpected QA edit\n');
      return { kind: 'completed', sessionId: null, outcome: { verdict: 'QA_PASS' } };
    });
    f.release.mockRejectedValue(new Error('workspace quarantined'));
    await f.runSupervisor();
    await f.retryTurn();
    expect(f.executeTurn).toHaveBeenCalledOnce();
    expect(f.claimReview).toHaveBeenCalledOnce();
    expect(f.submissions).toEqual([]);
  });

  it.each(['publication intent', 'review submission'] as const)(
    'preserves staged review after uncertain %s and a later dirty-tree rejection',
    async (uncertainWrite) => {
      const f = await fixture('review');
      f.submitPending.mockRestore();
      f.executeTurn.mockResolvedValue({
        kind: 'completed',
        sessionId: null,
        outcome: { decision: 'SHIP', feedback: 'Verified', findings: [] },
      });
      const completeReview = vi
        .spyOn(f.internal.pool, 'completeReview')
        .mockImplementationOnce(async (_slot, _decision, authorizePush) => {
          await authorizePush!();
          throw new Error('expected ambiguous write');
        })
        .mockRejectedValue(new gitGuards.GitGuardError('REVIEWER_MODIFIED_TREE', 'tree changed'));
      const coordinator = f.call.getMockImplementation()!;
      f.call.mockImplementation(async (operation, body, signal) => {
        if (operation === 'pool_publication') {
          if (uncertainWrite === 'publication intent') throw new Error('publication reply lost');
          return { ...body, state: 'intent' };
        }
        if (operation === 'review') throw new Error('review reply lost');
        return coordinator(operation, body, signal);
      });
      await f.runSupervisor();
      const pending = f.job.pending;
      const staged = f.job.stagedReview;
      expect(pending?.operation).toBe('review');
      expect(staged?.publicationStarted).toBe(true);
      expect(staged?.submitted).toBe(uncertainWrite === 'review submission');
      await f.retryTurn();
      expect(completeReview).toHaveBeenCalledTimes(2);
      expect(f.job.pending).toBe(pending);
      expect(f.job.stagedReview).toBe(staged);
      expect(f.job.guardRetry).toBeUndefined();
      expect(f.job.fenced).toBe(false);
      expect(f.release).not.toHaveBeenCalled();
      expect(f.executeTurn).toHaveBeenCalledOnce();
      expect(f.call.mock.calls.some(([operation]) => operation === 'assignment_failure')).toBe(
        false,
      );
    },
  );

  it('preserves sourceAttempt and the pending review when recovering a confirmed released slot', async () => {
    const f = await ambiguousReviewFixture(0);
    f.completeReview.mockRejectedValueOnce(
      new ReleasedWorktreeSlotError(
        f.slot.leaseId,
        new gitGuards.GitGuardError('REVIEWER_MODIFIED_TREE', 'tree changed'),
      ),
    );
    await f.retryTurn();
    expect(f.staged?.slotReleased).toBe(true);
    const freshSlot = { ...f.slot, leaseId: 'fresh-slot-lease' };
    f.claimReview.mockResolvedValueOnce(freshSlot);
    await f.retryTurn();
    expect(f.claimReview).toHaveBeenCalledTimes(2);
    expect(f.claimReview).toHaveBeenLastCalledWith({
      tenantId: f.slot.tenantId,
      runId: f.slot.runId,
      taskId: f.slot.taskId,
      attempt: 1,
      sourceAttempt: 0,
      baseSha: f.slot.baseSha,
      reviewedSha: f.slot.reviewedSha,
    });
    expect(f.completeReview.mock.calls.at(-1)?.[0]).toBe(freshSlot);
    expect(f.staged?.slot).toBe(freshSlot);
    expect(f.staged?.slotReleased).toBe(false);
    expect(f.job.pending).toBe(f.pending);
    expect(f.pending?.body.attempt).toBe(1);
    expect(f.job.guardRetry).toBeUndefined();
    expect(f.executeTurn).toHaveBeenCalledOnce();
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.release).not.toHaveBeenCalled();
  });

  it('cleans up a fresh review slot when cancellation occurs during reacquisition', async () => {
    const f = await ambiguousReviewFixture();
    f.completeReview.mockRejectedValueOnce(
      new ReleasedWorktreeSlotError(
        f.slot.leaseId,
        new gitGuards.GitGuardError('REVIEWER_MODIFIED_TREE', 'tree changed'),
      ),
    );
    await f.retryTurn();
    expect(f.staged?.slotReleased).toBe(true);
    let claimStarted!: () => void;
    let finishClaim!: (slot: WorktreeSlot) => void;
    const claiming = new Promise<void>((resolve) => {
      claimStarted = resolve;
    });
    const claimed = new Promise<WorktreeSlot>((resolve) => {
      finishClaim = resolve;
    });
    f.claimReview.mockImplementationOnce(async () => {
      claimStarted();
      return claimed;
    });
    const retry = f.retryTurn();
    await claiming;
    await f.internal.cancel(f.job);
    expect(f.release).not.toHaveBeenCalled();
    const freshSlot = { ...f.slot, leaseId: 'fresh-slot-lease' };
    finishClaim(freshSlot);
    await retry;
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledWith(freshSlot, { interrupted: true });
    expect(f.completeReview).toHaveBeenCalledTimes(2);
    expect(f.job.pending).toBe(f.pending);
    expect(f.job.stagedReview).toBeUndefined();
    expect(f.job.controller.signal.aborted).toBe(true);
    expect(f.job.done).toBe(false);
    expect(f.job.guardRetry).toBeUndefined();
    expect(f.executeTurn).toHaveBeenCalledOnce();
    expect(
      f.call.mock.calls.some(
        ([operation]) => operation === 'review' || operation === 'assignment_failure',
      ),
    ).toBe(false);
  });

  it.each([
    [
      'generic stale slot',
      new gitGuards.GitGuardError('STALE_WORKTREE_SLOT', 'ownership uncertain'),
    ],
    [
      'mismatched release receipt',
      new ReleasedWorktreeSlotError(
        'another-slot-lease',
        new gitGuards.GitGuardError('REVIEWER_MODIFIED_TREE', 'tree changed'),
      ),
    ],
  ] as const)('does not reacquire after %s', async (_label, error) => {
    const f = await ambiguousReviewFixture();
    f.completeReview.mockRejectedValue(error);
    await f.retryTurn();
    await f.retryTurn();
    expect(f.claimReview).toHaveBeenCalledOnce();
    expect(f.job.pending).toBe(f.pending);
    expect(f.job.stagedReview).toBe(f.staged);
    expect(f.staged?.slotReleased).not.toBe(true);
    expect(f.job.guardRetry).toBeUndefined();
    expect(f.job.fenced).toBe(false);
    expect(f.release).not.toHaveBeenCalled();
    expect(f.executeTurn).toHaveBeenCalledOnce();
    expect(
      f.call.mock.calls.some(
        ([operation]) => operation === 'review' || operation === 'assignment_failure',
      ),
    ).toBe(false);
  });

  it.each(['qa', 'review'] as const)(
    'preserves an existing ambiguous %s result instead of substituting assignment failure',
    async (kind) => {
      const f = await fixture(kind);
      if (kind === 'review')
        f.executeTurn.mockResolvedValue({
          kind: 'completed',
          sessionId: null,
          outcome: { decision: 'SHIP', feedback: 'Verified', findings: [] },
        });
      f.submitPending.mockRejectedValue(new Error('submission uncertain'));
      await f.runSupervisor();
      const pending = f.job.pending;
      expect(pending?.operation).toBe(kind === 'qa' ? 'qa_submit' : 'review');
      expect(f.job.done).toBe(false);
      expect(f.submitPending).toHaveBeenCalledOnce();
      if (kind === 'review') expect(f.job.stagedReview?.slot).toBe(f.slot);
      expect(f.job.pending).toBe(pending);
      expect(f.submissions).toEqual([]);
    },
  );
});
