import { execFile, spawn } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  randomUUID,
  sign as ed25519Sign,
  timingSafeEqual,
} from 'node:crypto';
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
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';

import { PostboxError } from '../domain/errors';
import type {
  VerificationCandidateReceipt,
  VerificationCheckResult,
  VerificationEvidenceManifestEntry,
  VerificationReportEnvelope,
  VerificationReprobeReceipt,
  VerificationStage,
  VerificationStageTarget,
  VerificationTargetIdentity,
} from '../domain/shared';
import { canonicalCrewPayload } from '../store/store';
import {
  assertCrossHostTransferableReceipt,
  assertSourceBundleBinding,
  extractVerifiedSourceBundle,
  type VerificationSourceBundleMaterial,
} from './candidate-preservation';
import {
  MAX_CAPABILITY_TAGS,
  isValidCapabilityTag,
  isValidCheckId,
} from '../domain/placement-rules';
import {
  classifyVerificationObservation,
  isUnavailableVerificationReason,
  type UnavailableVerificationReason,
  type VerificationOutcome,
  type VerificationReason,
} from '../domain/verification';

export const DEFAULT_MANIFEST_MAX_BYTES = 64 * 1024;
export const MAX_MANIFEST_INPUTS_BYTES = 16 * 1024;
export const MAX_CATALOG_MANIFESTS = 64;
export const DEFAULT_PROBE_TTL_MS = 60_000;
export const MAX_PROBE_TTL_MS = 5 * 60_000;
export const MAX_PROBE_TIMEOUT_MS = 30_000;
export const MAX_PROBE_MEMORY_MB = 4_096;
export const MAX_PROBE_CPUS = 8;
export const MAX_PROBE_PIDS_LIMIT = 256;
export const MAX_PROBE_OUTPUT_BYTES = 64 * 1024;
export const MAX_EXPECTED_EVIDENCE_ITEMS = 16;

const SAFE_TOKEN_MAX_LENGTH = 128;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MANIFEST_ALLOWED_FIELDS = new Set([
  'checkId',
  'profileVersion',
  'profileDigest',
  'inputs',
  'inputsDigest',
  'requiredCapabilities',
  'resourceBounds',
  'isolation',
  'expectedEvidence',
  'probeRef',
  'executorRef',
]);
const RESOURCE_BOUNDS_FIELDS = new Set([
  'timeoutMs',
  'memoryMb',
  'cpus',
  'pidsLimit',
  'maxOutputBytes',
]);
const ISOLATION_FIELDS = new Set([
  'network',
  'readOnlyInput',
  'scratchMode',
  'noGitMetadata',
  'noHostCredentials',
  'sandboxBoundary',
]);
const EVIDENCE_FIELDS = new Set(['kind', 'requiredDigests']);

export type ProfileNetworkMode = 'none' | 'loopback_isolated';

export interface ProfileResourceBounds {
  readonly timeoutMs: number;
  readonly memoryMb: number;
  readonly cpus: number;
  readonly pidsLimit: number;
  readonly maxOutputBytes: number;
}

export interface ProfileIsolationSpec {
  readonly network: ProfileNetworkMode;
  readonly readOnlyInput: true;
  readonly scratchMode: 'disposable_outside_checkout';
  readonly noGitMetadata: true;
  readonly noHostCredentials: true;
  readonly sandboxBoundary: string;
}

export interface ProfileExpectedEvidence {
  readonly kind: string;
  readonly requiredDigests: readonly string[];
}

export type NormalizedProfileInputScalar = string | number | boolean | null;
export type NormalizedProfileInputValue =
  | NormalizedProfileInputScalar
  | readonly NormalizedProfileInputValue[]
  | { readonly [key: string]: NormalizedProfileInputValue };

export interface ApprovedProfileManifest {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputs: Readonly<Record<string, NormalizedProfileInputValue>>;
  readonly inputsDigest: string;
  readonly requiredCapabilities: readonly string[];
  readonly resourceBounds: ProfileResourceBounds;
  readonly isolation: ProfileIsolationSpec;
  readonly expectedEvidence: readonly ProfileExpectedEvidence[];
  readonly probeRef: string;
  readonly executorRef: string;
}

/** Preapproved probe launch descriptor registered by trusted operator code (never from manifest/YAML). */
export interface ApprovedProbeSpec {
  readonly executablePath: string;
  readonly args: readonly string[];
  /** Absolute regular files mounted read-only inside the sandbox as `/probe/file-<i>`. */
  readonly readOnlyFiles?: readonly string[];
}

export interface SandboxLaunchSpec {
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly readOnlyFiles?: readonly string[];
  readonly readOnlyInputDir?: string;
  readonly signal?: AbortSignal;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdinJson: string;
  readonly resourceBounds: ProfileResourceBounds;
  readonly isolation: ProfileIsolationSpec;
}

export type SandboxLaunchOutcome =
  | {
      readonly kind: 'exited';
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stdout: string;
      readonly outputTruncated: boolean;
      readonly timedOut: boolean;
      readonly aborted?: boolean;
      readonly reaped: boolean;
    }
  | {
      readonly kind: 'spawn_error';
      readonly code: string;
      readonly reaped: boolean;
    };

export interface ApprovedSandboxBoundary {
  readonly id: string;
  readonly supportsNetworkModes: readonly ProfileNetworkMode[];
  readonly enforcesReadOnlyInput: true;
  readonly enforcesDisposableScratchOutsideCheckout: true;
  readonly enforcesNoGitMetadata: true;
  readonly enforcesNoHostCredentials: true;
  readonly maxMemoryMb: number;
  readonly maxCpus: number;
  readonly maxPidsLimit: number;
  readonly maxOutputBytes: number;
  readonly runBounded: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>;
}

export interface LinuxCgroupBwrapBoundaryOptions {
  readonly bwrapPath?: string;
  readonly systemdRunPath?: string;
  readonly systemctlPath?: string;
  readonly maxMemoryMb?: number;
  readonly maxCpus?: number;
  readonly maxPidsLimit?: number;
  readonly maxOutputBytes?: number;
}

export interface ApprovedProbeHandlerRegistry {
  readonly probes: Readonly<Record<string, ApprovedProbeSpec>>;
  readonly executors: ReadonlySet<string>;
  readonly executorSpecs?: Readonly<Record<string, ApprovedProbeSpec>>;
  readonly sandboxBoundaries: Readonly<Record<string, ApprovedSandboxBoundary>>;
}

export interface ReadyProfileOffer {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly requiredCapabilities: readonly string[];
  readonly probedAt: string;
  readonly expiresAt: string;
}

export interface ProfileProbeResult {
  readonly status: 'ready' | 'unready';
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly requiredCapabilities: readonly string[];
  readonly probedAt: string;
  readonly expiresAt?: string;
  readonly outcome: 'pass' | 'unavailable' | 'unknown';
  readonly reason: string;
  readonly diagnosticCode?: 'scratch_cleanup_failed';
  readonly isFailClosed: boolean;
  readonly offer?: ReadyProfileOffer;
}

export type CheckReadinessResolution =
  | {
      readonly status: 'ready';
      readonly checkId: string;
      readonly offer: ReadyProfileOffer;
      readonly failClosed: false;
    }
  | {
      readonly status: 'temporarily_unavailable';
      readonly checkId: string;
      readonly reason: string;
      readonly waitable: true;
      readonly failClosed: true;
    }
  | {
      readonly status: 'unconfigured_profile';
      readonly checkId: string;
      readonly reason: 'unconfigured_profile';
      readonly waitable: false;
      readonly failClosed: true;
    };

export interface LoadManifestOptions {
  readonly maxBytes?: number;
  readonly registry?: ApprovedProbeHandlerRegistry;
}

export interface LoadCatalogOptions {
  readonly maxBytes?: number;
  readonly maxManifests?: number;
}

export interface ProbeOptions {
  readonly scratchBaseDir?: string;
  readonly checkoutRoots?: readonly string[];
  readonly ttlMs?: number;
  readonly now?: () => Date;
  readonly cleanupScratch?: (scratchDir: string) => void;
}

