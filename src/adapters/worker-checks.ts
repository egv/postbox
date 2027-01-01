import { execFile, spawn, type ExecFileException } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { runGit, validSha } from './git-guards';
import type { WorktreeSlot } from './worktree-slots';

export const QA_FULL_SUITE_COMMANDS = [
  'npm run build:plugin-engine',
  'npm run lint',
  'npm run typecheck',
  'npm run build:client',
  'npm test -- --minWorkers=1 --maxWorkers=2',
] as const;

export const QA_FULL_SUITE_FAILED_STAGE = QA_FULL_SUITE_COMMANDS[4];
export const QA_FULL_SUITE_TIMEOUT_SECONDS = 2700;
const QA_FULL_SUITE_SPAWN_TIMEOUT_MS = QA_FULL_SUITE_TIMEOUT_SECONDS * 1000;
const QA_FULL_SUITE_DEFAULT_KILL_GRACE_MS = 5_000;
const MAX_LINE_BYTES = 4096;
const MAX_FAILING_TESTS = 50;
const SAFE_TEST_PATH = /^(?:bb-plugin-postbox\/)?tests\/[\w./-]+\.test\.ts$/;
const WORKER_TIMEOUT_SECONDS = 900;
const WORKER_TIMEOUT_MESSAGE = `worker verification timed out (${WORKER_TIMEOUT_SECONDS}-second limit)`;
const FULL_SUITE_ONLY_TEST = 'tests/integration/shared-026.recovery.test.ts';
const ANSI_ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const SUMMARY_LINE = /^\s*(Test Files|Tests)\s+(.+?)\s*\((\d+)\)\s*$/;
const ERRORS_SUMMARY = /^\s*Errors\s+(\d+)\s+errors?\b/;
const FAIL_FILE_LINE = /^\s*FAIL\s+(?:\|[^|]+\|\s+)?([^\s>]+)(?:\s*>|\s|$)/;

const QA_FULL_SUITE_SCRIPT = [
  'set -eu',
  'mkdir source && cd source',
  'tar -xf -',
  'git init -q',
  'git add -f --all',
  '[ "$(git write-tree)" = "$1" ] || exit 20',
  'for root in . bb-plugin-postbox; do',
  '  [ ! -L "$root" ] || exit 21',
  '  [ -d "$root" ] || exit 21',
  '  [ ! -L "$root/package.json" ] && [ -f "$root/package.json" ] || exit 21',
  '  [ ! -L "$root/package-lock.json" ] && [ -f "$root/package-lock.json" ] || exit 21',
  '  [ ! -e "$root/node_modules" ] && [ ! -L "$root/node_modules" ] || exit 21',
  '  cmp "$root/package-lock.json" "/deps/$root/package-lock.json" || exit 21',
  '  cmp "$root/package.json" "/deps/$root/package.json" || exit 21',
  'done',
  'for root in . bb-plugin-postbox; do',
  '  cp -a --no-preserve=ownership "/deps/$root/node_modules" "$root/" || exit 21',
  'done',
  'export NODE_OPTIONS=--max-old-space-size=4096',
  'npm run build:plugin-engine || exit 22',
  'npm run lint || exit 23',
  'npm run typecheck || exit 24',
  'npm run build:client || exit 25',
  'for shard in 1/4 2/4 3/4 4/4; do npm test -- --shard="$shard" --minWorkers=1 --maxWorkers=2 || exit 26; done',
].join('\n');

export interface QaFullSuitePassResult {
  status: 'pass';
  reviewedIntegrationSha: string;
  commands: readonly string[];
}

export interface QaFullSuiteAssertionFailureResult {
  status: 'test_failure';
  reviewedIntegrationSha: string;
  failedStage: typeof QA_FULL_SUITE_FAILED_STAGE;
  failingTests: readonly string[];
}

export type QaFullSuiteResult = QaFullSuitePassResult | QaFullSuiteAssertionFailureResult;

export interface QaFullSuiteOptions {
  onOutputDigest?: (digest: string) => void;
  /** Optional bounded override (clamped to <= 45min). */
  timeoutMs?: number;
  /** Optional bounded SIGTERM -> SIGKILL grace override (clamped to <= 5s). */
  killGraceMs?: number;
}

export interface PostboxChecksOptions {
  qaFullSuite?: boolean;
}

