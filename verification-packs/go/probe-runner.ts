import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

import {
  MAX_PROBE_CPUS,
  MAX_PROBE_MEMORY_MB,
  MAX_PROBE_OUTPUT_BYTES,
  MAX_PROBE_PIDS_LIMIT,
  MAX_PROBE_TIMEOUT_MS,
  createLinuxCgroupBwrapBoundary,
  type ApprovedSandboxBoundary,
  type ProfileNetworkMode,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../src/adapters/verification-profiles';
import type {
  PassVerificationReason,
  UnavailableVerificationReason,
  UnknownVerificationReason,
} from '../../src/domain/verification';

export const GO_PROBE_OFFLINE_ENV = Object.freeze({
  GOTOOLCHAIN: 'local',
  GOPROXY: 'off',
  GOSUMDB: 'off',
  GOMAXPROCS: '2',
});

export const GO_PROBE_PARALLELISM = 2;

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024;
const MAX_MODULE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SELECTED_PACKAGES = 128;
const MAX_BUILD_TAGS = 64;
const BUILD_TAG_PATTERN = /^[A-Za-z0-9_.-]+$/;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const SAFE_TOKEN_MAX_LENGTH = 128;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const GO_VERSION_LINE_PATTERN = /^go version (go\S+) (\S+)\/(\S+)$/;
const GO_DIRECTIVE_PATTERN = /^go(\d+\.\d+)/;
const PURE_OFFLINE_MISSING_DEPENDENCY_LINE_PATTERN =
  /^(?:go:\s+(?:(?:downloading\s+)?[^\s:;]+(?:\s+v?[^\s:;]+)?(?:\s+requires\s+[^\s:;]+)?)|package\s+[^\s:;]+(?:\s+imports\s+[^\s:;]+)?|[^\s:;]+\.go:\d+(?::\d+)?):\s+module lookup disabled by GOPROXY=off$/;
const SENSITIVE_ENV_KEY_PATTERN =
  /^(?:GIT_|SSH_|AWS_|GITHUB_|GH_|NPM_|DOCKER_|KUBE|GOOGLE_|GCP_|AZURE_)|(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_KEY|AUTH_KEY|PRIVATE_KEY|COOKIE)/i;
const ALLOWED_EXTRA_ENV_KEYS = new Set([
  'PATH',
  'CC',
  'GOOS',
  'GOARCH',
  'CGO_ENABLED',
  'GOMODCACHE',
  'XDG_CACHE_HOME',
]);

export type GoCacheMode = 'trusted_shared_unset' | 'isolated_verifier_persistent';
export type GoDependencyMode = 'none' | 'readonly_cache' | 'vendor';
export type GoWorkspaceMode = 'off' | 'approved_file';
export type GoDependencyFailureKind = 'missing_dependency' | 'invalid_metadata' | 'unknown';

export type GoProbeDiagnosticCode =
  | 'ok'
  | 'invalid_config'
  | 'network_not_none'
  | 'scratch_inside_checkout'
  | 'scratch_unavailable'
  | 'scratch_cleanup_failed'
  | 'cache_misconfigured'
  | 'cache_denied'
  | 'toolchain_unavailable'
  | 'toolchain_version_mismatch'
  | 'target_mismatch'
  | 'cgo_disabled'
  | 'cgo_mismatch'
  | 'cgo_compiler_unavailable'
  | 'dependency_unavailable'
  | 'invalid_module_metadata'
  | 'dependency_probe_ambiguous'
  | 'source_mutated'
  | 'compile_failed'
  | 'execution_timed_out'
  | 'execution_interrupted'
  | 'output_truncated';

export interface GoProbeCommandSpec {
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

export type GoProbeCommandOutcome =
  | {
      readonly kind: 'exited';
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stdout: string;
      readonly outputTruncated: boolean;
      readonly timedOut: boolean;
      readonly reaped: boolean;
      readonly dependencyFailureKind?: GoDependencyFailureKind;
    }
  | {
      readonly kind: 'spawn_error';
      readonly code: string;
      readonly reaped: boolean;
    };

export interface GoProbeCommandRunner {
  readonly run: (spec: GoProbeCommandSpec) => Promise<GoProbeCommandOutcome>;
}

export interface GoProbeFs {
  readonly realpath: (path: string) => string;
  readonly isDirectory: (path: string) => boolean;
  readonly isExecutable: (path: string) => boolean;
  readonly isFile: (path: string) => boolean;
  readonly isWritableDir: (dirPath: string) => boolean;
  readonly exists: (path: string) => boolean;
  readonly readFileBytes: (path: string) => Buffer;
  readonly mkdtemp: (prefix: string) => string;
  readonly mkdir: (dirPath: string, mode?: number) => void;
  readonly chmod: (path: string, mode: number) => void;
  readonly writeFile: (path: string, content: string, mode?: number) => void;
  readonly removeDir: (dirPath: string) => void;
}

export interface GoReadinessProbeConfig {
  readonly goPath: string;
  readonly expectedGoVersion: string;
  readonly expectedGoos: string;
  readonly expectedGoarch: string;
  readonly cgoRequired: boolean;
  readonly cCompilerPath?: string;
  readonly network: ProfileNetworkMode;
  readonly cacheMode: GoCacheMode;
  readonly persistentCacheDir?: string;
  readonly xdgCacheHome?: string;
  readonly scratchBaseDir: string;
  readonly checkoutRoots: readonly string[];
  readonly dependencyMode?: GoDependencyMode;
  readonly moduleRoot?: string;
  readonly approvedModuleRoots?: readonly string[];
  readonly workspaceMode?: GoWorkspaceMode;
  readonly workspaceFile?: string;
  readonly approvedWorkspaceFiles?: readonly string[];
  readonly selectedPackages?: readonly string[];
  readonly buildTags?: readonly string[];
  readonly preparedModuleCachePath?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly inheritedPath?: string;
}

export type GoProbeOutcome = 'pass' | 'unavailable' | 'unknown';
export type GoProbeReason =
  PassVerificationReason | UnavailableVerificationReason | UnknownVerificationReason;

export interface GoProbeResult {
  readonly ready: boolean;
  readonly outcome: GoProbeOutcome;
  readonly reason: GoProbeReason;
  readonly evidenceDigest: string;
  readonly diagnosticCode?: GoProbeDiagnosticCode;
}

export interface GoProbeWireOutput {
  readonly ready: boolean;
  readonly outcome: GoProbeOutcome;
  readonly reason: GoProbeReason;
  readonly evidenceDigest: string;
}

export interface RunGoReadinessProbeDeps {
  readonly runner?: GoProbeCommandRunner;
  readonly fs?: GoProbeFs;
}

export interface GoPackSandboxBoundaryOptions {
  readonly maxMemoryMb?: number;
  readonly maxCpus?: number;
  readonly maxPidsLimit?: number;
  readonly maxOutputBytes?: number;
  readonly checkoutRoots?: readonly string[];
  readonly allowedPersistentCacheDir?: string;
  readonly bwrapPath?: string;
  readonly systemdRunPath?: string;
  readonly systemctlPath?: string;
  readonly delegateBoundary?: ApprovedSandboxBoundary;
  /** Test-only mock runner; never represents real sandbox authority. */
  readonly runner?: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>;
  readonly realpath?: (path: string) => string;
}

function isSafeToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= SAFE_TOKEN_MAX_LENGTH &&
    SAFE_TOKEN_PATTERN.test(value)
  );
}