export interface ResolveReadinessOptions {
  readonly now?: Date;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= SAFE_TOKEN_MAX_LENGTH &&
    SAFE_TOKEN_PATTERN.test(value)
  );
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value);
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function digestsEqual(a: string, b: string): boolean {
  if (!isSha256Hex(a) || !isSha256Hex(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function invalid(message: string): PostboxError {
  return new PostboxError('INVALID_BODY', message);
}

function forbidden(message: string): PostboxError {
  return new PostboxError('FORBIDDEN', message);
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function canonicalProfileJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (isPlainObject(item)) {
      return Object.fromEntries(
        Object.entries(item)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [key, normalize(entry)]),
      );
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function normalizeInputValue(value: unknown, depth = 0): NormalizedProfileInputValue {
  if (depth > 8) throw invalid('manifest inputs exceed maximum nesting depth');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    if (typeof value === 'string' && CONTROL_CHARS.test(value)) {
      throw invalid('manifest inputs must not contain control characters');
    }
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid('manifest inputs must contain only finite numbers');
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeInputValue(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const out: Record<string, NormalizedProfileInputValue> = {};
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [key, entry] of entries) {
      if (UNSAFE_OBJECT_KEYS.has(key) || !isSafeToken(key)) {
        throw invalid('manifest inputs contain an invalid key');
      }
      out[key] = normalizeInputValue(entry, depth + 1);
    }
    return out;
  }
  throw invalid('manifest inputs contain an unsupported value type');
}

function normalizeInputs(raw: unknown): Readonly<Record<string, NormalizedProfileInputValue>> {
  if (!isPlainObject(raw)) throw invalid('manifest inputs must be a mapping');
  const out: Record<string, NormalizedProfileInputValue> = {};
  const entries = Object.entries(raw).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [key, value] of entries) {
    if (UNSAFE_OBJECT_KEYS.has(key) || !isSafeToken(key)) {
      throw invalid('manifest inputs contain an invalid key');
    }
    out[key] = normalizeInputValue(value, 1);
  }
  if (Buffer.byteLength(canonicalProfileJson(out), 'utf8') > MAX_MANIFEST_INPUTS_BYTES) {
    throw invalid('manifest inputs exceed maximum byte size');
  }
  return out;
}

/** Deterministic SHA-256 digest over canonicalized normalized profile inputs. */
export function computeInputsDigest(inputs: Readonly<Record<string, unknown>>): string {
  return sha256Hex(canonicalProfileJson(normalizeInputs(inputs)));
}

/** Deterministic SHA-256 digest over canonical manifest payload excluding `profileDigest`. */
export function computeProfileDigest(
  manifest: Omit<ApprovedProfileManifest, 'profileDigest'>,
): string {
  return sha256Hex(
    canonicalProfileJson({
      checkId: manifest.checkId,
      profileVersion: manifest.profileVersion,
      inputs: manifest.inputs,
      inputsDigest: manifest.inputsDigest,
      requiredCapabilities: manifest.requiredCapabilities,
      resourceBounds: manifest.resourceBounds,
      isolation: manifest.isolation,
      expectedEvidence: manifest.expectedEvidence,
      probeRef: manifest.probeRef,
      executorRef: manifest.executorRef,
    }),
  );
}

const DEFAULT_BWRAP_PATH = '/usr/bin/bwrap';
const DEFAULT_SYSTEMD_RUN_PATH = '/usr/bin/systemd-run';
const DEFAULT_SYSTEMCTL_PATH = '/usr/bin/systemctl';
const EMPTY_SCOPE_STATES = new Set(['inactive', 'dead', 'failed']);
const SYSTEMD_MANAGER_ENV_KEYS = [
  'PATH',
  'HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'LANG',
  'LC_ALL',
] as const;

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

function buildSystemdManagerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SYSTEMD_MANAGER_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  return env;
}

function runSystemctl(
  systemctlPath: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<{ stdout: string; exitCode: number }> {
  return new Promise((resolve) => {
    execFile(
      systemctlPath,
      ['--user', ...args],
      { env: { ...env }, timeout: 2_000, maxBuffer: 4_096 },
      (err, stdout) => {
        if (!err) {
          resolve({ stdout: String(stdout).trim(), exitCode: 0 });
          return;
        }
        const code =
          typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1;
        resolve({ stdout: String(stdout).trim(), exitCode: code });
      },
    );
  });
}

async function confirmBoundaryEmpty(
  pid: number | undefined,
  unitName: string,
  systemctlPath: string,
  managerEnv: Readonly<Record<string, string>>,
  fallbackKill: () => boolean,
): Promise<boolean> {
  const scopeUnit = `${unitName}.scope`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const groupEmpty = isProcessGroupEmpty(pid);
    const scopeState = await runSystemctl(systemctlPath, ['is-active', scopeUnit], managerEnv);
    const scopeEmpty = scopeState.exitCode !== 0 && EMPTY_SCOPE_STATES.has(scopeState.stdout);
    if (groupEmpty && scopeEmpty) {
      if (scopeState.stdout === 'failed') {
        await runSystemctl(systemctlPath, ['reset-failed', scopeUnit], managerEnv);
      }
      return true;
    }
    if (!groupEmpty) killProcessGroup(pid, fallbackKill);
    if (!scopeEmpty) {
      await runSystemctl(systemctlPath, ['kill', '-s', 'KILL', scopeUnit], managerEnv);
      await runSystemctl(systemctlPath, ['stop', scopeUnit], managerEnv);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const finalGroupEmpty = isProcessGroupEmpty(pid);
  const finalScope = await runSystemctl(systemctlPath, ['is-active', scopeUnit], managerEnv);
  const finalScopeEmpty = finalScope.exitCode !== 0 && EMPTY_SCOPE_STATES.has(finalScope.stdout);
  if (finalGroupEmpty && finalScopeEmpty && finalScope.stdout === 'failed') {
    await runSystemctl(systemctlPath, ['reset-failed', scopeUnit], managerEnv);
  }
  return finalGroupEmpty && finalScopeEmpty;
}

function parseNonWideningCpuQuotaPct(cpus: unknown): number | null {
  if (typeof cpus !== 'number' || !Number.isFinite(cpus) || cpus <= 0 || cpus > MAX_PROBE_CPUS) {
    return null;
  }
  const roundedPct = Math.round(cpus * 100);
  if (roundedPct < 1 || roundedPct / 100 !== cpus) {
    return null;
  }
  return roundedPct;
}

function assertExecutableExists(binPath: string): string | null {
  try {
    const resolved = realpathSync(binPath);
    const st = statSync(resolved);
    return st.isFile() && (st.mode & 0o111) !== 0 ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Create a real Linux sandbox boundary backed by `systemd-run --user --scope`
 * (enforcing `MemoryMax`, `MemorySwapMax=0`, `CPUQuota`, `TasksMax`) and
 * `bubblewrap` (`--unshare-all`, `--die-with-parent`, `--new-session`,
 * `--clearenv`, minimal read-only rootfs, no `/home`, no `.git`, no host
 * credentials, writable disposable scratch only at `/work`). Confirms both
 * process-group and scope teardown even on exit 0. No plain-spawn fallback.
 */
export function createLinuxCgroupBwrapBoundary(
  id: string,
  options: LinuxCgroupBwrapBoundaryOptions = {},
): ApprovedSandboxBoundary {
  if (!isSafeToken(id)) throw invalid('sandbox boundary id must be a valid token');
  const bwrapPath = options.bwrapPath ?? DEFAULT_BWRAP_PATH;
  const systemdRunPath = options.systemdRunPath ?? DEFAULT_SYSTEMD_RUN_PATH;
  const systemctlPath = options.systemctlPath ?? DEFAULT_SYSTEMCTL_PATH;
  const maxMemoryMb = options.maxMemoryMb ?? MAX_PROBE_MEMORY_MB;
  const maxCpus = options.maxCpus ?? MAX_PROBE_CPUS;
  const maxPidsLimit = options.maxPidsLimit ?? MAX_PROBE_PIDS_LIMIT;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_PROBE_OUTPUT_BYTES;

  return {
    id,
    // --unshare-all includes --unshare-net with no loopback brought up.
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
      const cpuQuotaPct = parseNonWideningCpuQuotaPct(spec.resourceBounds.cpus);
      if (cpuQuotaPct === null) {
        return { kind: 'spawn_error', code: 'EINVAL', reaped: true };
      }

      const resolvedBwrap = assertExecutableExists(bwrapPath);
      const resolvedSystemdRun = assertExecutableExists(systemdRunPath);
      const resolvedSystemctl = assertExecutableExists(systemctlPath);
      if (!resolvedBwrap || !resolvedSystemdRun || !resolvedSystemctl) {
        return { kind: 'spawn_error', code: 'EACCES', reaped: true };
      }

      let resolvedExec: string;
      try {
        resolvedExec = realpathSync(spec.executablePath);
        if (!statSync(resolvedExec).isFile()) {
          return { kind: 'spawn_error', code: 'ENOENT', reaped: true };
        }
      } catch (err) {
        const code = isErrno(err) && typeof err.code === 'string' ? err.code : 'ENOENT';
        return { kind: 'spawn_error', code, reaped: true };
      }

      const mountArgs: string[] = [];
      const argMap = new Map<string, string>();
      const roFiles = spec.readOnlyFiles ?? [];
      for (const [index, roFile] of roFiles.entries()) {
        try {
          const entry = lstatSync(roFile);
          if (entry.isSymbolicLink() || !entry.isFile()) {
            return { kind: 'spawn_error', code: 'EACCES', reaped: true };
          }
          const resolvedFile = realpathSync(roFile);
          const guestPath = `/probe/file-${index}`;
          mountArgs.push('--ro-bind', resolvedFile, guestPath);
          argMap.set(roFile, guestPath);
        } catch (err) {
          const code = isErrno(err) && typeof err.code === 'string' ? err.code : 'ENOENT';
          return { kind: 'spawn_error', code, reaped: true };
        }
      }

      if (spec.signal?.aborted) {
        return {
          kind: 'exited',
          exitCode: null,
          signal: null,
          stdout: '',
          outputTruncated: false,
          timedOut: false,
          aborted: true,
          reaped: true,
        };
      }
      if (spec.readOnlyInputDir !== undefined) {
        try {
          const inputEntry = lstatSync(spec.readOnlyInputDir);
          if (inputEntry.isSymbolicLink() || !inputEntry.isDirectory()) {
            return { kind: 'spawn_error', code: 'EACCES', reaped: true };
          }
          const resolvedInput = realpathSync(spec.readOnlyInputDir);
          mountArgs.push('--ro-bind', resolvedInput, '/input');
        } catch (err) {
          const code = isErrno(err) && typeof err.code === 'string' ? err.code : 'ENOENT';
          return { kind: 'spawn_error', code, reaped: true };
        }
      }

      const rewrittenArgs = spec.args.map((arg) => argMap.get(arg) ?? arg);
      const unitName = `postbox-probe-${randomUUID()}`;
      const timeoutMs = Math.min(spec.resourceBounds.timeoutMs, MAX_PROBE_TIMEOUT_MS);
      const outputLimit = Math.min(spec.resourceBounds.maxOutputBytes, maxOutputBytes);
      const managerEnv = buildSystemdManagerEnv();

      const fullArgs = [
        '--user',
        '--quiet',
        '--scope',
        `--unit=${unitName}`,
        '-p',
        `MemoryMax=${spec.resourceBounds.memoryMb}M`,
        '-p',
        'MemorySwapMax=0',
        '-p',
        `CPUQuota=${cpuQuotaPct}%`,
        '-p',
        `TasksMax=${spec.resourceBounds.pidsLimit}`,
        '--',
        resolvedBwrap,
        '--ro-bind',
        '/usr',
        '/usr',
        '--symlink',
        'usr/lib',
        '/lib',
        '--symlink',
        'usr/lib64',
        '/lib64',
        '--symlink',
        'usr/bin',
        '/bin',
        '--proc',
        '/proc',
        '--dev',
        '/dev',
        '--tmpfs',
        '/tmp',
        '--bind',
        spec.cwd,
        '/work',
        '--chdir',
        '/work',
        '--ro-bind',
        resolvedExec,
        '/probe/exec',
        ...mountArgs,
        '--unshare-all',
        '--die-with-parent',
        '--new-session',
        '--clearenv',
        '--setenv',
        'HOME',
        '/work',
        '--setenv',
        'TMPDIR',
        '/work',
        '--setenv',
        'LANG',
        'C.UTF-8',
        '--setenv',
        'LC_ALL',
        'C.UTF-8',
        '/probe/exec',
        ...rewrittenArgs,
      ];

      return new Promise<SandboxLaunchOutcome>((resolve) => {
        let settled = false;
        let timedOut = false;
        let aborted = false;
        let outputTruncated = false;
        let permissionDenied = false;
        let spawnErrorCode: string | undefined;
        let terminated = false;
        let totalOutputBytes = 0;
        const stdoutChunks: Buffer[] = [];

        const child = spawn(resolvedSystemdRun, fullArgs, {
          cwd: spec.cwd,
          env: managerEnv,
          shell: false,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        const terminate = (): void => {
          if (terminated) return;
          terminated = true;
          killProcessGroup(child.pid, () => child.kill('SIGKILL'));
          void runSystemctl(
            resolvedSystemctl,
            ['kill', '-s', 'KILL', `${unitName}.scope`],
            managerEnv,
          );
        };

        const timer = setTimeout(() => {
          timedOut = true;
          terminate();
        }, timeoutMs);

        const onAbort = (): void => {
          aborted = true;
          terminate();
        };
        if (spec.signal) {
          if (spec.signal.aborted) {
            aborted = true;
            terminate();
          } else {
            spec.signal.addEventListener('abort', onAbort, { once: true });
          }
        }

        const finish = (outcome: SandboxLaunchOutcome): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          spec.signal?.removeEventListener('abort', onAbort);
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
          // Inspect only static kernel permission-denied token in memory; raw stderr is discarded.
          if (!permissionDenied && /Permission denied|EACCES/.test(chunk.toString('utf8'))) {
            permissionDenied = true;
          }
          if (totalOutputBytes > outputLimit) {
            outputTruncated = true;
            terminate();
          }
        });

        child.stdin.on('error', () => {
          // Child may exit before consuming stdin; exit status / spawn error reports the failure.
        });
        child.stdin.end(spec.stdinJson);

        child.once('error', (err: NodeJS.ErrnoException) => {
          spawnErrorCode = typeof err.code === 'string' ? err.code : 'UNKNOWN';
          if (child.pid === undefined) {
            finish({ kind: 'spawn_error', code: spawnErrorCode, reaped: true });
          }
        });

        child.once('close', (exitCode, signal) => {
          void confirmBoundaryEmpty(child.pid, unitName, resolvedSystemctl, managerEnv, () =>
            child.kill('SIGKILL'),
          ).then((reaped) => {
            if (spawnErrorCode !== undefined) {
              finish({ kind: 'spawn_error', code: spawnErrorCode, reaped });
              return;
            }
            if (exitCode !== 0 && permissionDenied) {
              finish({ kind: 'spawn_error', code: 'EACCES', reaped });
              return;
            }
            finish({
              kind: 'exited',
              exitCode,
              signal,
              stdout: outputTruncated ? '' : Buffer.concat(stdoutChunks).toString('utf8'),
              outputTruncated,
              timedOut,
              ...(aborted ? { aborted: true } : {}),
              reaped,
            });
          });
        });
      });
    },
  };
}

function validateResourceBounds(raw: unknown): ProfileResourceBounds {
  if (!isPlainObject(raw)) throw invalid('manifest resourceBounds must be a mapping');
  for (const key of Object.keys(raw)) {
    if (!RESOURCE_BOUNDS_FIELDS.has(key)) throw invalid('unknown field in resourceBounds');
  }
  const { timeoutMs, memoryMb, cpus, pidsLimit, maxOutputBytes } = raw;
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_PROBE_TIMEOUT_MS
  ) {
    throw invalid('resourceBounds.timeoutMs out of allowed range');
  }
  if (
    typeof memoryMb !== 'number' ||
    !Number.isInteger(memoryMb) ||
    memoryMb < 1 ||
    memoryMb > MAX_PROBE_MEMORY_MB
  ) {
    throw invalid('resourceBounds.memoryMb out of allowed range');
  }
  if (typeof cpus !== 'number' || parseNonWideningCpuQuotaPct(cpus) === null) {
    throw invalid('resourceBounds.cpus must be an exact 0.01-CPU increment in allowed range');
  }
  if (
    typeof pidsLimit !== 'number' ||
    !Number.isInteger(pidsLimit) ||
    pidsLimit < 1 ||
    pidsLimit > MAX_PROBE_PIDS_LIMIT
  ) {
    throw invalid('resourceBounds.pidsLimit out of allowed range');
  }
  if (
    typeof maxOutputBytes !== 'number' ||
    !Number.isInteger(maxOutputBytes) ||
    maxOutputBytes < 1 ||
    maxOutputBytes > MAX_PROBE_OUTPUT_BYTES
  ) {
    throw invalid('resourceBounds.maxOutputBytes out of allowed range');
  }
  return { timeoutMs, memoryMb, cpus, pidsLimit, maxOutputBytes };
}

function validateIsolation(raw: unknown): ProfileIsolationSpec {
  if (!isPlainObject(raw)) throw invalid('manifest isolation must be a mapping');
  for (const key of Object.keys(raw)) {
    if (!ISOLATION_FIELDS.has(key)) throw invalid('unknown field in isolation');
  }
  const { network, readOnlyInput, scratchMode, noGitMetadata, noHostCredentials, sandboxBoundary } =
    raw;
  if (network !== 'none' && network !== 'loopback_isolated') {
    throw invalid('isolation.network must be none or loopback_isolated');
  }
  if (readOnlyInput !== true) {
    throw invalid('isolation.readOnlyInput must be true');
  }
  if (scratchMode !== 'disposable_outside_checkout') {
    throw invalid('isolation.scratchMode must be disposable_outside_checkout');
  }
  if (noGitMetadata !== true) {
    throw invalid('isolation.noGitMetadata must be true');
  }
  if (noHostCredentials !== true) {
    throw invalid('isolation.noHostCredentials must be true');
  }
  if (!isSafeToken(sandboxBoundary)) {
    throw invalid('isolation.sandboxBoundary must be a valid non-empty token');
  }
  return {
    network,
    readOnlyInput: true,
    scratchMode: 'disposable_outside_checkout',
    noGitMetadata: true,
    noHostCredentials: true,
    sandboxBoundary,
  };
}

function validateExpectedEvidence(raw: unknown): readonly ProfileExpectedEvidence[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_EXPECTED_EVIDENCE_ITEMS) {
    throw invalid('manifest expectedEvidence must be a bounded non-empty array');
  }
  const items: ProfileExpectedEvidence[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) throw invalid('expectedEvidence entries must be mappings');
    for (const key of Object.keys(entry)) {
      if (!EVIDENCE_FIELDS.has(key)) throw invalid('unknown field in expectedEvidence entry');
    }
    const { kind, requiredDigests } = entry;
    if (!isSafeToken(kind)) throw invalid('expectedEvidence.kind must be a valid token');
    if (
      !Array.isArray(requiredDigests) ||
      requiredDigests.length === 0 ||
      requiredDigests.length > MAX_EXPECTED_EVIDENCE_ITEMS
    ) {
      throw invalid('expectedEvidence.requiredDigests must be a bounded non-empty array');
    }
    const digests: string[] = [];
    for (const name of requiredDigests) {
      if (!isSafeToken(name)) {
        throw invalid('expectedEvidence.requiredDigests entries must be valid tokens');
      }
      if (!digests.includes(name)) digests.push(name);
    }
    items.push({ kind, requiredDigests: digests });
  }
  return items;
}

function validateCapabilities(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length > MAX_CAPABILITY_TAGS) {
    throw invalid('manifest requiredCapabilities must be a bounded array');
  }
  const caps: string[] = [];
  for (const tag of raw) {
    if (!isValidCapabilityTag(tag)) {
      throw invalid('manifest requiredCapabilities contains an invalid or reserved tag');
    }
    if (!caps.includes(tag)) caps.push(tag);
  }
  return caps;
}