export interface WorkerChecks {
  prepare(slot: WorktreeSlot): Promise<void>;
  verify(slot: WorktreeSlot, sha: string, context: string, signal: AbortSignal): Promise<void>;
  verifyQaFullSuite?(
    slot: WorktreeSlot,
    sha: string,
    signal: AbortSignal,
    options?: QaFullSuiteOptions,
  ): Promise<QaFullSuiteResult>;
}

export class WorkerCheckError extends Error {}

const checkErrors: Record<number, string> = {
  20: 'verification snapshot mismatch',
  21: 'verification dependencies mismatch',
  22: 'verification typecheck failed',
  23: 'verification lint failed',
  24: 'verification tests failed',
  124: WORKER_TIMEOUT_MESSAGE,
};

const qaFullSuiteErrors: Record<number, string> = {
  20: 'verification snapshot mismatch',
  21: 'verification dependencies mismatch',
  22: 'full-suite QA build:plugin-engine failed',
  23: 'full-suite QA lint failed',
  24: 'full-suite QA typecheck failed',
  25: 'full-suite QA build:client failed',
  26: 'full-suite QA tests failed',
  124: 'full-suite QA timed out',
};

export function isSafeQaTestPath(path: string): boolean {
  return (
    SAFE_TEST_PATH.test(path) &&
    !path.includes('..') &&
    !path.includes('//') &&
    !path.includes('/./') &&
    !path.startsWith('./') &&
    path.length <= 240
  );
}

