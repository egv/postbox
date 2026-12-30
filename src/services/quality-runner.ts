import { execFile, spawn, type ExecFileOptions } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { redFlagsToReviewFindings, scanDiffForRedFlags } from '../domain/red-flags';
import type { CrewQualityCheckConfig } from '../domain/types';
import type { RedFlagAdvisory, RedFlagCode } from '../domain/wave1-types';

const MAX_REPORT_BYTES = 8 * 1024 * 1024;
const MAX_DIFF_BYTES = 2 * MAX_REPORT_BYTES;
export const MAX_QUALITY_TIMEOUT_MS = 300_000;

export interface QualityAdvisory {
  rule: string;
  file: string;
  line?: number;
  summary: string;
  redFlag: boolean;
  severity: 'P3';
}

export interface QualityReport {
  runId: string;
  taskId: string;
  attempt: number;
  scannerStatus: 'ok' | 'runner_failed';
  advisories: QualityAdvisory[];
  redFlags: RedFlagAdvisory[];
}

export interface QualityCheckInput {
  runId: string;
  taskId: string;
  attempt: number;
  workspace: string;
  baseSha?: string | null;
  reservedPaths?: readonly string[];
  qualityCheck?: CrewQualityCheckConfig;
  /** Authority resolved separately from the repository's configuration. */
  allowRepoQualityCommands?: boolean;
  /** Recheck an existing grant when the command reaches the front of the workspace queue. */
  checkRepoQualityTrust?: () => boolean;
}

export function qualityAdvisoryKey(advisory: QualityAdvisory): string {
  return JSON.stringify([advisory.file, advisory.line ?? null, advisory.rule, advisory.summary]);
}

