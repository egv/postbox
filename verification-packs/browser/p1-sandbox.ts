import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

import {
  MAX_PROBE_CPUS,
  MAX_PROBE_MEMORY_MB,
  MAX_PROBE_OUTPUT_BYTES,
  MAX_PROBE_PIDS_LIMIT,
  MAX_PROBE_TIMEOUT_MS,
  type ApprovedSandboxBoundary,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../src/adapters/verification-profiles';

export interface LinuxBrowserBwrapBoundaryOptions {
  readonly bwrapPath?: string;
  readonly systemdRunPath?: string;
  readonly systemctlPath?: string;
  readonly browserRuntimeDir?: string;
  readonly readOnlyInputDirs?: readonly string[];
  readonly extraReadOnlySystemPaths?: readonly string[];
  readonly maxMemoryMb?: number;
  readonly maxCpus?: number;
  readonly maxPidsLimit?: number;
  readonly maxOutputBytes?: number;
}

const DEFAULT_BWRAP_PATH = '/usr/bin/bwrap';
const DEFAULT_SYSTEMD_RUN_PATH = '/usr/bin/systemd-run';
const DEFAULT_SYSTEMCTL_PATH = '/usr/bin/systemctl';
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const SAFE_TOKEN_MAX_LENGTH = 128;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EMPTY_SCOPE_STATES = new Set(['inactive', 'dead', 'failed']);
const MAX_VETTED_ENTRIES = 2_048;
const MAX_VETTED_DEPTH = 6;
const FORBIDDEN_SANDBOX_FLAGS = new Set([
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-web-security',
]);
const FORBIDDEN_MOUNT_ROOTS = new Set([
  '/',
  '/home',
  '/root',
  '/etc',
  '/var',
  '/proc',
  '/sys',
  '/dev',
  '/tmp',
  '/run',
  '/opt',
  '/mnt',
  '/media',
  '/boot',
  '/srv',
  '/usr',
]);
const FORBIDDEN_METADATA_NAMES = new Set([
  '.git',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.env',
  '.config',
  'credentials',
  'id_rsa',
  'id_ed25519',
]);
const ALLOWED_EXTRA_SYSTEM_PREFIXES = [
  '/etc/fonts',
  '/etc/ssl/certs',
  '/etc/ld.so.cache',
  '/etc/alternatives',
] as const;
const SYSTEMD_MANAGER_ENV_KEYS = [
  'PATH',
  'HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'LANG',
  'LC_ALL',
] as const;

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function isSafeToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= SAFE_TOKEN_MAX_LENGTH &&
    SAFE_TOKEN_PATTERN.test(value)
  );
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== '..';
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

function resolveExecutable(binPath: string): { path: string } | { code: 'ENOENT' | 'EACCES' } {
  try {
    const resolved = realpathSync(binPath);
    const st = statSync(resolved);
    if (!st.isFile()) return { code: 'ENOENT' };
    if ((st.mode & 0o111) === 0) return { code: 'EACCES' };
    return { path: resolved };
  } catch (err) {
    if (isErrno(err) && (err.code === 'EACCES' || err.code === 'EPERM')) {
      return { code: 'EACCES' };
    }
    return { code: 'ENOENT' };
  }
}

function isForbiddenMetadataName(name: string): boolean {
  const lower = name.toLowerCase();
  return FORBIDDEN_METADATA_NAMES.has(lower) || lower.startsWith('.env.');
}

function isForbiddenSystemMount(candidate: string): boolean {
  if (FORBIDDEN_MOUNT_ROOTS.has(candidate)) return true;
  if (candidate.startsWith('/home/') || candidate.startsWith('/root/')) return true;
  return candidate
    .split(sep)
    .some((segment) => segment.length > 0 && isForbiddenMetadataName(segment));
}

function isAllowedExtraSystemPath(candidate: string): boolean {
  return ALLOWED_EXTRA_SYSTEM_PREFIXES.some(
    (prefix) => candidate === prefix || candidate.startsWith(`${prefix}/`),
  );
}

