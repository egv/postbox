import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { PostboxError } from '../../src/domain/errors';
import { validateGoCachePolicy } from './policy';
import type { GoCachePolicyConfig, GoWorkspaceMode } from './types';

export const GO_EXEC_OFFLINE_ENV = Object.freeze({
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
  GOTOOLCHAIN: 'local',
  GOPROXY: 'off',
  GOSUMDB: 'off',
  GOMAXPROCS: '2',
  GOENV: 'off',
});

export const GO_EXEC_PARALLELISM = 2;
export const DEFAULT_GO_EXEC_TIMEOUT_MS = 30_000;
export const MAX_GO_EXEC_TIMEOUT_MS = 120_000;
export const DEFAULT_GO_EXEC_MAX_OUTPUT_BYTES = 512 * 1024;
export const MAX_GO_EXEC_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_POST_KILL_GRACE_MS = 250;
export const MAX_POST_KILL_GRACE_MS = 2_000;

export const GO_LIST_IMPORT_PATH_FORMAT = '{{.ImportPath}}';
export const GO_LIST_INVENTORY_FORMAT =
  '{{.ImportPath}}\t{{.Name}}\t{{.Dir}}\t{{join .GoFiles ","}}\t{{join .TestGoFiles ","}}\t{{join .XTestGoFiles ","}}';
export const APPROVED_GO_LIST_FORMATS: ReadonlySet<string> = new Set([
  GO_LIST_IMPORT_PATH_FORMAT,
  GO_LIST_INVENTORY_FORMAT,
]);

const MAX_SOURCE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOOL_BINARY_BYTES = 256 * 1024 * 1024;
const MAX_ARGS_COUNT = 256;
const MAX_ARG_LENGTH = 512;

export const APPROVED_GO_SUBCOMMANDS = Object.freeze([
  'version',
  'env',
  'vet',
  'build',
  'list',
  'test',
] as const);

export type GoApprovedSubcommand = (typeof APPROVED_GO_SUBCOMMANDS)[number];
export type GoExecutionBoundaryMode = 'in_boundary_runner' | 'trusted_host_synthetic_only';

const APPROVED_GO_SUBCOMMAND_SET: ReadonlySet<string> = new Set(APPROVED_GO_SUBCOMMANDS);
const SUBCOMMANDS_WITH_BUILD_INVARIANTS: ReadonlySet<GoApprovedSubcommand> = new Set([
  'vet',
  'build',
  'list',
  'test',
]);

const APPROVED_SIMPLE_FLAGS: Readonly<Record<GoApprovedSubcommand, ReadonlySet<string>>> = {
  version: new Set(),
  env: new Set(),
  vet: new Set(['-mod=readonly', '-p=1', '-p=2', '-buildvcs=false', '-json', '-v']),
  build: new Set(['-mod=readonly', '-p=1', '-p=2', '-trimpath', '-race', '-buildvcs=false', '-v']),
  list: new Set(['-mod=readonly', '-p=1', '-p=2', '-buildvcs=false', '-json', '-test']),
  test: new Set([
    '-mod=readonly',
    '-p=1',
    '-p=2',
    '-trimpath',
    '-race',
    '-short',
    '-v',
    '-json',
    '-count=1',
    '-buildvcs=false',
  ]),
};

const APPROVED_EXECUTION_ENV_KEYS: ReadonlySet<string> = new Set([
  'LANG',
  'LC_ALL',
  'HOME',
  'TMPDIR',
  'GOTOOLCHAIN',
  'GOPROXY',
  'GOSUMDB',
  'GOMAXPROCS',
  'GOENV',
  'GOWORK',
  'CGO_ENABLED',
  'GOOS',
  'GOARCH',
  'PATH',
  'CC',
  'GOMODCACHE',
  'GOCACHE',
  'XDG_CACHE_HOME',
]);

const APPROVED_GO_ENV_QUERY_KEYS: ReadonlySet<string> = new Set([
  'GOOS',
  'GOARCH',
  'CGO_ENABLED',
  'GOMODCACHE',
  'GOCACHE',
  'GOWORK',
  'GOTOOLCHAIN',
  'GOPROXY',
  'GOSUMDB',
  'GOMAXPROCS',
  'GOENV',
  'GOVERSION',
  'GOFLAGS',
  'CC',
]);

const TRACKED_GO_FILE_NAMES: ReadonlySet<string> = new Set([
  'go.mod',
  'go.sum',
  'go.work',
  'go.work.sum',
]);

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SHELL_METACHARS = /[;&|`<>\\'"\u0000-\u001f\u007f]|\$\(|\$\{/;
const STRICT_NON_FLAG_METACHARS = /[;&|`$<>\\'"(){}[\]*?\u0000-\u001f\u007f]/;
const SAFE_SCRATCH_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PLATFORM_TOKEN_PATTERN = /^[a-z0-9_]+$/;
const BUILD_TAG_PATTERN = /^[A-Za-z0-9_.-]+$/;
const GO_RUN_PATTERN = /^\^?[A-Za-z0-9_./-]+(?:\$)?$/;
const GO_TIMEOUT_PATTERN = /^\d+(?:ms|s|m)$/;
const GO_PACKAGE_SELECTOR_PATTERN =
  /^(?:\.(?:\/[A-Za-z0-9._-]+)*(?:\/\.\.\.)?|[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)*(?:\/\.\.\.)?)$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SENSITIVE_ENV_KEY_PATTERN =
  /^(?:GIT_|SSH_|AWS_|GITHUB_|GH_|NPM_|DOCKER_|PG|KUBE|GOOGLE_|GCP_|AZURE_)|(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_KEY|AUTH_KEY|PRIVATE_KEY|COOKIE)/i;

interface BuiltGoEnvMetadata {
  readonly cacheMode: GoCachePolicyConfig['mode'];
  readonly goCacheEnv: string | undefined;
  readonly xdgCacheHome: string | undefined;
  readonly goWork: string;
  readonly cgoEnabled: '0' | '1';
  readonly scratchDir: string;
}

const BUILT_ENV_RECORDS = new WeakMap<Readonly<Record<string, string>>, BuiltGoEnvMetadata>();
const HOST_SPAWN_RUNNERS = new WeakSet<GoExecRunner>();
const PROCESS_RUNNER_GRACE_MS = new WeakMap<GoExecRunner, number>();

export type GoExecDiagnosticCode =
  | 'ok'
  | 'command_failed'
  | 'execution_timed_out'
  | 'execution_interrupted'
  | 'output_truncated'
  | 'spawn_error';

export interface GoExecutionEnvConfig {
  readonly workspaceMode: GoWorkspaceMode;
  readonly workspaceFile?: string;
  readonly approvedWorkspaceFiles?: readonly string[];
  readonly repoRoot?: string;
  readonly checkoutRoots?: readonly string[];
  readonly cgoRequired: boolean;
  readonly cgoEnabled?: '0' | '1';
  readonly goos?: string;
  readonly goarch?: string;
  readonly cCompilerPath?: string;
  readonly preparedModuleCachePath?: string;
  readonly xdgCacheHome?: string;
  readonly inheritedPath?: string;
  readonly cachePolicy: GoCachePolicyConfig;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}

export interface GoApprovedToolBinding {
  readonly executablePath: string;
  readonly expectedSha256: string;
  readonly expectedGoVersion?: string;
}

export interface GoScratchFs {
  readonly lstat: (targetPath: string) => Stats;
  readonly realpath: (targetPath: string) => string;
  readonly isDirectory: (targetPath: string) => boolean;
  readonly mkdtemp: (prefix: string) => string;
  readonly chmod: (targetPath: string, mode: number) => void;
  readonly removeDir: (targetPath: string) => void;
}

export interface DisposableScratchOptions {
  readonly scratchBaseDir: string;
  readonly checkoutRoots: readonly string[];
  readonly prefix?: string;
  readonly fs?: GoScratchFs;
}

export type DisposableScratchResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly scratchDir: string;
      readonly cleanedUp: true;
    }
  | {
      readonly ok: false;
      readonly reason: 'sandbox_denied' | 'runtime_unavailable';
      readonly diagnosticCode:
        | 'invalid_config'
        | 'scratch_inside_checkout'
        | 'scratch_unavailable'
        | 'scratch_cleanup_failed';
      readonly error?: string;
      readonly scratchDir?: string;
      readonly cleanedUp: boolean;
    };