export function formatQualityReviewContext(report: QualityReport): string {
  const advisories = new Map(report.advisories.map((item) => [qualityAdvisoryKey(item), item]));
  if (!advisories.size) return '';
  const markdown = (text: string) =>
    text.replace(/\s+/gu, ' ').replace(/[\\`*_\[\]<>~&]/gu, '\\$&');
  const bullets = [...advisories.values()].map(({ file, line, rule, summary, redFlag }) => {
    const location = line === undefined ? file : `${file}:${line}`;
    const label = redFlag && !summary.startsWith('RED FLAG ') ? 'RED FLAG ' : '';
    return `- **P3** ${markdown(location)} (${markdown(rule)}) — ${label}${markdown(summary)}`;
  });
  return [
    '## Engine quality advisories',
    '',
    'Engine quality advisories are non-blocking P3 findings. Raise a P1 or P2 when a RED FLAG reflects a confirmed defect.',
    '',
    ...bullets,
  ].join('\n');
}

export function isQualityWorkspacePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.trim() !== '' &&
    !isAbsolute(path) &&
    !/^[a-z]:|[\\\r\n\t\0]/i.test(path) &&
    !path.split('/').includes('..') &&
    path.split('/').some((segment) => segment !== '' && segment !== '.')
  );
}

function inspectFile(workspace: string, name: string) {
  if (!isQualityWorkspacePath(name)) throw new Error('unsafe quality file path');
  const path = join(workspace, name);
  const ancestors = relative(workspace, dirname(path)).split('/').filter(Boolean);
  try {
    let directory = workspace;
    for (const segment of ancestors) {
      directory = join(directory, segment);
      if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory)
        throw new Error('unsafe quality file ancestor');
    }
    const stat = lstatSync(path);
    if (!stat.isFile() || realpathSync(path) !== path) throw new Error('unsafe quality file');
    return { path, stat };
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return undefined;
    throw err;
  }
}

function readQualityFile(workspace: string, name: string): string | undefined {
  const entry = inspectFile(workspace, name);
  if (!entry) return undefined;
  if (entry.stat.size > MAX_REPORT_BYTES) throw new Error('quality file exceeds byte limit');
  const fd = openSync(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== entry.stat.dev ||
      opened.ino !== entry.stat.ino ||
      opened.size !== entry.stat.size ||
      realpathSync(entry.path) !== entry.path
    ) {
      throw new Error('quality file changed while opening');
    }
    const bytes = Buffer.alloc(opened.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const got = readSync(fd, bytes, count, bytes.length - count, null);
      if (!got) break;
      count += got;
    }
    if (count !== opened.size) throw new Error('quality file changed while reading');
    return bytes.toString('utf8', 0, count);
  } finally {
    closeSync(fd);
  }
}

function capture(
  command: string,
  args: string[],
  options: ExecFileOptions,
): Promise<string | null> {
  return new Promise((resolve) => {
    const child = execFile(
      command,
      args,
      { ...options, encoding: 'utf8', killSignal: 'SIGKILL', shell: false },
      (error, stdout) => resolve(error ? null : String(stdout)),
    );
    child.stdin?.end();
  });
}

function git(workspace: string, args: string[]): Promise<string | null> {
  return capture('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd: workspace,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_COMMON_DIR: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_CEILING_DIRECTORIES: dirname(workspace),
      GIT_LITERAL_PATHSPECS: '1',
      GIT_NO_LAZY_FETCH: '1',
      GIT_OPTIONAL_LOCKS: '0',
    },
    timeout: 2000,
    maxBuffer: MAX_DIFF_BYTES,
  });
}

function addedFileDiff(file: string, content: string): string {
  if (!content || content.includes('\0')) return '';
  const lines = content.replace(/\n$/, '').split('\n');
  return `--- /dev/null\n+++ ${JSON.stringify(`b/${file}`)}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`;
}

async function collectDiff(
  workspace: string,
  { baseSha, reservedPaths }: QualityCheckInput,
): Promise<string> {
  const paths = reservedPaths
    ?.map((path) => (isAbsolute(path) ? relative(workspace, path) : path))
    .filter(isQualityWorkspacePath);
  if (paths?.length === 0) return '';
  const scope = ['--', ...(paths ?? [])];
  const base = baseSha && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(baseSha) ? baseSha : 'HEAD';
  const diffArgs = [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--ignore-submodules=all',
    '--src-prefix=a/',
    '--dst-prefix=b/',
  ];
  const [baseDiff, untracked] = await Promise.all([
    git(workspace, [...diffArgs, base, ...scope]),
    git(workspace, [
      'ls-files',
      '-z',
      '--others',
      ...(paths ? [] : ['--exclude-standard']),
      ...scope,
    ]),
  ]);
  let tracked = baseDiff;
  if (tracked === null && untracked !== null) {
    if (base !== 'HEAD') tracked = await git(workspace, [...diffArgs, 'HEAD', ...scope]);
    if (tracked === null) tracked = await git(workspace, [...diffArgs, '--cached', ...scope]);
  }
  const files = new Set([
    ...(untracked?.split('\0').filter(isQualityWorkspacePath) ?? []),
    ...(tracked === null ? (paths ?? []) : []),
  ]);
  const diffs = tracked ? [tracked] : [];
  let bytes = Buffer.byteLength(tracked ?? '');
  for (const file of files) {
    if (bytes >= MAX_DIFF_BYTES) break;
    try {
      const content = readQualityFile(workspace, file);
      if (content === undefined) continue;
      const diff = addedFileDiff(file, content);
      bytes += Buffer.byteLength(diff);
      if (bytes <= MAX_DIFF_BYTES) diffs.push(diff);
    } catch {
      // A missing, binary or inaccessible reservation has no reliable text snapshot.
    }
  }
  return diffs.join('\n');
}

const builtInRules: Record<RedFlagCode, string> = {
  SKIPPED_OR_FOCUSED_TEST: 'tamper/skipped-test',
  TYPE_OR_LINT_SUPPRESSION: 'tamper/suppression-comment',
  EMPTY_CATCH_OR_SWALLOWED_ERROR: 'tamper/swallowed-error',
  NEW_SOURCE_WITHOUT_TESTS: 'tamper/no-tests-touched',
  SUSPECTED_SECRET_LITERAL: 'secret/suspected-literal',
  SECRET_LEAK_DETECTED: 'secret/leak-detected',
  UNSAFE_CLOSURE_KEYWORD: 'git/unsafe-closure-keyword',
  CUSTOM_QUALITY_CHECK_WARNING: 'quality/custom',
};

function advisory(
  rule: string,
  file: string,
  line: number | null,
  summary: string,
  flagged = false,
): QualityAdvisory {
  const redFlag =
    rule !== 'tamper/no-tests-touched' &&
    (flagged || rule.startsWith('tamper/') || rule.startsWith('secret/'));
  return {
    rule,
    file,
    ...(line === null ? {} : { line }),
    severity: 'P3',
    redFlag,
    summary: redFlag ? `RED FLAG [${rule}]: ${summary}` : summary,
  };
}

function builtInAdvisory(flag: RedFlagAdvisory): QualityAdvisory {
  const config = /^(tamper\/(?:assertion-drop|config-weakened)): (.*)$/.exec(flag.explanation);
  return advisory(
    config?.[1] ?? builtInRules[flag.code],
    flag.filePath,
    flag.line,
    config?.[2] ?? flag.explanation,
  );
}

function parseReport(text: string): QualityAdvisory[] {
  const parsed: unknown = JSON.parse(text);
  const entries: unknown = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && 'advisories' in parsed
      ? parsed.advisories
      : undefined;
  if (!Array.isArray(entries)) throw new Error('quality report requires advisories');
  return entries.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') throw new Error('invalid quality advisory');
    const { rule, file, line, summary, redFlag } = entry as Record<string, unknown>;
    if (
      typeof rule !== 'string' ||
      !/^[a-z\d_/-]+$/i.test(rule) ||
      !isQualityWorkspacePath(file) ||
      typeof summary !== 'string' ||
      !summary.trim() ||
      (line !== undefined && (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1))
    ) {
      throw new Error('invalid quality advisory');
    }
    const location = typeof line === 'number' ? line : null;
    const [safe] = redFlagsToReviewFindings([
      {
        code: 'CUSTOM_QUALITY_CHECK_WARNING',
        filePath: file,
        line: location,
        explanation: summary,
        snippet: '',
      },
    ]);
    return advisory(
      rule,
      file,
      location,
      safe?.detail ?? 'Custom quality check warning.',
      redFlag === true,
    );
  });
}

function runHook(command: string, args: string[], cwd: string, timeout: number): Promise<boolean> {
  const windows = process.platform === 'win32';
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      detached: !windows,
      shell: false,
      stdio: 'ignore',
      windowsHide: true,
    });
    let timedOut = false;
    let treeKill: Promise<void> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      const pid = child.pid;
      if (pid === undefined) return;
      if (windows) {
        const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
        treeKill = capture(taskkill, ['/pid', String(pid), '/t', '/f'], { timeout: 5000 }).then(
          (result) => {
            if (result === null) child.kill('SIGKILL');
          },
        );
      } else {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
        }
      }
    }, timeout);
    let failed = false;
    child.on('error', () => {
      failed = true;
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      // A wrapper can close before the Windows process-tree cleanup has finished.
      if (treeKill) void treeKill.then(() => resolve(false));
      else resolve(!timedOut && !failed && code === 0);
    });
  });
}

async function runCustomCheck(
  workspace: string,
  config: CrewQualityCheckConfig,
): Promise<QualityAdvisory[] | null> {
  try {
    const [command, ...args] = config.command;
    if (!command) return null;
    const timeout = config.timeoutMs ?? 30_000;
    if (!Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_QUALITY_TIMEOUT_MS) return null;
    const report = config.reportJsonPath;
    if (report !== undefined) {
      const stale = inspectFile(workspace, report);
      if (stale) unlinkSync(stale.path);
    }
    if (!(await runHook(command, args, workspace, timeout))) return null;
    if (report === undefined) return [];
    const text = readQualityFile(workspace, report);
    return text === undefined ? null : parseReport(text);
  } catch {
    // Failure is advisory and never exposes command output or report contents.
    return null;
  }
}

// A shared workspace can complete multiple tasks with the same report path.
const runningChecks = new Map<string, Promise<QualityAdvisory[] | null>>();

export async function runQualityChecks(input: QualityCheckInput): Promise<QualityReport> {
  const { runId, taskId, attempt, qualityCheck } = input;
  const trusted = input.allowRepoQualityCommands === true && qualityCheck !== undefined;
  let workspace: string | undefined;
  let redFlags: RedFlagAdvisory[] = [];
  try {
    workspace = realpathSync(input.workspace);
    redFlags = scanDiffForRedFlags(await collectDiff(workspace, input));
  } catch {
    // A workspace can disappear between worker completion and collection.
  }
  const report: QualityReport = {
    runId,
    taskId,
    attempt,
    scannerStatus: 'ok',
    advisories: redFlags.map(builtInAdvisory),
    redFlags,
  };
  if (!trusted) return report;

  let custom: QualityAdvisory[] | null = null;
  if (workspace !== undefined) {
    const root = workspace;
    const check = Promise.resolve(runningChecks.get(root)).then(() =>
      input.checkRepoQualityTrust?.() === false ? [] : runCustomCheck(root, qualityCheck),
    );
    runningChecks.set(root, check);
    try {
      custom = await check;
    } finally {
      if (runningChecks.get(root) === check) runningChecks.delete(root);
    }
  }
  if (custom === null) {
    report.scannerStatus = 'runner_failed';
    custom = [
      advisory(
        'quality/runner-failed',
        qualityCheck.reportJsonPath ?? '.postbox/crew.yaml',
        null,
        'Quality command failed or did not produce a readable report.',
      ),
    ];
  }
  report.advisories.push(...custom);
  report.redFlags.push(
    ...custom.map(({ file, line, summary, rule }): RedFlagAdvisory => ({
      code: 'CUSTOM_QUALITY_CHECK_WARNING',
      filePath: file,
      line: line ?? null,
      explanation: `${rule}: ${summary}`,
      snippet: '',
    })),
  );
  return report;
}
