import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  computeInputsDigest,
  computeProfileDigest,
  probeVerificationProfile,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../../src/adapters/verification-profiles';
import { classifyVerificationObservation } from '../../../src/domain/verification';
import {
  GO_PROBE_OFFLINE_ENV,
  GO_PROBE_PARALLELISM,
  createGoPackSandboxBoundary,
  createGoProcessRunner,
  defaultGoProbeFs,
  formatSanitizedGoProbeOutput,
  runGoReadinessProbe,
  type GoProbeCommandOutcome,
  type GoProbeCommandRunner,
  type GoProbeCommandSpec,
  type GoProbeFs,
  type GoReadinessProbeConfig,
} from '../../../verification-packs/go/probe-runner';

const SHA256_HEX = /^[0-9a-f]{64}$/;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `postbox-go-g1-${prefix}-`)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

interface FakeFsState {
  dirs: Set<string>;
  files: Map<string, string>;
  executables: Set<string>;
  writableDirs: Set<string>;
  unreadableFiles: Set<string>;
  createdScratchDirs: string[];
  removedDirs: string[];
  removeThrows?: boolean;
}

function createFakeFs(overrides: Partial<FakeFsState> = {}): { fs: GoProbeFs; state: FakeFsState } {
  const state: FakeFsState = {
    dirs: new Set(
      overrides.dirs ?? [
        '/opt/go/bin',
        '/opt/cc/bin',
        '/srv/checkout',
        '/srv/checkout/module',
        '/var/cache/go-mod',
        '/var/cache/go-build',
        '/var/cache/verifier-go-build',
        '/var/scratch',
      ],
    ),
    files: new Map(
      overrides.files ?? [
        ['/srv/checkout/module/go.mod', 'module example.invalid/synth\n\ngo 1.26\n'],
        ['/srv/checkout/module/go.sum', 'example.invalid/dep v1.0.0 h1:abc=\n'],
      ],
    ),
    executables: new Set(overrides.executables ?? ['/opt/go/bin/go', '/opt/cc/bin/cc']),
    writableDirs: new Set(
      overrides.writableDirs ?? [
        '/var/scratch',
        '/var/cache/go-build',
        '/var/cache/verifier-go-build',
      ],
    ),
    unreadableFiles: new Set(overrides.unreadableFiles ?? []),
    createdScratchDirs: [],
    removedDirs: [],
    removeThrows: overrides.removeThrows,
  };

  let scratchCounter = 0;

  const fs: GoProbeFs = {
    realpath(targetPath: string): string {
      if (
        state.dirs.has(targetPath) ||
        state.files.has(targetPath) ||
        state.executables.has(targetPath)
      ) {
        return targetPath;
      }
      if (
        state.createdScratchDirs.some(
          (dir) => targetPath === dir || targetPath.startsWith(`${dir}/`),
        )
      ) {
        return targetPath;
      }
      const err = new Error(`ENOENT: ${targetPath}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    },
    isDirectory(targetPath: string): boolean {
      return state.dirs.has(targetPath);
    },
    isExecutable(targetPath: string): boolean {
      return state.executables.has(targetPath);
    },
    isFile(targetPath: string): boolean {
      return state.files.has(targetPath);
    },
    isWritableDir(dirPath: string): boolean {
      return state.writableDirs.has(dirPath);
    },
    exists(targetPath: string): boolean {
      return (
        state.dirs.has(targetPath) ||
        state.files.has(targetPath) ||
        state.executables.has(targetPath)
      );
    },
    readFileBytes(targetPath: string): Buffer {
      if (state.unreadableFiles.has(targetPath)) {
        const err = new Error(`EACCES: ${targetPath}`) as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      const content = state.files.get(targetPath);
      if (content === undefined) {
        const err = new Error(`ENOENT: ${targetPath}`) as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return Buffer.from(content, 'utf8');
    },
    mkdtemp(prefix: string): string {
      scratchCounter += 1;
      const created = `${prefix}${scratchCounter}`;
      state.dirs.add(created);
      state.writableDirs.add(created);
      state.createdScratchDirs.push(created);
      return created;
    },
    mkdir(dirPath: string): void {
      state.dirs.add(dirPath);
      state.writableDirs.add(dirPath);
    },
    chmod(): void {
      // no-op in fake fs
    },
    writeFile(targetPath: string, content: string): void {
      state.files.set(targetPath, content);
      state.dirs.add(dirname(targetPath));
    },
    removeDir(dirPath: string): void {
      state.removedDirs.push(dirPath);
      if (state.removeThrows) {
        throw new Error('EACCES: cannot remove /secret/host/scratch/path');
      }
      state.dirs.delete(dirPath);
      state.writableDirs.delete(dirPath);
      for (const filePath of [...state.files.keys()]) {
        if (filePath.startsWith(`${dirPath}/`)) state.files.delete(filePath);
      }
    },
  };

  return { fs, state };
}

interface FakeRunnerOptions {
  goVersionStdout?: string;
  goEnvStdout?: string | ((spec: GoProbeCommandSpec) => string);
  listOutcome?: GoProbeCommandOutcome;
  buildOutcome?: GoProbeCommandOutcome;
  onList?: (spec: GoProbeCommandSpec) => void;
  onBuild?: (spec: GoProbeCommandSpec) => void;
}

function createFakeRunner(
  fsState: FakeFsState,
  options: FakeRunnerOptions = {},
): { runner: GoProbeCommandRunner; calls: GoProbeCommandSpec[] } {
  const calls: GoProbeCommandSpec[] = [];
  const ok = (stdout: string): GoProbeCommandOutcome => ({
    kind: 'exited',
    exitCode: 0,
    signal: null,
    stdout,
    outputTruncated: false,
    timedOut: false,
    reaped: true,
  });

  const runner: GoProbeCommandRunner = {
    async run(spec: GoProbeCommandSpec): Promise<GoProbeCommandOutcome> {
      calls.push(spec);
      const subcommand = spec.args[0];
      if (subcommand === 'version') {
        return ok(options.goVersionStdout ?? 'go version go1.26.6 linux/amd64\n');
      }
      if (subcommand === 'env') {
        if (typeof options.goEnvStdout === 'function') {
          return ok(options.goEnvStdout(spec));
        }
        if (options.goEnvStdout !== undefined) {
          return ok(options.goEnvStdout);
        }
        const goos = spec.env.GOOS ?? 'linux';
        const goarch = spec.env.GOARCH ?? 'amd64';
        const cgo = spec.env.CGO_ENABLED ?? '0';
        const modCache = spec.env.GOMODCACHE ?? '/var/cache/go-mod';
        const goCache = spec.env.GOCACHE ?? '/var/cache/go-build';
        const goWork = spec.env.GOWORK ?? 'off';
        return ok(`${goos}\n${goarch}\n${cgo}\n${modCache}\n${goCache}\n${goWork}\n`);
      }
      if (subcommand === 'list') {
        options.onList?.(spec);
        return options.listOutcome ?? ok('example.invalid/synth\n');
      }
      if (subcommand === 'build') {
        options.onBuild?.(spec);
        const outcome = options.buildOutcome ?? ok('');
        if (outcome.kind === 'exited' && outcome.exitCode === 0) {
          const outIdx = spec.args.indexOf('-o');
          if (outIdx !== -1 && spec.args[outIdx + 1]) {
            fsState.files.set(spec.args[outIdx + 1]!, 'SYNTHETIC_BIN');
          }
        }
        return outcome;
      }
      return ok('');
    },
  };

  return { runner, calls };
}

function baseConfig(overrides: Partial<GoReadinessProbeConfig> = {}): GoReadinessProbeConfig {
  return {
    goPath: '/opt/go/bin/go',
    expectedGoVersion: 'go1.26.6',
    expectedGoos: 'linux',
    expectedGoarch: 'amd64',
    cgoRequired: false,
    network: 'none',
    cacheMode: 'trusted_shared_unset',
    scratchBaseDir: '/var/scratch',
    checkoutRoots: ['/srv/checkout'],
    dependencyMode: 'readonly_cache',
    moduleRoot: '/srv/checkout/module',
    preparedModuleCachePath: '/var/cache/go-mod',
    timeoutMs: 5_000,
    maxOutputBytes: 16 * 1024,
    ...overrides,
  };
}

function buildManifestForGoProbe(
  overrides: Partial<Omit<ApprovedProfileManifest, 'profileDigest' | 'inputsDigest'>> = {},
): ApprovedProfileManifest {
  const inputs = { pack: 'go', gate: 'g1' };
  const inputsDigest = computeInputsDigest(inputs);
  const body = {
    checkId: overrides.checkId ?? 'go.g1-readiness',
    profileVersion: overrides.profileVersion ?? '1.0.0',
    inputs,
    inputsDigest,
    requiredCapabilities: overrides.requiredCapabilities ?? ['lang:go'],
    resourceBounds: overrides.resourceBounds ?? {
      timeoutMs: 5_000,
      memoryMb: 512,
      cpus: 2,
      pidsLimit: 64,
      maxOutputBytes: 16 * 1024,
    },
    isolation: overrides.isolation ?? {
      network: 'none',
      readOnlyInput: true,
      scratchMode: 'disposable_outside_checkout',
      noGitMetadata: true,
      noHostCredentials: true,
      sandboxBoundary: 'go-pack-sandbox',
    },
    expectedEvidence: overrides.expectedEvidence ?? [
      { kind: 'probe', requiredDigests: ['evidenceDigest'] },
    ],
    probeRef: overrides.probeRef ?? 'go-g1-probe',
    executorRef: overrides.executorRef ?? 'go-g1-exec',
  };
  return {
    ...body,
    profileDigest: computeProfileDigest(body),
  };
}

function buildScrubbedDiscoveryEnv(): Record<string, string> {
  const env: Record<string, string> = {
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    GOTOOLCHAIN: GO_PROBE_OFFLINE_ENV.GOTOOLCHAIN,
    GOPROXY: GO_PROBE_OFFLINE_ENV.GOPROXY,
    GOSUMDB: GO_PROBE_OFFLINE_ENV.GOSUMDB,
    GOMAXPROCS: GO_PROBE_OFFLINE_ENV.GOMAXPROCS,
  };
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.HOME) env.HOME = process.env.HOME;
  if (process.env.XDG_CACHE_HOME) env.XDG_CACHE_HOME = process.env.XDG_CACHE_HOME;
  // GOCACHE must remain strictly unset for trusted local synthetic Go checks.
  return env;
}

function detectRealGoFromPath(pathEnv: string | undefined): string | null {
  if (!pathEnv) return null;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'go');
    try {
      const resolved = realpathSync(candidate);
      const st = statSync(resolved);
      if (st.isFile() && (st.mode & 0o111) !== 0) {
        return resolved;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function runBoundedReadOnly(
  executablePath: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): string {
  return execFileSync(executablePath, [...args], {
    encoding: 'utf8',
    env: { ...env },
    timeout: 5_000,
    maxBuffer: 16 * 1024,
  }).trim();
}

describe('G1 Go readiness probe runner', () => {
  it('fails closed on wrong toolchain version', async () => {
    const { fs, state } = createFakeFs();
    const { runner } = createFakeRunner(state, {
      goVersionStdout: 'go version go1.25.0 linux/amd64\n',
    });

    const result = await runGoReadinessProbe(baseConfig(), { fs, runner });

    expect(result.ready).toBe(false);
    expect(result.outcome).toBe('unavailable');
    expect(result.reason).toBe('runtime_unavailable');
    expect(result.diagnosticCode).toBe('toolchain_version_mismatch');
    expect(result.evidenceDigest).toMatch(SHA256_HEX);
    expect(state.removedDirs).toHaveLength(1);
  });

  it('fails closed when native go version target differs from expected GOOS/GOARCH even if go env echoes pins', async () => {
    const { fs, state } = createFakeFs();
    const { runner } = createFakeRunner(state, {
      goVersionStdout: 'go version go1.26.6 darwin/arm64\n',
      goEnvStdout: 'linux\namd64\n0\n/var/cache/go-mod\n/var/cache/go-build\noff\n',
    });

    const result = await runGoReadinessProbe(baseConfig(), { fs, runner });

    expect(result.ready).toBe(false);
    expect(result.outcome).toBe('unavailable');
    expect(result.reason).toBe('profile_unavailable');
    expect(result.diagnosticCode).toBe('target_mismatch');
    expect(result.evidenceDigest).toMatch(SHA256_HEX);
  });

  it('fails closed on wrong GOOS/GOARCH target from go env', async () => {
    const { fs, state } = createFakeFs();
    const { runner } = createFakeRunner(state, {
      goEnvStdout: 'darwin\narm64\n0\n/var/cache/go-mod\n/var/cache/go-build\noff\n',
    });

    const result = await runGoReadinessProbe(baseConfig(), { fs, runner });

    expect(result.ready).toBe(false);
    expect(result.outcome).toBe('unavailable');
    expect(result.reason).toBe('profile_unavailable');
    expect(result.diagnosticCode).toBe('target_mismatch');
    expect(result.evidenceDigest).toMatch(SHA256_HEX);
  });

  it('fails closed when observed CGO_ENABLED contradicts cgoRequired=false', async () => {
    const { fs, state } = createFakeFs();
    const { runner } = createFakeRunner(state, {
      goEnvStdout: 'linux\namd64\n1\n/var/cache/go-mod\n/var/cache/go-build\noff\n',
    });

    const result = await runGoReadinessProbe(baseConfig({ cgoRequired: false }), { fs, runner });

    expect(result.ready).toBe(false);
    expect(result.outcome).toBe('unavailable');
    expect(result.reason).toBe('runtime_unavailable');
    expect(result.diagnosticCode).toBe('cgo_mismatch');
    expect(result.evidenceDigest).toMatch(SHA256_HEX);
  });

  it('fails closed when observed GOMODCACHE or isolated GOCACHE differs from pinned canonical paths', async () => {
    const { fs, state } = createFakeFs();
    const { runner: modRunner } = createFakeRunner(state, {
      goEnvStdout: 'linux\namd64\n0\n/var/cache/other-mod\n/var/cache/go-build\noff\n',
    });

    const modMismatch = await runGoReadinessProbe(baseConfig(), { fs, runner: modRunner });
    expect(modMismatch.ready).toBe(false);
    expect(modMismatch.outcome).toBe('unavailable');
    expect(modMismatch.reason).toBe('dependency_unavailable');
    expect(modMismatch.diagnosticCode).toBe('dependency_unavailable');

    const { runner: cacheRunner } = createFakeRunner(state, {
      goEnvStdout: 'linux\namd64\n0\n/var/cache/go-mod\n/var/cache/go-build\noff\n',
    });
    const cacheMismatch = await runGoReadinessProbe(
      baseConfig({
        cacheMode: 'isolated_verifier_persistent',
        persistentCacheDir: '/var/cache/verifier-go-build',
      }),
      { fs, runner: cacheRunner },
    );
    expect(cacheMismatch.ready).toBe(false);
    expect(cacheMismatch.outcome).toBe('unavailable');
    expect(cacheMismatch.reason).toBe('sandbox_denied');
    expect(cacheMismatch.diagnosticCode).toBe('cache_misconfigured');
  });

  it('fails closed on missing CGO compiler when cgoRequired is true', async () => {
    const { fs, state } = createFakeFs({
      executables: new Set(['/opt/go/bin/go']),
    });
    const { runner } = createFakeRunner(state);

    const result = await runGoReadinessProbe(
      baseConfig({ cgoRequired: true, cCompilerPath: '/opt/cc/bin/cc' }),
      { fs, runner },
    );

    expect(result.ready).toBe(false);
    expect(result.outcome).toBe('unavailable');
    expect(result.reason).toBe('runtime_unavailable');
    expect(result.diagnosticCode).toBe('cgo_compiler_unavailable');
    expect(result.evidenceDigest).toMatch(SHA256_HEX);
  });

  it('probes package/test dependencies with -deps and explicit GOWORK=off and distinguishes confirmed absence from invalid metadata', async () => {
    const { fs, state } = createFakeFs();
    const { runner, calls } = createFakeRunner(state, {
      listOutcome: {
        kind: 'exited',
        exitCode: 1,
        signal: null,
        stdout: 'go: example.invalid/missing@v1.0.0: module lookup disabled by GOPROXY=off\n',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
        dependencyFailureKind: 'missing_dependency',
      },
    });

    const result = await runGoReadinessProbe(
      baseConfig({ selectedPackages: ['./internal/pkga'] }),
      { fs, runner },
    );

    expect(result.ready).toBe(false);
    expect(result.outcome).toBe('unavailable');
    expect(result.reason).toBe('dependency_unavailable');
    expect(result.diagnosticCode).toBe('dependency_unavailable');
    const listCall = calls.find((c) => c.args[0] === 'list');
    expect(listCall?.args).toContain('-mod=readonly');
    expect(listCall?.args).toContain('-deps');
    expect(listCall?.args).toContain('-test');
    expect(listCall?.args).toContain('-buildvcs=false');
    expect(listCall?.args).not.toContain('-m');
    expect(listCall?.args).toContain('./internal/pkga');
    expect(listCall?.env.GOWORK).toBe('off');
    expect(listCall?.env.GOPROXY).toBe('off');
    expect(listCall?.env.GOSUMDB).toBe('off');
    expect(listCall?.env.GOTOOLCHAIN).toBe('local');
    expect(JSON.stringify(result)).not.toContain('/srv/checkout/module');
    expect(JSON.stringify(result)).not.toContain('missing@v1.0.0');

    const { runner: badMetaRunner } = createFakeRunner(state, {
      listOutcome: {
        kind: 'exited',
        exitCode: 1,
        signal: null,
        stdout: '',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
        dependencyFailureKind: 'invalid_metadata',
      },
    });
    const badMeta = await runGoReadinessProbe(baseConfig(), { fs, runner: badMetaRunner });
    expect(badMeta.ready).toBe(false);
    expect(badMeta.outcome).toBe('unknown');
    expect(badMeta.reason).toBe('unknown_outcome');
    expect(badMeta.diagnosticCode).toBe('invalid_module_metadata');

    const { runner: ambiguousRunner } = createFakeRunner(state, {
      listOutcome: {
        kind: 'exited',
        exitCode: 1,
        signal: null,
        stdout: '',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      },
    });
    const ambiguous = await runGoReadinessProbe(baseConfig(), { fs, runner: ambiguousRunner });
    expect(ambiguous.ready).toBe(false);
    expect(ambiguous.outcome).toBe('unknown');
    expect(ambiguous.reason).toBe('unknown_outcome');
    expect(ambiguous.diagnosticCode).toBe('dependency_probe_ambiguous');
  });

  it('supports healthy vendor dependency probe with -mod=vendor -test -deps and detects incomplete package sources', async () => {
    const { fs, state } = createFakeFs({
      dirs: new Set([
        '/opt/go/bin',
        '/srv/checkout',
        '/srv/checkout/module',
        '/srv/checkout/module/vendor',
        '/var/cache/go-build',
        '/var/scratch',
      ]),
    });
    const { runner, calls } = createFakeRunner(state);

    const healthy = await runGoReadinessProbe(
      baseConfig({
        dependencyMode: 'vendor',
        preparedModuleCachePath: undefined,
      }),
      { fs, runner },
    );
    expect(healthy.ready).toBe(true);
    expect(healthy.outcome).toBe('pass');
    const listCall = calls.find((c) => c.args[0] === 'list');
    expect(listCall?.args).toContain('-mod=vendor');
    expect(listCall?.args).toContain('-deps');
    expect(listCall?.args).toContain('-test');

    const { runner: incompleteRunner } = createFakeRunner(state, {
      listOutcome: {
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: 'example.invalid/synth INCOMPLETE\n',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      },
    });
    const incomplete = await runGoReadinessProbe(
      baseConfig({
        dependencyMode: 'vendor',
        preparedModuleCachePath: undefined,
      }),
      { fs, runner: incompleteRunner },
    );
    expect(incomplete.ready).toBe(false);
    expect(incomplete.outcome).toBe('unavailable');
    expect(incomplete.reason).toBe('dependency_unavailable');
  });

  it('fails closed on moduleRoot outside checkout, unreadable go.sum, or go.work mutation', async () => {
    const { fs, state } = createFakeFs({
      dirs: new Set([
        '/opt/go/bin',
        '/srv/checkout',
        '/srv/outside/module',
        '/var/cache/go-mod',
        '/var/cache/go-build',
        '/var/scratch',
      ]),
      files: new Map([['/srv/outside/module/go.mod', 'module example.invalid/out\n\ngo 1.26\n']]),
    });
    const { runner } = createFakeRunner(state);
    const escaped = await runGoReadinessProbe(baseConfig({ moduleRoot: '/srv/outside/module' }), {
      fs,
      runner,
    });
    expect(escaped.ready).toBe(false);
    expect(escaped.reason).toBe('sandbox_denied');

    const { fs: sumFs, state: sumState } = createFakeFs({
      unreadableFiles: new Set(['/srv/checkout/module/go.sum']),
    });
    const { runner: sumRunner } = createFakeRunner(sumState);
    const unreadable = await runGoReadinessProbe(baseConfig(), { fs: sumFs, runner: sumRunner });
    expect(unreadable.ready).toBe(false);
    expect(unreadable.reason).toBe('input_unavailable');

    const { fs: workFs, state: workState } = createFakeFs({
      files: new Map([
        ['/srv/checkout/module/go.mod', 'module example.invalid/synth\n\ngo 1.26\n'],
        ['/srv/checkout/module/go.sum', 'example.invalid/dep v1.0.0 h1:abc=\n'],
        ['/srv/checkout/go.work', 'go 1.26\n\nuse ./module\n'],
        ['/srv/checkout/go.work.sum', 'example.invalid/w v1.0.0 h1:def=\n'],
      ]),
    });
    const { runner: workRunner, calls: workCalls } = createFakeRunner(workState, {
      onList: () => {
        workState.files.set('/srv/checkout/go.work.sum', 'example.invalid/w v1.0.0 h1:TAMPER=\n');
      },
    });
    const mutatedWork = await runGoReadinessProbe(
      baseConfig({
        workspaceMode: 'approved_file',
        workspaceFile: '/srv/checkout/go.work',
        approvedWorkspaceFiles: ['/srv/checkout/go.work'],
      }),
      { fs: workFs, runner: workRunner },
    );
    expect(mutatedWork.ready).toBe(false);
    expect(mutatedWork.diagnosticCode).toBe('source_mutated');
    expect(workCalls.find((c) => c.args[0] === 'list')?.env.GOWORK).toBe('/srv/checkout/go.work');
  });

  it('rejects symlinked go.mod via defaultGoProbeFs O_NOFOLLOW safety', () => {
    const dir = makeTempDir('symlink-read');
    const target = join(dir, 'real.mod');
    const link = join(dir, 'go.mod');
    writeFileSync(target, 'module example.invalid/real\n', 'utf8');
    symlinkSync(target, link);

    expect(defaultGoProbeFs.isFile(link)).toBe(false);
    expect(() => defaultGoProbeFs.readFileBytes(link)).toThrow();
  });

  it('fails closed when go.mod is mutated during prepared dependency probe', async () => {
    const { fs, state } = createFakeFs();
    const { runner } = createFakeRunner(state, {
      onList: () => {
        state.files.set(
          '/srv/checkout/module/go.mod',
          'module example.invalid/synth\n\ngo 1.26\nrequire foo v1.0.0\n',
        );
      },
    });

    const result = await runGoReadinessProbe(baseConfig(), { fs, runner });

    expect(result.ready).toBe(false);
    expect(result.outcome).toBe('unavailable');
    expect(result.reason).toBe('dependency_unavailable');
    expect(result.diagnosticCode).toBe('source_mutated');
  });

  it('fails closed on denied persistent cache without fallback', async () => {
    const { fs, state } = createFakeFs({
      writableDirs: new Set(['/var/scratch', '/var/cache/go-build']),
    });
    const { runner, calls } = createFakeRunner(state);

    const result = await runGoReadinessProbe(
      baseConfig({
        cacheMode: 'isolated_verifier_persistent',
        persistentCacheDir: '/var/cache/verifier-go-build',
      }),
      { fs, runner },
    );

    expect(result.ready).toBe(false);
    expect(result.outcome).toBe('unavailable');
    expect(result.reason).toBe('sandbox_denied');
    expect(result.diagnosticCode).toBe('cache_denied');
    expect(calls.some((c) => c.args[0] === 'build')).toBe(false);
    expect(state.createdScratchDirs).toHaveLength(1);
    expect(state.removedDirs).toEqual(state.createdScratchDirs);
  });

  it('rejects persistent cache inside scratch or checkout without creating throwaway cache', async () => {
    const { fs, state } = createFakeFs({
      dirs: new Set([
        '/opt/go/bin',
        '/srv/checkout',
        '/srv/checkout/cache',
        '/srv/checkout/module',
        '/var/cache/go-mod',
        '/var/scratch',
        '/var/scratch/cache',
      ]),
      writableDirs: new Set(['/var/scratch', '/var/scratch/cache', '/srv/checkout/cache']),
    });
    const { runner } = createFakeRunner(state);

    const insideCheckout = await runGoReadinessProbe(
      baseConfig({
        cacheMode: 'isolated_verifier_persistent',
        persistentCacheDir: '/srv/checkout/cache',
      }),
      { fs, runner },
    );
    expect(insideCheckout.ready).toBe(false);
    expect(insideCheckout.reason).toBe('sandbox_denied');
    expect(insideCheckout.diagnosticCode).toBe('cache_misconfigured');

    const insideScratch = await runGoReadinessProbe(
      baseConfig({
        cacheMode: 'isolated_verifier_persistent',
        persistentCacheDir: '/var/scratch/cache',
      }),
      { fs, runner },
    );
    expect(insideScratch.ready).toBe(false);
    expect(insideScratch.reason).toBe('sandbox_denied');
    expect(insideScratch.diagnosticCode).toBe('cache_misconfigured');
  });

  it('fails closed when scratch directory is inside a checkout root', async () => {
    const { fs, state } = createFakeFs({
      dirs: new Set(['/opt/go/bin', '/srv/checkout', '/srv/checkout/tmp', '/srv/checkout/module']),
    });
    const { runner, calls } = createFakeRunner(state);

    const result = await runGoReadinessProbe(baseConfig({ scratchBaseDir: '/srv/checkout/tmp' }), {
      fs,
      runner,
    });

    expect(result.ready).toBe(false);
    expect(result.outcome).toBe('unavailable');
    expect(result.reason).toBe('sandbox_denied');
    expect(result.diagnosticCode).toBe('scratch_inside_checkout');
    expect(calls).toHaveLength(0);
    expect(state.createdScratchDirs).toHaveLength(0);
  });

  it('fails closed when scratch cleanup fails', async () => {
    const { fs, state } = createFakeFs({ removeThrows: true });
    const { runner } = createFakeRunner(state);

    const result = await runGoReadinessProbe(baseConfig(), { fs, runner });

    expect(result.ready).toBe(false);
    expect(result.outcome).toBe('unavailable');
    expect(result.reason).toBe('runtime_unavailable');
    expect(result.diagnosticCode).toBe('scratch_cleanup_failed');
    expect(result.evidenceDigest).toMatch(SHA256_HEX);
    const wire = JSON.parse(formatSanitizedGoProbeOutput(result)) as Record<string, unknown>;
    expect(Object.keys(wire).sort()).toEqual(['evidenceDigest', 'outcome', 'ready', 'reason']);
    expect(JSON.stringify(result)).not.toContain('/secret/host/scratch/path');
  });

  it('fails closed when network mode is not none', async () => {
    const { fs, state } = createFakeFs();
    const { runner, calls } = createFakeRunner(state);

    const result = await runGoReadinessProbe(baseConfig({ network: 'loopback_isolated' }), {
      fs,
      runner,
    });

    expect(result.ready).toBe(false);
    expect(result.outcome).toBe('unavailable');
    expect(result.reason).toBe('sandbox_denied');
    expect(result.diagnosticCode).toBe('network_not_none');
    expect(calls).toHaveLength(0);
  });

  it('approved synthetic offline compile succeeds with clean sanitized evidenceDigest and GOWORK=off', async () => {
    const { fs, state } = createFakeFs();
    const { runner, calls } = createFakeRunner(state);

    const result = await runGoReadinessProbe(baseConfig({ cacheMode: 'trusted_shared_unset' }), {
      fs,
      runner,
    });

    expect(result.ready).toBe(true);
    expect(result.outcome).toBe('pass');
    expect(result.reason).toBe('verified_pass');
    expect(result.evidenceDigest).toMatch(SHA256_HEX);

    const buildCall = calls.find((c) => c.args[0] === 'build');
    expect(buildCall).toBeDefined();
    expect(buildCall?.args).toContain('-p');
    expect(buildCall?.args).toContain('-buildvcs=false');
    expect(buildCall?.args[buildCall.args.indexOf('-p') + 1]).toBe(String(GO_PROBE_PARALLELISM));
    expect(buildCall?.env.GOTOOLCHAIN).toBe(GO_PROBE_OFFLINE_ENV.GOTOOLCHAIN);
    expect(buildCall?.env.GOPROXY).toBe(GO_PROBE_OFFLINE_ENV.GOPROXY);
    expect(buildCall?.env.GOSUMDB).toBe(GO_PROBE_OFFLINE_ENV.GOSUMDB);
    expect(buildCall?.env.GOMAXPROCS).toBe(GO_PROBE_OFFLINE_ENV.GOMAXPROCS);
    expect(buildCall?.env.GOWORK).toBe('off');
    expect('GOCACHE' in (buildCall?.env ?? {})).toBe(false);
    expect(buildCall?.cwd.startsWith('/var/scratch/')).toBe(true);
    expect(buildCall?.cwd.startsWith('/srv/checkout')).toBe(false);
    expect(state.removedDirs).toEqual(state.createdScratchDirs);

    const serialized = formatSanitizedGoProbeOutput(result);
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['evidenceDigest', 'outcome', 'ready', 'reason']);
    expect(serialized).not.toContain('/var/scratch');
    expect(serialized).not.toContain('/srv/checkout');
    expect(serialized).not.toContain('/opt/go/bin/go');
  });

  it('formatSanitizedGoProbeOutput rejects missing/invalid evidenceDigest instead of manufacturing one', () => {
    expect(() =>
      formatSanitizedGoProbeOutput({
        ready: true,
        outcome: 'pass',
        reason: 'verified_pass',
        evidenceDigest: '',
      }),
    ).toThrow();
    expect(() =>
      formatSanitizedGoProbeOutput({
        ready: true,
        outcome: 'unavailable',
        reason: 'runtime_unavailable',
        evidenceDigest: 'a'.repeat(64),
      }),
    ).toThrow();
  });

  it('sets GOCACHE to the approved verifier-owned persistent cache and includes CGO fixture when required', async () => {
    const { fs, state } = createFakeFs();
    let capturedMainGo = '';
    const { runner, calls } = createFakeRunner(state, {
      onBuild: (spec) => {
        capturedMainGo = state.files.get(join(spec.cwd, 'main.go')) ?? '';
      },
    });

    const result = await runGoReadinessProbe(
      baseConfig({
        cgoRequired: true,
        cCompilerPath: '/opt/cc/bin/cc',
        cacheMode: 'isolated_verifier_persistent',
        persistentCacheDir: '/var/cache/verifier-go-build',
      }),
      { fs, runner },
    );

    expect(result.ready).toBe(true);
    expect(result.outcome).toBe('pass');
    expect(result.reason).toBe('verified_pass');
    const buildCall = calls.find((c) => c.args[0] === 'build');
    expect(buildCall?.env.GOCACHE).toBe('/var/cache/verifier-go-build');
    expect(buildCall?.env.CGO_ENABLED).toBe('1');
    expect(buildCall?.env.CC).toBe('/opt/cc/bin/cc');
    expect(capturedMainGo).toContain('import "C"');
  });
  it('conservatively classifies real stderr/stdout dependency failures without misrouting candidate defects as unavailable', async () => {
    const dir = makeTempDir('dep-classifier');
    const scriptPath = join(dir, 'fake-go');
    writeFileSync(
      scriptPath,
      [
        '#!/bin/sh',
        'if [ "$1" = "version" ]; then echo "go version go1.26.6 linux/amd64"; exit 0; fi',
        'if [ "$1" = "env" ]; then',
        '  printf "%s\n%s\n%s\n%s\n%s\n%s\n" "linux" "amd64" "0" "${GOMODCACHE:-/var/cache/go-mod}" "${GOCACHE:-/var/cache/go-build}" "${GOWORK:-off}"',
        '  exit 0',
        'fi',
        'if [ "$1" = "list" ]; then',
        '  case "$FAKE_CASE" in',
        '    vendor) echo "go: inconsistent vendoring in /mod" >&2; exit 1 ;;',
        '    gosum) echo "missing go.sum entry for module providing package example.invalid/x" >&2; exit 1 ;;',
        '    notstd) echo "package badname is not in std" >&2; exit 1 ;;',
        '    nomod) echo "no required module provides package example.invalid/y" >&2; exit 1 ;;',
        '    mixed) echo "go: example.invalid/m@v1.0.0: module lookup disabled by GOPROXY=off" >&2; echo "errors parsing go.mod: syntax error" >&2; exit 1 ;;',
        '    offline) echo "go: example.invalid/m@v1.0.0: module lookup disabled by GOPROXY=off" >&2; exit 1 ;;',
        '  esac',
        'fi',
        'exit 1',
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(scriptPath, 0o700);

    const processRunner = createGoProcessRunner();
    const cases: Array<{ name: string; fakeCase: string; outcome: string; reason: string }> = [
      {
        name: 'inconsistent vendoring',
        fakeCase: 'vendor',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
      {
        name: 'missing go.sum entry',
        fakeCase: 'gosum',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
      { name: 'not in std', fakeCase: 'notstd', outcome: 'unknown', reason: 'unknown_outcome' },
      {
        name: 'no required module provides package',
        fakeCase: 'nomod',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
      {
        name: 'mixed offline + invalid metadata',
        fakeCase: 'mixed',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
      {
        name: 'pure offline lookup disabled',
        fakeCase: 'offline',
        outcome: 'unavailable',
        reason: 'dependency_unavailable',
      },
    ];

    for (const tc of cases) {
      const { fs } = createFakeFs({
        executables: new Set([scriptPath]),
      });
      const wrappingRunner: GoProbeCommandRunner = {
        run: (spec) =>
          processRunner.run({
            ...spec,
            cwd: dir,
            env: { ...spec.env, FAKE_CASE: tc.fakeCase },
          }),
      };
      const result = await runGoReadinessProbe(baseConfig({ goPath: scriptPath }), {
        fs,
        runner: wrappingRunner,
      });
      expect(result.ready, tc.name).toBe(false);
      expect(result.outcome, tc.name).toBe(tc.outcome);
      expect(result.reason, tc.name).toBe(tc.reason);
    }
  });

  it('classifies complete bounded stderr/stdout independently of pipe chunking using strict allowlist', async () => {
    const dir = makeTempDir('dep-classifier-chunks');
    const scriptPath = join(dir, 'fake-go');
    writeFileSync(
      scriptPath,
      [
        '#!/bin/sh',
        'if [ "$1" = "version" ]; then echo "go version go1.26.6 linux/amd64"; exit 0; fi',
        'if [ "$1" = "env" ]; then',
        '  printf "%s\n%s\n%s\n%s\n%s\n%s\n" "linux" "amd64" "0" "${GOMODCACHE:-/var/cache/go-mod}" "${GOCACHE:-/var/cache/go-build}" "${GOWORK:-off}"',
        '  exit 0',
        'fi',
        'if [ "$1" = "list" ]; then',
        '  case "$FAKE_CASE" in',
        '    mixed_unsplit) printf "fixture.go:3:8: module lookup disabled by GOPROXY=off\nerrors parsing go.mod\n" >&2; exit 1 ;;',
        '    mixed_split) printf "fixture.go:3:8: module lookup disabled by GOPROXY=off\nerrors pars" >&2; sleep 0.05; printf "ing go.mod\n" >&2; exit 1 ;;',
        '    pure_split) printf "go: example.invalid/m@v1.0.0: module lookup dis" >&2; sleep 0.05; printf "abled by GOPROXY=off\n" >&2; exit 1 ;;',
        '    import_cycle) printf "fixture.go:3:8: module lookup disabled by GOPROXY=off\nimport cycle not allowed\n" >&2; exit 1 ;;',
        '    found_packages) printf "fixture.go:3:8: module lookup disabled by GOPROXY=off\nfound packages foo (a.go) and bar (b.go) in module\n" >&2; exit 1 ;;',
        '    mod_updates) printf "fixture.go:3:8: module lookup disabled by GOPROXY=off\ngo: updates to go.mod needed, disabled by -mod=readonly\n" >&2; exit 1 ;;',
        '    extra_unknown) printf "go: example.invalid/m@v1.0.0: module lookup disabled by GOPROXY=off\nunexpected diagnostic detail\n" >&2; exit 1 ;;',
        '    stdout_pure_stderr_extra) printf "go: example.invalid/m@v1.0.0: module lookup disabled by GOPROXY=off\n"; printf "unexpected stderr note\n" >&2; exit 1 ;;',
        '    stderr_pure_stdout_extra) printf "go: example.invalid/m@v1.0.0: module lookup disabled by GOPROXY=off\n" >&2; printf "unexpected stdout note\n"; exit 1 ;;',
        '    empty_err) exit 1 ;;',
        '  esac',
        'fi',
        'exit 1',
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(scriptPath, 0o700);

    const processRunner = createGoProcessRunner();
    const cases: Array<{ name: string; fakeCase: string; outcome: string; reason: string }> = [
      {
        name: 'mixed unsplit stderr',
        fakeCase: 'mixed_unsplit',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
      {
        name: 'mixed split stderr across chunks',
        fakeCase: 'mixed_split',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
      {
        name: 'pure offline lookup split across chunks',
        fakeCase: 'pure_split',
        outcome: 'unavailable',
        reason: 'dependency_unavailable',
      },
      {
        name: 'offline lookup + import cycle not allowed',
        fakeCase: 'import_cycle',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
      {
        name: 'offline lookup + found packages conflict',
        fakeCase: 'found_packages',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
      {
        name: 'offline lookup + go.mod updates disabled',
        fakeCase: 'mod_updates',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
      {
        name: 'offline lookup + arbitrary unexplained line',
        fakeCase: 'extra_unknown',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
      {
        name: 'pure offline stdout + unexplained stderr',
        fakeCase: 'stdout_pure_stderr_extra',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
      {
        name: 'pure offline stderr + unexplained stdout',
        fakeCase: 'stderr_pure_stdout_extra',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
      {
        name: 'empty stderr and stdout',
        fakeCase: 'empty_err',
        outcome: 'unknown',
        reason: 'unknown_outcome',
      },
    ];

    for (const tc of cases) {
      const { fs: fakeFs } = createFakeFs({
        executables: new Set([scriptPath]),
      });
      const wrappingRunner: GoProbeCommandRunner = {
        run: (spec) =>
          processRunner.run({
            ...spec,
            cwd: dir,
            env: { ...spec.env, FAKE_CASE: tc.fakeCase },
          }),
      };
      const result = await runGoReadinessProbe(baseConfig({ goPath: scriptPath }), {
        fs: fakeFs,
        runner: wrappingRunner,
      });
      expect(result.ready, tc.name).toBe(false);
      expect(result.outcome, tc.name).toBe(tc.outcome);
      expect(result.reason, tc.name).toBe(tc.reason);
      const serialized = JSON.stringify(result);
      expect(serialized, tc.name).not.toContain('GOPROXY=off');
      expect(serialized, tc.name).not.toContain('example.invalid');
      expect(serialized, tc.name).not.toContain('unexpected diagnostic detail');
      expect(serialized, tc.name).not.toContain('errors parsing go.mod');
      expect(serialized, tc.name).not.toContain('import cycle');
    }

    // Injected runner cannot upgrade unexplained stdout to dependency_unavailable.
    const { fs: fakeFs, state } = createFakeFs();
    const { runner: injectedRunner } = createFakeRunner(state, {
      listOutcome: {
        kind: 'exited',
        exitCode: 1,
        signal: null,
        stdout: 'import cycle not allowed\n',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
        dependencyFailureKind: 'missing_dependency',
      },
    });
    const injectedResult = await runGoReadinessProbe(baseConfig(), {
      fs: fakeFs,
      runner: injectedRunner,
    });
    expect(injectedResult.ready).toBe(false);
    expect(injectedResult.outcome).toBe('unknown');
    expect(injectedResult.reason).toBe('unknown_outcome');

    // Explicit unknown from runner prevents pure offline stdout from upgrading to unavailable.
    const { runner: injectedUnknownRunner } = createFakeRunner(state, {
      listOutcome: {
        kind: 'exited',
        exitCode: 1,
        signal: null,
        stdout: 'go: example.invalid/m@v1.0.0: module lookup disabled by GOPROXY=off\n',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
        dependencyFailureKind: 'unknown',
      },
    });
    const injectedUnknownResult = await runGoReadinessProbe(baseConfig(), {
      fs: fakeFs,
      runner: injectedUnknownRunner,
    });
    expect(injectedUnknownResult.ready).toBe(false);
    expect(injectedUnknownResult.outcome).toBe('unknown');
    expect(injectedUnknownResult.reason).toBe('unknown_outcome');
  });

  it('fails closed as unknown/non-retryable when dependency list output is truncated', async () => {
    const dir = makeTempDir('dep-truncated');
    const scriptPath = join(dir, 'fake-go');
    writeFileSync(
      scriptPath,
      [
        '#!/bin/sh',
        'if [ "$1" = "version" ]; then echo "go version go1.26.6 linux/amd64"; exit 0; fi',
        'if [ "$1" = "env" ]; then',
        '  printf "%s\n%s\n%s\n%s\n%s\n%s\n" "linux" "amd64" "0" "${GOMODCACHE:-/var/cache/go-mod}" "${GOCACHE:-/var/cache/go-build}" "${GOWORK:-off}"',
        '  exit 0',
        'fi',
        'if [ "$1" = "list" ]; then',
        '  i=0',
        '  while [ "$i" -lt 10 ]; do',
        '    printf "fixture.go:3:8: module lookup disabled by GOPROXY=off\nerrors parsing go.mod\n" >&2',
        '    i=$((i + 1))',
        '  done',
        '  exit 1',
        'fi',
        'exit 1',
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(scriptPath, 0o700);

    const processRunner = createGoProcessRunner();
    let observedListOutcome: GoProbeCommandOutcome | undefined;
    const { fs: fakeFs } = createFakeFs({
      executables: new Set([scriptPath]),
    });
    const wrappingRunner: GoProbeCommandRunner = {
      run: async (spec) => {
        const outcome = await processRunner.run({
          ...spec,
          cwd: dir,
          maxOutputBytes: spec.args[0] === 'list' ? 80 : spec.maxOutputBytes,
        });
        if (spec.args[0] === 'list') {
          observedListOutcome = outcome;
        }
        return outcome;
      },
    };

    const result = await runGoReadinessProbe(baseConfig({ goPath: scriptPath }), {
      fs: fakeFs,
      runner: wrappingRunner,
    });

    expect(observedListOutcome).toMatchObject({
      kind: 'exited',
      outputTruncated: true,
      timedOut: false,
      reaped: true,
      dependencyFailureKind: 'unknown',
    });
    expect(result.ready).toBe(false);
    expect(result.outcome).toBe('unknown');
    expect(result.reason).toBe('unknown_outcome');
    expect(result.diagnosticCode).toBe('output_truncated');
    const classified = classifyVerificationObservation({
      outcome: result.outcome,
      reason: result.reason,
      trusted: true,
      evidenceDigest: result.evidenceDigest,
    });
    expect(classified.isRetryableUnavailable).toBe(false);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('GOPROXY=off');
    expect(serialized).not.toContain('fixture.go');
    expect(serialized).not.toContain('errors parsing go.mod');
  });

  it('applies validated buildTags to go list and evidenceDigest and rejects invalid tags', async () => {
    const { fs, state } = createFakeFs();
    const { runner: untaggedRunner } = createFakeRunner(state);
    const untagged = await runGoReadinessProbe(baseConfig(), { fs, runner: untaggedRunner });
    expect(untagged.ready).toBe(true);

    const { runner: taggedRunner, calls: taggedCalls } = createFakeRunner(state);
    const tagged = await runGoReadinessProbe(
      baseConfig({ buildTags: ['zeta', 'alpha', 'alpha'] }),
      { fs, runner: taggedRunner },
    );
    expect(tagged.ready).toBe(true);
    const listCall = taggedCalls.find((c) => c.args[0] === 'list');
    expect(listCall?.args).toContain('-tags=alpha,zeta');
    expect(listCall?.args).toContain('-buildvcs=false');
    expect(tagged.evidenceDigest).not.toBe(untagged.evidenceDigest);

    const { runner: badRunner, calls: badCalls } = createFakeRunner(state);
    const invalidTag = await runGoReadinessProbe(baseConfig({ buildTags: ['bad tag!'] }), {
      fs,
      runner: badRunner,
    });
    expect(invalidTag.ready).toBe(false);
    expect(invalidTag.reason).toBe('profile_unavailable');
    expect(invalidTag.diagnosticCode).toBe('invalid_config');
    expect(badCalls).toHaveLength(0);
  });
});

describe('createGoPackSandboxBoundary', () => {
  it('rejects weak delegates and intersects delegate bounds without widening', () => {
    const weakDelegate: ApprovedSandboxBoundary = {
      id: 'weak',
      supportsNetworkModes: [],
      enforcesReadOnlyInput: true,
      enforcesDisposableScratchOutsideCheckout: true,
      enforcesNoGitMetadata: true,
      enforcesNoHostCredentials: true,
      maxMemoryMb: 1,
      maxCpus: 1,
      maxPidsLimit: 16,
      maxOutputBytes: 1024,
      runBounded: async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: '{}',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }),
    };
    expect(() =>
      createGoPackSandboxBoundary('go-pack-sandbox', { delegateBoundary: weakDelegate }),
    ).toThrow();

    const narrowDelegate: ApprovedSandboxBoundary = {
      ...weakDelegate,
      id: 'narrow',
      supportsNetworkModes: ['none'],
      maxMemoryMb: 1,
      maxCpus: 0.5,
      maxPidsLimit: 12,
      maxOutputBytes: 2048,
    };
    const wrapped = createGoPackSandboxBoundary('go-pack-sandbox', {
      delegateBoundary: narrowDelegate,
      maxMemoryMb: 4096,
      maxCpus: 4,
      maxPidsLimit: 256,
      maxOutputBytes: 64 * 1024,
    });
    expect(wrapped.supportsNetworkModes).toEqual(['none']);
    expect(wrapped.maxMemoryMb).toBe(1);
    expect(wrapped.maxCpus).toBe(0.5);
    expect(wrapped.maxPidsLimit).toBe(12);
    expect(wrapped.maxOutputBytes).toBe(2048);

    expect(() =>
      createGoPackSandboxBoundary('go-pack-sandbox', {
        allowedPersistentCacheDir: '/var/cache/verifier-go-build',
      }),
    ).toThrow();
  });

  it('integrates with #79 probeVerificationProfile and scrubs host credentials/git env', async () => {
    const scratchBase = makeTempDir('scratch');
    const checkoutRoot = makeTempDir('checkout');
    const fakeExec = join(makeTempDir('bin'), 'probe-bin');
    writeFileSync(fakeExec, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(fakeExec, 0o700);

    let receivedSpec: SandboxLaunchSpec | undefined;
    const digest = 'a'.repeat(64);
    const boundary = createGoPackSandboxBoundary('go-pack-sandbox', {
      checkoutRoots: [checkoutRoot],
      maxMemoryMb: 1_024,
      maxCpus: 2,
      maxPidsLimit: 128,
      maxOutputBytes: 32 * 1024,
      runner: async (spec): Promise<SandboxLaunchOutcome> => {
        receivedSpec = spec;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            ready: true,
            outcome: 'pass',
            reason: 'verified_pass',
            evidenceDigest: digest,
          }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      },
    });

    const manifest = buildManifestForGoProbe();
    const registry: ApprovedProbeHandlerRegistry = {
      probes: {
        'go-g1-probe': {
          executablePath: fakeExec,
          args: [],
        },
      },
      executors: new Set(['go-g1-exec']),
      sandboxBoundaries: {
        'go-pack-sandbox': boundary,
      },
    };

    const probeResult = await probeVerificationProfile(manifest, registry, {
      scratchBaseDir: scratchBase,
      checkoutRoots: [checkoutRoot],
      now: () => new Date('2026-12-21T20:00:00.000Z'),
    });

    expect(probeResult.status).toBe('ready');
    expect(probeResult.outcome).toBe('pass');
    expect(probeResult.reason).toBe('verified_pass');
    expect(probeResult.isFailClosed).toBe(false);
    expect(receivedSpec?.env.GOTOOLCHAIN).toBe('local');
    expect(receivedSpec?.env.GOPROXY).toBe('off');
    expect(receivedSpec?.env.GOSUMDB).toBe('off');
    expect(receivedSpec?.env.GOMAXPROCS).toBe('2');
    expect(receivedSpec?.env.GOWORK).toBe('off');
    expect('GOCACHE' in (receivedSpec?.env ?? {})).toBe(false);
    expect('GITHUB_TOKEN' in (receivedSpec?.env ?? {})).toBe(false);
    expect('GIT_DIR' in (receivedSpec?.env ?? {})).toBe(false);
  });

  it('denies launch when scratch cwd is inside checkout or network is not none', async () => {
    const checkoutRoot = makeTempDir('checkout');
    const nestedScratch = join(checkoutRoot, 'nested-scratch');
    mkdirSync(nestedScratch, { recursive: true });
    let invoked = false;

    const boundary = createGoPackSandboxBoundary('go-pack-sandbox', {
      checkoutRoots: [checkoutRoot],
      runner: async () => {
        invoked = true;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: '{}',
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      },
    });

    const insideCheckoutOutcome = await boundary.runBounded({
      executablePath: '/bin/true',
      args: [],
      cwd: nestedScratch,
      env: { GITHUB_TOKEN: 'secret-token', GIT_DIR: '/repo/.git' },
      stdinJson: '{}',
      resourceBounds: {
        timeoutMs: 1_000,
        memoryMb: 256,
        cpus: 1,
        pidsLimit: 32,
        maxOutputBytes: 4096,
      },
      isolation: {
        network: 'none',
        readOnlyInput: true,
        scratchMode: 'disposable_outside_checkout',
        noGitMetadata: true,
        noHostCredentials: true,
        sandboxBoundary: 'go-pack-sandbox',
      },
    });
    expect(insideCheckoutOutcome).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });

    const outsideScratch = makeTempDir('outside');
    const networkOutcome = await boundary.runBounded({
      executablePath: '/bin/true',
      args: [],
      cwd: outsideScratch,
      env: {},
      stdinJson: '{}',
      resourceBounds: {
        timeoutMs: 1_000,
        memoryMb: 256,
        cpus: 1,
        pidsLimit: 32,
        maxOutputBytes: 4096,
      },
      isolation: {
        network: 'loopback_isolated',
        readOnlyInput: true,
        scratchMode: 'disposable_outside_checkout',
        noGitMetadata: true,
        noHostCredentials: true,
        sandboxBoundary: 'go-pack-sandbox',
      },
    });
    expect(networkOutcome).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });
    expect(invoked).toBe(false);
  });

  it('fails closed without plain-spawn fallback when linux sandbox binaries are absent', async () => {
    const scratchDir = makeTempDir('scratch');
    const boundary = createGoPackSandboxBoundary('go-pack-sandbox', {
      bwrapPath: join(scratchDir, 'missing-bwrap'),
      systemdRunPath: join(scratchDir, 'missing-systemd-run'),
      systemctlPath: join(scratchDir, 'missing-systemctl'),
    });

    const outcome = await boundary.runBounded({
      executablePath: '/bin/true',
      args: [],
      cwd: scratchDir,
      env: {},
      stdinJson: '{}',
      resourceBounds: {
        timeoutMs: 1_000,
        memoryMb: 256,
        cpus: 1,
        pidsLimit: 32,
        maxOutputBytes: 4096,
      },
      isolation: {
        network: 'none',
        readOnlyInput: true,
        scratchMode: 'disposable_outside_checkout',
        noGitMetadata: true,
        noHostCredentials: true,
        sandboxBoundary: 'go-pack-sandbox',
      },
    });

    expect(outcome).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });
  });
});

const SMOKE_ENABLED = process.env.POSTBOX_GO_PACK_REAL_SMOKE === '1';

describe.skipIf(!SMOKE_ENABLED)('G1 opt-in real local synthetic Go smoke', () => {
  it('compiles a tiny synthetic Go fixture offline in disposable scratch with GOCACHE unset', async () => {
    const discoveryEnv = buildScrubbedDiscoveryEnv();
    const goPath = detectRealGoFromPath(discoveryEnv.PATH);
    if (!goPath) {
      throw new Error('missing prerequisite: go binary not found on PATH');
    }
    const versionLine = runBoundedReadOnly(goPath, ['version'], discoveryEnv);
    const match = /^go version (go\S+) (\S+)\/(\S+)$/.exec(versionLine);
    expect(match).not.toBeNull();
    const [, expectedGoVersion, expectedGoos, expectedGoarch] = match!;

    const scratchBase = makeTempDir('smoke-scratch');
    const checkoutRoot = makeTempDir('smoke-checkout');
    const sharedCacheDir = runBoundedReadOnly(goPath, ['env', 'GOCACHE'], discoveryEnv);
    const xdgCacheHome = dirname(sharedCacheDir);

    const result = await runGoReadinessProbe(
      {
        goPath,
        expectedGoVersion: expectedGoVersion!,
        expectedGoos: expectedGoos!,
        expectedGoarch: expectedGoarch!,
        cgoRequired: false,
        network: 'none',
        cacheMode: 'trusted_shared_unset',
        xdgCacheHome,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutRoot],
        dependencyMode: 'none',
        timeoutMs: 20_000,
        maxOutputBytes: 32 * 1024,
        inheritedPath: discoveryEnv.PATH,
      },
      { runner: createGoProcessRunner() },
    );

    expect(result.ready).toBe(true);
    expect(result.outcome).toBe('pass');
    expect(result.reason).toBe('verified_pass');
    expect(result.evidenceDigest).toMatch(SHA256_HEX);
  });
});