export interface GoModuleSourceSnapshot {
  readonly moduleRoot: string;
  readonly files: Readonly<Record<string, string>>;
  readonly combinedDigest: string;
}

export interface SourceImmutabilityCheckResult {
  readonly immutable: boolean;
  readonly reason?: 'contract_or_output_mismatch';
  readonly diagnosticCode?: 'source_mutated';
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly modified: readonly string[];
}

export interface GoExecCommandSpec {
  readonly executablePath: string;
  readonly approvedTool: GoApprovedToolBinding;
  readonly executionBoundary: GoExecutionBoundaryMode;
  readonly untrustedBoundary?: boolean;
  readonly subcommand: GoApprovedSubcommand;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly scratchDir?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface GoExecCommandRequest {
  readonly executablePath: string;
  readonly subcommand: GoApprovedSubcommand;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

export type GoExecRunnerOutcome =
  | {
      readonly kind: 'exited';
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly outputTruncated: boolean;
      readonly timedOut: boolean;
      readonly reaped: boolean;
    }
  | {
      readonly kind: 'spawn_error';
      readonly code: string;
      readonly message?: string;
      readonly reaped: boolean;
    };

export interface GoExecRunner {
  readonly run: (request: GoExecCommandRequest) => Promise<GoExecRunnerOutcome>;
}

export interface GoExecProcessRunnerOptions {
  readonly postKillGraceMs?: number;
  /** Test-only spawn hook for deterministic timeout/close-hang tests. */
  readonly spawnFn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcessWithoutNullStreams;
}

export interface GoBoundedCommandResult {
  readonly subcommand: GoApprovedSubcommand;
  readonly argv: readonly string[];
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputTruncated: boolean;
  readonly timedOut: boolean;
  readonly reaped: boolean;
  readonly ok: boolean;
  readonly spawnErrorCode?: string;
  readonly diagnosticCode: GoExecDiagnosticCode;
  readonly durationMs: number;
}

function invalid(message: string): PostboxError {
  return new PostboxError('INVALID_BODY', message);
}

function forbidden(message: string): PostboxError {
  return new PostboxError('FORBIDDEN', message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeRawRunnerOutcome(raw: unknown): GoExecRunnerOutcome {
  if (!isPlainObject(raw)) {
    return {
      kind: 'exited',
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      outputTruncated: false,
      timedOut: false,
      reaped: false,
    };
  }

  const kind = raw.kind;
  if (kind === 'spawn_error') {
    const code = raw.code;
    const message = raw.message;
    const reaped = raw.reaped;
    if (
      typeof code === 'string' &&
      code.length > 0 &&
      typeof reaped === 'boolean' &&
      (message === undefined || typeof message === 'string')
    ) {
      return {
        kind: 'spawn_error',
        code,
        ...(message !== undefined ? { message } : {}),
        reaped,
      };
    }
    return {
      kind: 'exited',
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      outputTruncated: false,
      timedOut: false,
      reaped: false,
    };
  }

  if (kind === 'exited') {
    const exitCode = raw.exitCode;
    const signal = raw.signal;
    const stdout = raw.stdout;
    const stderr = raw.stderr;
    const outputTruncated = raw.outputTruncated;
    const timedOut = raw.timedOut;
    const reaped = raw.reaped;

    const validExitCode =
      exitCode === null || (typeof exitCode === 'number' && Number.isInteger(exitCode));
    const validSignal = signal === null || (typeof signal === 'string' && signal.length > 0);
    const validStdout = typeof stdout === 'string';
    const validStderr = typeof stderr === 'string';
    const validOutputTruncated = typeof outputTruncated === 'boolean';
    const validTimedOut = typeof timedOut === 'boolean';
    const validReaped = typeof reaped === 'boolean';

    if (
      validExitCode &&
      validSignal &&
      validStdout &&
      validStderr &&
      validOutputTruncated &&
      validTimedOut &&
      validReaped
    ) {
      return {
        kind: 'exited',
        exitCode,
        signal: signal as NodeJS.Signals | null,
        stdout,
        stderr,
        outputTruncated,
        timedOut,
        reaped,
      };
    }

    // Retain safe affirmative failure fields while marking completion unconfirmed
    // before normalization; malformed completion flags must never be trusted.
    return {
      kind: 'exited',
      exitCode: validExitCode ? exitCode : null,
      signal: typeof signal === 'string' && signal.length > 0 ? (signal as NodeJS.Signals) : null,
      stdout: validStdout ? stdout : '',
      stderr: validStderr ? stderr : '',
      outputTruncated: false,
      timedOut: false,
      reaped: false,
    };
  }

  return {
    kind: 'exited',
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
    outputTruncated: false,
    timedOut: false,
    reaped: false,
  };
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function assertNoUnsafeKeys(obj: Record<string, unknown>, label: string): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) {
      throw invalid(`${label} contains an unsafe key`);
    }
  }
}

function hasParentTraversal(rawPath: string): boolean {
  return rawPath.replace(/\\/g, '/').split('/').includes('..');
}

function assertValidAbsPath(rawPath: unknown, label: string): string {
  if (
    typeof rawPath !== 'string' ||
    rawPath.trim() === '' ||
    CONTROL_CHARS.test(rawPath) ||
    !isAbsolute(rawPath)
  ) {
    throw invalid(`${label} must be a valid absolute path`);
  }
  if (hasParentTraversal(rawPath)) {
    throw invalid(`${label} must not contain parent traversal segments`);
  }
  return resolve(rawPath);
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function tryRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function tryRealpathWithExistingAncestor(targetPath: string): string {
  const abs = resolve(targetPath);
  const missing: string[] = [];
  let current = abs;
  for (;;) {
    try {
      const resolved = realpathSync(current);
      return missing.length === 0 ? resolved : join(resolved, ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return abs;
      }
      missing.push(basename(current));
      current = parent;
    }
  }
}

function truncateUtf8ToBytes(
  value: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: '', truncated: value.length > 0 };
  }
  const buf = Buffer.from(value, 'utf8');
  if (buf.length <= maxBytes) {
    return { text: value, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

function enforceCombinedOutputCap(
  stdout: string,
  stderr: string,
  maxOutputBytes: number,
  alreadyTruncated: boolean,
): { stdout: string; stderr: string; outputTruncated: boolean } {
  const stdoutBytes = Buffer.byteLength(stdout, 'utf8');
  const stderrBytes = Buffer.byteLength(stderr, 'utf8');
  if (stdoutBytes + stderrBytes <= maxOutputBytes) {
    return { stdout, stderr, outputTruncated: alreadyTruncated };
  }
  const cappedStdout = truncateUtf8ToBytes(stdout, maxOutputBytes);
  const remaining = Math.max(0, maxOutputBytes - Buffer.byteLength(cappedStdout.text, 'utf8'));
  const cappedStderr = truncateUtf8ToBytes(stderr, remaining);
  return {
    stdout: cappedStdout.text,
    stderr: cappedStderr.text,
    outputTruncated: true,
  };
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function digestsEqual(a: string, b: string): boolean {
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function validateFinitePositiveBound(value: unknown, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw invalid(`${label} must be a finite positive number`);
  }
  return Math.min(Math.floor(value), max);
}

/**
 * Pure helper computing the effective Go build cache directory that Go will
 * select for a given scrubbed environment on the target platform.
 */
export function resolveEffectiveGoBuildCache(
  env: Readonly<Record<string, string>>,
  targetGoos: string = env.GOOS ?? process.platform,
): string | undefined {
  if (env.GOCACHE && env.GOCACHE.length > 0) {
    return env.GOCACHE;
  }
  if (targetGoos === 'darwin') {
    return env.HOME ? join(env.HOME, 'Library', 'Caches', 'go-build') : undefined;
  }
  if (env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.length > 0) {
    return join(env.XDG_CACHE_HOME, 'go-build');
  }
  return env.HOME ? join(env.HOME, '.cache', 'go-build') : undefined;
}

function assertRegularFileNoSymlinks(
  absFilePath: string,
  baseDir: string | undefined,
  label: string,
): string {
  let targetStat: Stats;
  try {
    targetStat = lstatSync(absFilePath);
  } catch {
    throw forbidden(`${label} is missing or inaccessible`);
  }
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    throw forbidden(`${label} must be a regular non-symlink file`);
  }

  if (baseDir !== undefined) {
    const absBase = assertValidAbsPath(baseDir, 'repoRoot');
    let canonicalBase: string;
    try {
      const baseStat = lstatSync(absBase);
      if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
        throw forbidden('repoRoot must be a real non-symlink directory');
      }
      canonicalBase = realpathSync(absBase);
    } catch (err) {
      if (err instanceof PostboxError) throw err;
      throw forbidden('repoRoot is inaccessible');
    }

    const rel = relative(absBase, absFilePath);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw forbidden(`${label} escapes repoRoot`);
    }
    const segments = rel.split(sep);
    let current = canonicalBase;
    for (let i = 0; i < segments.length; i += 1) {
      current = join(current, segments[i]!);
      let segStat: Stats;
      try {
        segStat = lstatSync(current);
      } catch {
        throw forbidden(`${label} path segment is inaccessible`);
      }
      if (segStat.isSymbolicLink()) {
        throw forbidden(`${label} must not traverse symlinks`);
      }
      const isLast = i === segments.length - 1;
      if (!isLast && !segStat.isDirectory()) {
        throw forbidden(`${label} parent is not a directory`);
      }
      if (isLast && !segStat.isFile()) {
        throw forbidden(`${label} must be a regular file`);
      }
    }
    const canonicalFile = realpathSync(current);
    if (!isPathInside(canonicalBase, canonicalFile)) {
      throw forbidden(`${label} escapes repoRoot`);
    }
    return canonicalFile;
  }

  const canonicalFile = realpathSync(absFilePath);
  if (canonicalFile !== absFilePath) {
    throw forbidden(`${label} must not traverse symlinks`);
  }
  return canonicalFile;
}

function resolveApprovedWorkspacePath(config: GoExecutionEnvConfig): string {
  if (config.workspaceMode === 'off') {
    if (config.workspaceFile !== undefined) {
      throw invalid('workspaceFile must be omitted when workspaceMode is off');
    }
    return 'off';
  }
  if (config.workspaceMode !== 'approved_file') {
    throw invalid('workspaceMode must be off or approved_file');
  }
  if (
    typeof config.workspaceFile !== 'string' ||
    config.workspaceFile.trim() === '' ||
    CONTROL_CHARS.test(config.workspaceFile) ||
    hasParentTraversal(config.workspaceFile)
  ) {
    throw invalid('workspaceFile must be a valid path when workspaceMode is approved_file');
  }
  if (!Array.isArray(config.approvedWorkspaceFiles) || config.approvedWorkspaceFiles.length === 0) {
    throw forbidden('approvedWorkspaceFiles must authorize workspaceFile');
  }

  const trimmed = config.workspaceFile.trim();
  const approvedSet = new Set<string>();
  for (const entry of config.approvedWorkspaceFiles) {
    if (
      typeof entry !== 'string' ||
      entry.trim() === '' ||
      CONTROL_CHARS.test(entry) ||
      hasParentTraversal(entry)
    ) {
      throw invalid('approvedWorkspaceFiles contains an invalid path');
    }
    approvedSet.add(entry.trim());
  }

  if (!approvedSet.has(trimmed)) {
    throw forbidden('workspaceFile is not in approvedWorkspaceFiles');
  }

  if (isAbsolute(trimmed)) {
    const absFile = resolve(trimmed);
    return assertRegularFileNoSymlinks(absFile, config.repoRoot, 'workspaceFile');
  }

  if (config.repoRoot === undefined) {
    throw invalid('repoRoot is required when approved workspaceFile is relative');
  }
  const absRepoRoot = assertValidAbsPath(config.repoRoot, 'repoRoot');
  const resolvedFile = resolve(absRepoRoot, trimmed);
  if (!isPathInside(absRepoRoot, resolvedFile)) {
    throw forbidden('workspaceFile escapes repoRoot');
  }
  return assertRegularFileNoSymlinks(resolvedFile, absRepoRoot, 'workspaceFile');
}

function resolveTrustedSharedCacheBase(
  config: GoExecutionEnvConfig,
  effectiveGoos: string,
  absScratchDir: string,
  canonicalScratch: string,
): string {
  if (effectiveGoos === 'darwin') {
    throw invalid(
      'trusted_shared_unset cannot establish shared Go cache on darwin with HOME redirected to scratchDir and GOCACHE unset',
    );
  }
  if (effectiveGoos !== 'linux') {
    throw invalid(`trusted_shared_unset shared cache derivation unsupported on ${effectiveGoos}`);
  }

  let candidate: string | undefined;
  if (config.xdgCacheHome !== undefined) {
    candidate = config.xdgCacheHome;
  } else if (
    typeof config.baseEnv?.XDG_CACHE_HOME === 'string' &&
    config.baseEnv.XDG_CACHE_HOME.trim() !== ''
  ) {
    candidate = config.baseEnv.XDG_CACHE_HOME;
  } else if (typeof config.baseEnv?.HOME === 'string' && config.baseEnv.HOME.trim() !== '') {
    const absBaseHome = assertValidAbsPath(config.baseEnv.HOME, 'baseEnv.HOME');
    candidate = join(absBaseHome, '.cache');
  }

  if (candidate === undefined) {
    throw invalid(
      'trusted_shared_unset requires xdgCacheHome or derivable baseEnv.XDG_CACHE_HOME / baseEnv.HOME on linux',
    );
  }

  const absXdg = assertValidAbsPath(candidate, 'xdgCacheHome');
  if (SHELL_METACHARS.test(absXdg)) {
    throw invalid('xdgCacheHome contains disallowed characters');
  }
  const canonicalXdg = tryRealpathWithExistingAncestor(absXdg);
  const effectiveGoBuild = join(absXdg, 'go-build');
  const canonicalEffectiveGoBuild = tryRealpathWithExistingAncestor(effectiveGoBuild);

  if (
    isPathInside(absScratchDir, absXdg) ||
    isPathInside(absXdg, absScratchDir) ||
    isPathInside(canonicalScratch, canonicalXdg) ||
    isPathInside(canonicalXdg, canonicalScratch) ||
    isPathInside(absScratchDir, effectiveGoBuild) ||
    isPathInside(effectiveGoBuild, absScratchDir) ||
    isPathInside(canonicalScratch, canonicalEffectiveGoBuild) ||
    isPathInside(canonicalEffectiveGoBuild, canonicalScratch)
  ) {
    throw forbidden('trusted shared cache base must not alias or reside inside scratchDir');
  }

  const exclusionRoots: string[] = [
    ...(config.checkoutRoots ?? []),
    ...(config.cachePolicy.checkoutRoots ?? []),
    ...(config.cachePolicy.scratchRoots ?? []),
  ];
  for (const rawRoot of exclusionRoots) {
    const absRoot = assertValidAbsPath(rawRoot, 'cache exclusion root');
    const canonicalRoot = tryRealpathWithExistingAncestor(absRoot);
    if (
      isPathInside(absRoot, absXdg) ||
      isPathInside(canonicalRoot, canonicalXdg) ||
      isPathInside(absRoot, effectiveGoBuild) ||
      isPathInside(effectiveGoBuild, absRoot) ||
      isPathInside(canonicalRoot, canonicalEffectiveGoBuild) ||
      isPathInside(canonicalEffectiveGoBuild, canonicalRoot)
    ) {
      throw forbidden('trusted shared cache base must reside outside checkout and scratch roots');
    }
  }

  return absXdg;
}

/**
 * Construct a scrubbed offline Go execution environment containing only
 * explicitly approved safe variables. Pins `GOENV=off`, enforces cache policy
 * via `validateGoCachePolicy`, derives/validates the effective shared cache base
 * in `trusted_shared_unset` (keeping `GOCACHE` strictly unset), enforces
 * canonical non-symlink `GOWORK` and `CGO_ENABLED`, and registers the returned
 * frozen object so `runBoundedGoCommand` rejects unbuilt or tampered env maps.
 */
export function buildGoExecutionEnv(
  config: GoExecutionEnvConfig,
  scratchDir: string,
): Readonly<Record<string, string>> {
  if (!isPlainObject(config)) {
    throw invalid('Go execution env config must be a mapping');
  }
  assertNoUnsafeKeys(config, 'Go execution env config');

  const absScratchDir = assertValidAbsPath(scratchDir, 'scratchDir');
  if (SHELL_METACHARS.test(absScratchDir)) {
    throw invalid('scratchDir contains disallowed characters');
  }

  const validatedCache = validateGoCachePolicy(config.cachePolicy);
  const canonicalScratch = tryRealpath(absScratchDir);

  if (config.goos !== undefined) {
    if (typeof config.goos !== 'string' || !PLATFORM_TOKEN_PATTERN.test(config.goos)) {
      throw invalid('goos must be a valid platform identifier');
    }
  }
  if (config.goarch !== undefined) {
    if (typeof config.goarch !== 'string' || !PLATFORM_TOKEN_PATTERN.test(config.goarch)) {
      throw invalid('goarch must be a valid platform identifier');
    }
  }
  const effectiveGoos = config.goos ?? process.platform;

  if (validatedCache.mode === 'isolated_verifier_persistent') {
    const cacheDir = validatedCache.verifierCacheDir!;
    if (
      isPathInside(absScratchDir, cacheDir) ||
      isPathInside(cacheDir, absScratchDir) ||
      isPathInside(canonicalScratch, cacheDir) ||
      isPathInside(cacheDir, canonicalScratch)
    ) {
      throw forbidden('isolated verifier cache directory must not overlap scratchDir');
    }
    if (config.xdgCacheHome !== undefined) {
      throw invalid('xdgCacheHome is forbidden in isolated_verifier_persistent mode');
    }
  }

  const goWork = resolveApprovedWorkspacePath(config);

  let cgoEnabled: '0' | '1';
  if (config.cgoRequired) {
    if (config.cgoEnabled === '0') {
      throw invalid('cgoEnabled cannot be 0 when cgoRequired is true');
    }
    cgoEnabled = '1';
  } else if (config.cgoEnabled === undefined) {
    cgoEnabled = '0';
  } else if (config.cgoEnabled === '0' || config.cgoEnabled === '1') {
    cgoEnabled = config.cgoEnabled;
  } else {
    throw invalid('cgoEnabled must be 0 or 1');
  }

  const env: Record<string, string> = {
    LANG: GO_EXEC_OFFLINE_ENV.LANG,
    LC_ALL: GO_EXEC_OFFLINE_ENV.LC_ALL,
    HOME: absScratchDir,
    TMPDIR: absScratchDir,
    GOTOOLCHAIN: GO_EXEC_OFFLINE_ENV.GOTOOLCHAIN,
    GOPROXY: GO_EXEC_OFFLINE_ENV.GOPROXY,
    GOSUMDB: GO_EXEC_OFFLINE_ENV.GOSUMDB,
    GOMAXPROCS: GO_EXEC_OFFLINE_ENV.GOMAXPROCS,
    GOENV: GO_EXEC_OFFLINE_ENV.GOENV,
    GOWORK: goWork,
    CGO_ENABLED: cgoEnabled,
  };

  if (config.goos !== undefined) env.GOOS = config.goos;
  if (config.goarch !== undefined) env.GOARCH = config.goarch;

  const candidatePath = config.inheritedPath ?? config.baseEnv?.PATH;
  if (typeof candidatePath === 'string' && candidatePath.length > 0) {
    if (CONTROL_CHARS.test(candidatePath)) {
      throw invalid('PATH must not contain control characters');
    }
    env.PATH = candidatePath;
  }

  if (cgoEnabled === '1' && config.cCompilerPath !== undefined) {
    const absCc = assertValidAbsPath(config.cCompilerPath, 'cCompilerPath');
    if (SHELL_METACHARS.test(absCc)) {
      throw invalid('cCompilerPath contains disallowed characters');
    }
    env.CC = absCc;
  }

  if (config.preparedModuleCachePath !== undefined) {
    const absModCache = assertValidAbsPath(
      config.preparedModuleCachePath,
      'preparedModuleCachePath',
    );
    if (SHELL_METACHARS.test(absModCache)) {
      throw invalid('preparedModuleCachePath contains disallowed characters');
    }
    env.GOMODCACHE = absModCache;
  }

  let resolvedXdg: string | undefined;
  let resolvedGoCache: string | undefined;
  if (validatedCache.mode === 'isolated_verifier_persistent') {
    resolvedGoCache = validatedCache.goCacheEnv!;
    env.GOCACHE = resolvedGoCache;
  } else {
    delete env.GOCACHE;
    resolvedXdg = resolveTrustedSharedCacheBase(
      config,
      effectiveGoos,
      absScratchDir,
      canonicalScratch,
    );
    env.XDG_CACHE_HOME = resolvedXdg;
  }

  const frozenEnv = Object.freeze(env);
  BUILT_ENV_RECORDS.set(frozenEnv, {
    cacheMode: validatedCache.mode,
    goCacheEnv: resolvedGoCache,
    xdgCacheHome: resolvedXdg,
    goWork,
    cgoEnabled,
    scratchDir: absScratchDir,
  });
  return frozenEnv;
}

export const defaultGoScratchFs: GoScratchFs = {
  lstat: (targetPath) => lstatSync(targetPath),
  realpath: (targetPath) => realpathSync(targetPath),
  isDirectory: (targetPath) => {
    try {
      const st = lstatSync(targetPath);
      return !st.isSymbolicLink() && st.isDirectory();
    } catch {
      return false;
    }
  },
  mkdtemp: (prefix) => mkdtempSync(prefix),
  chmod: (targetPath, mode) => {
    chmodSync(targetPath, mode);
  },
  removeDir: (targetPath) => {
    rmSync(targetPath, { recursive: true, force: true });
  },
};

/**
 * Create a `0o700` disposable scratch directory strictly outside all
 * `checkoutRoots`, run `fn(scratchDir)`, and always remove it in `finally`.
 * Cleanup failures return a fail-closed failure result rather than succeeding.
 */
export async function withDisposableScratch<T>(
  options: DisposableScratchOptions,
  fn: (scratchDir: string) => Promise<T> | T,
): Promise<DisposableScratchResult<T>> {
  const fs = options.fs ?? defaultGoScratchFs;
  const prefix = options.prefix ?? 'postbox-go-scratch-';

  let absScratchBase: string;
  let absCheckouts: string[];
  try {
    absScratchBase = assertValidAbsPath(options.scratchBaseDir, 'scratchBaseDir');
    if (!Array.isArray(options.checkoutRoots) || options.checkoutRoots.length === 0) {
      return {
        ok: false,
        reason: 'sandbox_denied',
        diagnosticCode: 'invalid_config',
        error: 'checkoutRoots must be a non-empty array of absolute paths',
        cleanedUp: true,
      };
    }
    absCheckouts = options.checkoutRoots.map((entry) =>
      assertValidAbsPath(entry, 'checkoutRoots entry'),
    );
    if (
      typeof prefix !== 'string' ||
      prefix.includes('..') ||
      !SAFE_SCRATCH_PREFIX_PATTERN.test(prefix)
    ) {
      return {
        ok: false,
        reason: 'sandbox_denied',
        diagnosticCode: 'invalid_config',
        error: 'prefix must be a safe directory name prefix',
        cleanedUp: true,
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: 'sandbox_denied',
      diagnosticCode: 'invalid_config',
      error: err instanceof Error ? err.message : 'invalid scratch configuration',
      cleanedUp: true,
    };
  }

  let canonicalCheckouts: string[];
  let canonicalScratchBase: string;
  let baseStat: Stats;
  try {
    canonicalCheckouts = absCheckouts.map((entry) => fs.realpath(entry));
    baseStat = fs.lstat(absScratchBase);
    canonicalScratchBase = fs.realpath(absScratchBase);
  } catch (err) {
    return {
      ok: false,
      reason: 'sandbox_denied',
      diagnosticCode: 'scratch_unavailable',
      error: err instanceof Error ? err.message : 'scratch base is inaccessible',
      cleanedUp: true,
    };
  }

  if (canonicalCheckouts.some((root) => isPathInside(root, canonicalScratchBase))) {
    return {
      ok: false,
      reason: 'sandbox_denied',
      diagnosticCode: 'scratch_inside_checkout',
      error: 'scratchBaseDir must reside outside all checkoutRoots',
      cleanedUp: true,
    };
  }

  if (baseStat.isSymbolicLink() || !fs.isDirectory(canonicalScratchBase)) {
    return {
      ok: false,
      reason: 'sandbox_denied',
      diagnosticCode: 'scratch_unavailable',
      error: 'scratchBaseDir must be a real non-symlink directory',
      cleanedUp: true,
    };
  }

  let scratchDir = '';
  let callbackFailed = false;
  let callbackError: unknown;
  let callbackValue: T | undefined;
  let failureResult: DisposableScratchResult<T> | undefined;
  let cleanupError: unknown;

  try {
    scratchDir = fs.mkdtemp(join(canonicalScratchBase, prefix));
    fs.chmod(scratchDir, 0o700);
    const canonicalScratchDir = fs.realpath(scratchDir);
    if (
      !isPathInside(canonicalScratchBase, canonicalScratchDir) ||
      canonicalCheckouts.some(
        (root) =>
          isPathInside(root, canonicalScratchDir) || isPathInside(canonicalScratchDir, root),
      )
    ) {
      failureResult = {
        ok: false,
        reason: 'sandbox_denied',
        diagnosticCode: 'scratch_inside_checkout',
        error: 'created scratch directory escaped containment or entered checkout',
        scratchDir,
        cleanedUp: true,
      };
    } else {
      scratchDir = canonicalScratchDir;
      try {
        callbackValue = await fn(canonicalScratchDir);
      } catch (err) {
        callbackFailed = true;
        callbackError = err;
      }
    }
  } catch (err) {
    failureResult = {
      ok: false,
      reason: 'sandbox_denied',
      diagnosticCode: 'scratch_unavailable',
      error: err instanceof Error ? err.message : 'failed to prepare scratch directory',
      cleanedUp: true,
    };
  } finally {
    if (scratchDir !== '') {
      try {
        fs.removeDir(scratchDir);
      } catch (err) {
        cleanupError = err;
      }
    }
  }

  if (cleanupError !== undefined) {
    return {
      ok: false,
      reason: 'runtime_unavailable',
      diagnosticCode: 'scratch_cleanup_failed',
      error: cleanupError instanceof Error ? cleanupError.message : 'failed to remove scratch dir',
      scratchDir,
      cleanedUp: false,
    };
  }

  if (failureResult !== undefined) {
    return failureResult;
  }

  if (callbackFailed) {
    throw callbackError;
  }

  return {
    ok: true,
    value: callbackValue as T,
    scratchDir,
    cleanedUp: true,
  };
}

function isTrackedGoSourceFile(fileName: string): boolean {
  return TRACKED_GO_FILE_NAMES.has(fileName) || fileName.endsWith('.go');
}

function readRegularFileDigest(targetPath: string, maxBytes: number): string {
  const entry = lstatSync(targetPath);
  if (entry.isSymbolicLink() || !entry.isFile()) {
    throw forbidden('file must be a regular non-symlink file');
  }
  if (entry.size > maxBytes) {
    throw forbidden('file exceeds allowed byte limit');
  }
  const fd = openSync(
    targetPath,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== entry.dev || opened.ino !== entry.ino || !opened.isFile()) {
      throw forbidden('file identity changed during read');
    }
    if (opened.size > maxBytes) {
      throw forbidden('file exceeds allowed byte limit');
    }
    const content = readFileSync(fd);
    if (content.length > maxBytes) {
      throw forbidden('file exceeds allowed byte limit');
    }
    return sha256Hex(content);
  } finally {
    closeSync(fd);
  }
}

function collectModuleSourceDigests(
  canonicalRoot: string,
  currentDir: string,
  out: Record<string, string>,
): void {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (entry.name === '.git' && entry.isDirectory()) {
      continue;
    }
    const fullPath = join(currentDir, entry.name);
    if (entry.isSymbolicLink()) {
      if (isTrackedGoSourceFile(entry.name)) {
        throw forbidden('module source file must not be a symlink');
      }
      throw forbidden('module source directory must not contain symlinks');
    }
    if (entry.isDirectory()) {
      collectModuleSourceDigests(canonicalRoot, fullPath, out);
      continue;
    }
    if (entry.isFile() && isTrackedGoSourceFile(entry.name)) {
      const relPosix = relative(canonicalRoot, fullPath).split(sep).join('/');
      out[relPosix] = readRegularFileDigest(fullPath, MAX_SOURCE_FILE_BYTES);
    }
  }
}

/**
 * Snapshot SHA-256 digests of `go.mod`, `go.sum`, `go.work`, `go.work.sum`,
 * and all `.go` files inside `moduleRoot` (excluding `.git`).
 * Rejects symlinked directories or source files.
 */
export function snapshotModuleSourceDigests(moduleRoot: string): GoModuleSourceSnapshot {
  const absRoot = assertValidAbsPath(moduleRoot, 'moduleRoot');
  let rootStat: Stats;
  try {
    rootStat = lstatSync(absRoot);
  } catch {
    throw forbidden('moduleRoot is missing or inaccessible');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw forbidden('moduleRoot must be a real non-symlink directory');
  }
  const canonicalRoot = realpathSync(absRoot);
  const unsorted: Record<string, string> = {};
  collectModuleSourceDigests(canonicalRoot, canonicalRoot, unsorted);

  const files: Record<string, string> = {};
  for (const key of Object.keys(unsorted).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    files[key] = unsorted[key]!;
  }
  const combinedDigest = sha256Hex(JSON.stringify(files));

  return Object.freeze({
    moduleRoot: canonicalRoot,
    files: Object.freeze(files),
    combinedDigest,
  });
}

/**
 * Compare two module source snapshots and fail closed if any source file was
 * added, removed, or modified during execution.
 */
export function verifySourceImmutable(
  before: GoModuleSourceSnapshot,
  after: GoModuleSourceSnapshot,
): SourceImmutabilityCheckResult {
  if (before.moduleRoot !== after.moduleRoot) {
    return {
      immutable: false,
      reason: 'contract_or_output_mismatch',
      diagnosticCode: 'source_mutated',
      added: [],
      removed: [],
      modified: [],
    };
  }

  const beforeKeys = new Set(Object.keys(before.files));
  const afterKeys = new Set(Object.keys(after.files));
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];