function normalizeSafeTestPath(raw: string): string | undefined {
  if (raw.includes('..')) return undefined;
  let normalized = raw.replaceAll('\\', '/').replace(/\/+/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  while (normalized.includes('/./')) normalized = normalized.replaceAll('/./', '/');
  normalized = normalized.replace(/\/+/g, '/');
  return isSafeQaTestPath(normalized) ? normalized : undefined;
}

interface VitestCountSummary {
  seen: boolean;
  valid: boolean;
  failed: number;
  passed: number;
  skipped: number;
  todo: number;
  total: number;
}

interface VitestRunSummary {
  testFiles: VitestCountSummary;
  tests: VitestCountSummary;
  unhandledErrors: number;
  failingTests: Set<string>;
}

const emptyCounts = (): VitestCountSummary => ({
  seen: false,
  valid: false,
  failed: 0,
  passed: 0,
  skipped: 0,
  todo: 0,
  total: 0,
});

function parseSummaryCounts(rawBody: string, rawTotal: string): VitestCountSummary {
  const total = Number(rawTotal);
  const result: VitestCountSummary = { ...emptyCounts(), seen: true, total };
  if (!Number.isSafeInteger(total) || total <= 0) return result;
  const seenStates = new Set<string>();
  for (const part of rawBody.split('|')) {
    const match = /^\s*(\d+)\s+(failed|passed|skipped|todo)\s*$/.exec(part);
    if (!match) return result;
    const count = Number(match[1]);
    const state = match[2] as 'failed' | 'passed' | 'skipped' | 'todo';
    if (!Number.isSafeInteger(count) || seenStates.has(state)) return result;
    seenStates.add(state);
    result[state] = count;
  }
  if (seenStates.size === 0) return result;
  result.valid = result.failed + result.passed + result.skipped + result.todo === total;
  return result;
}

function createBoundedLineScanner(summary: VitestRunSummary) {
  let buf = '';
  let overflow = false;

  const inspectLine = (rawLine: string) => {
    const line = rawLine.replace(ANSI_ESCAPE, '').replace(/\r$/, '');
    const summaryMatch = SUMMARY_LINE.exec(line);
    if (summaryMatch) {
      const parsed = parseSummaryCounts(summaryMatch[2]!, summaryMatch[3]!);
      if (summaryMatch[1] === 'Test Files') summary.testFiles = parsed;
      else summary.tests = parsed;
      return;
    }
    const errorsMatch = ERRORS_SUMMARY.exec(line);
    if (errorsMatch) {
      const count = Number(errorsMatch[1]);
      if (Number.isSafeInteger(count) && count > 0) summary.unhandledErrors += count;
      return;
    }
    const failMatch = FAIL_FILE_LINE.exec(line);
    if (failMatch && summary.failingTests.size < MAX_FAILING_TESTS) {
      const safe = normalizeSafeTestPath(failMatch[1]!);
      if (safe) summary.failingTests.add(safe);
    }
  };

  return {
    push(chunk: Buffer) {
      const text = chunk.toString('utf8');
      let start = 0;
      for (;;) {
        const nl = text.indexOf('\n', start);
        if (nl === -1) break;
        if (!overflow) {
          const piece = text.slice(start, nl);
          if (buf.length + piece.length <= MAX_LINE_BYTES) inspectLine(buf + piece);
        }
        buf = '';
        overflow = false;
        start = nl + 1;
      }
      if (!overflow && start < text.length) {
        const rest = text.slice(start);
        if (buf.length + rest.length <= MAX_LINE_BYTES) buf += rest;
        else {
          buf = '';
          overflow = true;
        }
      }
    },
    flush() {
      if (!overflow && buf.length > 0) inspectLine(buf);
      buf = '';
      overflow = false;
    },
  };
}

function hasCompletedPassingRun(summary: VitestRunSummary): boolean {
  return (
    summary.testFiles.seen &&
    summary.testFiles.valid &&
    summary.tests.seen &&
    summary.tests.valid &&
    summary.testFiles.failed === 0 &&
    summary.tests.failed === 0 &&
    summary.testFiles.passed > 0 &&
    summary.tests.passed > 0 &&
    summary.failingTests.size === 0 &&
    summary.unhandledErrors === 0
  );
}

function extractCompletedAssertionFailure(
  sha: string,
  summary: VitestRunSummary,
): QaFullSuiteAssertionFailureResult | undefined {
  if (
    summary.testFiles.seen &&
    summary.testFiles.valid &&
    summary.tests.seen &&
    summary.tests.valid &&
    summary.testFiles.failed > 0 &&
    summary.tests.failed > 0 &&
    summary.unhandledErrors === 0 &&
    summary.failingTests.size >= 1 &&
    summary.failingTests.size <= Math.min(summary.testFiles.failed, MAX_FAILING_TESTS)
  ) {
    return {
      status: 'test_failure',
      reviewedIntegrationSha: sha,
      failedStage: QA_FULL_SUITE_FAILED_STAGE,
      failingTests: [...summary.failingTests].sort(),
    };
  }
  return undefined;
}

/** Opt-in Postbox repository profile. Only operator-installed dependencies and a local image ID. */
export function postboxChecks(
  root: string,
  image: string,
  options?: PostboxChecksOptions,
): WorkerChecks {
  if (!isAbsolute(root) || !/^[0-9a-f]{64}$/.test(image))
    throw new Error(
      'Postbox checks require an absolute dependencies root and a pinned Podman image ID',
    );
  const checks: WorkerChecks = {
    async prepare(slot) {
      for (const dir of ['.', 'bb-plugin-postbox']) {
        const source = join(root, dir);
        const dest = join(slot.path, dir);
        if ((await realpath(dest)) !== dest)
          throw new WorkerCheckError('dependencies path mismatch');
        for (const name of ['package.json', 'package-lock.json']) {
          const manifest = join(dest, name);
          if (
            !(await lstat(manifest)).isFile() ||
            !(await readFile(manifest)).equals(await readFile(join(source, name)))
          )
            throw new WorkerCheckError('dependencies manifest mismatch');
        }
        const modules = join(dest, 'node_modules');
        if (!(await lstat(join(source, 'node_modules'))).isDirectory())
          throw new WorkerCheckError('dependencies source invalid');
        // Never link a provider-writable slot back into the installation.
        await cp(join(source, 'node_modules'), modules, {
          recursive: true,
          verbatimSymlinks: true,
          force: false,
          errorOnExist: true,
        });
      }
    },
    async verify(slot, sha, context, signal) {
      if (!validSha(sha)) throw new WorkerCheckError('verification revision invalid');
      const cwd = slot.repositoryPath;
      const tree = (await runGit(cwd, ['rev-parse', `${sha}^{tree}`])).stdout.trim();
      const delta = (
        await runGit(cwd, ['diff', '--name-only', '-z', '--diff-filter=ACMR', slot.baseSha, sha])
      ).stdout.split('\0');
      const taskContext = context
        .split(/\r?\n/)
        .filter((line) => !/^[\s*>#-]*Required test suite\b/i.test(line))
        .join('\n');
      const requestedTests = (
        taskContext.match(/(?:bb-plugin-postbox\/)?tests\/[\w./-]+\.test\.ts\b/g) ?? []
      ).filter((name) => name !== FULL_SUITE_ONLY_TEST);
      // Context can contain full-suite QA instructions. Changed tests always take
      // precedence, including recovery coverage that is too broad for context alone.
      const tests = new Set([
        ...delta.filter((name) => name.endsWith('.test.ts')),
        ...requestedTests,
      ]);
      if ([...tests].some((name) => !SAFE_TEST_PATH.test(name) || name.includes('..')))
        throw new WorkerCheckError('verification test path invalid');
      // Do not mount the checkout, Git metadata, runner state or host credentials. The
      // image verifies the extracted tree ID before running any repository code.
      const { stdout } = await promisify(execFile)('git', ['archive', '--format=tar', sha], {
        cwd,
        signal,
        encoding: 'buffer',
        maxBuffer: 128 * 1024 * 1024,
        timeout: 30_000,
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      });
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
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
            `--timeout=${WORKER_TIMEOUT_SECONDS}`,
            image,
            tree,
            ...tests,
          ],
          { signal, timeout: 930_000, stdio: ['pipe', 'ignore', 'ignore'] },
        );
        child.stdin.on('error', () => {
          /* Child exit is authoritative. */
        });
        const isTimeoutTermination = (
          killed: boolean | undefined,
          terminationSignal: NodeJS.Signals | null | undefined,
        ) =>
          !signal.aborted &&
          killed === true &&
          (terminationSignal === 'SIGTERM' || terminationSignal === 'SIGKILL');
        child.on('error', (error: ExecFileException) => {
          if (
            !signal.aborted &&
            (error.code === 124 ||
              error.code === 'ETIMEDOUT' ||
              isTimeoutTermination(error.killed, error.signal))
          )
            reject(new WorkerCheckError(WORKER_TIMEOUT_MESSAGE));
          else reject(error);
        });
        child.on('close', (code, closeSignal) => {
          if (code === 0) resolve();
          else
            reject(
              new WorkerCheckError(
                isTimeoutTermination(child.killed, closeSignal)
                  ? WORKER_TIMEOUT_MESSAGE
                  : (checkErrors[code ?? -1] ?? 'verification process failed'),
              ),
            );
        });
        child.stdin.end(stdout);
      });
    },
  };

  if (options?.qaFullSuite === true) {
    checks.verifyQaFullSuite = async (slot, sha, signal, runOptions) => {
      if (!validSha(sha)) throw new WorkerCheckError('verification revision invalid');
      if (signal.aborted) throw new WorkerCheckError('full-suite QA cancelled');
      const cwd = slot.repositoryPath;
      const tree = (await runGit(cwd, ['rev-parse', `${sha}^{tree}`])).stdout.trim();
      if (!/^[0-9a-f]{40,64}$/.test(tree))
        throw new WorkerCheckError('verification snapshot mismatch');
      let archive: Buffer;
      try {
        const { stdout } = await promisify(execFile)('git', ['archive', '--format=tar', sha], {
          cwd,
          signal,
          encoding: 'buffer',
          maxBuffer: 128 * 1024 * 1024,
          timeout: 30_000,
          env: {
            PATH: process.env.PATH,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
          },
        });
        archive = stdout;
      } catch {
        throw new WorkerCheckError(
          signal.aborted ? 'full-suite QA cancelled' : 'full-suite QA archive failed',
        );
      }

      const effectiveTimeoutMs =
        runOptions?.timeoutMs !== undefined &&
        Number.isFinite(runOptions.timeoutMs) &&
        runOptions.timeoutMs > 0
          ? Math.min(runOptions.timeoutMs, QA_FULL_SUITE_SPAWN_TIMEOUT_MS)
          : QA_FULL_SUITE_SPAWN_TIMEOUT_MS;
      const effectiveKillGraceMs =
        runOptions?.killGraceMs !== undefined &&
        Number.isFinite(runOptions.killGraceMs) &&
        runOptions.killGraceMs > 0
          ? Math.min(runOptions.killGraceMs, QA_FULL_SUITE_DEFAULT_KILL_GRACE_MS)
          : QA_FULL_SUITE_DEFAULT_KILL_GRACE_MS;

      const outputHash = createHash('sha256');
      const summary: VitestRunSummary = {
        testFiles: emptyCounts(),
        tests: emptyCounts(),
        unhandledErrors: 0,
        failingTests: new Set<string>(),
      };
      const stdoutScanner = createBoundedLineScanner(summary);
      const stderrScanner = createBoundedLineScanner(summary);

      const onChunk = (chunk: Buffer, scanner: ReturnType<typeof createBoundedLineScanner>) => {
        if (chunk.length === 0) return;
        outputHash.update(chunk);
        runOptions?.onOutputDigest?.(outputHash.copy().digest('hex'));
        scanner.push(chunk);
      };

      return new Promise<QaFullSuiteResult>((resolve, reject) => {
        let settled = false;
        let terminationReason: 'cancelled' | 'timeout' | undefined;
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const child = spawn(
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
            `--timeout=${QA_FULL_SUITE_TIMEOUT_SECONDS}`,
            '--entrypoint=/bin/sh',
            image,
            '-c',
            QA_FULL_SUITE_SCRIPT,
            '--',
            tree,
          ],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        );

        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(outerTimer);
          if (killTimer) clearTimeout(killTimer);
          signal.removeEventListener('abort', onAbort);
          fn();
        };

        const terminate = (reason: 'cancelled' | 'timeout') => {
          if (settled || terminationReason) return;
          terminationReason = reason;
          clearTimeout(outerTimer);
          const errorMessage =
            reason === 'cancelled' ? 'full-suite QA cancelled' : 'full-suite QA timed out';
          try {
            child.kill('SIGTERM');
          } catch {
            /* Process may already have exited. */
          }
          killTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              /* Process may already have exited. */
            }
            child.stdin.destroy();
            child.stdout.destroy();
            child.stderr.destroy();
            finish(() => reject(new WorkerCheckError(errorMessage)));
          }, effectiveKillGraceMs);
          killTimer.unref?.();
        };

        const onAbort = () => terminate('cancelled');
        const outerTimer = setTimeout(() => terminate('timeout'), effectiveTimeoutMs);
        outerTimer.unref?.();
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }

        child.stdout.on('data', (chunk: Buffer) => onChunk(chunk, stdoutScanner));
        child.stderr.on('data', (chunk: Buffer) => onChunk(chunk, stderrScanner));
        child.stdin.on('error', () => {
          /* Child exit is authoritative. */
        });
        child.stdout.on('error', () => {
          /* Child exit is authoritative. */
        });
        child.stderr.on('error', () => {
          /* Child exit is authoritative. */
        });
        child.on('error', () => {
          finish(() => {
            if (terminationReason === 'cancelled' || signal.aborted)
              reject(new WorkerCheckError('full-suite QA cancelled'));
            else if (terminationReason === 'timeout')
              reject(new WorkerCheckError('full-suite QA timed out'));
            else reject(new WorkerCheckError('full-suite QA process failed'));
          });
        });
        child.on('close', (code, closeSignal) => {
          stdoutScanner.flush();
          stderrScanner.flush();
          finish(() => {
            if (terminationReason === 'cancelled' || signal.aborted) {
              reject(new WorkerCheckError('full-suite QA cancelled'));
              return;
            }
            if (terminationReason === 'timeout') {
              reject(new WorkerCheckError('full-suite QA timed out'));
              return;
            }
            if (closeSignal !== null) {
              reject(new WorkerCheckError('full-suite QA process terminated'));
              return;
            }
            if (code === 0) {
              if (!hasCompletedPassingRun(summary)) {
                reject(
                  new WorkerCheckError('full-suite QA completed test summary missing or invalid'),
                );
                return;
              }
              resolve({
                status: 'pass',
                reviewedIntegrationSha: sha,
                commands: [...QA_FULL_SUITE_COMMANDS],
              });
              return;
            }
            if (code === 26) {
              const failure = extractCompletedAssertionFailure(sha, summary);
              if (failure) {
                resolve(failure);
                return;
              }
            }
            reject(
              new WorkerCheckError(qaFullSuiteErrors[code ?? -1] ?? 'full-suite QA process failed'),
            );
          });
        });
        child.stdin.end(archive);
      });
    };
  }

  return checks;
}