function isValidAbsPath(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && !CONTROL_CHARS.test(value);
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function canonicalEvidenceDigest(payload: Record<string, unknown>): string {
  const sorted = Object.fromEntries(
    Object.entries(payload)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return sha256Hex(JSON.stringify(sorted));
}

function classifyDependencyFailureText(text: string): GoDependencyFailureKind {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return 'unknown';
  return lines.every((line) => PURE_OFFLINE_MISSING_DEPENDENCY_LINE_PATTERN.test(line))
    ? 'missing_dependency'
    : 'unknown';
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

function closeFdQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch (err) {
    if (isErrno(err) && err.code === 'EBADF') return;
    throw err;
  }
}

function unlinkProbeFileIfPresent(probeFile: string): void {
  try {
    unlinkSync(probeFile);
  } catch (err) {
    if (isErrno(err) && err.code === 'ENOENT') return;
    throw err;
  }
}

function probeDirWritable(dirPath: string): boolean {
  const probeFile = join(dirPath, `.postbox-probe-write-${randomUUID()}`);
  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(
      probeFile,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    created = true;
    closeSync(fd);
    fd = undefined;
    unlinkSync(probeFile);
    created = false;
    return true;
  } catch (err) {
    if (fd !== undefined) closeFdQuietly(fd);
    if (created) unlinkProbeFileIfPresent(probeFile);
    return err === undefined ? false : false;
  }
}

function readRegularFileBounded(targetPath: string, maxBytes: number): Buffer {
  const entry = lstatSync(targetPath);
  if (entry.isSymbolicLink() || !entry.isFile()) {
    const err = new Error('expected a regular non-symlink file') as NodeJS.ErrnoException;
    err.code = 'EACCES';
    throw err;
  }
  if (entry.size > maxBytes) {
    const err = new Error('file exceeds allowed byte limit') as NodeJS.ErrnoException;
    err.code = 'EFBIG';
    throw err;
  }
  const fd = openSync(
    targetPath,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== entry.dev || opened.ino !== entry.ino || !opened.isFile()) {
      const err = new Error('file identity changed during open') as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw err;
    }
    if (opened.size > maxBytes) {
      const err = new Error('file exceeds allowed byte limit') as NodeJS.ErrnoException;
      err.code = 'EFBIG';
      throw err;
    }
    const content = readFileSync(fd);
    if (content.length > maxBytes) {
      const err = new Error('file exceeds allowed byte limit') as NodeJS.ErrnoException;
      err.code = 'EFBIG';
      throw err;
    }
    return content;
  } finally {
    closeSync(fd);
  }
}

export const defaultGoProbeFs: GoProbeFs = {
  realpath: (targetPath) => realpathSync(targetPath),
  isDirectory: (targetPath) => {
    try {
      const st = lstatSync(targetPath);
      return !st.isSymbolicLink() && st.isDirectory();
    } catch {
      return false;
    }
  },
  isExecutable: (targetPath) => {
    try {
      const resolved = realpathSync(targetPath);
      const st = statSync(resolved);
      return st.isFile() && (st.mode & 0o111) !== 0;
    } catch {
      return false;
    }
  },
  isFile: (targetPath) => {
    try {
      const st = lstatSync(targetPath);
      return !st.isSymbolicLink() && st.isFile();
    } catch {
      return false;
    }
  },
  isWritableDir: probeDirWritable,
  exists: (targetPath) => {
    try {
      lstatSync(targetPath);
      return true;
    } catch {
      return false;
    }
  },
  readFileBytes: (targetPath) => readRegularFileBounded(targetPath, MAX_MODULE_FILE_BYTES),
  mkdtemp: (prefix) => mkdtempSync(prefix),
  mkdir: (dirPath, mode = 0o700) => {
    mkdirSync(dirPath, { recursive: false, mode });
  },
  chmod: (targetPath, mode) => {
    chmodSync(targetPath, mode);
  },
  writeFile: (targetPath, content, mode = 0o600) => {
    writeFileSync(targetPath, content, { encoding: 'utf8', mode });
  },
  removeDir: (dirPath) => {
    rmSync(dirPath, { recursive: true, force: true });
  },
};

/**
 * Bounded local process runner for opt-in isolated synthetic Go smoke checks.
 * Never used as a plain-spawn fallback inside `createGoPackSandboxBoundary`.
 */
export function createGoProcessRunner(): GoProbeCommandRunner {
  return {
    run(spec: GoProbeCommandSpec): Promise<GoProbeCommandOutcome> {
      if (!isValidAbsPath(spec.executablePath) || !isValidAbsPath(spec.cwd)) {
        return Promise.resolve({ kind: 'spawn_error', code: 'EINVAL', reaped: true });
      }
      const timeoutMs = Math.min(Math.max(1, Math.floor(spec.timeoutMs)), MAX_PROBE_TIMEOUT_MS);
      const outputLimit = Math.min(
        Math.max(1, Math.floor(spec.maxOutputBytes)),
        MAX_PROBE_OUTPUT_BYTES,
      );

      return new Promise<GoProbeCommandOutcome>((resolve) => {
        let settled = false;
        let timedOut = false;
        let outputTruncated = false;
        let terminated = false;
        let spawnErrorCode: string | undefined;
        let totalOutputBytes = 0;
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];

        const child = spawn(spec.executablePath, [...spec.args], {
          cwd: spec.cwd,
          env: { ...spec.env },
          shell: false,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        const terminate = (): void => {
          if (terminated) return;
          terminated = true;
          killProcessGroup(child.pid, () => child.kill('SIGKILL'));
        };

        const timer = setTimeout(() => {
          timedOut = true;
          terminate();
        }, timeoutMs);

        const finish = (outcome: GoProbeCommandOutcome): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(outcome);
        };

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
          // Buffer only within the shared byte cap; classify on close and discard before finish.
          stderrChunks.push(chunk);
        });

        child.once('error', (err: NodeJS.ErrnoException) => {
          spawnErrorCode = typeof err.code === 'string' ? err.code : 'UNKNOWN';
          if (child.pid === undefined) {
            finish({ kind: 'spawn_error', code: spawnErrorCode, reaped: true });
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
              finish({ kind: 'spawn_error', code: spawnErrorCode, reaped });
              return;
            }
            const stdoutText = outputTruncated ? '' : Buffer.concat(stdoutChunks).toString('utf8');
            const stderrText = outputTruncated ? '' : Buffer.concat(stderrChunks).toString('utf8');
            stdoutChunks.length = 0;
            stderrChunks.length = 0;
            let finalDepKind: GoDependencyFailureKind | undefined;
            if (exitCode !== 0 || signal !== null) {
              finalDepKind =
                signal === null && !outputTruncated
                  ? classifyDependencyFailureText(`${stderrText}\n${stdoutText}`)
                  : 'unknown';
            }
            finish({
              kind: 'exited',
              exitCode,
              signal,
              stdout: stdoutText,
              outputTruncated,
              timedOut,
              reaped,
              ...(finalDepKind !== undefined ? { dependencyFailureKind: finalDepKind } : {}),
            });
          });
        });
      });
    },
  };
}

function buildProbeEnv(options: {
  scratchDir: string;
  goos: string;
  goarch: string;
  cgoRequired: boolean;
  goWork: string;
  cCompilerPath?: string;
  preparedModuleCachePath?: string;
  persistentCacheDir?: string;
  xdgCacheHome?: string;
  inheritedPath?: string;
}): Readonly<Record<string, string>> {
  const env: Record<string, string> = {
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    HOME: options.scratchDir,
    TMPDIR: options.scratchDir,
    GOTOOLCHAIN: GO_PROBE_OFFLINE_ENV.GOTOOLCHAIN,
    GOPROXY: GO_PROBE_OFFLINE_ENV.GOPROXY,
    GOSUMDB: GO_PROBE_OFFLINE_ENV.GOSUMDB,
    GOMAXPROCS: GO_PROBE_OFFLINE_ENV.GOMAXPROCS,
    GOOS: options.goos,
    GOARCH: options.goarch,
    CGO_ENABLED: options.cgoRequired ? '1' : '0',
    GOWORK: options.goWork,
  };
  if (options.inheritedPath && !CONTROL_CHARS.test(options.inheritedPath)) {
    env.PATH = options.inheritedPath;
  }
  if (options.cgoRequired && options.cCompilerPath) {
    env.CC = options.cCompilerPath;
  }
  if (options.preparedModuleCachePath) {
    env.GOMODCACHE = options.preparedModuleCachePath;
  }
  if (options.persistentCacheDir) {
    env.GOCACHE = options.persistentCacheDir;
  } else if (options.xdgCacheHome) {
    env.XDG_CACHE_HOME = options.xdgCacheHome;
  }
  return Object.freeze(env);
}

