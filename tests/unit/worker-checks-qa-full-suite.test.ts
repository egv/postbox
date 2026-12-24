import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  postboxChecks,
  QA_FULL_SUITE_COMMANDS,
  QA_FULL_SUITE_FAILED_STAGE,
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
  baseSha: sha,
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
