import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  postboxChecks,
  QA_FULL_SUITE_COMMANDS,
  QA_FULL_SUITE_FAILED_STAGE,
  WorkerCheckError,
} from '../../src/adapters/worker-checks';
import type { WorktreeSlot } from '../../src/adapters/worktree-slots';

const mocks = vi.hoisted(() => ({
  archive: vi.fn(),
  runGit: vi.fn(),
  spawn: vi.fn<(command: string, args: string[], options: unknown) => unknown>(),
}));

vi.mock('node:child_process', async () => {
  const { promisify } = await import('node:util');
  return {
    execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.archive }),
    spawn: mocks.spawn,
  };
});

vi.mock('../../src/adapters/git-guards', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/adapters/git-guards')>();
  return { ...actual, runGit: mocks.runGit };
});

const sha = 'a'.repeat(40);
const baseSha = 'd'.repeat(40);
const tree = 'b'.repeat(40);
const image = 'c'.repeat(64);
const boundedTestCommand = 'npm test -- --minWorkers=1 --maxWorkers=2';
const passingSummary = ' Test Files  1 passed (1)\n      Tests  1 passed (1)\n';
const slot: WorktreeSlot = {
  tenantId: 'tenant',
  runId: 'run',
  taskId: 'qa',
  attempt: 0,
  leaseId: 'lease',
  path: '/tmp/qa-slot',
  repositoryPath: '/tmp/qa-repository',
  role: 'worker',
  branch: 'qa',
  baseSha,
  reviewedSha: null,
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.runGit.mockResolvedValue({ stdout: `${tree}\n` });
  mocks.archive.mockResolvedValue({ stdout: Buffer.from('snapshot archive') });
});

function runQa({
  stdout = [passingSummary],
  stderr = '',
  exitCode = 0,
}: { stdout?: string[]; stderr?: string; exitCode?: number } = {}) {
  mocks.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    child.stdin.resume();
    child.stdin.on('end', () => {
      for (const chunk of stdout) child.stdout.write(chunk);
      child.stdout.end();
      child.stderr.end(stderr);
      child.emit('close', exitCode, null);
    });
    return child;
  });

  const checks = postboxChecks('/tmp/deps', image, { qaFullSuite: true });
  return checks.verifyQaFullSuite!(slot, sha, new AbortController().signal);
}

function runWorker({
  changed = [],
  context = '',
  exitCode = 0,
  closeSignal = null,
  killed = false,
  error,
  signal = new AbortController().signal,
}: {
  changed?: string[];
  context?: string;
  exitCode?: number | null;
  closeSignal?: NodeJS.Signals | null;
  killed?: boolean;
  error?: Error;
  signal?: AbortSignal;
} = {}) {
  mocks.runGit.mockResolvedValueOnce({ stdout: `${tree}\n` });
  mocks.runGit.mockResolvedValueOnce({ stdout: `${changed.join('\0')}\0` });
  mocks.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      killed,
    });
    child.stdin.resume();
    child.stdin.on('end', () => {
      if (error) child.emit('error', error);
      child.emit('close', exitCode, closeSignal);
    });
    return child;
  });

  return postboxChecks('/tmp/deps', image).verify(slot, sha, context, signal);
}

function workerTestArgs() {
  const args = mocks.spawn.mock.calls[0]![1];
  return args.slice(args.indexOf(tree) + 1);
}

it('passes changed and task-requested tests to the worker entrypoint once, with its 420-second limit', async () => {
  const changedTest = 'tests/unit/changed.test.ts';
  const pluginTest = 'bb-plugin-postbox/tests/changed.test.ts';
  const requestedTest = 'tests/unit/requested.test.ts';
  const signal = new AbortController().signal;
  await runWorker({
    changed: ['src/adapters/worker-checks.ts', changedTest, pluginTest],
    context: `Run \`${requestedTest}\`, ${changedTest}, and ${requestedTest}.`,
    signal,
  });

  expect(mocks.runGit).toHaveBeenNthCalledWith(2, slot.repositoryPath, [
    'diff',
    '--name-only',
    '-z',
    '--diff-filter=ACMR',
    baseSha,
    sha,
  ]);
  expect(mocks.spawn).toHaveBeenCalledWith(
    'podman',
    [
      'run',
      '--pull=never',
      '--rm',
      '-i',
      '--network=none',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit=512',
      '--memory=5g',
      '--cpus=2',
      '-e',
      'NODE_OPTIONS=--max-old-space-size=3072',
      '--timeout=420',
      image,
      tree,
      changedTest,
      pluginTest,
      requestedTest,
    ],
    { signal, timeout: 450_000, stdio: ['pipe', 'ignore', 'ignore'] },
  );
});