function buildFailureResult(
  outcome: 'unavailable' | 'unknown',
  reason: UnavailableVerificationReason | UnknownVerificationReason,
  diagnosticCode: GoProbeDiagnosticCode,
  evidenceContext: Record<string, unknown>,
): GoProbeResult {
  return {
    ready: false,
    outcome,
    reason,
    diagnosticCode,
    evidenceDigest: canonicalEvidenceDigest({
      ...evidenceContext,
      ready: false,
      outcome,
      reason,
      diagnosticCode,
    }),
  };
}

function classifyCommandFailure(
  outcome: GoProbeCommandOutcome,
  fallbackReason: UnavailableVerificationReason,
  fallbackCode: GoProbeDiagnosticCode,
): { reason: UnavailableVerificationReason; code: GoProbeDiagnosticCode } | null {
  if (!outcome.reaped) {
    return { reason: 'execution_interrupted', code: 'execution_interrupted' };
  }
  if (outcome.kind === 'spawn_error') {
    const reason: UnavailableVerificationReason =
      outcome.code === 'EACCES' || outcome.code === 'EPERM' ? 'sandbox_denied' : fallbackReason;
    return { reason, code: fallbackCode };
  }
  if (outcome.timedOut) {
    return { reason: 'execution_timed_out', code: 'execution_timed_out' };
  }
  if (outcome.outputTruncated) {
    return { reason: 'runtime_unavailable', code: 'output_truncated' };
  }
  if (outcome.exitCode !== 0 || outcome.signal !== null) {
    return { reason: fallbackReason, code: fallbackCode };
  }
  return null;
}

function resolveCanonicalPathList(fs: GoProbeFs, paths: readonly string[]): string[] | null {
  const canonical: string[] = [];
  for (const entry of paths) {
    if (!isValidAbsPath(entry)) return null;
    try {
      canonical.push(fs.realpath(entry));
    } catch {
      return null;
    }
  }
  return canonical;
}

type OptionalDigestResult =
  | { readonly kind: 'absent' }
  | { readonly kind: 'ok'; readonly digest: string }
  | { readonly kind: 'error' };

function readOptionalFileDigest(fs: GoProbeFs, filePath: string): OptionalDigestResult {
  if (!fs.exists(filePath)) return { kind: 'absent' };
  if (!fs.isFile(filePath)) return { kind: 'error' };
  try {
    return { kind: 'ok', digest: sha256Hex(fs.readFileBytes(filePath)) };
  } catch {
    return { kind: 'error' };
  }
}

function optionalDigestEqual(a: OptionalDigestResult, b: OptionalDigestResult): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'ok' && b.kind === 'ok') return a.digest === b.digest;
  return true;
}

function validateSelectedPackages(raw: readonly string[] | undefined): readonly string[] | null {
  if (raw === undefined) return ['./...'];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SELECTED_PACKAGES) return null;
  const packages: string[] = [];
  for (const entry of raw) {
    if (
      typeof entry !== 'string' ||
      entry.trim() === '' ||
      entry.startsWith('-') ||
      entry.length > 256 ||
      CONTROL_CHARS.test(entry)
    ) {
      return null;
    }
    if (!packages.includes(entry)) packages.push(entry);
  }
  return packages;
}

function validateBuildTags(raw: readonly string[] | undefined): readonly string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_BUILD_TAGS) return null;
  const tags = new Set<string>();
  for (const tag of raw) {
    if (
      typeof tag !== 'string' ||
      tag.length < 1 ||
      tag.length > 64 ||
      !BUILD_TAG_PATTERN.test(tag)
    ) {
      return null;
    }
    tags.add(tag);
  }
  return [...tags].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function deriveGoDirective(expectedGoVersion: string): string {
  const match = GO_DIRECTIVE_PATTERN.exec(expectedGoVersion);
  return match?.[1] ?? '1.21';
}

function buildSyntheticMainGo(cgoRequired: boolean): string {
  if (cgoRequired) {
    return [
      'package main',
      '',
      '/*',
      'static int postbox_probe_ok(void) { return 0; }',
      '*/',
      'import "C"',
      '',
      'func main() {',
      '\t_ = C.postbox_probe_ok()',
      '}',
      '',
    ].join('\n');
  }
  return ['package main', '', 'func main() {}', ''].join('\n');
}

/**
 * Execute a bounded, fail-closed Go readiness probe verifying offline env,
 * native toolchain/target, observed CGO and canonical cache paths, prepared
 * package/test dependencies with explicit `GOWORK` and no source mutation,
 * scratch containment/cleanup, and an actual synthetic offline compile inside
 * disposable scratch.
 */
