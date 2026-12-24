import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { postboxChecks, QA_FULL_SUITE_COMMANDS } from '../../src/adapters/worker-checks';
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

it('gives full-suite QA 2048 PIDs, preserves isolation, and bounds Vitest to two workers', async () => {
  const sha = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const image = 'c'.repeat(64);
  const boundedTestCommand = 'npm test -- --minWorkers=1 --maxWorkers=2';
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
  mocks.runGit.mockResolvedValue({ stdout: `${tree}\n` });
  mocks.archive.mockResolvedValue({ stdout: Buffer.from('snapshot archive') });
  mocks.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    child.stdin.resume();
    child.stdin.on('end', () => {
      child.stdout.end(' Test Files  1 passed (1)\n      Tests  1 passed (1)\n');
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  });

  const checks = postboxChecks('/tmp/deps', image, { qaFullSuite: true });
  const result = await checks.verifyQaFullSuite!(slot, sha, new AbortController().signal);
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
      '--memory=5g',
      '--cpus=3',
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
  expect(QA_FULL_SUITE_COMMANDS.filter((command) => command.startsWith('npm test'))).toEqual([
    boundedTestCommand,
  ]);
  expect(script.split('\n').filter((line) => line.startsWith('npm test'))).toEqual([
    `${boundedTestCommand} || exit 26`,
  ]);
});