  for (const key of afterKeys) {
    if (!beforeKeys.has(key)) {
      added.push(key);
    } else if (!digestsEqual(before.files[key]!, after.files[key]!)) {
      modified.push(key);
    }
  }
  for (const key of beforeKeys) {
    if (!afterKeys.has(key)) {
      removed.push(key);
    }
  }

  added.sort();
  removed.sort();
  modified.sort();

  const digestsMatch = digestsEqual(before.combinedDigest, after.combinedDigest);
  if (added.length > 0 || removed.length > 0 || modified.length > 0 || !digestsMatch) {
    return {
      immutable: false,
      reason: 'contract_or_output_mismatch',
      diagnosticCode: 'source_mutated',
      added,
      removed,
      modified,
    };
  }

  return {
    immutable: true,
    added: [],
    removed: [],
    modified: [],
  };
}

function validateBuildTagsValue(rawTags: string): string {
  if (rawTags.length === 0 || SHELL_METACHARS.test(rawTags)) {
    throw invalid('invalid -tags value');
  }
  const parts = rawTags.split(',');
  const tags: string[] = [];
  for (const part of parts) {
    if (part.length === 0 || part.length > 64 || !BUILD_TAG_PATTERN.test(part)) {
      throw invalid('invalid build tag in -tags flag');
    }
    tags.push(part);
  }
  return tags.join(',');
}