export async function runGoReadinessProbe(
  config: GoReadinessProbeConfig,
  deps: RunGoReadinessProbeDeps = {},
): Promise<GoProbeResult> {
  const fs = deps.fs ?? defaultGoProbeFs;
  const runner = deps.runner ?? createGoProcessRunner();
  const dependencyMode: GoDependencyMode =
    config.dependencyMode ?? (config.moduleRoot ? 'readonly_cache' : 'none');
  const workspaceMode: GoWorkspaceMode = config.workspaceMode ?? 'off';
  const validatedBuildTags = validateBuildTags(config.buildTags);

  const evidenceContext: Record<string, unknown> = {
    expectedGoVersion: config.expectedGoVersion,
    expectedGoos: config.expectedGoos,
    expectedGoarch: config.expectedGoarch,
    cgoRequired: config.cgoRequired,
    network: config.network,
    cacheMode: config.cacheMode,
    dependencyMode,
    workspaceMode,
    buildTags: validatedBuildTags ?? [],
    parallelism: GO_PROBE_PARALLELISM,
  };

  if (validatedBuildTags === null) {
    return buildFailureResult(
      'unavailable',
      'profile_unavailable',
      'invalid_config',
      evidenceContext,
    );
  }

  if (
    !isValidAbsPath(config.goPath) ||
    !isSafeToken(config.expectedGoVersion) ||
    !isSafeToken(config.expectedGoos) ||
    !isSafeToken(config.expectedGoarch) ||
    !isValidAbsPath(config.scratchBaseDir) ||
    (config.cacheMode !== 'trusted_shared_unset' &&
      config.cacheMode !== 'isolated_verifier_persistent') ||
    (workspaceMode !== 'off' && workspaceMode !== 'approved_file')
  ) {
    return buildFailureResult(
      'unavailable',
      'profile_unavailable',
      'invalid_config',
      evidenceContext,
    );
  }

  if (config.network !== 'none') {
    return buildFailureResult('unavailable', 'sandbox_denied', 'network_not_none', evidenceContext);
  }

  const timeoutMs = Math.min(
    Math.max(1, Math.floor(config.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS)),
    MAX_PROBE_TIMEOUT_MS,
  );
  const maxOutputBytes = Math.min(
    Math.max(1, Math.floor(config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES)),
    MAX_PROBE_OUTPUT_BYTES,
  );

  const canonicalCheckouts = resolveCanonicalPathList(fs, config.checkoutRoots);
  if (!canonicalCheckouts) {
    return buildFailureResult(
      'unavailable',
      'sandbox_denied',
      'scratch_unavailable',
      evidenceContext,
    );
  }

  let canonicalScratchBase: string;
  try {
    canonicalScratchBase = fs.realpath(config.scratchBaseDir);
    if (!fs.isDirectory(canonicalScratchBase)) {
      return buildFailureResult(
        'unavailable',
        'sandbox_denied',
        'scratch_unavailable',
        evidenceContext,
      );
    }
  } catch {
    return buildFailureResult(
      'unavailable',
      'sandbox_denied',
      'scratch_unavailable',
      evidenceContext,
    );
  }

  for (const checkoutRoot of canonicalCheckouts) {
    if (isPathInside(checkoutRoot, canonicalScratchBase)) {
      return buildFailureResult(
        'unavailable',
        'sandbox_denied',
        'scratch_inside_checkout',
        evidenceContext,
      );
    }
  }

  let canonicalGoPath: string;
  try {
    if (!fs.isExecutable(config.goPath)) {
      return buildFailureResult(
        'unavailable',
        'runtime_unavailable',
        'toolchain_unavailable',
        evidenceContext,
      );
    }
    canonicalGoPath = fs.realpath(config.goPath);
  } catch {
    return buildFailureResult(
      'unavailable',
      'runtime_unavailable',
      'toolchain_unavailable',
      evidenceContext,
    );
  }

  let canonicalCCompiler: string | undefined;
  if (config.cgoRequired) {
    if (!isValidAbsPath(config.cCompilerPath)) {
      return buildFailureResult(
        'unavailable',
        'runtime_unavailable',
        'cgo_compiler_unavailable',
        evidenceContext,
      );
    }
    try {
      if (!fs.isExecutable(config.cCompilerPath)) {
        return buildFailureResult(
          'unavailable',
          'runtime_unavailable',
          'cgo_compiler_unavailable',
          evidenceContext,
        );
      }
      canonicalCCompiler = fs.realpath(config.cCompilerPath);
    } catch {
      return buildFailureResult(
        'unavailable',
        'runtime_unavailable',
        'cgo_compiler_unavailable',
        evidenceContext,
      );
    }
  }

  let canonicalModCache: string | undefined;
  if (config.preparedModuleCachePath !== undefined) {
    if (!isValidAbsPath(config.preparedModuleCachePath)) {
      return buildFailureResult(
        'unavailable',
        'dependency_unavailable',
        'dependency_unavailable',
        evidenceContext,
      );
    }
    try {
      canonicalModCache = fs.realpath(config.preparedModuleCachePath);
      if (!fs.isDirectory(canonicalModCache)) {
        return buildFailureResult(
          'unavailable',
          'dependency_unavailable',
          'dependency_unavailable',
          evidenceContext,
        );
      }
    } catch {
      return buildFailureResult(
        'unavailable',
        'dependency_unavailable',
        'dependency_unavailable',
        evidenceContext,
      );
    }
  }

  let canonicalXdgCacheHome: string | undefined;
  if (config.cacheMode === 'trusted_shared_unset' && config.xdgCacheHome !== undefined) {
    if (!isValidAbsPath(config.xdgCacheHome)) {
      return buildFailureResult(
        'unavailable',
        'sandbox_denied',
        'cache_misconfigured',
        evidenceContext,
      );
    }
    try {
      canonicalXdgCacheHome = fs.realpath(config.xdgCacheHome);
      if (!fs.isDirectory(canonicalXdgCacheHome)) {
        return buildFailureResult(
          'unavailable',
          'sandbox_denied',
          'cache_misconfigured',
          evidenceContext,
        );
      }
    } catch {
      return buildFailureResult(
        'unavailable',
        'sandbox_denied',
        'cache_misconfigured',
        evidenceContext,
      );
    }
    if (
      isPathInside(canonicalScratchBase, canonicalXdgCacheHome) ||
      canonicalCheckouts.some((root) => isPathInside(root, canonicalXdgCacheHome!))
    ) {
      return buildFailureResult(
        'unavailable',
        'sandbox_denied',
        'cache_misconfigured',
        evidenceContext,
      );
    }
  }

  let scratchDir = '';
  let cleanupFailed = false;
  let result: GoProbeResult;

  try {
    scratchDir = fs.mkdtemp(join(canonicalScratchBase, 'postbox-go-probe-'));
    fs.chmod(scratchDir, 0o700);
    const canonicalScratchDir = fs.realpath(scratchDir);
    if (
      !isPathInside(canonicalScratchBase, canonicalScratchDir) ||
      canonicalCheckouts.some((root) => isPathInside(root, canonicalScratchDir))
    ) {
      result = buildFailureResult(
        'unavailable',
        'sandbox_denied',
        'scratch_inside_checkout',
        evidenceContext,
      );
    } else {
      result = await executeProbeSteps({
        config,
        fs,
        runner,
        dependencyMode,
        workspaceMode,
        evidenceContext,
        canonicalGoPath,
        canonicalCCompiler,
        canonicalModCache,
        canonicalScratchBase,
        canonicalScratchDir,
        canonicalCheckouts,
        canonicalXdgCacheHome,
        buildTags: validatedBuildTags,
        timeoutMs,
        maxOutputBytes,
      });
    }
  } catch {
    result = buildFailureResult(
      'unavailable',
      'sandbox_denied',
      'scratch_unavailable',
      evidenceContext,
    );
  } finally {
    if (scratchDir !== '') {
      try {
        fs.removeDir(scratchDir);
      } catch {
        cleanupFailed = true;
      }
    }
  }

  if (cleanupFailed) {
    return buildFailureResult(
      'unavailable',
      'runtime_unavailable',
      'scratch_cleanup_failed',
      evidenceContext,
    );
  }
  return result;
}

interface ExecuteProbeStepsArgs {
  config: GoReadinessProbeConfig;
  fs: GoProbeFs;
  runner: GoProbeCommandRunner;
  dependencyMode: GoDependencyMode;
  workspaceMode: GoWorkspaceMode;
  evidenceContext: Record<string, unknown>;
  canonicalGoPath: string;
  canonicalCCompiler?: string;
  canonicalModCache?: string;
  canonicalScratchBase: string;
  canonicalScratchDir: string;
  canonicalCheckouts: readonly string[];
  canonicalXdgCacheHome?: string;
  buildTags: readonly string[];
  timeoutMs: number;
  maxOutputBytes: number;
}