it('excludes QA-required suite lines and context-only recovery tests while retaining deliberate test requests', async () => {
  await runWorker({
    context: [
      'Run tests/unit/requested.test.ts and bb-plugin-postbox/tests/requested.test.ts.',
      'Required test suite: tests/unit/qa-only.test.ts tests/integration/shared-026.recovery.test.ts tests/unit/requested.test.ts',
      'QA also mentioned tests/integration/shared-026.recovery.test.ts in its diagnosis.',
      'Rerun tests/unit/requested.test.ts after the fix.',
    ].join('\n'),
  });

  expect(workerTestArgs()).toEqual([
    'tests/unit/requested.test.ts',
    'bb-plugin-postbox/tests/requested.test.ts',
  ]);
});

it('retains directly changed recovery and QA-listed tests despite the surrounding QA prose', async () => {
  const recoveryTest = 'tests/integration/shared-026.recovery.test.ts';
  const changedTest = 'tests/unit/qa-listed.test.ts';
  await runWorker({
    changed: [recoveryTest, changedTest],
    context: [
      `Required test suite: ${recoveryTest} ${changedTest} tests/unit/qa-only.test.ts`,
      `The full suite also runs ${recoveryTest}.`,
      `Run ${changedTest} for this task.`,
    ].join('\n'),
  });

  expect(workerTestArgs()).toEqual([recoveryTest, changedTest]);
});

it.each([
  'Required test suite: tests/unit/qa-only.test.ts',
  '- Required test suite: tests/unit/qa-only.test.ts',
  '**Required test suite:** tests/unit/qa-only.test.ts',
  'required test suite: tests/unit/qa-only.test.ts',
])('excludes the QA suite line %s', async (qaLine) => {
  await runWorker({ context: `${qaLine}\nRun tests/unit/requested.test.ts.` });
  expect(workerTestArgs()).toEqual(['tests/unit/requested.test.ts']);
});

it('retains long valid ordinary worker test paths', async () => {
  const changedTest = `tests/${'nested/'.repeat(40)}changed.test.ts`;
  const requestedTest = `tests/${'nested/'.repeat(40)}requested.test.ts`;
  await runWorker({ changed: [changedTest], context: `Run ${requestedTest}.` });
  expect(workerTestArgs()).toEqual([changedTest, requestedTest]);
});

it.each([
  'tests/../outside.test.ts',
  'bb-plugin-postbox/tests/../../outside.test.ts',
  '/tmp/tests/absolute.test.ts',
  'src/outside.test.ts',
  'tests/unit/invalid name.test.ts',
  'tests/unit/invalid;name.test.ts',
])('rejects invalid changed test path %s before starting Podman', async (invalidPath) => {
  await expect(runWorker({ changed: [invalidPath] })).rejects.toThrow(
    new WorkerCheckError('verification test path invalid'),
  );
  expect(mocks.archive).not.toHaveBeenCalled();
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it.each(['tests/../outside.test.ts', 'bb-plugin-postbox/tests/../../outside.test.ts'])(
  'rejects traversal in task-requested test path %s',
  async (invalidPath) => {
    await expect(runWorker({ context: `Run ${invalidPath}.` })).rejects.toThrow(
      new WorkerCheckError('verification test path invalid'),
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
  },
);

it('maps worker exit code 124 to a clear timeout with the worker limit', async () => {
  const verification = runWorker({ exitCode: 124 });
  await expect(verification).rejects.toBeInstanceOf(WorkerCheckError);
  await expect(verification).rejects.toThrow(
    new WorkerCheckError('worker verification timed out (420-second limit)'),
  );
});

it.each(['SIGTERM', 'SIGKILL'] as const)(
  'maps a killed worker with %s termination metadata to the worker timeout',
  async (closeSignal) => {
    await expect(runWorker({ exitCode: null, closeSignal, killed: true })).rejects.toThrow(
      new WorkerCheckError('worker verification timed out (420-second limit)'),
    );
  },
);

it('maps ETIMEDOUT spawn errors to the worker timeout', async () => {
  const error = Object.assign(new Error('spawn timed out'), { code: 'ETIMEDOUT' });
  await expect(runWorker({ error })).rejects.toThrow(
    new WorkerCheckError('worker verification timed out (420-second limit)'),
  );
});

it.each(['SIGTERM', 'SIGKILL'] as const)(
  'maps killed error metadata with %s to the worker timeout',
  async (signal) => {
    const error = Object.assign(new Error('process terminated'), { killed: true, signal });
    await expect(runWorker({ error })).rejects.toThrow(
      new WorkerCheckError('worker verification timed out (420-second limit)'),
    );
  },
);

it.each([
  [22, 'verification typecheck failed'],
  [23, 'verification lint failed'],
  [24, 'verification tests failed'],
  [1, 'verification process failed'],
] as const)('preserves ordinary worker exit %i handling', async (exitCode, message) => {
  await expect(runWorker({ exitCode })).rejects.toThrow(new WorkerCheckError(message));
});

it('does not describe an unexpected signal as a timeout without killed metadata', async () => {
  await expect(runWorker({ exitCode: null, closeSignal: 'SIGTERM' })).rejects.toThrow(
    new WorkerCheckError('verification process failed'),
  );
});

it('preserves ordinary spawn errors', async () => {
  const error = Object.assign(new Error('spawn podman ENOENT'), { code: 'ENOENT' });
  await expect(runWorker({ error })).rejects.toBe(error);
});

it('does not describe an aborted worker with killed close metadata as a timeout', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    runWorker({
      signal: controller.signal,
      exitCode: null,
      killed: true,
      closeSignal: 'SIGTERM',
    }),
  ).rejects.toThrow(new WorkerCheckError('verification process failed'));
});

it('preserves killed error metadata as an ordinary error when the worker was aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  const error = Object.assign(new Error('The operation was aborted'), {
    code: 'ABORT_ERR',
    killed: true,
    signal: 'SIGTERM',
  });
  await expect(runWorker({ error, signal: controller.signal })).rejects.toBe(error);
});