function isValidProbeSpec(spec: unknown): spec is ApprovedProbeSpec {
  if (!isPlainObject(spec)) return false;
  if (
    typeof spec.executablePath !== 'string' ||
    !isAbsolute(spec.executablePath) ||
    CONTROL_CHARS.test(spec.executablePath)
  ) {
    return false;
  }
  if (!Array.isArray(spec.args)) return false;
  if (!spec.args.every((arg) => typeof arg === 'string' && !CONTROL_CHARS.test(arg))) {
    return false;
  }
  if (spec.readOnlyFiles !== undefined) {
    if (!Array.isArray(spec.readOnlyFiles)) return false;
    return spec.readOnlyFiles.every(
      (filePath) =>
        typeof filePath === 'string' && isAbsolute(filePath) && !CONTROL_CHARS.test(filePath),
    );
  }
  return true;
}

function assertApprovedHandlers(
  manifest: Pick<ApprovedProfileManifest, 'probeRef' | 'executorRef'>,
  registry: ApprovedProbeHandlerRegistry,
): void {
  if (
    !Object.hasOwn(registry.probes, manifest.probeRef) ||
    !isValidProbeSpec(registry.probes[manifest.probeRef])
  ) {
    throw forbidden('probe handler is not in the trusted installed registry');
  }
  if (!registry.executors.has(manifest.executorRef)) {
    throw forbidden('executor handler is not in the trusted installed registry');
  }
}