async function executeProbeSteps(args: ExecuteProbeStepsArgs): Promise<GoProbeResult> {
  const {
    config,
    fs,
    runner,
    dependencyMode,
    workspaceMode,
    evidenceContext,
    canonicalGoPath,
    canonicalCCompiler,
    canonicalModCache,
    canonicalScratchBase,
    canonicalScratchDir,
    canonicalCheckouts,
    canonicalXdgCacheHome,
    buildTags,
    timeoutMs,
    maxOutputBytes,
  } = args;

  let canonicalPersistentCache: string | undefined;
  if (config.cacheMode === 'isolated_verifier_persistent') {
    if (!isValidAbsPath(config.persistentCacheDir)) {
      return buildFailureResult(
        'unavailable',
        'sandbox_denied',
        'cache_misconfigured',
        evidenceContext,
      );
    }
    try {
      canonicalPersistentCache = fs.realpath(config.persistentCacheDir);
      if (!fs.isDirectory(canonicalPersistentCache)) {
        return buildFailureResult(
          'unavailable',
          'sandbox_denied',
          'cache_misconfigured',
          evidenceContext,
        );
      }
    } catch {
      return buildFailureResult('unavailable', 'sandbox_denied', 'cache_denied', evidenceContext);
    }
    if (
      isPathInside(canonicalScratchBase, canonicalPersistentCache) ||
      isPathInside(canonicalScratchDir, canonicalPersistentCache) ||
      canonicalCheckouts.some((root) => isPathInside(root, canonicalPersistentCache!))
    ) {
      return buildFailureResult(
        'unavailable',
        'sandbox_denied',
        'cache_misconfigured',
        evidenceContext,
      );
    }
    if (!fs.isWritableDir(canonicalPersistentCache)) {
      return buildFailureResult('unavailable', 'sandbox_denied', 'cache_denied', evidenceContext);
    }
  }

  const probeEnv = buildProbeEnv({
    scratchDir: canonicalScratchDir,
    goos: config.expectedGoos,
    goarch: config.expectedGoarch,
    cgoRequired: config.cgoRequired,
    goWork: 'off',
    cCompilerPath: canonicalCCompiler,
    preparedModuleCachePath: canonicalModCache,
    persistentCacheDir: canonicalPersistentCache,
    xdgCacheHome: canonicalXdgCacheHome,
    inheritedPath: config.inheritedPath,
  });

  // 1. Toolchain version and native host target probe.
  const versionOutcome = await runner.run({
    executablePath: canonicalGoPath,
    args: ['version'],
    cwd: canonicalScratchDir,
    env: probeEnv,
    timeoutMs,
    maxOutputBytes,
  });
  const versionFail = classifyCommandFailure(
    versionOutcome,
    'runtime_unavailable',
    'toolchain_unavailable',
  );
  if (versionFail) {
    return buildFailureResult('unavailable', versionFail.reason, versionFail.code, evidenceContext);
  }
  const versionMatch =
    versionOutcome.kind === 'exited'
      ? GO_VERSION_LINE_PATTERN.exec(versionOutcome.stdout.trim())
      : null;
  if (!versionMatch) {
    return buildFailureResult(
      'unavailable',
      'runtime_unavailable',
      'toolchain_unavailable',
      evidenceContext,
    );
  }
  if (versionMatch[1] !== config.expectedGoVersion) {
    return buildFailureResult(
      'unavailable',
      'runtime_unavailable',
      'toolchain_version_mismatch',
      evidenceContext,
    );
  }
  if (versionMatch[2] !== config.expectedGoos || versionMatch[3] !== config.expectedGoarch) {
    return buildFailureResult(
      'unavailable',
      'profile_unavailable',
      'target_mismatch',
      evidenceContext,
    );
  }

  // 2. Target, CGO, cache, and GOWORK env probe.
  const envOutcome = await runner.run({
    executablePath: canonicalGoPath,
    args: ['env', 'GOOS', 'GOARCH', 'CGO_ENABLED', 'GOMODCACHE', 'GOCACHE', 'GOWORK'],
    cwd: canonicalScratchDir,
    env: probeEnv,
    timeoutMs,
    maxOutputBytes,
  });
  const envFail = classifyCommandFailure(
    envOutcome,
    'runtime_unavailable',
    'toolchain_unavailable',
  );
  if (envFail) {
    return buildFailureResult('unavailable', envFail.reason, envFail.code, evidenceContext);
  }
  const envLines =
    envOutcome.kind === 'exited'
      ? envOutcome.stdout.replace(/\r\n/g, '\n').trimEnd().split('\n')
      : [];
  if (envLines.length !== 6) {
    return buildFailureResult(
      'unavailable',
      'runtime_unavailable',
      'toolchain_unavailable',
      evidenceContext,
    );
  }
  const [envGoos, envGoarch, envCgoEnabled, envGoModCache, envGoCache, envGoWork] = envLines;
  if (envGoos !== config.expectedGoos || envGoarch !== config.expectedGoarch) {
    return buildFailureResult(
      'unavailable',
      'profile_unavailable',
      'target_mismatch',
      evidenceContext,
    );
  }
  const expectedCgoEnabled = config.cgoRequired ? '1' : '0';
  if (envCgoEnabled !== expectedCgoEnabled) {
    return buildFailureResult(
      'unavailable',
      'runtime_unavailable',
      config.cgoRequired ? 'cgo_disabled' : 'cgo_mismatch',
      evidenceContext,
    );
  }
  if (envGoWork !== 'off') {
    return buildFailureResult(
      'unavailable',
      'profile_unavailable',
      'invalid_config',
      evidenceContext,
    );
  }

  // Verify observed GOMODCACHE matches pinned preparedModuleCachePath when provided.
  let observedModCacheCanonical: string | undefined;
  if (canonicalModCache !== undefined) {
    if (!envGoModCache || !isValidAbsPath(envGoModCache)) {
      return buildFailureResult(
        'unavailable',
        'dependency_unavailable',
        'dependency_unavailable',
        evidenceContext,
      );
    }
    try {
      observedModCacheCanonical = fs.realpath(envGoModCache);
    } catch {
      return buildFailureResult(
        'unavailable',
        'dependency_unavailable',
        'dependency_unavailable',
        evidenceContext,
      );
    }
    if (observedModCacheCanonical !== canonicalModCache) {
      return buildFailureResult(
        'unavailable',
        'dependency_unavailable',
        'dependency_unavailable',
        evidenceContext,
      );
    }
  }

  // Verify cache path matches policy.
  if (config.cacheMode === 'isolated_verifier_persistent') {
    if (!envGoCache || !isValidAbsPath(envGoCache) || !canonicalPersistentCache) {
      return buildFailureResult(
        'unavailable',
        'sandbox_denied',
        'cache_misconfigured',
        evidenceContext,
      );
    }
    let observedCacheCanonical: string;
    try {
      observedCacheCanonical = fs.realpath(envGoCache);
    } catch {
      return buildFailureResult('unavailable', 'sandbox_denied', 'cache_denied', evidenceContext);
    }
    if (observedCacheCanonical !== canonicalPersistentCache) {
      return buildFailureResult(
        'unavailable',
        'sandbox_denied',
        'cache_misconfigured',
        evidenceContext,
      );
    }
  } else {
    if (!envGoCache || envGoCache === 'off' || !isValidAbsPath(envGoCache)) {
      return buildFailureResult(
        'unavailable',
        'sandbox_denied',
        'cache_misconfigured',
        evidenceContext,
      );
    }
    let canonicalSharedCache: string;
    try {
      canonicalSharedCache = fs.realpath(envGoCache);
      if (!fs.isDirectory(canonicalSharedCache)) {
        return buildFailureResult('unavailable', 'sandbox_denied', 'cache_denied', evidenceContext);
      }
    } catch {
      return buildFailureResult('unavailable', 'sandbox_denied', 'cache_denied', evidenceContext);
    }
    if (
      isPathInside(canonicalScratchDir, canonicalSharedCache) ||
      canonicalCheckouts.some((root) => isPathInside(root, canonicalSharedCache))
    ) {
      return buildFailureResult(
        'unavailable',
        'sandbox_denied',
        'cache_misconfigured',
        evidenceContext,
      );
    }
    if (!fs.isWritableDir(canonicalSharedCache)) {
      return buildFailureResult('unavailable', 'sandbox_denied', 'cache_denied', evidenceContext);
    }
  }

  // 3. Prepared package/test dependency probe (offline, explicit GOWORK, non-mutating).
  let modDigestBefore: string | undefined;
  let sumDigestBefore: OptionalDigestResult | undefined;
  let workDigestBefore: string | undefined;
  let workSumDigestBefore: OptionalDigestResult | undefined;
  let listGoWork = 'off';

  if (dependencyMode !== 'none') {
    const selectedPackages = validateSelectedPackages(config.selectedPackages);
    if (!selectedPackages) {
      return buildFailureResult(
        'unavailable',
        'profile_unavailable',
        'invalid_config',
        evidenceContext,
      );
    }
    if (!isValidAbsPath(config.moduleRoot)) {
      return buildFailureResult(
        'unavailable',
        'dependency_unavailable',
        'dependency_unavailable',
        evidenceContext,
      );
    }
    let canonicalModuleRoot: string;
    try {
      canonicalModuleRoot = fs.realpath(config.moduleRoot);
      if (!fs.isDirectory(canonicalModuleRoot)) {
        return buildFailureResult(
          'unavailable',
          'dependency_unavailable',
          'dependency_unavailable',
          evidenceContext,
        );
      }
    } catch {
      return buildFailureResult(
        'unavailable',
        'dependency_unavailable',
        'dependency_unavailable',
        evidenceContext,
      );
    }
    if (!canonicalCheckouts.some((root) => isPathInside(root, canonicalModuleRoot))) {
      return buildFailureResult('unavailable', 'sandbox_denied', 'invalid_config', evidenceContext);
    }
    if (config.approvedModuleRoots !== undefined) {
      const approvedRoots = resolveCanonicalPathList(fs, config.approvedModuleRoots);
      if (!approvedRoots || !approvedRoots.includes(canonicalModuleRoot)) {
        return buildFailureResult(
          'unavailable',
          'sandbox_denied',
          'invalid_config',
          evidenceContext,
        );
      }
    }

    let canonicalWorkFile: string | undefined;
    let workSumPath: string | undefined;
    if (workspaceMode === 'off') {
      if (config.workspaceFile !== undefined) {
        return buildFailureResult(
          'unavailable',
          'profile_unavailable',
          'invalid_config',
          evidenceContext,
        );
      }
    } else {
      if (
        !isValidAbsPath(config.workspaceFile) ||
        !config.approvedWorkspaceFiles ||
        config.approvedWorkspaceFiles.length === 0
      ) {
        return buildFailureResult(
          'unavailable',
          'sandbox_denied',
          'invalid_config',
          evidenceContext,
        );
      }
      const approvedWorkFiles = resolveCanonicalPathList(fs, config.approvedWorkspaceFiles);
      try {
        canonicalWorkFile = fs.realpath(config.workspaceFile);
      } catch {
        return buildFailureResult(
          'unavailable',
          'input_unavailable',
          'invalid_config',
          evidenceContext,
        );
      }
      if (
        !approvedWorkFiles ||
        !approvedWorkFiles.includes(canonicalWorkFile) ||
        !canonicalCheckouts.some((root) => isPathInside(root, canonicalWorkFile!)) ||
        !fs.isFile(canonicalWorkFile)
      ) {
        return buildFailureResult(
          'unavailable',
          'sandbox_denied',
          'invalid_config',
          evidenceContext,
        );
      }
      workSumPath = `${canonicalWorkFile}.sum`;
      listGoWork = canonicalWorkFile;
    }

    const goModPath = join(canonicalModuleRoot, 'go.mod');
    const goSumPath = join(canonicalModuleRoot, 'go.sum');
    if (!fs.exists(goModPath) || !fs.isFile(goModPath)) {
      return buildFailureResult(
        'unavailable',
        'input_unavailable',
        'dependency_unavailable',
        evidenceContext,
      );
    }
    if (dependencyMode === 'vendor' && !fs.isDirectory(join(canonicalModuleRoot, 'vendor'))) {
      return buildFailureResult(
        'unavailable',
        'dependency_unavailable',
        'dependency_unavailable',
        evidenceContext,
      );
    }
    if (dependencyMode === 'readonly_cache' && (!envGoModCache || !isValidAbsPath(envGoModCache))) {
      return buildFailureResult(
        'unavailable',
        'dependency_unavailable',
        'dependency_unavailable',
        evidenceContext,
      );
    }

    try {
      modDigestBefore = sha256Hex(fs.readFileBytes(goModPath));
    } catch {
      return buildFailureResult(
        'unavailable',
        'input_unavailable',
        'invalid_config',
        evidenceContext,
      );
    }
    sumDigestBefore = readOptionalFileDigest(fs, goSumPath);
    if (sumDigestBefore.kind === 'error') {
      return buildFailureResult(
        'unavailable',
        'input_unavailable',
        'invalid_config',
        evidenceContext,
      );
    }
    if (canonicalWorkFile && workSumPath) {
      try {
        workDigestBefore = sha256Hex(fs.readFileBytes(canonicalWorkFile));
      } catch {
        return buildFailureResult(
          'unavailable',
          'input_unavailable',
          'invalid_config',
          evidenceContext,
        );
      }
      workSumDigestBefore = readOptionalFileDigest(fs, workSumPath);
      if (workSumDigestBefore.kind === 'error') {
        return buildFailureResult(
          'unavailable',
          'input_unavailable',
          'invalid_config',
          evidenceContext,
        );
      }
    }

    const listEnv = buildProbeEnv({
      scratchDir: canonicalScratchDir,
      goos: config.expectedGoos,
      goarch: config.expectedGoarch,
      cgoRequired: config.cgoRequired,
      goWork: listGoWork,
      cCompilerPath: canonicalCCompiler,
      preparedModuleCachePath: canonicalModCache,
      persistentCacheDir: canonicalPersistentCache,
      xdgCacheHome: canonicalXdgCacheHome,
      inheritedPath: config.inheritedPath,
    });

    const modFlag = dependencyMode === 'vendor' ? '-mod=vendor' : '-mod=readonly';
    const tagArgs = buildTags.length > 0 ? [`-tags=${buildTags.join(',')}`] : [];
    const listOutcome = await runner.run({
      executablePath: canonicalGoPath,
      args: [
        'list',
        modFlag,
        '-buildvcs=false',
        ...tagArgs,
        '-test',
        '-deps',
        '-f',
        '{{.ImportPath}}{{if .Incomplete}} INCOMPLETE{{end}}',
        ...selectedPackages,
      ],
      cwd: canonicalModuleRoot,
      env: listEnv,
      timeoutMs,
      maxOutputBytes,
    });

    const modDigestAfter = readOptionalFileDigest(fs, goModPath);
    const sumDigestAfter = readOptionalFileDigest(fs, goSumPath);
    if (
      modDigestAfter.kind !== 'ok' ||
      modDigestAfter.digest !== modDigestBefore ||
      sumDigestAfter.kind === 'error' ||
      !optionalDigestEqual(sumDigestAfter, sumDigestBefore)
    ) {
      return buildFailureResult('unavailable', 'dependency_unavailable', 'source_mutated', {
        ...evidenceContext,
        modDigestBefore,
      });
    }
    if (canonicalWorkFile && workSumPath && workDigestBefore && workSumDigestBefore) {
      const workDigestAfter = readOptionalFileDigest(fs, canonicalWorkFile);
      const workSumDigestAfter = readOptionalFileDigest(fs, workSumPath);
      if (
        workDigestAfter.kind !== 'ok' ||
        workDigestAfter.digest !== workDigestBefore ||
        workSumDigestAfter.kind === 'error' ||
        !optionalDigestEqual(workSumDigestAfter, workSumDigestBefore)
      ) {
        return buildFailureResult('unavailable', 'dependency_unavailable', 'source_mutated', {
          ...evidenceContext,
          modDigestBefore,
          workDigestBefore,
        });
      }
    }

    if (!listOutcome.reaped) {
      return buildFailureResult('unavailable', 'execution_interrupted', 'execution_interrupted', {
        ...evidenceContext,
        modDigestBefore,
      });
    }
    if (listOutcome.kind === 'spawn_error') {
      const reason: UnavailableVerificationReason =
        listOutcome.code === 'EACCES' || listOutcome.code === 'EPERM'
          ? 'sandbox_denied'
          : 'runtime_unavailable';
      return buildFailureResult('unavailable', reason, 'dependency_unavailable', {
        ...evidenceContext,
        modDigestBefore,
      });
    }
    if (listOutcome.timedOut) {
      return buildFailureResult('unavailable', 'execution_timed_out', 'execution_timed_out', {
        ...evidenceContext,
        modDigestBefore,
      });
    }
    if (listOutcome.outputTruncated) {
      return buildFailureResult('unknown', 'unknown_outcome', 'output_truncated', {
        ...evidenceContext,
        modDigestBefore,
      });
    }
    if (listOutcome.exitCode !== 0 || listOutcome.signal !== null) {
      const trimmedStdout = listOutcome.stdout.trim();
      const stdoutKind =
        trimmedStdout.length > 0 ? classifyDependencyFailureText(trimmedStdout) : undefined;
      let depKind: GoDependencyFailureKind;
      if (stdoutKind !== undefined && stdoutKind !== 'missing_dependency') {
        depKind = 'unknown';
      } else if (listOutcome.dependencyFailureKind !== undefined) {
        depKind =
          listOutcome.dependencyFailureKind === 'missing_dependency'
            ? 'missing_dependency'
            : listOutcome.dependencyFailureKind === 'invalid_metadata'
              ? 'invalid_metadata'
              : 'unknown';
      } else {
        depKind = stdoutKind ?? 'unknown';
      }
      if (depKind === 'missing_dependency') {
        return buildFailureResult(
          'unavailable',
          'dependency_unavailable',
          'dependency_unavailable',
          {
            ...evidenceContext,
            modDigestBefore,
          },
        );
      }
      if (depKind === 'invalid_metadata') {
        return buildFailureResult('unknown', 'unknown_outcome', 'invalid_module_metadata', {
          ...evidenceContext,
          modDigestBefore,
        });
      }
      return buildFailureResult('unknown', 'unknown_outcome', 'dependency_probe_ambiguous', {
        ...evidenceContext,
        modDigestBefore,
      });
    }

    const listLines = listOutcome.stdout
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (listLines.length === 0) {
      return buildFailureResult('unknown', 'unknown_outcome', 'dependency_probe_ambiguous', {
        ...evidenceContext,
        modDigestBefore,
      });
    }
    if (listLines.some((line) => line === 'INCOMPLETE' || line.endsWith(' INCOMPLETE'))) {
      return buildFailureResult('unavailable', 'dependency_unavailable', 'dependency_unavailable', {
        ...evidenceContext,
        modDigestBefore,
      });
    }
  }

  // 4. Synthetic offline compile fixture in disposable scratch (always GOWORK=off).
  const fixtureDir = join(canonicalScratchDir, 'fixture');
  const outputBin = join(canonicalScratchDir, 'fixture-bin');
  fs.mkdir(fixtureDir, 0o700);
  fs.writeFile(
    join(fixtureDir, 'go.mod'),
    `module example.invalid/postbox-go-probe\n\ngo ${deriveGoDirective(config.expectedGoVersion)}\n`,
    0o600,
  );
  fs.writeFile(join(fixtureDir, 'main.go'), buildSyntheticMainGo(config.cgoRequired), 0o600);

  const buildOutcome = await runner.run({
    executablePath: canonicalGoPath,
    args: [
      'build',
      '-p',
      String(GO_PROBE_PARALLELISM),
      '-mod=readonly',
      '-buildvcs=false',
      '-o',
      outputBin,
      '.',
    ],
    cwd: fixtureDir,
    env: probeEnv,
    timeoutMs,
    maxOutputBytes,
  });
  const buildFail = classifyCommandFailure(buildOutcome, 'runtime_unavailable', 'compile_failed');
  if (buildFail) {
    return buildFailureResult('unavailable', buildFail.reason, buildFail.code, {
      ...evidenceContext,
      modDigestBefore,
    });
  }
  if (!fs.exists(outputBin) || !fs.isFile(outputBin)) {
    return buildFailureResult('unavailable', 'runtime_unavailable', 'compile_failed', {
      ...evidenceContext,
      modDigestBefore,
    });
  }

  return {
    ready: true,
    outcome: 'pass',
    reason: 'verified_pass',
    diagnosticCode: 'ok',
    evidenceDigest: canonicalEvidenceDigest({
      ...evidenceContext,
      ready: true,
      outcome: 'pass',
      reason: 'verified_pass',
      diagnosticCode: 'ok',
      observedGoVersion: versionMatch[1],
      observedGoos: envGoos,
      observedGoarch: envGoarch,
      cgoEnabled: envCgoEnabled,
      observedGoWork: envGoWork,
      modDigestBefore,
      sumDigestBefore: sumDigestBefore?.kind === 'ok' ? sumDigestBefore.digest : undefined,
      workDigestBefore,
      workSumDigestBefore:
        workSumDigestBefore?.kind === 'ok' ? workSumDigestBefore.digest : undefined,
    }),
  };
}