function validateOutputPath(rawPath: string, scratchDir: string | undefined): string {
  if (rawPath === '/dev/null') return rawPath;
  if (
    scratchDir === undefined ||
    !isAbsolute(rawPath) ||
    hasParentTraversal(rawPath) ||
    SHELL_METACHARS.test(rawPath)
  ) {
    throw forbidden('-o output path must be /dev/null or inside scratchDir');
  }
  const absScratch = assertValidAbsPath(scratchDir, 'scratchDir');
  let canonicalScratch: string;
  try {
    const scratchStat = lstatSync(absScratch);
    if (scratchStat.isSymbolicLink() || !scratchStat.isDirectory()) {
      throw forbidden('scratchDir must be a real non-symlink directory');
    }
    canonicalScratch = realpathSync(absScratch);
  } catch (err) {
    if (err instanceof PostboxError) throw err;
    throw forbidden('scratchDir is missing or inaccessible');
  }

  const absOutput = resolve(rawPath);
  if (absOutput === absScratch || !isPathInside(absScratch, absOutput)) {
    throw forbidden('-o output path must be strictly inside scratchDir');
  }

  const rel = relative(absScratch, absOutput);
  const segments = rel.split(sep);
  let current = canonicalScratch;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    const isLast = i === segments.length - 1;
    let segStat: Stats;
    try {
      segStat = lstatSync(current);
    } catch (err) {
      if (isLast && isErrno(err) && err.code === 'ENOENT') {
        break;
      }
      throw forbidden('-o output parent directory must exist inside scratchDir');
    }
    if (segStat.isSymbolicLink()) {
      throw forbidden('-o output path must not traverse or target symlinks');
    }
    if (!isLast && !segStat.isDirectory()) {
      throw forbidden('-o output parent is not a directory');
    }
    if (isLast && !segStat.isFile()) {
      throw forbidden('-o output target must not be a directory or special file');
    }
  }

  const parentCanonical = realpathSync(dirname(join(canonicalScratch, rel)));
  if (!isPathInside(canonicalScratch, parentCanonical)) {
    throw forbidden('-o output parent escapes scratchDir');
  }
  return join(parentCanonical, basename(absOutput));
}