function boundarySatisfiesManifest(
  boundary: ApprovedSandboxBoundary,
  manifest: ApprovedProfileManifest,
): boolean {
  return (
    boundary.id === manifest.isolation.sandboxBoundary &&
    boundary.supportsNetworkModes.includes(manifest.isolation.network) &&
    boundary.enforcesReadOnlyInput === true &&
    boundary.enforcesDisposableScratchOutsideCheckout === true &&
    boundary.enforcesNoGitMetadata === true &&
    boundary.enforcesNoHostCredentials === true &&
    manifest.resourceBounds.memoryMb <= boundary.maxMemoryMb &&
    manifest.resourceBounds.cpus <= boundary.maxCpus &&
    manifest.resourceBounds.pidsLimit <= boundary.maxPidsLimit &&
    manifest.resourceBounds.maxOutputBytes <= boundary.maxOutputBytes &&
    typeof boundary.runBounded === 'function'
  );
}

/**
 * Strictly validate an approved profile manifest (and optionally verify its
 * `probeRef`/`executorRef` against the trusted installed handler registry).
 * Never permits arbitrary command/argv/script/auto-install fields.
 */
export function validateApprovedProfileManifest(
  raw: unknown,
  registry?: ApprovedProbeHandlerRegistry,
): ApprovedProfileManifest {
  if (!isPlainObject(raw)) throw invalid('manifest must be a mapping');
  for (const key of Object.keys(raw)) {
    if (!MANIFEST_ALLOWED_FIELDS.has(key)) {
      throw invalid('unknown field in profile manifest');
    }
  }
  const {
    checkId,
    profileVersion,
    profileDigest,
    inputs,
    inputsDigest,
    requiredCapabilities,
    resourceBounds,
    isolation,
    expectedEvidence,
    probeRef,
    executorRef,
  } = raw;

  if (!isValidCheckId(checkId)) throw invalid('manifest checkId is invalid');
  if (!isSafeToken(profileVersion)) throw invalid('manifest profileVersion is invalid');
  if (!isSafeToken(probeRef)) throw invalid('manifest probeRef is invalid');
  if (!isSafeToken(executorRef)) throw invalid('manifest executorRef is invalid');
  if (!isSha256Hex(profileDigest)) {
    throw invalid('manifest profileDigest must be a 64-character lowercase hex SHA-256 digest');
  }

  const normalizedInputs = normalizeInputs(inputs);
  const computedInputsDigest = sha256Hex(canonicalProfileJson(normalizedInputs));
  if (
    inputsDigest !== undefined &&
    (typeof inputsDigest !== 'string' || !digestsEqual(inputsDigest, computedInputsDigest))
  ) {
    throw invalid('manifest inputsDigest does not match canonical inputs');
  }

  const body: Omit<ApprovedProfileManifest, 'profileDigest'> = {
    checkId,
    profileVersion,
    inputs: normalizedInputs,
    inputsDigest: computedInputsDigest,
    requiredCapabilities: validateCapabilities(requiredCapabilities),
    resourceBounds: validateResourceBounds(resourceBounds),
    isolation: validateIsolation(isolation),
    expectedEvidence: validateExpectedEvidence(expectedEvidence),
    probeRef,
    executorRef,
  };

  const expectedDigest = computeProfileDigest(body);
  if (!digestsEqual(profileDigest, expectedDigest)) {
    throw invalid('manifest profileDigest does not match canonical manifest');
  }

  const manifest: ApprovedProfileManifest = {
    ...body,
    profileDigest,
  };

  if (registry) {
    assertApprovedHandlers(manifest, registry);
  }
  return manifest;
}

function assertRealDirectory(dirPath: string): string {
  if (typeof dirPath !== 'string' || !isAbsolute(dirPath) || CONTROL_CHARS.test(dirPath)) {
    throw invalid('manifest directory must be a valid absolute path');
  }
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(dirPath);
  } catch {
    throw invalid('manifest directory is inaccessible');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw forbidden('manifest directory must be a real directory, not a symlink');
  }
  return realpathSync(dirPath);
}

/**
 * Load and validate a single approved manifest JSON file from a canonical local
 * directory using `lstat`, `O_NOFOLLOW`, canonical containment, regular-file
 * checks, and byte limits.
 */
