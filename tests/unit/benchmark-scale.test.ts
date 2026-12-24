import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  runScaleBenchmark,
  type ScaleBenchmarkOptions,
  type ScaleBenchmarkReport,
} from '../../scripts/benchmark-scale';
import { runGit } from '../../src/adapters/git-guards';
import * as sharedRunner from '../../src/adapters/shared-runner';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const compact = { completedRuns: 25, activeRuns: 3, repositoryFiles: 50 };
const tenant = 'scale-benchmark';
const repositoryId = '1000';
const runIds = Array.from({ length: 28 }, (_, index) => `run-${String(index).padStart(6, '0')}`);
const paths = Array.from(
  { length: 50 },
  (_, index) => `src/file-${String(index).padStart(6, '0')}.txt`,
);
const expectedPhases = [
  ['seedRuns', 28, 'runs'],
  ['seedTasks', 140, 'tasks'],
  ['activeRunLookup', 100, 'queries'],
  ['scopeRunLookup', 200, 'queries'],
  ['repositoryInitialization', 1, 'repositories'],
  ['worktreeCheckout', 1, 'worktrees'],
  ['modification', 50, 'files'],
  ['collectSourceManifest', 50, 'files'],
];
const fetch = vi.fn(() => {
  throw new Error('Scale benchmark must not fetch from the network');
});
let tempRoot: string;

beforeEach(async () => {
  fetch.mockClear();
  vi.stubGlobal('fetch', fetch);
  tempRoot = await mkdtemp(join(await realpath(tmpdir()), 'postbox-scale-test-'));
});