function validateAndNormalizeSubcommandArgs(
  subcommand: GoApprovedSubcommand,
  rawArgs: readonly string[],
  scratchDir: string | undefined,
): readonly string[] {
  if (!Array.isArray(rawArgs) || rawArgs.length > MAX_ARGS_COUNT) {
    throw invalid('args must be a bounded array');
  }

  const allowedSimple = APPROVED_SIMPLE_FLAGS[subcommand];
  const flags: string[] = [];
  const positionals: string[] = [];
  let hasModReadonly = false;
  let hasParallelism = false;
  let hasBuildVcsFalse = false;
  let hasCountOne = false;
  let hasBuildOutput = false;
  let sawPositional = false;

  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = rawArgs[i];
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_ARG_LENGTH) {
      throw invalid('command argument must be a bounded non-empty string');
    }

    // Exact allowlisted go list -f inventory format templates contain Go template braces.
    if (subcommand === 'list' && (token === '-f' || token.startsWith('-f='))) {
      if (sawPositional) {
        throw invalid('flags must appear before positional arguments');
      }
      const fmt = token === '-f' ? rawArgs[++i] : token.slice('-f='.length);
      if (typeof fmt !== 'string' || !APPROVED_GO_LIST_FORMATS.has(fmt)) {
        throw forbidden('disallowed go list -f format template');
      }
      flags.push(`-f=${fmt}`);
      continue;
    }

    if (SHELL_METACHARS.test(token)) {
      throw forbidden('command argument contains disallowed shell metacharacters');
    }

    if (token === '--') {
      throw forbidden('arbitrary pass-through arguments after -- are not allowed');
    }

    if (token.startsWith('-')) {
      if (sawPositional) {
        throw invalid('flags must appear before positional arguments');
      }
      if (subcommand === 'version' || subcommand === 'env') {
        throw forbidden(`flags are not allowed for go ${subcommand}`);
      }

      if (token === '-mod=readonly') {
        if (!hasModReadonly) {
          flags.push('-mod=readonly');
          hasModReadonly = true;
        }
        continue;
      }
      if (token === '-mod') {
        const next = rawArgs[i + 1];
        if (next !== 'readonly') {
          throw forbidden('only -mod=readonly is allowed');
        }
        i += 1;
        if (!hasModReadonly) {
          flags.push('-mod=readonly');
          hasModReadonly = true;
        }
        continue;
      }
      if (token.startsWith('-mod=')) {
        throw forbidden('only -mod=readonly is allowed');
      }

      if (token === '-p=1' || token === '-p=2') {
        flags.push(token);
        hasParallelism = true;
        continue;
      }
      if (token === '-p') {
        const next = rawArgs[i + 1];
        if (next !== '1' && next !== '2') {
          throw forbidden('only -p=1 or -p=2 is allowed');
        }
        i += 1;
        flags.push(`-p=${next}`);
        hasParallelism = true;
        continue;
      }
      if (token.startsWith('-p=')) {
        throw forbidden('only -p=1 or -p=2 is allowed');
      }

      if (token === '-buildvcs=false') {
        if (!hasBuildVcsFalse) {
          flags.push('-buildvcs=false');
          hasBuildVcsFalse = true;
        }
        continue;
      }
      if (token.startsWith('-buildvcs')) {
        throw forbidden('only -buildvcs=false is allowed');
      }

      if (subcommand === 'test' && token === '-count=1') {
        if (!hasCountOne) {
          flags.push('-count=1');
          hasCountOne = true;
        }
        continue;
      }
      if (subcommand === 'test' && token.startsWith('-count')) {
        throw forbidden('only -count=1 is allowed on go test');
      }

      if (allowedSimple.has(token)) {
        flags.push(token);
        continue;
      }

      if (token.startsWith('-tags=')) {
        flags.push(`-tags=${validateBuildTagsValue(token.slice('-tags='.length))}`);
        continue;
      }
      if (token === '-tags') {
        const next = rawArgs[i + 1];
        if (typeof next !== 'string') throw invalid('missing value for -tags');
        i += 1;
        flags.push(`-tags=${validateBuildTagsValue(next)}`);
        continue;
      }

      if (subcommand === 'build') {
        if (token.startsWith('-o=')) {
          flags.push(`-o=${validateOutputPath(token.slice('-o='.length), scratchDir)}`);
          hasBuildOutput = true;
          continue;
        }
        if (token === '-o') {
          const next = rawArgs[i + 1];
          if (typeof next !== 'string') throw invalid('missing value for -o');
          i += 1;
          flags.push(`-o=${validateOutputPath(next, scratchDir)}`);
          hasBuildOutput = true;
          continue;
        }
      }

      if (subcommand === 'test') {
        if (token.startsWith('-run=') || token.startsWith('-skip=')) {
          const eqIdx = token.indexOf('=');
          const flagName = token.slice(0, eqIdx);
          const pattern = token.slice(eqIdx + 1);
          if (!GO_RUN_PATTERN.test(pattern)) {
            throw forbidden(`invalid ${flagName} test selector pattern`);
          }
          flags.push(`${flagName}=${pattern}`);
          continue;
        }
        if (token === '-run' || token === '-skip') {
          const next = rawArgs[i + 1];
          if (typeof next !== 'string' || !GO_RUN_PATTERN.test(next)) {
            throw forbidden(`invalid ${token} test selector pattern`);
          }
          i += 1;
          flags.push(`${token}=${next}`);
          continue;
        }
        if (token.startsWith('-timeout=')) {
          const val = token.slice('-timeout='.length);
          if (!GO_TIMEOUT_PATTERN.test(val)) {
            throw invalid('invalid -timeout duration');
          }
          flags.push(`-timeout=${val}`);
          continue;
        }
        if (token === '-timeout') {
          const next = rawArgs[i + 1];
          if (typeof next !== 'string' || !GO_TIMEOUT_PATTERN.test(next)) {
            throw invalid('invalid -timeout duration');
          }
          i += 1;
          flags.push(`-timeout=${next}`);
          continue;
        }
      }

      throw forbidden(`disallowed Go flag: ${token}`);
    }

    sawPositional = true;
    if (STRICT_NON_FLAG_METACHARS.test(token)) {
      throw forbidden('positional argument contains disallowed characters');
    }

    if (subcommand === 'version') {
      throw forbidden('go version accepts no positional arguments');
    }
    if (subcommand === 'env') {
      if (!APPROVED_GO_ENV_QUERY_KEYS.has(token)) {
        throw forbidden(`disallowed go env query key: ${token}`);
      }
      positionals.push(token);
      continue;
    }

    if (hasParentTraversal(token) || !GO_PACKAGE_SELECTOR_PATTERN.test(token)) {
      throw forbidden(`invalid Go package selector: ${token}`);
    }
    positionals.push(token);
  }

  if (subcommand === 'build' && !hasBuildOutput) {
    throw forbidden('go build requires an explicit safe -o output path inside scratchDir');
  }

  const normalized: string[] = [subcommand];
  if (SUBCOMMANDS_WITH_BUILD_INVARIANTS.has(subcommand)) {
    if (!hasModReadonly) normalized.push('-mod=readonly');
    if (!hasParallelism) normalized.push(`-p=${GO_EXEC_PARALLELISM}`);
    if (!hasBuildVcsFalse) normalized.push('-buildvcs=false');
  }
  if (subcommand === 'test' && !hasCountOne) {
    normalized.push('-count=1');
  }
  normalized.push(...flags, ...positionals);
  return Object.freeze(normalized);
}