export function loadApprovedProfileManifest(
  manifestDir: string,
  fileName: string,
  options: LoadManifestOptions = {},
): ApprovedProfileManifest {
  if (
    typeof fileName !== 'string' ||
    fileName.trim() === '' ||
    CONTROL_CHARS.test(fileName) ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName === '.' ||
    fileName === '..' ||
    basename(fileName) !== fileName ||
    !fileName.endsWith('.json')
  ) {
    throw invalid('manifest filename must be a single .json basename');
  }
  const canonicalDir = assertRealDirectory(manifestDir);
  const candidatePath = join(canonicalDir, fileName);
  const maxBytes = Math.min(
    Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MANIFEST_MAX_BYTES)),
    DEFAULT_MANIFEST_MAX_BYTES,
  );

  let entry: ReturnType<typeof lstatSync>;
  let fd: number;
  try {
    entry = lstatSync(candidatePath);
    if (entry.isSymbolicLink()) throw forbidden('manifest file must not be a symlink');
    if (!entry.isFile()) throw invalid('manifest path must be a regular file');
    fd = openSync(
      candidatePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (err) {
    if (err instanceof PostboxError) throw err;
    if (isErrno(err) && (err.code === 'ELOOP' || err.code === 'EMLINK')) {
      throw forbidden('manifest file must not be a symlink');
    }
    throw invalid('cannot open manifest file');
  }

  let raw: string;
  try {
    const opened = fstatSync(fd);
    const resolved = realpathSync(candidatePath);
    if (
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      !opened.isFile() ||
      resolved !== candidatePath ||
      dirname(resolved) !== canonicalDir
    ) {
      throw forbidden('manifest file changed or escaped directory boundary');
    }
    if (opened.size > maxBytes) {
      throw invalid('manifest file exceeds allowed byte limit');
    }
    raw = readFileSync(fd, 'utf8');
  } catch (err) {
    if (err instanceof PostboxError) throw err;
    throw invalid('cannot read manifest file');
  } finally {
    closeSync(fd);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid('manifest file contains invalid JSON');
  }

  return validateApprovedProfileManifest(parsed, options.registry);
}

/**
 * Load all approved `*.json` manifests in a real local directory into a
 * `checkId -> ApprovedProfileManifest` catalog.
 */
export function loadApprovedProfileCatalog(
  manifestDir: string,
  registry: ApprovedProbeHandlerRegistry,
  options: LoadCatalogOptions = {},
): Map<string, ApprovedProfileManifest> {
  const canonicalDir = assertRealDirectory(manifestDir);
  const maxManifests = Math.min(
    Math.max(1, Math.floor(options.maxManifests ?? MAX_CATALOG_MANIFESTS)),
    MAX_CATALOG_MANIFESTS,
  );
  const files = readdirSync(canonicalDir)
    .filter((name) => name.endsWith('.json'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (files.length > maxManifests) {
    throw invalid('manifest directory exceeds allowed manifest count');
  }
  const catalog = new Map<string, ApprovedProfileManifest>();
  for (const fileName of files) {
    const manifest = loadApprovedProfileManifest(canonicalDir, fileName, {
      maxBytes: options.maxBytes,
      registry,
    });
    if (catalog.has(manifest.checkId)) {
      throw invalid('duplicate checkId in manifest catalog');
    }
    catalog.set(manifest.checkId, manifest);
  }
  return catalog;
}

function syntheticProbeDigest(
  checkId: string,
  profileDigest: string,
  probedAt: string,
  reason: string,
): string {
  return sha256Hex(canonicalProfileJson({ checkId, profileDigest, probedAt, reason }));
}

function buildUnreadyResult(
  manifest: ApprovedProfileManifest,
  probedAt: string,
  observation: {
    outcome: 'unavailable' | 'unknown';
    reason: string;
    trusted: boolean;
    diagnosticCode?: 'scratch_cleanup_failed';
  },
): ProfileProbeResult {
  const classified = classifyVerificationObservation({
    outcome: observation.outcome,
    reason: observation.reason,
    trusted: observation.trusted,
    evidenceDigest: syntheticProbeDigest(
      manifest.checkId,
      manifest.profileDigest,
      probedAt,
      observation.reason,
    ),
  });
  return {
    status: 'unready',
    checkId: manifest.checkId,
    profileVersion: manifest.profileVersion,
    profileDigest: manifest.profileDigest,
    inputsDigest: manifest.inputsDigest,
    requiredCapabilities: [...manifest.requiredCapabilities],
    probedAt,
    outcome: classified.outcome === 'unavailable' ? 'unavailable' : 'unknown',
    reason: classified.reason,
    ...(observation.diagnosticCode ? { diagnosticCode: observation.diagnosticCode } : {}),
    isFailClosed: true,
  };
}

/**
 * Execute an approved profile's bounded readiness probe inside an approved
 * installed sandbox boundary using a disposable scratch directory outside any
 * repo checkout and a scrubbed environment. Reaps the probe before disposing
 * scratch, never executes `executorRef`, rejects contradictory results, fails
 * closed on cleanup failure, and never surfaces raw output, secrets, or paths.
 */
export async function probeVerificationProfile(
  rawManifest: ApprovedProfileManifest,
  registry: ApprovedProbeHandlerRegistry,
  options: ProbeOptions = {},
): Promise<ProfileProbeResult> {
  const manifest = validateApprovedProfileManifest(rawManifest, registry);
  const probeSpec = registry.probes[manifest.probeRef];
  if (!probeSpec) {
    throw forbidden('probe handler is not in the trusted installed registry');
  }

  const nowDate = (options.now ?? (() => new Date()))();
  const nowMs = nowDate.getTime();
  const probedAt = nowDate.toISOString();
  const ttlMs = Math.min(
    Math.max(1, Math.floor(options.ttlMs ?? DEFAULT_PROBE_TTL_MS)),
    MAX_PROBE_TTL_MS,
  );

  // Require an approved installed sandbox boundary enforcing declared isolation and bounds.
  const boundaries = registry.sandboxBoundaries;
  const boundary =
    boundaries && Object.hasOwn(boundaries, manifest.isolation.sandboxBoundary)
      ? boundaries[manifest.isolation.sandboxBoundary]
      : undefined;
  if (!boundary || !boundarySatisfiesManifest(boundary, manifest)) {
    return buildUnreadyResult(manifest, probedAt, {
      outcome: 'unavailable',
      reason: 'sandbox_denied',
      trusted: true,
    });
  }

  let scratchBase: string;
  try {
    scratchBase = realpathSync(options.scratchBaseDir ?? tmpdir());
  } catch {
    return buildUnreadyResult(manifest, probedAt, {
      outcome: 'unavailable',
      reason: 'sandbox_denied',
      trusted: true,
    });
  }

  for (const root of options.checkoutRoots ?? []) {
    try {
      const canonicalRoot = realpathSync(root);
      if (isPathInside(canonicalRoot, scratchBase)) {
        return buildUnreadyResult(manifest, probedAt, {
          outcome: 'unavailable',
          reason: 'sandbox_denied',
          trusted: true,
        });
      }
    } catch {
      return buildUnreadyResult(manifest, probedAt, {
        outcome: 'unavailable',
        reason: 'sandbox_denied',
        trusted: true,
      });
    }
  }

  const cleanupScratch =
    options.cleanupScratch ?? ((dir: string) => rmSync(dir, { recursive: true, force: true }));
  let scratchDir = '';
  let cleanupFailed = false;
  let result: ProfileProbeResult;

  try {
    scratchDir = mkdtempSync(join(scratchBase, 'postbox-probe-'));
    chmodSync(scratchDir, 0o700);

    const launchOutcome = await boundary.runBounded({
      executablePath: probeSpec.executablePath,
      args: probeSpec.args,
      readOnlyFiles: probeSpec.readOnlyFiles,
      cwd: scratchDir,
      env: Object.freeze({
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        HOME: scratchDir,
        TMPDIR: scratchDir,
      }),
      stdinJson: canonicalProfileJson({
        inputs: manifest.inputs,
        inputsDigest: manifest.inputsDigest,
        resourceBounds: manifest.resourceBounds,
        isolation: manifest.isolation,
      }),
      resourceBounds: manifest.resourceBounds,
      isolation: manifest.isolation,
    });

    if (!launchOutcome.reaped) {
      result = buildUnreadyResult(manifest, probedAt, {
        outcome: 'unavailable',
        reason: 'execution_interrupted',
        trusted: true,
      });
    } else if (launchOutcome.kind === 'spawn_error') {
      const reason: UnavailableVerificationReason =
        launchOutcome.code === 'EACCES' || launchOutcome.code === 'EPERM'
          ? 'sandbox_denied'
          : 'runtime_unavailable';
      result = buildUnreadyResult(manifest, probedAt, {
        outcome: 'unavailable',
        reason,
        trusted: true,
      });
    } else if (launchOutcome.timedOut) {
      result = buildUnreadyResult(manifest, probedAt, {
        outcome: 'unavailable',
        reason: 'execution_timed_out',
        trusted: true,
      });
    } else if (launchOutcome.outputTruncated) {
      result = buildUnreadyResult(manifest, probedAt, {
        outcome: 'unavailable',
        reason: 'runtime_unavailable',
        trusted: true,
      });
    } else if (launchOutcome.exitCode !== 0 || launchOutcome.signal !== null) {
      result = buildUnreadyResult(manifest, probedAt, {
        outcome: 'unavailable',
        reason: 'runtime_unavailable',
        trusted: true,
      });
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(launchOutcome.stdout);
      } catch {
        parsed = null;
      }

      if (!isPlainObject(parsed) || typeof parsed.ready !== 'boolean') {
        result = buildUnreadyResult(manifest, probedAt, {
          outcome: 'unknown',
          reason: 'untrusted_observation',
          trusted: false,
        });
      } else if (parsed.ready) {
        // Reject mixed or contradictory ready observations before constructing a trusted pass.
        const rawReason = parsed.reason;
        const rawOutcome = parsed.outcome;
        if (
          (rawReason !== undefined && rawReason !== 'verified_pass') ||
          (rawOutcome !== undefined && rawOutcome !== 'pass')
        ) {
          result = buildUnreadyResult(manifest, probedAt, {
            outcome: 'unknown',
            reason: 'contradictory_observation',
            trusted: true,
          });
        } else {
          const digest = isSha256Hex(parsed.evidenceDigest) ? parsed.evidenceDigest : undefined;
          const classified = classifyVerificationObservation({
            outcome: 'pass',
            reason: rawReason ?? 'verified_pass',
            trusted: true,
            evidenceDigest: digest,
          });
          if (!classified.isTrustedPass) {
            result = buildUnreadyResult(manifest, probedAt, {
              outcome: 'unknown',
              reason: classified.reason,
              trusted: false,
            });
          } else {
            const expiresAt = new Date(nowMs + ttlMs).toISOString();
            const offer: ReadyProfileOffer = {
              checkId: manifest.checkId,
              profileVersion: manifest.profileVersion,
              profileDigest: manifest.profileDigest,
              inputsDigest: manifest.inputsDigest,
              requiredCapabilities: [...manifest.requiredCapabilities],
              probedAt,
              expiresAt,
            };
            result = {
              status: 'ready',
              checkId: manifest.checkId,
              profileVersion: manifest.profileVersion,
              profileDigest: manifest.profileDigest,
              inputsDigest: manifest.inputsDigest,
              requiredCapabilities: [...manifest.requiredCapabilities],
              probedAt,
              expiresAt,
              outcome: 'pass',
              reason: classified.reason,
              isFailClosed: false,
              offer,
            };
          }
        }
      } else {
        const rawReason = parsed.reason;
        const rawOutcome = parsed.outcome;
        if (rawOutcome !== undefined && rawOutcome !== 'unavailable') {
          result = buildUnreadyResult(manifest, probedAt, {
            outcome: 'unknown',
            reason: 'contradictory_observation',
            trusted: true,
          });
        } else if (rawReason !== undefined && !isUnavailableVerificationReason(rawReason)) {
          result = buildUnreadyResult(manifest, probedAt, {
            outcome: 'unknown',
            reason: 'contradictory_observation',
            trusted: true,
          });
        } else {
          result = buildUnreadyResult(manifest, probedAt, {
            outcome: 'unavailable',
            reason: rawReason ?? 'runtime_unavailable',
            trusted: true,
          });
        }
      }
    }
  } catch (err) {
    const reason: UnavailableVerificationReason =
      isErrno(err) && (err.code === 'EACCES' || err.code === 'EPERM')
        ? 'sandbox_denied'
        : 'runtime_unavailable';
    result = buildUnreadyResult(manifest, probedAt, {
      outcome: 'unavailable',
      reason,
      trusted: true,
    });
  } finally {
    if (scratchDir !== '') {
      try {
        cleanupScratch(scratchDir);
      } catch {
        cleanupFailed = true;
      }
    }
  }

  if (cleanupFailed) {
    return buildUnreadyResult(manifest, probedAt, {
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
      trusted: true,
      diagnosticCode: 'scratch_cleanup_failed',
    });
  }
  return result;
}

/** Probe every approved manifest in a catalog and return results keyed by `checkId`. */
export async function probeInstalledProfiles(
  catalog: ReadonlyMap<string, ApprovedProfileManifest>,
  registry: ApprovedProbeHandlerRegistry,
  options: ProbeOptions = {},
): Promise<Map<string, ProfileProbeResult>> {
  const results = new Map<string, ProfileProbeResult>();
  for (const [checkId, manifest] of catalog) {
    results.set(checkId, await probeVerificationProfile(manifest, registry, options));
  }
  return results;
}

/**
 * Resolve a mandatory check ID against the approved local profile catalog and
 * probe results, explicitly distinguishing:
 * - `ready`: known configured profile with a fresh, ordered, non-future, bounded matching probe offer
 * - `temporarily_unavailable`: known configured profile currently unready/stale/inconsistent (waitable, fail closed)
 * - `unconfigured_profile`: unknown mandatory check/profile (not waitable, fail closed)
 */
export function resolveCheckReadinessStatus(
  checkId: string,
  catalog: ReadonlyMap<string, ApprovedProfileManifest>,
  probeResults: ReadonlyMap<string, ProfileProbeResult>,
  options: ResolveReadinessOptions = {},
): CheckReadinessResolution {
  const manifest = catalog.get(checkId);
  if (!manifest) {
    return {
      status: 'unconfigured_profile',
      checkId,
      reason: 'unconfigured_profile',
      waitable: false,
      failClosed: true,
    };
  }

  const probe = probeResults.get(checkId);
  if (!probe) {
    return {
      status: 'temporarily_unavailable',
      checkId,
      reason: 'profile_unavailable',
      waitable: true,
      failClosed: true,
    };
  }

  const nowMs = (options.now ?? new Date()).getTime();
  if (
    probe.status === 'ready' &&
    probe.outcome === 'pass' &&
    probe.reason === 'verified_pass' &&
    probe.isFailClosed === false &&
    probe.offer
  ) {
    const offer = probe.offer;
    const probedMs = Date.parse(offer.probedAt);
    const expiresMs = Date.parse(offer.expiresAt);
    const timesValid =
      Number.isFinite(nowMs) &&
      Number.isFinite(probedMs) &&
      Number.isFinite(expiresMs) &&
      probedMs <= nowMs &&
      expiresMs > probedMs &&
      expiresMs - probedMs <= MAX_PROBE_TTL_MS &&
      nowMs < expiresMs;
    const matchesManifest =
      probe.checkId === manifest.checkId &&
      probe.profileVersion === manifest.profileVersion &&
      probe.profileDigest === manifest.profileDigest &&
      probe.inputsDigest === manifest.inputsDigest &&
      offer.checkId === manifest.checkId &&
      offer.profileVersion === manifest.profileVersion &&
      offer.profileDigest === manifest.profileDigest &&
      offer.inputsDigest === manifest.inputsDigest &&
      offer.probedAt === probe.probedAt &&
      offer.expiresAt === probe.expiresAt &&
      sameStringList(probe.requiredCapabilities, manifest.requiredCapabilities) &&
      sameStringList(offer.requiredCapabilities, manifest.requiredCapabilities);

    if (timesValid && matchesManifest) {
      return {
        status: 'ready',
        checkId,
        offer,
        failClosed: false,
      };
    }
    return {
      status: 'temporarily_unavailable',
      checkId,
      reason: 'profile_unavailable',
      waitable: true,
      failClosed: true,
    };
  }

  return {
    status: 'temporarily_unavailable',
    checkId,
    reason: probe.reason,
    waitable: true,
    failClosed: true,
  };
}

// --- C2b: bounded isolated approved profile execution & Ed25519 attestation ---

export interface ExecuteVerificationProfileJob {
  readonly jobId: string;
  readonly generation: number;
  readonly leaseId: string;
  readonly token: string;
  readonly claimNonce: string;
  readonly stage: VerificationStage;
  readonly target: VerificationTargetIdentity;
  readonly policyDigest: string;
  readonly inputDigest: string;
  readonly requiredChecksDigest: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly environmentId: string;
  readonly transferKey?: string;
}

export interface VerificationAttestationSigner {
  readonly keyId: string;
  readonly privateKeyPem: string;
}

export interface ExecuteApprovedVerificationProfileOptions {
  readonly manifest: ApprovedProfileManifest;
  readonly registry: ApprovedProbeHandlerRegistry;
  readonly job: ExecuteVerificationProfileJob;
  readonly bundle: VerificationSourceBundleMaterial;
  readonly attestationSigner: VerificationAttestationSigner;
  /** Optional producer receipt check; any local_only receipt is strictly rejected. */
  readonly candidateReceipt?: VerificationCandidateReceipt;
  readonly scratchBaseDir?: string;
  readonly checkoutRoots?: readonly string[];
  readonly cleanupDir?: (dir: string) => void;
  readonly signal?: AbortSignal;
  /** Optional synchronous guard invoked immediately before launching the bounded executor. */
  readonly beforeExecutorLaunch?: () => boolean;
  readonly ttlMs?: number;
  readonly now?: () => Date;
}

export interface ExecuteApprovedVerificationProfileResult {
  readonly envelope: VerificationReportEnvelope;
  readonly cleanedUp: boolean;
  readonly probeResult?: ProfileProbeResult;
  readonly diagnosticCode?: 'scratch_cleanup_failed';
}

function validateEvidenceManifestAgainstProfile(
  rawEvidence: unknown,
  expectedEvidence: readonly ProfileExpectedEvidence[],
): VerificationEvidenceManifestEntry[] | null {
  if (
    !Array.isArray(rawEvidence) ||
    rawEvidence.length === 0 ||
    rawEvidence.length > MAX_EXPECTED_EVIDENCE_ITEMS
  ) {
    return null;
  }
  const normalized: VerificationEvidenceManifestEntry[] = [];
  for (const item of rawEvidence) {
    if (!isPlainObject(item) || !isSafeToken(item.kind) || !isPlainObject(item.digests)) {
      return null;
    }
    const digests: Record<string, string> = {};
    for (const [k, v] of Object.entries(item.digests)) {
      if (!isSafeToken(k) || !isSha256Hex(v)) return null;
      digests[k] = v;
    }
    normalized.push({ kind: item.kind, digests });
  }
  for (const req of expectedEvidence) {
    const match = normalized.find((entry) => entry.kind === req.kind);
    if (!match) return null;
    for (const digestName of req.requiredDigests) {
      const value = match.digests[digestName];
      if (!value || !isSha256Hex(value)) return null;
    }
  }
  return normalized;
}

function signVerificationEnvelope(params: {
  manifest: ApprovedProfileManifest;
  job: ExecuteVerificationProfileJob;
  bundleDigest: string;
  reprobe: Omit<VerificationReprobeReceipt, 'receiptDigest'>;
  outcome: VerificationOutcome;
  reason: VerificationReason;
  evidence: VerificationEvidenceManifestEntry[];
  signer: VerificationAttestationSigner;
  issuedAt: string;
}): VerificationReportEnvelope {
  const receiptDigest = sha256Hex(
    canonicalCrewPayload({
      probeDigest: params.reprobe.probeDigest,
      probedAt: params.reprobe.probedAt,
      expiresAt: params.reprobe.expiresAt,
      profileDigest: params.reprobe.profileDigest,
      inputsDigest: params.reprobe.inputsDigest,
      status: params.reprobe.status,
      outcome: params.reprobe.outcome,
      reason: params.reprobe.reason,
      trusted: params.reprobe.trusted,
    }),
  );
  const reprobe: VerificationReprobeReceipt = { ...params.reprobe, receiptDigest };
  const evidenceBundleDigest = sha256Hex(canonicalCrewPayload(params.evidence));
  const stageTarget: VerificationStageTarget =
    params.job.stage === 'qa' && params.job.target.kind === 'integrated_qa'
      ? { stage: 'qa', target: params.job.target }
      : params.job.stage !== 'qa' && params.job.target.kind === 'candidate'
        ? { stage: params.job.stage, target: params.job.target }
        : (() => {
            throw new PostboxError(
              'INVALID_BODY',
              'verification job stage does not match target kind',
            );
          })();
  const result: VerificationCheckResult = {
    ...stageTarget,
    assignmentGeneration: params.job.generation,
    checkId: params.manifest.checkId,
    profileVersion: params.manifest.profileVersion,
    profileDigest: params.manifest.profileDigest,
    policyDigest: params.job.policyDigest,
    inputDigest: params.job.inputDigest,
    requiredChecksDigest: params.job.requiredChecksDigest,
    outcome: params.outcome,
    reason: params.reason,
    evidenceDigest: evidenceBundleDigest,
  };
  const attestationPayload = {
    jobId: params.job.jobId,
    generation: params.job.generation,
    leaseId: params.job.leaseId,
    nonce: params.job.claimNonce,
    stage: result.stage,
    target: result.target,
    checkId: result.checkId,
    profileVersion: result.profileVersion,
    profileDigest: result.profileDigest,
    policyDigest: result.policyDigest,
    inputsDigest: params.job.inputsDigest,
    inputDigest: result.inputDigest,
    requiredChecksDigest: result.requiredChecksDigest,
    inputBundleDigest: params.bundleDigest,
    reprobeReceiptDigest: reprobe.receiptDigest,
    reprobeProbeDigest: reprobe.probeDigest,
    reprobeProbedAt: reprobe.probedAt,
    reprobeExpiresAt: reprobe.expiresAt,
    reprobeStatus: reprobe.status,
    reprobeOutcome: reprobe.outcome,
    reprobeReason: reprobe.reason,
    reprobeTrusted: reprobe.trusted,
    executorRef: params.manifest.executorRef,
    sandboxBoundaryId: params.manifest.isolation.sandboxBoundary,
    environmentId: params.job.environmentId,
    resultOutcome: result.outcome,
    resultReason: result.reason,
    resultEvidenceDigest: result.evidenceDigest,
    evidenceBundleDigest,
    issuedAt: params.issuedAt,
  };
  const canonicalPayload = canonicalCrewPayload(attestationPayload);
  const attestationDigest = sha256Hex(canonicalPayload);
  const privateKey = createPrivateKey(params.signer.privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw invalid('attestation signer key must be Ed25519');
  }
  const signature = ed25519Sign(null, Buffer.from(canonicalPayload), privateKey).toString('base64');
  return {
    jobId: params.job.jobId,
    generation: params.job.generation,
    leaseId: params.job.leaseId,
    token: params.job.token,
    result,
    reprobe,
    attestation: {
      keyId: params.signer.keyId,
      algorithm: 'ed25519',
      nonce: params.job.claimNonce,
      issuedAt: params.issuedAt,
      executorRef: params.manifest.executorRef,
      sandboxBoundaryId: params.manifest.isolation.sandboxBoundary,
      environmentId: params.job.environmentId,
      inputBundleDigest: params.bundleDigest,
      reprobeReceiptDigest: reprobe.receiptDigest,
      evidenceBundleDigest,
      attestationDigest,
      signature,
    },
    evidence: params.evidence,
  };
}

/**
 * Execute an approved generic verification profile on a fresh verifier host
 * against a coordinator-verified source-only immutable bundle:
 * 1. Rejects `local_only` receipts and unapproved executors immediately.
 * 2. Extracts the verified bundle into an owner-private read-only input directory (zero `.git`).
 * 3. Reprobes immediately before execution (pin divergence -> `unknown`, never `unavailable`).
 * 4. Runs ONLY the approved generic executor in bounded isolation with scrubbed env & `AbortSignal`.
 * 5. Signs a bound Ed25519 `VerificationReportEnvelope` and ALWAYS cleans up scratch + input dirs.
 */
export async function executeApprovedVerificationProfile(
  options: ExecuteApprovedVerificationProfileOptions,
): Promise<ExecuteApprovedVerificationProfileResult> {
  if (options.candidateReceipt !== undefined) {
    assertCrossHostTransferableReceipt(options.candidateReceipt);
  }
  const manifest = validateApprovedProfileManifest(options.manifest, options.registry);
  const executorSpecs = options.registry.executorSpecs;
  const executorSpec =
    executorSpecs && Object.hasOwn(executorSpecs, manifest.executorRef)
      ? executorSpecs[manifest.executorRef]
      : undefined;
  if (!executorSpec || !isValidProbeSpec(executorSpec)) {
    throw forbidden('executor handler spec is not registered in the trusted installed registry');
  }
  const boundary =
    options.registry.sandboxBoundaries &&
    Object.hasOwn(options.registry.sandboxBoundaries, manifest.isolation.sandboxBoundary)
      ? options.registry.sandboxBoundaries[manifest.isolation.sandboxBoundary]
      : undefined;
  if (!boundary || !boundarySatisfiesManifest(boundary, manifest)) {
    throw forbidden('approved sandbox boundary is unavailable or does not satisfy manifest');
  }

  const expectedBundleBinding = {
    transferKey: options.job.transferKey,
    stage: options.job.stage,
    target: options.job.target,
  };
  // Fail before creating scratch/input directories if bundle identity does not match the job.
  assertSourceBundleBinding(options.bundle, expectedBundleBinding);

  const nowFn = options.now ?? (() => new Date());
  const ttlMs = Math.min(
    Math.max(1, Math.floor(options.ttlMs ?? DEFAULT_PROBE_TTL_MS)),
    MAX_PROBE_TTL_MS,
  );
  const computeProbeDigest = (probedAt: string): string =>
    sha256Hex(
      canonicalCrewPayload({
        checkId: manifest.checkId,
        profileVersion: manifest.profileVersion,
        profileDigest: manifest.profileDigest,
        inputsDigest: manifest.inputsDigest,
        probedAt,
      }),
    );

  const scratchBase = realpathSync(options.scratchBaseDir ?? tmpdir());
  for (const root of options.checkoutRoots ?? []) {
    const canonicalRoot = realpathSync(root);
    if (isPathInside(canonicalRoot, scratchBase)) {
      throw forbidden('verification scratch base directory must lie outside checkout roots');
    }
  }
  const cleanupDir =
    options.cleanupDir ?? ((dir: string) => rmSync(dir, { recursive: true, force: true }));

  let inputDir = '';
  let scratchDir = '';
  let cleanupFailed = false;
  let probeResult: ProfileProbeResult | undefined;
  let envelope: VerificationReportEnvelope;
  let recordedReprobe: Omit<VerificationReprobeReceipt, 'receiptDigest'> | undefined;
  let recordedOutcome: VerificationOutcome | undefined;
  let recordedReason: VerificationReason | undefined;
  let recordedEvidence: VerificationEvidenceManifestEntry[] | undefined;

  const emptyEvidence = (tag: string): VerificationEvidenceManifestEntry[] => [
    { kind: 'execution_diagnostic', digests: { code: sha256Hex(tag) } },
  ];

  const recordAndSign = (params: {
    reprobe: Omit<VerificationReprobeReceipt, 'receiptDigest'>;
    outcome: VerificationOutcome;
    reason: VerificationReason;
    evidence: VerificationEvidenceManifestEntry[];
  }): VerificationReportEnvelope => {
    recordedReprobe = params.reprobe;
    recordedOutcome = params.outcome;
    recordedReason = params.reason;
    recordedEvidence = params.evidence;
    return signVerificationEnvelope({
      manifest,
      job: options.job,
      bundleDigest: options.bundle.bundleDigest,
      reprobe: params.reprobe,
      outcome: params.outcome,
      reason: params.reason,
      evidence: params.evidence,
      signer: options.attestationSigner,
      issuedAt: nowFn().toISOString(),
    });
  };

  try {
    inputDir = mkdtempSync(join(scratchBase, 'postbox-c2b-input-'));
    chmodSync(inputDir, 0o700);
    scratchDir = mkdtempSync(join(scratchBase, 'postbox-c2b-scratch-'));
    chmodSync(scratchDir, 0o700);

    // 1. Verify bindings & digests and safely extract strictly regular files (zero .git).
    await extractVerifiedSourceBundle(inputDir, options.bundle, expectedBundleBinding);

    // 2. Immediate pre-execution reprobe with a live clock (outside sandbox caller).
    probeResult = await probeVerificationProfile(manifest, options.registry, {
      scratchBaseDir: scratchBase,
      checkoutRoots: options.checkoutRoots,
      cleanupScratch: cleanupDir,
      ttlMs,
      now: nowFn,
    });
    const probeDigest = computeProbeDigest(probeResult.probedAt);
    const probedAtMs = Date.parse(probeResult.probedAt);
    const fallbackExpiresAt = Number.isFinite(probedAtMs)
      ? new Date(probedAtMs + ttlMs).toISOString()
      : new Date(nowFn().getTime() + ttlMs).toISOString();
    const effectiveExpiresAt = probeResult.expiresAt ?? fallbackExpiresAt;

    const pinsDiverged =
      probeResult.profileDigest !== options.job.profileDigest ||
      probeResult.inputsDigest !== options.job.inputsDigest;

    if (pinsDiverged) {
      envelope = recordAndSign({
        reprobe: {
          probeDigest,
          probedAt: probeResult.probedAt,
          expiresAt: effectiveExpiresAt,
          profileDigest: probeResult.profileDigest,
          inputsDigest: probeResult.inputsDigest,
          status: 'unknown',
          outcome: 'unknown',
          reason: 'untrusted_observation',
          trusted: false,
        },
        outcome: 'unknown',
        reason: 'untrusted_observation',
        evidence: emptyEvidence('reprobe_pin_divergence'),
      });
    } else if (probeResult.status !== 'ready') {
      const reprobeOutcome = probeResult.outcome === 'unknown' ? 'unknown' : 'unavailable';
      const reprobeReason = probeResult.reason as VerificationReason;
      const trusted =
        reprobeReason !== 'untrusted_observation' && reprobeOutcome === 'unavailable'
          ? true
          : reprobeReason === 'contradictory_observation';
      envelope = recordAndSign({
        reprobe: {
          probeDigest,
          probedAt: probeResult.probedAt,
          expiresAt: effectiveExpiresAt,
          profileDigest: probeResult.profileDigest,
          inputsDigest: probeResult.inputsDigest,
          status: reprobeOutcome,
          outcome: reprobeOutcome,
          reason: reprobeReason,
          trusted,
        },
        outcome: reprobeOutcome,
        reason: reprobeReason,
        evidence: emptyEvidence(`reprobe_${reprobeOutcome}_${reprobeReason}`),
      });
    } else {
      const reprobeFields: Omit<VerificationReprobeReceipt, 'receiptDigest'> = {
        probeDigest,
        probedAt: probeResult.probedAt,
        expiresAt: effectiveExpiresAt,
        profileDigest: probeResult.profileDigest,
        inputsDigest: probeResult.inputsDigest,
        status: 'ready',
        outcome: 'pass',
        reason: 'verified_pass',
        trusted: true,
      };
      // Recheck freshness immediately before executor launch using live clock.
      const launchNowMs = nowFn().getTime();
      const expiresAtMs = Date.parse(effectiveExpiresAt);
      const reprobeExpired =
        !Number.isFinite(probedAtMs) ||
        !Number.isFinite(expiresAtMs) ||
        probedAtMs > launchNowMs ||
        launchNowMs >= expiresAtMs;

      if (reprobeExpired) {
        envelope = recordAndSign({
          reprobe: reprobeFields,
          outcome: 'unknown',
          reason: 'untrusted_observation',
          evidence: emptyEvidence('reprobe_expired_before_exec'),
        });
      } else if (
        options.signal?.aborted ||
        (options.beforeExecutorLaunch !== undefined && !options.beforeExecutorLaunch())
      ) {
        // Ready reprobe + post-probe abort must never emit retryable unavailable (C2 rejects it).
        envelope = recordAndSign({
          reprobe: reprobeFields,
          outcome: 'unknown',
          reason: 'unknown_outcome',
          evidence: emptyEvidence('aborted_before_exec'),
        });
      } else {
        // 3. Execute ONLY the approved generic executor inside bounded isolation.
        const launch = await boundary.runBounded({
          executablePath: executorSpec.executablePath,
          args: executorSpec.args,
          readOnlyFiles: executorSpec.readOnlyFiles,
          readOnlyInputDir: inputDir,
          signal: options.signal,
          cwd: scratchDir,
          env: Object.freeze({
            LANG: 'C.UTF-8',
            LC_ALL: 'C.UTF-8',
            HOME: scratchDir,
            TMPDIR: scratchDir,
          }),
          stdinJson: canonicalProfileJson({
            checkId: manifest.checkId,
            profileVersion: manifest.profileVersion,
            profileDigest: manifest.profileDigest,
            inputs: manifest.inputs,
            inputsDigest: manifest.inputsDigest,
            bundleDigest: options.bundle.bundleDigest,
            sourceTreeManifestDigest: options.bundle.sourceTreeManifestDigest,
            baseSha: options.bundle.baseSha,
            commitSha: options.bundle.commitSha,
            treeSha: options.bundle.treeSha,
            sourceDigest: options.bundle.sourceDigest,
          }),
          resourceBounds: manifest.resourceBounds,
          isolation: manifest.isolation,
        });

        const parseStdoutAssertionFailure = (): VerificationEvidenceManifestEntry[] | null => {
          if (launch.kind !== 'exited') return null;
          let parsed: unknown;
          try {
            parsed = JSON.parse(launch.stdout);
          } catch {
            return null;
          }
          if (!isPlainObject(parsed) || parsed.outcome !== 'assertion_failure') return null;
          return validateEvidenceManifestAgainstProfile(parsed.evidence, manifest.expectedEvidence);
        };

        if (!launch.reaped) {
          envelope = recordAndSign({
            reprobe: reprobeFields,
            outcome: 'unknown',
            reason: 'unknown_outcome',
            evidence: emptyEvidence('executor_unreaped'),
          });
        } else if (launch.kind === 'spawn_error') {
          envelope = recordAndSign({
            reprobe: reprobeFields,
            outcome: 'unknown',
            reason: 'unknown_outcome',
            evidence: emptyEvidence(`spawn_error_${launch.code}`),
          });
        } else if (launch.aborted || options.signal?.aborted) {
          envelope = recordAndSign({
            reprobe: reprobeFields,
            outcome: 'unknown',
            reason: 'unknown_outcome',
            evidence: emptyEvidence('executor_aborted'),
          });
        } else if (launch.timedOut) {
          envelope = recordAndSign({
            reprobe: reprobeFields,
            outcome: 'unknown',
            reason: 'unknown_outcome',
            evidence: emptyEvidence('executor_timed_out'),
          });
        } else if (launch.outputTruncated || launch.signal !== null || launch.exitCode !== 0) {
          const assertionEvidence =
            !launch.outputTruncated && launch.signal === null && launch.exitCode !== 0
              ? parseStdoutAssertionFailure()
              : null;
          if (assertionEvidence) {
            envelope = recordAndSign({
              reprobe: reprobeFields,
              outcome: 'assertion_failure',
              reason: 'assertion_failed',
              evidence: assertionEvidence,
            });
          } else {
            envelope = recordAndSign({
              reprobe: reprobeFields,
              outcome: 'unknown',
              reason: 'unknown_outcome',
              evidence: emptyEvidence(
                `executor_exit_${launch.exitCode ?? launch.signal ?? 'truncated'}`,
              ),
            });
          }
        } else {
          let parsed: unknown;
          try {
            parsed = JSON.parse(launch.stdout);
          } catch {
            parsed = null;
          }
          const evidence = isPlainObject(parsed)
            ? validateEvidenceManifestAgainstProfile(parsed.evidence, manifest.expectedEvidence)
            : null;
          if (!isPlainObject(parsed) || !evidence) {
            envelope = recordAndSign({
              reprobe: reprobeFields,
              outcome: 'unknown',
              reason: 'untrusted_observation',
              evidence: emptyEvidence('invalid_executor_output'),
            });
          } else if (parsed.outcome === 'pass' && parsed.reason === 'verified_pass') {
            envelope = recordAndSign({
              reprobe: reprobeFields,
              outcome: 'pass',
              reason: 'verified_pass',
              evidence,
            });
          } else if (parsed.outcome === 'assertion_failure') {
            envelope = recordAndSign({
              reprobe: reprobeFields,
              outcome: 'assertion_failure',
              reason: 'assertion_failed',
              evidence,
            });
          } else {
            envelope = recordAndSign({
              reprobe: reprobeFields,
              outcome: 'unknown',
              reason: 'contradictory_observation',
              evidence,
            });
          }
        }
      }
    }
  } finally {
    for (const dir of [scratchDir, inputDir]) {
      if (dir !== '') {
        try {
          cleanupDir(dir);
        } catch {
          cleanupFailed = true;
        }
      }
    }
  }

  if (cleanupFailed) {
    const cleanupDiag = emptyEvidence('scratch_cleanup_failed');
    const preservedReprobe: Omit<VerificationReprobeReceipt, 'receiptDigest'> =
      recordedReprobe ??
      (() => {
        const observedAt = probeResult?.probedAt ?? nowFn().toISOString();
        const observedMs = Date.parse(observedAt);
        const fallbackExp = Number.isFinite(observedMs)
          ? new Date(observedMs + ttlMs).toISOString()
          : new Date(nowFn().getTime() + ttlMs).toISOString();
        return {
          probeDigest: computeProbeDigest(observedAt),
          probedAt: observedAt,
          expiresAt: probeResult?.expiresAt ?? fallbackExp,
          profileDigest: probeResult?.profileDigest ?? manifest.profileDigest,
          inputsDigest: probeResult?.inputsDigest ?? manifest.inputsDigest,
          status: 'unknown',
          outcome: 'unknown',
          reason: 'untrusted_observation',
          trusted: false,
        };
      })();
    const preservedEvidence = recordedEvidence ?? cleanupDiag;
    const outcomeOnCleanupFailure: VerificationOutcome =
      recordedOutcome === undefined || recordedOutcome === 'pass' ? 'unknown' : recordedOutcome;
    const reasonOnCleanupFailure: VerificationReason =
      recordedOutcome === undefined
        ? 'untrusted_observation'
        : recordedOutcome === 'pass'
          ? 'mixed_observations'
          : (recordedReason ?? 'unknown_outcome');
    const failedEnvelope = signVerificationEnvelope({
      manifest,
      job: options.job,
      bundleDigest: options.bundle.bundleDigest,
      reprobe: preservedReprobe,
      outcome: outcomeOnCleanupFailure,
      reason: reasonOnCleanupFailure,
      evidence: preservedEvidence,
      signer: options.attestationSigner,
      issuedAt: nowFn().toISOString(),
    });
    return {
      envelope: failedEnvelope,
      cleanedUp: false,
      probeResult,
      diagnosticCode: 'scratch_cleanup_failed',
    };
  }

  return { envelope, cleanedUp: true, probeResult };
}