/**
 * Serialize a strictly sanitized probe payload compatible with #79
 * `probeVerificationProfile` (never includes raw paths, stderr, or secrets).
 * Fails closed by throwing when `evidenceDigest` or outcome/reason pairing is invalid.
 */
export function formatSanitizedGoProbeOutput(result: GoProbeResult): string {
  if (!SHA256_HEX_PATTERN.test(result.evidenceDigest)) {
    throw new Error('go probe evidenceDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (result.ready && (result.outcome !== 'pass' || result.reason !== 'verified_pass')) {
    throw new Error('ready go probe output requires outcome=pass and reason=verified_pass');
  }
  if (!result.ready && result.outcome === 'pass') {
    throw new Error('unready go probe output must not report outcome=pass');
  }
  const wire: GoProbeWireOutput = {
    ready: result.ready,
    outcome: result.outcome,
    reason: result.reason,
    evidenceDigest: result.evidenceDigest,
  };
  return JSON.stringify(wire);
}

function scrubSandboxEnv(
  spec: SandboxLaunchSpec,
  allowedPersistentCacheDir?: string,
): Readonly<Record<string, string>> {
  const scrubbed: Record<string, string> = {};
  for (const [key, value] of Object.entries(spec.env)) {
    if (typeof value !== 'string' || CONTROL_CHARS.test(key) || CONTROL_CHARS.test(value)) {
      continue;
    }
    if (SENSITIVE_ENV_KEY_PATTERN.test(key)) continue;
    if (key === 'GOCACHE') {
      if (allowedPersistentCacheDir && value === allowedPersistentCacheDir) {
        scrubbed.GOCACHE = value;
      }
      continue;
    }
    if (ALLOWED_EXTRA_ENV_KEYS.has(key)) {
      scrubbed[key] = value;
    }
  }
  scrubbed.LANG = 'C.UTF-8';
  scrubbed.LC_ALL = 'C.UTF-8';
  scrubbed.HOME = spec.cwd;
  scrubbed.TMPDIR = spec.cwd;
  scrubbed.GOTOOLCHAIN = GO_PROBE_OFFLINE_ENV.GOTOOLCHAIN;
  scrubbed.GOPROXY = GO_PROBE_OFFLINE_ENV.GOPROXY;
  scrubbed.GOSUMDB = GO_PROBE_OFFLINE_ENV.GOSUMDB;
  scrubbed.GOMAXPROCS = GO_PROBE_OFFLINE_ENV.GOMAXPROCS;
  scrubbed.GOWORK = 'off';
  return Object.freeze(scrubbed);
}

function boundsWithinLimit(
  spec: SandboxLaunchSpec,
  limits: {
    maxMemoryMb: number;
    maxCpus: number;
    maxPidsLimit: number;
    maxOutputBytes: number;
  },
): boolean {
  const b = spec.resourceBounds;
  return (
    Number.isInteger(b.timeoutMs) &&
    b.timeoutMs >= 1 &&
    b.timeoutMs <= MAX_PROBE_TIMEOUT_MS &&
    Number.isInteger(b.memoryMb) &&
    b.memoryMb >= 1 &&
    b.memoryMb <= limits.maxMemoryMb &&
    typeof b.cpus === 'number' &&
    Number.isFinite(b.cpus) &&
    b.cpus > 0 &&
    b.cpus <= limits.maxCpus &&
    Number.isInteger(b.pidsLimit) &&
    b.pidsLimit >= 1 &&
    b.pidsLimit <= limits.maxPidsLimit &&
    Number.isInteger(b.maxOutputBytes) &&
    b.maxOutputBytes >= 1 &&
    b.maxOutputBytes <= limits.maxOutputBytes
  );
}

function assertEnforcingDelegateBoundary(delegate: ApprovedSandboxBoundary): void {
  if (
    typeof delegate.runBounded !== 'function' ||
    delegate.enforcesReadOnlyInput !== true ||
    delegate.enforcesDisposableScratchOutsideCheckout !== true ||
    delegate.enforcesNoGitMetadata !== true ||
    delegate.enforcesNoHostCredentials !== true ||
    !Array.isArray(delegate.supportsNetworkModes) ||
    !delegate.supportsNetworkModes.includes('none')
  ) {
    throw new Error('delegate sandbox boundary does not enforce required offline Go guarantees');
  }
  if (
    !Number.isFinite(delegate.maxMemoryMb) ||
    delegate.maxMemoryMb < 1 ||
    !Number.isFinite(delegate.maxCpus) ||
    delegate.maxCpus < 0.01 ||
    !Number.isFinite(delegate.maxPidsLimit) ||
    delegate.maxPidsLimit < 1 ||
    !Number.isFinite(delegate.maxOutputBytes) ||
    delegate.maxOutputBytes < 1
  ) {
    throw new Error('delegate sandbox boundary declares invalid resource limits');
  }
}

/**
 * Opt-in pack-local `ApprovedSandboxBoundary` adapter enforcing offline Go
 * env scrubbing, `network: 'none'`, checkout-excluded scratch, resource bounds,
 * and process reaping. Intersects delegate limits without widening. Defaults to
 * `#79` `createLinuxCgroupBwrapBoundary` (which clears `spec.env`, so persistent
 * `GOCACHE` propagation is rejected on the default path without an enforcing
 * delegate boundary).
 */
export function createGoPackSandboxBoundary(
  id: string,
  options: GoPackSandboxBoundaryOptions = {},
): ApprovedSandboxBoundary {
  if (!isSafeToken(id)) {
    throw new Error('go pack sandbox boundary id must be a valid token');
  }
  if (options.runner && options.delegateBoundary) {
    throw new Error('cannot specify both mock runner and delegateBoundary');
  }

  const requestedMaxMemoryMb = Math.min(
    Math.max(1, Math.floor(options.maxMemoryMb ?? MAX_PROBE_MEMORY_MB)),
    MAX_PROBE_MEMORY_MB,
  );
  const requestedMaxCpus = Math.min(
    Math.max(0.01, options.maxCpus ?? MAX_PROBE_CPUS),
    MAX_PROBE_CPUS,
  );
  const requestedMaxPidsLimit = Math.min(
    Math.max(1, Math.floor(options.maxPidsLimit ?? MAX_PROBE_PIDS_LIMIT)),
    MAX_PROBE_PIDS_LIMIT,
  );
  const requestedMaxOutputBytes = Math.min(
    Math.max(1, Math.floor(options.maxOutputBytes ?? MAX_PROBE_OUTPUT_BYTES)),
    MAX_PROBE_OUTPUT_BYTES,
  );
  const realpathFn = options.realpath ?? ((targetPath: string) => realpathSync(targetPath));

  const usingDefaultBwrap = !options.runner && !options.delegateBoundary;
  if (usingDefaultBwrap && options.allowedPersistentCacheDir !== undefined) {
    throw new Error(
      'default linux cgroup bwrap boundary clears spec.env and cannot propagate persistent GOCACHE without an enforcing delegate',
    );
  }

  let effectiveDelegate: ApprovedSandboxBoundary | undefined;
  if (options.delegateBoundary) {
    assertEnforcingDelegateBoundary(options.delegateBoundary);
    effectiveDelegate = options.delegateBoundary;
  } else if (usingDefaultBwrap) {
    effectiveDelegate = createLinuxCgroupBwrapBoundary(id, {
      bwrapPath: options.bwrapPath,
      systemdRunPath: options.systemdRunPath,
      systemctlPath: options.systemctlPath,
      maxMemoryMb: requestedMaxMemoryMb,
      maxCpus: requestedMaxCpus,
      maxPidsLimit: requestedMaxPidsLimit,
      maxOutputBytes: requestedMaxOutputBytes,
    });
    assertEnforcingDelegateBoundary(effectiveDelegate);
  }

  const maxMemoryMb = effectiveDelegate
    ? Math.min(requestedMaxMemoryMb, Math.floor(effectiveDelegate.maxMemoryMb))
    : requestedMaxMemoryMb;
  const maxCpus = effectiveDelegate
    ? Math.min(requestedMaxCpus, effectiveDelegate.maxCpus)
    : requestedMaxCpus;
  const maxPidsLimit = effectiveDelegate
    ? Math.min(requestedMaxPidsLimit, Math.floor(effectiveDelegate.maxPidsLimit))
    : requestedMaxPidsLimit;
  const maxOutputBytes = effectiveDelegate
    ? Math.min(requestedMaxOutputBytes, Math.floor(effectiveDelegate.maxOutputBytes))
    : requestedMaxOutputBytes;

  return {
    id,
    supportsNetworkModes: ['none'],
    enforcesReadOnlyInput: true,
    enforcesDisposableScratchOutsideCheckout: true,
    enforcesNoGitMetadata: true,
    enforcesNoHostCredentials: true,
    maxMemoryMb,
    maxCpus,
    maxPidsLimit,
    maxOutputBytes,
    async runBounded(spec: SandboxLaunchSpec): Promise<SandboxLaunchOutcome> {
      if (
        spec.isolation.network !== 'none' ||
        spec.isolation.readOnlyInput !== true ||
        spec.isolation.scratchMode !== 'disposable_outside_checkout' ||
        spec.isolation.noGitMetadata !== true ||
        spec.isolation.noHostCredentials !== true
      ) {
        return { kind: 'spawn_error', code: 'EACCES', reaped: true };
      }

      if (!boundsWithinLimit(spec, { maxMemoryMb, maxCpus, maxPidsLimit, maxOutputBytes })) {
        return { kind: 'spawn_error', code: 'EINVAL', reaped: true };
      }

      if (!isValidAbsPath(spec.executablePath) || !isValidAbsPath(spec.cwd)) {
        return { kind: 'spawn_error', code: 'EINVAL', reaped: true };
      }

      let canonicalCwd: string;
      try {
        canonicalCwd = realpathFn(spec.cwd);
        for (const root of options.checkoutRoots ?? []) {
          if (!isValidAbsPath(root)) {
            return { kind: 'spawn_error', code: 'EACCES', reaped: true };
          }
          const canonicalRoot = realpathFn(root);
          if (isPathInside(canonicalRoot, canonicalCwd)) {
            return { kind: 'spawn_error', code: 'EACCES', reaped: true };
          }
        }
      } catch {
        return { kind: 'spawn_error', code: 'EACCES', reaped: true };
      }

      const scrubbedSpec: SandboxLaunchSpec = {
        ...spec,
        cwd: canonicalCwd,
        env: scrubSandboxEnv({ ...spec, cwd: canonicalCwd }, options.allowedPersistentCacheDir),
      };

      const execute =
        options.runner ?? ((s: SandboxLaunchSpec) => effectiveDelegate!.runBounded(s));

      const rawOutcome = await execute(scrubbedSpec);
      if (rawOutcome.kind === 'spawn_error') {
        return rawOutcome;
      }

      const effectiveLimit = Math.min(spec.resourceBounds.maxOutputBytes, maxOutputBytes);
      if (
        rawOutcome.outputTruncated ||
        Buffer.byteLength(rawOutcome.stdout, 'utf8') > effectiveLimit
      ) {
        return {
          ...rawOutcome,
          stdout: '',
          outputTruncated: true,
        };
      }
      return rawOutcome;
    },
  };
}