function validateBuiltExecutionEnv(
  rawEnv: unknown,
  scratchDir: string | undefined,
  untrustedBoundary: boolean | undefined,
): Readonly<Record<string, string>> {
  if (!isPlainObject(rawEnv)) {
    throw invalid('env must be a plain object produced by buildGoExecutionEnv');
  }
  const metadata = BUILT_ENV_RECORDS.get(rawEnv as Readonly<Record<string, string>>);
  if (metadata === undefined) {
    throw forbidden('env must be constructed by buildGoExecutionEnv');
  }
  assertNoUnsafeKeys(rawEnv, 'env');

  for (const [key, value] of Object.entries(rawEnv)) {
    if (CONTROL_CHARS.test(key) || typeof value !== 'string' || CONTROL_CHARS.test(value)) {
      throw invalid('env entries must be control-free strings');
    }
    if (SENSITIVE_ENV_KEY_PATTERN.test(key)) {
      throw forbidden(`env contains forbidden credential or Git variable: ${key}`);
    }
    if (!APPROVED_EXECUTION_ENV_KEYS.has(key)) {
      throw forbidden(`env contains unapproved variable: ${key}`);
    }
  }

  if (
    rawEnv.GOTOOLCHAIN !== GO_EXEC_OFFLINE_ENV.GOTOOLCHAIN ||
    rawEnv.GOPROXY !== GO_EXEC_OFFLINE_ENV.GOPROXY ||
    rawEnv.GOSUMDB !== GO_EXEC_OFFLINE_ENV.GOSUMDB ||
    rawEnv.GOMAXPROCS !== GO_EXEC_OFFLINE_ENV.GOMAXPROCS ||
    rawEnv.GOENV !== GO_EXEC_OFFLINE_ENV.GOENV ||
    rawEnv.GOWORK !== metadata.goWork ||
    rawEnv.CGO_ENABLED !== metadata.cgoEnabled
  ) {
    throw forbidden('env violates pinned offline execution invariants');
  }

  if (untrustedBoundary === true && metadata.cacheMode !== 'isolated_verifier_persistent') {
    throw forbidden('untrustedBoundary requires isolated_verifier_persistent cache mode');
  }

  if (metadata.cacheMode === 'trusted_shared_unset') {
    if (Object.hasOwn(rawEnv, 'GOCACHE')) {
      throw forbidden('GOCACHE must remain unset in trusted_shared_unset mode');
    }
    if (metadata.xdgCacheHome !== undefined && rawEnv.XDG_CACHE_HOME !== metadata.xdgCacheHome) {
      throw forbidden('XDG_CACHE_HOME does not match validated shared cache base');
    }
  } else if (rawEnv.GOCACHE !== metadata.goCacheEnv) {
    throw forbidden('GOCACHE does not match validated isolated verifier cache');
  }

  if (scratchDir !== undefined) {
    const absScratch = assertValidAbsPath(scratchDir, 'scratchDir');
    if (absScratch !== metadata.scratchDir) {
      throw forbidden('env scratchDir does not match command scratchDir');
    }
  }

  return rawEnv as Readonly<Record<string, string>>;
}

