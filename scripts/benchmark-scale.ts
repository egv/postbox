import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { collectSourceManifest, type SourceManifest } from '../src/adapters/shared-runner';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';

export interface ScaleBenchmarkOptions {
  completedRuns?: number;
  activeRuns?: number;
  repositoryFiles?: number;
  tasksPerRun?: number;
  queryIterations?: number;
  /** Existing parent directory for the benchmark's disposable directory. */
  tempRoot?: string;
  /** Preserve artifacts on success or failure; storage is still closed. */
  keepTemp?: boolean;
}

interface PhaseMeasurement {
  name:
    | 'seedRuns'
    | 'seedTasks'
    | 'activeRunLookup'
    | 'scopeRunLookup'
    | 'repositoryInitialization'
    | 'worktreeCheckout'
    | 'modification'
    | 'collectSourceManifest';
  operations: number;
  unit: 'runs' | 'tasks' | 'queries' | 'repositories' | 'worktrees' | 'files';
  durationMs: number;
  opsPerSec: number;
  /** Signed change in JS heap usage; garbage collection can make this negative. */
  heapDeltaBytes: number;
}

export interface ScaleBenchmarkReport {
  schemaVersion: 1;
  workload: {
    completedRuns: number;
    activeRuns: number;
    totalRuns: number;
    tasksPerRun: number;
    totalTasks: number;
    repositoryFiles: number;
    modifiedFiles: number;
    scopeCount: number;
    queryIterations: number;
  };
  phases: PhaseMeasurement[];
  queries: { activeRunIds: string[]; scopeRunIds: Record<string, string[]> };
  manifest: SourceManifest;
  /** Removed before resolving unless keptTemp is true. */
  tempDirectory: string;
  keptTemp: boolean;
}

const TENANT = 'scale-benchmark';
const REPOSITORY_ID = '1000';
const SCOPES = ['scope-0', 'scope-1'] as const;
const HISTORY_TIME = '2026-01-01T00:00:00.000Z';
const CUTOFF_TIME = '2026-02-01T00:00:00.000Z';
const ACTIVE_TIME = '2026-03-01T00:00:00.000Z';
const execFileAsync = promisify(execFile);
const suffix = (index: number) => String(index).padStart(6, '0');
const runId = (index: number) => `run-${suffix(index)}`;
const fileContent = (index: number, revision: number) => `file ${index}\nrevision ${revision}\n`;

function count(name: string, value: number, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

/** Git is local-only, with captured output and no inherited hooks, signing or configuration. */
async function git(cwd: string, args: string[]): Promise<string> {
  const nullFile = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const { stdout } = await execFileAsync(
    'git',
    [
      '-c',
      `core.hooksPath=${nullFile}`,
      '-c',
      'core.fsmonitor=false',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'protocol.allow=never',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: nullFile,
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_DATE: HISTORY_TIME,
        GIT_COMMITTER_DATE: HISTORY_TIME,
        LC_ALL: 'C',
      },
    },
  );
  return stdout;
}

/**
 * Offline scale probe. Each run has five tasks by default and belongs to one of
 * two alternating scopes. All tracked files are modified and SHA-256 hashed.
 * Queries use the indexed store APIs behind overview projections, without a daemon.
 * Phases run serially; measurements include their first invocation (no warmup).
 */