function hasCleanDirectoryTree(
  rootDir: string,
  options: { readonly allowContainedSymlinks: boolean },
): boolean {
  const state = { entries: 0 };

  const visit = (dir: string, depth: number): boolean => {
    if (depth > MAX_VETTED_DEPTH) return false;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const item of items) {
      state.entries += 1;
      if (state.entries > MAX_VETTED_ENTRIES) return false;
      if (isForbiddenMetadataName(item.name)) return false;
      const fullPath = join(dir, item.name);
      if (item.isSymbolicLink()) {
        if (!options.allowContainedSymlinks) return false;
        try {
          const target = realpathSync(fullPath);
          if (!isPathInside(rootDir, target) || isForbiddenSystemMount(target)) return false;
        } catch {
          return false;
        }
      } else if (item.isDirectory()) {
        if (!visit(fullPath, depth + 1)) return false;
      } else if (!item.isFile()) {
        return false;
      }
    }
    return true;
  };

  return visit(rootDir, 0);
}

function hasForbiddenFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    const flagName = arg.split('=')[0] ?? arg;
    if (FORBIDDEN_SANDBOX_FLAGS.has(flagName)) {
      return true;
    }
  }
  return false;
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

function validateVettedDirectory(
  dirPath: string,
  options: { readonly allowContainedSymlinks: boolean; readonly allowSystemRoot?: boolean },
): string | null {
  if (!isAbsolute(dirPath) || CONTROL_CHARS.test(dirPath)) return null;
  try {
    const entry = lstatSync(dirPath);
    if (entry.isSymbolicLink() || !entry.isDirectory()) return null;
    const resolved = realpathSync(dirPath);
    if (!options.allowSystemRoot && isForbiddenSystemMount(resolved)) return null;
    if (
      !hasCleanDirectoryTree(resolved, { allowContainedSymlinks: options.allowContainedSymlinks })
    ) {
      return null;
    }
    return resolved;
  } catch {
    return null;
  }
}

export function computeBrowserRuntimeDigest(executablePath: string): string {
  if (
    typeof executablePath !== 'string' ||
    !isAbsolute(executablePath) ||
    CONTROL_CHARS.test(executablePath)
  ) {
    throw new Error('Browser executable path must be a valid absolute path');
  }
  const entry = lstatSync(executablePath);
  if (entry.isSymbolicLink() || !entry.isFile()) {
    throw new Error('Browser executable must be a regular non-symlink file');
  }
  if ((entry.mode & 0o111) === 0) {
    throw new Error('Browser executable must have execute permission');
  }
  const fd = openSync(executablePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      throw new Error('Browser executable changed during digest calculation');
    }
    const content = readFileSync(fd);
    return createHash('sha256').update(content).digest('hex');
  } finally {
    closeSync(fd);
  }
}