function verifyApprovedToolBinding(
  absExec: string,
  binding: GoApprovedToolBinding | undefined,
): string {
  if (!isPlainObject(binding)) {
    throw forbidden('approvedTool binding is required');
  }
  const boundExec = assertValidAbsPath(binding.executablePath, 'approvedTool.executablePath');
  if (SHELL_METACHARS.test(boundExec) || basename(boundExec) !== 'go') {
    throw forbidden('approvedTool.executablePath must be an absolute path to the go binary');
  }
  if (!SHA256_HEX_PATTERN.test(binding.expectedSha256)) {
    throw invalid('approvedTool.expectedSha256 must be a valid SHA-256 hex digest');
  }
  if (absExec !== boundExec) {
    throw forbidden('executablePath does not match approvedTool binding');
  }

  let canonicalExec: string;
  try {
    canonicalExec = realpathSync(boundExec);
    const st = statSync(canonicalExec);
    if (!st.isFile() || (st.mode & 0o111) === 0) {
      throw forbidden('approved Go binary is not an executable regular file');
    }
  } catch (err) {
    if (err instanceof PostboxError) throw err;
    throw forbidden('approved Go binary is missing or inaccessible');
  }

  const actualSha256 = readRegularFileDigest(canonicalExec, MAX_TOOL_BINARY_BYTES);
  if (!digestsEqual(actualSha256, binding.expectedSha256)) {
    throw forbidden('Go binary SHA-256 does not match approvedTool binding');
  }
  return canonicalExec;
}

function killProcessGroup(pid: number | undefined, fallbackKill: () => boolean): void {
  if (pid === undefined || pid <= 0) {
    fallbackKill();
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (err) {
    if (!isErrno(err) || err.code !== 'ESRCH') {
      fallbackKill();
    }
  }
}

function isProcessGroupEmpty(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 0) return true;
  try {
    process.kill(-pid, 0);
    return false;
  } catch (err) {
    return isErrno(err) && err.code === 'ESRCH';
  }
}

/**
 * Real bounded child-process runner strictly for explicit
 * `trusted_host_synthetic_only` execution. Never represents sandbox isolation
 * authority. Uses `shell: false`, detached process groups, finite positive
 * bounds, SIGKILL cleanup, and bounded post-kill settlement even if `close`
 * never fires.
 */