export async function runScaleBenchmark(
  options: ScaleBenchmarkOptions = {},
): Promise<ScaleBenchmarkReport> {
  const completedRuns = count('completedRuns', options.completedRuns ?? 250);
  const activeRuns = count('activeRuns', options.activeRuns ?? 10);
  const repositoryFiles = count('repositoryFiles', options.repositoryFiles ?? 1000, 1, 10_000);
  const tasksPerRun = count('tasksPerRun', options.tasksPerRun ?? 5, 1);
  const queryIterations = count('queryIterations', options.queryIterations ?? 100, 1);
  const totalRuns = count('totalRuns', completedRuns + activeRuns);
  const totalTasks = count('totalTasks', totalRuns * tasksPerRun);
  const scopeQueries = count('scopeQueries', queryIterations * SCOPES.length);
  const keptTemp = options.keepTemp === true;
  // Resolve the parent before allocation: collectSourceManifest rejects symlinked roots.
  const parent = await realpath(options.tempRoot ?? tmpdir());
  const tempDirectory = await mkdtemp(join(parent, 'postbox-scale-benchmark-'));
  let storage: SqliteStore | undefined;
  try {
    const store = new SqliteStore(join(tempDirectory, 'benchmark.sqlite'));
    storage = store;
    store.insertTenant({ id: TENANT, name: TENANT, createdAt: HISTORY_TIME });
    const phases: PhaseMeasurement[] = [];
    async function measure<T>(
      name: PhaseMeasurement['name'],
      operations: number,
      unit: PhaseMeasurement['unit'],
      action: () => T | Promise<T>,
    ): Promise<T> {
      const heapBefore = process.memoryUsage().heapUsed;
      const started = performance.now();
      const result = await action();
      const durationMs = Math.max(0, performance.now() - started);
      phases.push({
        name,
        operations,
        unit,
        durationMs,
        opsPerSec: durationMs === 0 ? 0 : (operations * 1000) / durationMs,
        heapDeltaBytes: process.memoryUsage().heapUsed - heapBefore,
      });
      return result;
    }

    await measure('seedRuns', totalRuns, 'runs', () => {
      store.transaction(() => {
        for (let index = 0; index < totalRuns; index++) {
          const id = runId(index);
          const completed = index < completedRuns;
          const timestamp = completed ? HISTORY_TIME : ACTIVE_TIME;
          store.insertCrewRun({
            id,
            tenantId: TENANT,
            brief: `Synthetic run ${index}`,
            workingContext: { repoPath: '/scale-benchmark/repository', isolation: 'worktree' },
            config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
            state: completed ? 'done' : 'executing',
            summary: null,
            createdAt: timestamp,
            updatedAt: timestamp,
          });
          store.putSharedRun({
            tenantId: TENANT,
            runId: id,
            scopeId: SCOPES[index % SCOPES.length]!,
            parentIssueId: `issue-${suffix(index)}`,
            planningAttempt: 0,
            planningState: completed ? 'complete' : 'planned',
            projectionState: 'confirmed',
            taskLabels: {},
            memberIdentities: [],
          });
        }
      });
    });
    await measure('seedTasks', totalTasks, 'tasks', () => {
      store.transaction(() => {
        for (let index = 0; index < totalRuns; index++) {
          const completed = index < completedRuns;
          const timestamp = completed ? HISTORY_TIME : ACTIVE_TIME;
          for (let task = 0; task < tasksPerRun; task++) {
            store.insertTask({
              id: `${runId(index)}-task-${suffix(task)}`,
              tenantId: TENANT,
              crewRunId: runId(index),
              description: `Synthetic task ${task} for run ${index}`,
              dependsOn: [],
              state: completed ? 'completed' : 'ready',
              claimedBy: null,
              attempt: 0,
              createdAt: timestamp,
              updatedAt: timestamp,
            });
          }
        }
      });
    });
    const activeRunIds = await measure('activeRunLookup', queryIterations, 'queries', () => {
      let runs: ReturnType<SqliteStore['listActiveAndRecentCrewRuns']> = [];
      for (let iteration = 0; iteration < queryIterations; iteration++) {
        runs = store.listActiveAndRecentCrewRuns(TENANT, CUTOFF_TIME);
      }
      return runs.map(({ id }) => id);
    });
    const scopeRunIds = await measure('scopeRunLookup', scopeQueries, 'queries', () => {
      const runs: Record<string, ReturnType<SqliteStore['listSharedRunsByScope']>> = {};
      for (let iteration = 0; iteration < queryIterations; iteration++) {
        for (const scope of SCOPES) runs[scope] = store.listSharedRunsByScope(TENANT, scope);
      }
      return Object.fromEntries(
        SCOPES.map((scope) => [scope, runs[scope]!.map(({ runId }) => runId)]),
      );
    });

    const repository = join(tempDirectory, 'repository.git');
    const seed = join(tempDirectory, 'seed');
    const worktree = join(tempDirectory, 'worktree');
    const paths = Array.from({ length: repositoryFiles }, (_, i) => `src/file-${suffix(i)}.txt`);
    const baseRevision = await measure('repositoryInitialization', 1, 'repositories', async () => {
      await mkdir(join(seed, 'src'), { recursive: true });
      await git(tempDirectory, [
        'init',
        '--bare',
        '--template=',
        '--initial-branch=main',
        '--object-format=sha1',
        repository,
      ]);
      for (const [key, value] of [
        ['user.name', 'Scale Benchmark'],
        ['user.email', 'scale-benchmark@localhost'],
        ['core.autocrlf', 'false'],
        ['core.fileMode', 'false'],
      ]) {
        await git(repository, ['config', '--local', key!, value!]);
      }
      for (const [index, path] of paths.entries()) {
        await writeFile(join(seed, path), fileContent(index, 0), { mode: 0o644 });
      }
      // Populate the bare repository directly; no remote, clone, fetch or push is needed.
      await git(repository, [`--work-tree=${seed}`, 'add', '--', 'src']);
      await git(repository, [`--work-tree=${seed}`, 'commit', '-m', 'Synthetic benchmark base']);
      return (await git(repository, ['rev-parse', 'HEAD'])).trim();
    });
    await measure('worktreeCheckout', 1, 'worktrees', async () => {
      await git(repository, ['worktree', 'add', '--detach', worktree, baseRevision]);
    });
    await measure('modification', repositoryFiles, 'files', async () => {
      for (const [index, path] of paths.entries()) {
        await writeFile(join(worktree, path), fileContent(index, 1));
      }
    });
    const manifest = await measure('collectSourceManifest', repositoryFiles, 'files', () =>
      collectSourceManifest(worktree, REPOSITORY_ID, baseRevision, paths),
    );
    return {
      schemaVersion: 1,
      workload: {
        completedRuns,
        activeRuns,
        totalRuns,
        tasksPerRun,
        totalTasks,
        repositoryFiles,
        modifiedFiles: repositoryFiles,
        scopeCount: SCOPES.length,
        queryIterations,
      },
      phases,
      queries: { activeRunIds, scopeRunIds },
      manifest,
      tempDirectory,
      keptTemp,
    };
  } finally {
    try {
      storage?.close();
    } finally {
      if (!keptTemp) await rm(tempDirectory, { recursive: true, force: true });
    }
  }
}

function cliOptions(args: string[]): ScaleBenchmarkOptions {
  const options: ScaleBenchmarkOptions = {};
  const numericFlags = {
    '--completed-runs': 'completedRuns',
    '--active-runs': 'activeRuns',
    '--repository-files': 'repositoryFiles',
    '--tasks-per-run': 'tasksPerRun',
    '--query-iterations': 'queryIterations',
  } as const;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (flag === '--keep-temp') {
      options.keepTemp = true;
    } else if (flag === '--temp-root') {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error('--temp-root requires a path');
      options.tempRoot = value;
    } else if (Object.hasOwn(numericFlags, flag)) {
      const value = args[++index];
      if (!value || !/^\d+$/.test(value)) throw new Error(`${flag} requires an integer`);
      options[numericFlags[flag as keyof typeof numericFlags]] = Number(value);
    } else {
      throw new Error(`Unknown option: ${flag}`);
    }
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const report = await runScaleBenchmark(cliOptions(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`,
    );
    process.exitCode = 1;
  }
}