it('gives full-suite QA 8 GiB, six CPUs, and 2048 PIDs with four bounded sequential shards', async () => {
  const result = await runQa();
  expect(result).toEqual({
    status: 'pass',
    reviewedIntegrationSha: sha,
    commands: QA_FULL_SUITE_COMMANDS,
  });
  expect(mocks.spawn).toHaveBeenCalledTimes(1);
  const args = mocks.spawn.mock.calls[0]![1];
  const script = args[args.indexOf(image) + 2]!;
  expect(mocks.spawn).toHaveBeenCalledWith(
    'podman',
    [
      'run',
      '--pull=never',
      '--rm',
      '-i',
      '--network=none',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit=2048',
      '--memory=8g',
      '--cpus=6',
      '--timeout=2700',
      '--entrypoint=/bin/sh',
      image,
      '-c',
      script,
      '--',
      tree,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  expect(QA_FULL_SUITE_COMMANDS).toEqual([
    'npm run build:plugin-engine',
    'npm run lint',
    'npm run typecheck',
    'npm run build:client',
    boundedTestCommand,
  ]);
  expect(QA_FULL_SUITE_FAILED_STAGE).toBe(boundedTestCommand);
  const heapExport = 'export NODE_OPTIONS=--max-old-space-size=3072';
  expect(script.split('\n')).toContain(heapExport);
  expect(script.indexOf(heapExport)).toBeLessThan(script.indexOf('npm run build:plugin-engine'));
  expect(script.split('\n').filter((line) => line.startsWith('for shard'))).toEqual([
    'for shard in 1/4 2/4 3/4 4/4; do npm test -- --shard="$shard" --minWorkers=1 --maxWorkers=2 || exit 26; done',
  ]);
  expect(script.split('\n').filter((line) => line.startsWith('npm test'))).toEqual([]);
});

it('accepts four passing shard summaries across stdout chunks and flushes the final line', async () => {
  const result = await runQa({
    stdout: [
      passingSummary,
      ' Test Fi',
      'les  2 passed (2)\n      Tests  3 passed | 1 skipped (4)\n',
      ' Test Files  3 passed (3)\n      Tests  5 passed (5)\n Test Files  ',
      '4 passed (4)\n      Tests  6 passed (6)',
    ],
  });
  expect(result).toEqual({
    status: 'pass',
    reviewedIntegrationSha: sha,
    commands: QA_FULL_SUITE_COMMANDS,
  });
});

it.each([1, 2, 3, 4])('reports a completed assertion failure in shard %i', async (shard) => {
  const failingTest = `tests/unit/shard-${shard}.test.ts`;
  const result = await runQa({
    stdout: [
      ...Array.from({ length: shard - 1 }, () => passingSummary),
      ' Test Files  1 failed | 1 passed (2)\n      Te',
      'sts  1 failed | 3 passed (4)',
    ],
    stderr: `FAIL  ${failingTest} > failing assertion\n`,
    exitCode: 26,
  });
  expect(result).toEqual({
    status: 'test_failure',
    reviewedIntegrationSha: sha,
    failedStage: boundedTestCommand,
    failingTests: [failingTest],
  });
});

it('rejects exit 26 after passing shards without a completed failing summary', async () => {
  await expect(
    runQa({
      stdout: [passingSummary, passingSummary, 'Worker exited unexpectedly\n'],
      exitCode: 26,
    }),
  ).rejects.toThrow('full-suite QA tests failed');
});

it('retains an earlier shard error when later stdout summaries pass', async () => {
  await expect(
    runQa({
      stdout: [passingSummary, 'Errors  1 error\n', passingSummary, passingSummary, passingSummary],
    }),
  ).rejects.toThrow('full-suite QA completed test summary missing or invalid');
});