afterEach(async () => {
  try {
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

function expectCompactReport(report: ScaleBenchmarkReport) {
  expect(report.schemaVersion).toBe(1);
  expect(report.workload).toEqual({
    ...compact,
    totalRuns: 28,
    tasksPerRun: 5,
    totalTasks: 140,
    modifiedFiles: 50,
    scopeCount: 2,
    queryIterations: 100,
  });
  expect(report.phases.map(({ name, operations, unit }) => [name, operations, unit])).toEqual(
    expectedPhases,
  );
  for (const phase of report.phases) {
    for (const metric of [phase.durationMs, phase.opsPerSec, phase.heapDeltaBytes]) {
      expect(Number.isFinite(metric)).toBe(true);
    }
    expect(phase.durationMs).toBeGreaterThanOrEqual(0);
    expect(phase.opsPerSec).toBeGreaterThanOrEqual(0);
  }
  expect(report.queries).toEqual({
    activeRunIds: runIds.slice(25).reverse(),
    scopeRunIds: {
      'scope-0': runIds.filter((_, index) => index % 2 === 0),
      'scope-1': runIds.filter((_, index) => index % 2 === 1),
    },
  });
  expect(report.manifest.repositoryId).toBe(repositoryId);
  expect(report.manifest.baseRevision).toMatch(/^[a-f0-9]{40}$/);
  expect(report.manifest.files).toEqual(
    paths.map((path, index) => ({
      path,
      digest: createHash('sha256').update(`file ${index}\nrevision 1\n`).digest('hex'),
      mode: 'file',
    })),
  );
  expect(JSON.parse(JSON.stringify(report))).toEqual(report);
}

describe('scale benchmark', () => {
  it('reports the complete deterministic compact workload using the existing indexed queries', async () => {
    const active = vi.spyOn(SqliteStore.prototype, 'listActiveAndRecentCrewRuns');
    const scoped = vi.spyOn(SqliteStore.prototype, 'listSharedRunsByScope');
    const broadRuns = vi.spyOn(SqliteStore.prototype, 'listCrewRuns');
    const broadSharedRuns = vi.spyOn(SqliteStore.prototype, 'listSharedRuns');
    const seedRuns = vi.spyOn(SqliteStore.prototype, 'insertCrewRun');
    const seedTasks = vi.spyOn(SqliteStore.prototype, 'insertTask');
    const manifest = vi.spyOn(sharedRunner, 'collectSourceManifest');
    const close = vi.spyOn(SqliteStore.prototype, 'close');

    const first = await runScaleBenchmark({ ...compact, tempRoot });
    expectCompactReport(first);
    expect(first.keptTemp).toBe(false);
    expect(await readdir(tempRoot)).toEqual([]);
    expect(active).toHaveBeenCalledTimes(100);
    expect(active.mock.calls.every(([tenantId]) => tenantId === tenant)).toBe(true);
    expect(scoped).toHaveBeenCalledTimes(200);
    expect(scoped.mock.calls.filter(([, scopeId]) => scopeId === 'scope-0')).toHaveLength(100);
    expect(scoped.mock.calls.filter(([, scopeId]) => scopeId === 'scope-1')).toHaveLength(100);
    expect(scoped.mock.calls.every(([tenantId]) => tenantId === tenant)).toBe(true);
    expect(seedRuns).toHaveBeenCalledTimes(28);
    expect(seedTasks).toHaveBeenCalledTimes(140);
    expect(manifest).toHaveBeenCalledTimes(1);
    expect(manifest).toHaveBeenCalledWith(
      join(first.tempDirectory, 'worktree'),
      repositoryId,
      first.manifest.baseRevision,
      paths,
    );
    expect(close).toHaveBeenCalledTimes(1);
    expect(broadRuns).not.toHaveBeenCalled();
    expect(broadSharedRuns).not.toHaveBeenCalled();

    const second = await runScaleBenchmark({ ...compact, tempRoot });
    expectCompactReport(second);
    expect(second.workload).toEqual(first.workload);
    expect(second.queries).toEqual(first.queries);
    expect(second.manifest).toEqual(first.manifest);
    expect(seedRuns.mock.calls.slice(28)).toEqual(seedRuns.mock.calls.slice(0, 28));
    expect(seedTasks.mock.calls.slice(140)).toEqual(seedTasks.mock.calls.slice(0, 140));
    expect(close).toHaveBeenCalledTimes(2);
    expect(await readdir(tempRoot)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps real SQLite, bare Git and worktree artifacts only when requested, closing storage', async () => {
    const close = vi.spyOn(SqliteStore.prototype, 'close');
    const report = await runScaleBenchmark({ ...compact, tempRoot, keepTemp: true });
    expectCompactReport(report);
    expect(report.keptTemp).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(await readdir(tempRoot)).toHaveLength(1);
    const databasePath = join(report.tempDirectory, 'benchmark.sqlite');
    expect((await readFile(databasePath)).subarray(0, 16).toString()).toBe('SQLite format 3\0');
    const store = new SqliteStore(databasePath);
    try {
      const runs = store.listCrewRuns(tenant);
      expect(runs.filter(({ state }) => state === 'done')).toHaveLength(25);
      expect(runs.filter(({ state }) => state === 'executing')).toHaveLength(3);
      expect(runs.flatMap(({ id }) => store.listTasks(id))).toHaveLength(140);
      for (const run of runs) {
        const tasks = store.listTasks(run.id);
        expect(tasks.map(({ id }) => id)).toEqual(
          Array.from(
            { length: 5 },
            (_, index) => `${run.id}-task-${String(index).padStart(6, '0')}`,
          ),
        );
        expect(tasks.every((task) => task.tenantId === tenant && task.crewRunId === run.id)).toBe(
          true,
        );
      }
    } finally {
      store.close();
    }
    expect(
      (
        await runGit(join(report.tempDirectory, 'repository.git'), [
          'rev-parse',
          '--is-bare-repository',
        ])
      ).stdout.trim(),
    ).toBe('true');
    const worktree = join(report.tempDirectory, 'worktree');
    expect((await runGit(worktree, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(
      report.manifest.baseRevision,
    );
    expect((await runGit(worktree, ['ls-files', '-z'])).stdout.split('\0').filter(Boolean)).toEqual(
      paths,
    );
    for (const [index, path] of paths.entries()) {
      expect(await readFile(join(worktree, path), 'utf8')).toBe(`file ${index}\nrevision 1\n`);
    }
  });

  it.each([false, true])('closes storage after a late failure (keepTemp=%s)', async (keepTemp) => {
    const close = vi.spyOn(SqliteStore.prototype, 'close');
    let failedWorktree: string | undefined;
    vi.spyOn(sharedRunner, 'collectSourceManifest').mockImplementationOnce(async (worktree) => {
      failedWorktree = worktree;
      expect((await stat(join(worktree, '.git'))).isFile()).toBe(true);
      expect(await readFile(join(worktree, paths[0]!), 'utf8')).toBe('file 0\nrevision 1\n');
      throw new Error('injected manifest failure');
    });
    await expect(runScaleBenchmark({ ...compact, tempRoot, keepTemp })).rejects.toThrow(
      'injected manifest failure',
    );
    expect(failedWorktree).toBeDefined();
    expect(close).toHaveBeenCalledTimes(1);
    expect(await readdir(tempRoot)).toHaveLength(keepTemp ? 1 : 0);
    if (keepTemp) {
      expect((await stat(failedWorktree!)).isDirectory()).toBe(true);
    } else {
      await expect(stat(failedWorktree!)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it.each<ScaleBenchmarkOptions>([
    { completedRuns: -1 },
    { activeRuns: 1.5 },
    { repositoryFiles: 0 },
    { repositoryFiles: 10001 },
    { tasksPerRun: 0 },
    { queryIterations: Infinity },
  ])('rejects invalid counts without leaving directories: %j', async (invalid) => {
    await expect(runScaleBenchmark({ ...compact, ...invalid, tempRoot })).rejects.toThrow();
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it('prints only a JSON report from the guarded CLI', async () => {
    const script = fileURLToPath(new URL('../../scripts/benchmark-scale.ts', import.meta.url));
    const env = { ...process.env };
    delete env.FORCE_COLOR;
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        'tsx',
        script,
        '--completed-runs',
        '25',
        '--active-runs',
        '3',
        '--repository-files',
        '50',
        '--temp-root',
        tempRoot,
      ],
      {
        cwd: fileURLToPath(new URL('../../', import.meta.url)),
        env,
        timeout: 20_000,
        maxBuffer: 1024 * 1024,
      },
    );
    expect(stderr).toBe('');
    const report = JSON.parse(stdout) as ScaleBenchmarkReport;
    expectCompactReport(report);
    expect(report.keptTemp).toBe(false);
    expect(await readdir(tempRoot)).toEqual([]);
  });
});