export function createGoExecProcessRunner(options: GoExecProcessRunnerOptions = {}): GoExecRunner {
  const postKillGraceMs =
    options.postKillGraceMs === undefined
      ? DEFAULT_POST_KILL_GRACE_MS
      : validateFinitePositiveBound(
          options.postKillGraceMs,
          MAX_POST_KILL_GRACE_MS,
          'postKillGraceMs',
        );
  const usesHostSpawn = options.spawnFn === undefined;
  const activeSpawn =
    options.spawnFn ??
    ((cmd, args, opts) => spawn(cmd, args, opts) as ChildProcessWithoutNullStreams);

  const runner: GoExecRunner = {
    run(request: GoExecCommandRequest): Promise<GoExecRunnerOutcome> {
      let timeoutMs: number;
      let outputLimit: number;
      try {
        timeoutMs = validateFinitePositiveBound(
          request.timeoutMs,
          MAX_GO_EXEC_TIMEOUT_MS,
          'timeoutMs',
        );
        outputLimit = validateFinitePositiveBound(
          request.maxOutputBytes,
          MAX_GO_EXEC_MAX_OUTPUT_BYTES,
          'maxOutputBytes',
        );
      } catch (err) {
        return Promise.resolve({
          kind: 'spawn_error',
          code: 'EINVAL',
          message: err instanceof Error ? err.message : 'invalid execution bound',
          reaped: true,
        });
      }

      return new Promise<GoExecRunnerOutcome>((resolvePromise) => {
        let settled = false;
        let timedOut = false;
        let outputTruncated = false;
        let terminated = false;
        let spawnErrorCode: string | undefined;
        let spawnErrorMessage: string | undefined;
        let totalOutputBytes = 0;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];

        const child = activeSpawn(request.executablePath, [...request.args], {
          cwd: request.cwd,
          env: { ...request.env },
          shell: false,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        const clearTimers = (): void => {
          clearTimeout(timer);
          if (graceTimer !== undefined) {
            clearTimeout(graceTimer);
            graceTimer = undefined;
          }
        };

        const finish = (outcome: GoExecRunnerOutcome): void => {
          if (settled) return;
          settled = true;
          clearTimers();
          resolvePromise(outcome);
        };

        const terminate = (): void => {
          if (terminated) return;
          terminated = true;
          killProcessGroup(child.pid, () => child.kill('SIGKILL'));
          // Guarantee bounded settlement even if child 'close' never fires.
          graceTimer = setTimeout(() => {
            killProcessGroup(child.pid, () => child.kill('SIGKILL'));
            stdoutChunks.length = 0;
            stderrChunks.length = 0;
            finish({
              kind: 'exited',
              exitCode: null,
              signal: null,
              stdout: '',
              stderr: '',
              outputTruncated,
              timedOut,
              reaped: false,
            });
          }, postKillGraceMs);
        };

        const timer = setTimeout(() => {
          timedOut = true;
          terminate();
        }, timeoutMs);

        child.stdout.on('data', (chunk: Buffer) => {
          totalOutputBytes += chunk.length;
          if (totalOutputBytes > outputLimit) {
            outputTruncated = true;
            terminate();
            return;
          }
          stdoutChunks.push(chunk);
        });

        child.stderr.on('data', (chunk: Buffer) => {
          totalOutputBytes += chunk.length;
          if (totalOutputBytes > outputLimit) {
            outputTruncated = true;
            terminate();
            return;
          }
          stderrChunks.push(chunk);
        });

        child.once('error', (err: NodeJS.ErrnoException) => {
          spawnErrorCode = typeof err.code === 'string' ? err.code : 'UNKNOWN';
          spawnErrorMessage = err.message;
          if (child.pid === undefined) {
            finish({
              kind: 'spawn_error',
              code: spawnErrorCode,
              message: spawnErrorMessage,
              reaped: true,
            });
          }
        });

        child.once('close', (exitCode, signal) => {
          const confirmReaped = async (): Promise<boolean> => {
            for (let attempt = 0; attempt < 5; attempt += 1) {
              if (isProcessGroupEmpty(child.pid)) return true;
              killProcessGroup(child.pid, () => child.kill('SIGKILL'));
              await new Promise((r) => setTimeout(r, 20));
            }
            return isProcessGroupEmpty(child.pid);
          };

          void confirmReaped().then((reaped) => {
            if (spawnErrorCode !== undefined) {
              stdoutChunks.length = 0;
              stderrChunks.length = 0;
              finish({
                kind: 'spawn_error',
                code: spawnErrorCode,
                ...(spawnErrorMessage !== undefined ? { message: spawnErrorMessage } : {}),
                reaped,
              });
              return;
            }
            const stdoutText = outputTruncated ? '' : Buffer.concat(stdoutChunks).toString('utf8');
            const stderrText = outputTruncated ? '' : Buffer.concat(stderrChunks).toString('utf8');
            stdoutChunks.length = 0;
            stderrChunks.length = 0;
            finish({
              kind: 'exited',
              exitCode,
              signal,
              stdout: stdoutText,
              stderr: stderrText,
              outputTruncated,
              timedOut,
              reaped,
            });
          });
        });
      });
    },
  };

  if (usesHostSpawn) {
    HOST_SPAWN_RUNNERS.add(runner);
  }
  PROCESS_RUNNER_GRACE_MS.set(runner, postKillGraceMs);
  return runner;
}

/**
 * Execute an approved, bounded offline Go subcommand (`version`, `env`, `vet`,
 * `build`, `list`, `test`). Requires a verified `approvedTool` SHA-256 binding,
 * a builder-derived `env` from `buildGoExecutionEnv`, finite positive bounds,
 * and an explicit `executionBoundary`. Direct host spawn is restricted to
 * explicit `trusted_host_synthetic_only` checks only.
 */
export async function runBoundedGoCommand(
  spec: GoExecCommandSpec,
  runner?: GoExecRunner,
): Promise<GoBoundedCommandResult> {
  if (!isPlainObject(spec)) {
    throw invalid('command spec must be a mapping');
  }
  assertNoUnsafeKeys(spec, 'command spec');

  if (
    spec.executionBoundary !== 'in_boundary_runner' &&
    spec.executionBoundary !== 'trusted_host_synthetic_only'
  ) {
    throw forbidden('executionBoundary must be in_boundary_runner or trusted_host_synthetic_only');
  }
  if (spec.executionBoundary === 'trusted_host_synthetic_only' && spec.untrustedBoundary === true) {
    throw forbidden('trusted_host_synthetic_only is forbidden in untrusted boundaries');
  }

  let activeRunner: GoExecRunner;
  if (spec.executionBoundary === 'in_boundary_runner') {
    if (runner === undefined || typeof runner.run !== 'function') {
      throw forbidden('in_boundary_runner requires an approved runner');
    }
    if (HOST_SPAWN_RUNNERS.has(runner)) {
      throw forbidden('direct host spawn runner cannot be used as an in_boundary_runner');
    }
    activeRunner = runner;
  } else {
    activeRunner = runner ?? createGoExecProcessRunner();
  }

  const absExec = assertValidAbsPath(spec.executablePath, 'executablePath');
  if (SHELL_METACHARS.test(absExec) || basename(absExec) !== 'go') {
    throw forbidden('executablePath must be an absolute path to the go binary');
  }
  const canonicalExec = verifyApprovedToolBinding(absExec, spec.approvedTool);

  const absCwd = assertValidAbsPath(spec.cwd, 'cwd');
  if (SHELL_METACHARS.test(absCwd)) {
    throw invalid('cwd contains disallowed characters');
  }

  if (typeof spec.subcommand !== 'string' || !APPROVED_GO_SUBCOMMAND_SET.has(spec.subcommand)) {
    throw forbidden(`unapproved Go subcommand: ${String(spec.subcommand)}`);
  }

  const env = validateBuiltExecutionEnv(spec.env, spec.scratchDir, spec.untrustedBoundary);
  const args = validateAndNormalizeSubcommandArgs(spec.subcommand, spec.args, spec.scratchDir);

  const timeoutMs =
    spec.timeoutMs === undefined
      ? DEFAULT_GO_EXEC_TIMEOUT_MS
      : validateFinitePositiveBound(spec.timeoutMs, MAX_GO_EXEC_TIMEOUT_MS, 'timeoutMs');
  const maxOutputBytes =
    spec.maxOutputBytes === undefined
      ? DEFAULT_GO_EXEC_MAX_OUTPUT_BYTES
      : validateFinitePositiveBound(
          spec.maxOutputBytes,
          MAX_GO_EXEC_MAX_OUTPUT_BYTES,
          'maxOutputBytes',
        );

  const startNs = process.hrtime.bigint();
  const runnerGraceMs = PROCESS_RUNNER_GRACE_MS.get(activeRunner);
  const settlementDeadlineMs =
    runnerGraceMs === undefined ? timeoutMs : timeoutMs + runnerGraceMs + 50;

  const runnerPromise = Promise.resolve().then(() =>
    activeRunner.run({
      executablePath: canonicalExec,
      subcommand: spec.subcommand,
      args,
      cwd: absCwd,
      env,
      timeoutMs,
      maxOutputBytes,
    }),
  );

  const rawOutcome = await new Promise<unknown>((resolveOutcome, rejectOutcome) => {
    let settled = false;
    const deadlineTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolveOutcome({
        kind: 'exited',
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        outputTruncated: false,
        timedOut: true,
        reaped: false,
      });
    }, settlementDeadlineMs);

    runnerPromise.then(
      (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        resolveOutcome(result);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        rejectOutcome(err);
      },
    );
  });

  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
  const durationMs = Math.max(0, Math.round(elapsedMs));
  const argv = Object.freeze([canonicalExec, ...args]);
  const outcome = normalizeRawRunnerOutcome(rawOutcome);

  if (outcome.kind === 'spawn_error') {
    return {
      subcommand: spec.subcommand,
      argv,
      args,
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      outputTruncated: false,
      timedOut: false,
      reaped: outcome.reaped,
      ok: false,
      spawnErrorCode: outcome.code,
      diagnosticCode: outcome.reaped ? 'spawn_error' : 'execution_interrupted',
      durationMs,
    };
  }

  const capped = enforceCombinedOutputCap(
    outcome.stdout,
    outcome.stderr,
    maxOutputBytes,
    outcome.outputTruncated,
  );

  const effectiveTimedOut = outcome.timedOut || elapsedMs > timeoutMs;

  let diagnosticCode: GoExecDiagnosticCode = 'ok';
  if (!outcome.reaped) {
    diagnosticCode = 'execution_interrupted';
  } else if (effectiveTimedOut) {
    diagnosticCode = 'execution_timed_out';
  } else if (capped.outputTruncated) {
    diagnosticCode = 'output_truncated';
  } else if (outcome.exitCode !== 0 || outcome.signal !== null) {
    diagnosticCode = 'command_failed';
  }

  return {
    subcommand: spec.subcommand,
    argv,
    args,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    stdout: capped.stdout,
    stderr: capped.stderr,
    outputTruncated: capped.outputTruncated,
    timedOut: effectiveTimedOut,
    reaped: outcome.reaped,
    ok: diagnosticCode === 'ok',
    diagnosticCode,
    durationMs,
  };
}