export function createLinuxBrowserBwrapBoundary(
  id: string,
  options: LinuxBrowserBwrapBoundaryOptions = {},
): ApprovedSandboxBoundary {
  if (!isSafeToken(id)) {
    throw new Error('sandbox boundary id must be a valid token');
  }

  const bwrapPath = options.bwrapPath ?? DEFAULT_BWRAP_PATH;
  const systemdRunPath = options.systemdRunPath ?? DEFAULT_SYSTEMD_RUN_PATH;
  const systemctlPath = options.systemctlPath ?? DEFAULT_SYSTEMCTL_PATH;
  const maxMemoryMb = options.maxMemoryMb ?? MAX_PROBE_MEMORY_MB;
  const maxCpus = options.maxCpus ?? MAX_PROBE_CPUS;
  const maxPidsLimit = options.maxPidsLimit ?? MAX_PROBE_PIDS_LIMIT;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_PROBE_OUTPUT_BYTES;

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
      if (spec.isolation.network !== 'none' || hasForbiddenFlag(spec.args)) {
        return { kind: 'spawn_error', code: 'EACCES', reaped: true };
      }

      const cpuQuotaPct = parseNonWideningCpuQuotaPct(spec.resourceBounds.cpus);
      if (cpuQuotaPct === null) {
        return { kind: 'spawn_error', code: 'EINVAL', reaped: true };
      }

      const resolvedBwrap = resolveExecutable(bwrapPath);
      if ('code' in resolvedBwrap) {
        return { kind: 'spawn_error', code: resolvedBwrap.code, reaped: true };
      }
      const resolvedSystemdRun = resolveExecutable(systemdRunPath);
      if ('code' in resolvedSystemdRun) {
        return { kind: 'spawn_error', code: resolvedSystemdRun.code, reaped: true };
      }
      const resolvedSystemctl = resolveExecutable(systemctlPath);
      if ('code' in resolvedSystemctl) {
        return { kind: 'spawn_error', code: resolvedSystemctl.code, reaped: true };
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

      const fontsDir = validateVettedDirectory('/etc/fonts', {
        allowContainedSymlinks: true,
        allowSystemRoot: true,
      });
      if (fontsDir) {
        mountArgs.push('--ro-bind', fontsDir, '/etc/fonts');
      }

      if (options.browserRuntimeDir !== undefined) {
        const runtimeDir = validateVettedDirectory(options.browserRuntimeDir, {
          allowContainedSymlinks: true,
        });
        if (!runtimeDir) {
          return { kind: 'spawn_error', code: 'EACCES', reaped: true };
        }
        mountArgs.push('--ro-bind', runtimeDir, '/browser-runtime');
      }

      const inputDirs = options.readOnlyInputDirs ?? [];
      for (const [index, inputDir] of inputDirs.entries()) {
        const validated = validateVettedDirectory(inputDir, {
          allowContainedSymlinks: false,
        });
        if (!validated) {
          return { kind: 'spawn_error', code: 'EACCES', reaped: true };
        }
        mountArgs.push('--ro-bind', validated, `/input/dir-${index}`);
      }

      const extraPaths = options.extraReadOnlySystemPaths ?? [];
      for (const extraPath of extraPaths) {
        if (!isAbsolute(extraPath) || CONTROL_CHARS.test(extraPath)) {
          return { kind: 'spawn_error', code: 'EACCES', reaped: true };
        }
        if (!isAllowedExtraSystemPath(extraPath)) {
          return { kind: 'spawn_error', code: 'EACCES', reaped: true };
        }
        try {
          const st = lstatSync(extraPath);
          if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
            return { kind: 'spawn_error', code: 'EACCES', reaped: true };
          }
          const resolvedExtra = realpathSync(extraPath);
          if (!isAllowedExtraSystemPath(resolvedExtra)) {
            return { kind: 'spawn_error', code: 'EACCES', reaped: true };
          }
          if (
            st.isDirectory() &&
            !hasCleanDirectoryTree(resolvedExtra, { allowContainedSymlinks: true })
          ) {
            return { kind: 'spawn_error', code: 'EACCES', reaped: true };
          }
          mountArgs.push('--ro-bind', resolvedExtra, resolvedExtra);
        } catch {
          return { kind: 'spawn_error', code: 'ENOENT', reaped: true };
        }
      }

      const roFiles = spec.readOnlyFiles ?? [];
      for (const [index, roFile] of roFiles.entries()) {
        try {
          const entry = lstatSync(roFile);
          if (entry.isSymbolicLink() || !entry.isFile()) {
            return { kind: 'spawn_error', code: 'EACCES', reaped: true };
          }
          const resolvedFile = realpathSync(roFile);
          if (
            resolvedFile
              .split(sep)
              .some((segment) => segment.length > 0 && isForbiddenMetadataName(segment))
          ) {
            return { kind: 'spawn_error', code: 'EACCES', reaped: true };
          }
          const guestPath = `/probe/file-${index}`;
          mountArgs.push('--ro-bind', resolvedFile, guestPath);
          argMap.set(roFile, guestPath);
        } catch (err) {
          const code = isErrno(err) && typeof err.code === 'string' ? err.code : 'ENOENT';
          return { kind: 'spawn_error', code, reaped: true };
        }
      }

      const rewrittenArgs = spec.args.map((arg) => argMap.get(arg) ?? arg);
      const unitName = `postbox-browser-${randomUUID()}`;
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
        resolvedBwrap.path,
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
        ...mountArgs,
        '--bind',
        spec.cwd,
        '/work',
        '--chdir',
        '/work',
        '--ro-bind',
        resolvedExec,
        '/probe/exec',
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
        let outputTruncated = false;
        let permissionDenied = false;
        let spawnErrorCode: string | undefined;
        let terminated = false;
        let totalOutputBytes = 0;
        const stdoutChunks: Buffer[] = [];

        const child = spawn(resolvedSystemdRun.path, fullArgs, {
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
            resolvedSystemctl.path,
            ['kill', '-s', 'KILL', `${unitName}.scope`],
            managerEnv,
          );
        };

        const timer = setTimeout(() => {
          timedOut = true;
          terminate();
        }, timeoutMs);

        const finish = (outcome: SandboxLaunchOutcome): void => {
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
          if (
            !permissionDenied &&
            /Permission denied|EACCES|Failed to connect to bus|setting up uid map|user namespace/i.test(
              chunk.toString('utf8'),
            )
          ) {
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
          void confirmBoundaryEmpty(child.pid, unitName, resolvedSystemctl.path, managerEnv, () =>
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
              reaped,
            });
          });
        });
      });
    },
  };
}
