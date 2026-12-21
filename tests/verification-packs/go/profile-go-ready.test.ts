import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  computeProfileDigest,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../../src/adapters/verification-profiles';
import { sharedDefinition } from '../../../src/contracts/shared';
import { conforms } from '../../../src/contracts/validation';
import { PostboxError } from '../../../src/domain/errors';
import type { VerificationCheckInput } from '../../../src/domain/shared';
import {
  GO_G1_REAL_SMOKE_ENV,
  checkRealGoHostPrerequisites,
  createGoReadinessProfile,
  runGoReadinessCheck,
  runGoReadinessCheckLocalSmoke,
  type GoReadinessProfileConfig,
} from '../../../verification-packs/go/g1-readiness';
import { computeGoModuleDigests } from '../../../verification-packs/go/policy';
import {
  createGoProcessRunner,
  formatSanitizedGoProbeOutput,
  runGoReadinessProbe,
  type GoProbeCommandOutcome,
  type GoProbeCommandRunner,
  type GoProbeCommandSpec,
  type GoProbeFs,
} from '../../../verification-packs/go/probe-runner';

const SHA256_HEX = /^[0-9a-f]{64}$/;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `postbox-go-g1-ready-${prefix}-`)));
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
  writableDirs: Set<string>;
  executables: Set<string>;
  files: Map<string, string>;
  removedDirs: string[];
}

function createFakeProbeFs(overrides: {
  repoRoot: string;
  scratchBaseDir: string;
  goModContent?: string;
  goSumContent?: string;
  executables?: Iterable<string>;
  writableDirs?: Iterable<string>;
  nonWritableDirs?: Iterable<string>;
  files?: Record<string, string>;
  dirs?: Iterable<string>;
}): { fs: GoProbeFs; state: FakeFsState } {
  const defaultGoPath = '/usr/local/go/bin/go';
  const defaultCcPath = '/usr/bin/cc';
  const defaultModCache = '/var/cache/go-mod';
  const defaultSharedCache = '/var/cache/go-build';
  const defaultXdgCache = '/var/cache';

  const goMod = overrides.goModContent ?? 'module example.invalid/synthetic\n\ngo 1.26.6\n';
  const goSum = overrides.goSumContent ?? '';

  const state: FakeFsState = {
    dirs: new Set([
      defaultModCache,
      defaultSharedCache,
      defaultXdgCache,
      overrides.scratchBaseDir,
      overrides.repoRoot,
      ...(overrides.dirs ?? []),
    ]),
    writableDirs: new Set([
      defaultSharedCache,
      overrides.scratchBaseDir,
      ...(overrides.writableDirs ?? []),
    ]),
    executables: new Set([defaultGoPath, defaultCcPath, ...(overrides.executables ?? [])]),
    files: new Map<string, string>([
      [`${overrides.repoRoot}/go.mod`, goMod],
      [`${overrides.repoRoot}/go.sum`, goSum],
      ...Object.entries(overrides.files ?? {}),
    ]),
    removedDirs: [],
  };

  for (const denied of overrides.nonWritableDirs ?? []) {
    state.writableDirs.delete(denied);
  }

  let scratchCounter = 0;
  const fs: GoProbeFs = {
    realpath: (targetPath: string) => targetPath,
    isDirectory: (targetPath: string) => state.dirs.has(targetPath),
    isExecutable: (targetPath: string) => state.executables.has(targetPath),
    isFile: (targetPath: string) => state.files.has(targetPath),
    isWritableDir: (targetPath: string) =>
      state.dirs.has(targetPath) && state.writableDirs.has(targetPath),
    exists: (targetPath: string) =>
      state.dirs.has(targetPath) ||
      state.files.has(targetPath) ||
      state.executables.has(targetPath),
    readFileBytes: (targetPath: string) => {
      const content = state.files.get(targetPath);
      if (content === undefined) {
        const err = new Error(`ENOENT: ${targetPath}`) as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return Buffer.from(content, 'utf8');
    },
    mkdtemp: (prefix: string) => {
      scratchCounter += 1;
      const created = `${prefix}${scratchCounter}`;
      state.dirs.add(created);
      state.writableDirs.add(created);
      return created;
    },
    mkdir: (dirPath: string) => {
      state.dirs.add(dirPath);
      state.writableDirs.add(dirPath);
    },
    chmod: () => {
      // no-op
    },
    writeFile: (targetPath: string, content: string) => {
      state.files.set(targetPath, content);
      state.dirs.add(dirname(targetPath));
    },
    removeDir: (dirPath: string) => {
      state.removedDirs.push(dirPath);
      state.dirs.delete(dirPath);
      state.writableDirs.delete(dirPath);
    },
  };

  return { fs, state };
}

function createFakeGoRunner(
  options: {
    fsState?: FakeFsState;
    goVersionStdout?: string;
    goEnvStdout?: string | ((spec: GoProbeCommandSpec) => string);
    listOutcome?: GoProbeCommandOutcome;
    buildOutcome?: GoProbeCommandOutcome;
  } = {},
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
      const subcmd = spec.args[0];
      if (subcmd === 'version') {
        return ok(options.goVersionStdout ?? 'go version go1.26.6 linux/amd64\n');
      }
      if (subcmd === 'env') {
        const stdout =
          typeof options.goEnvStdout === 'function'
            ? options.goEnvStdout(spec)
            : (options.goEnvStdout ??
              `linux\namd64\n0\n${spec.env.GOMODCACHE ?? '/var/cache/go-mod'}\n${spec.env.GOCACHE ?? '/var/cache/go-build'}\n${spec.env.GOWORK ?? 'off'}\n`);
        return ok(stdout);
      }
      if (subcmd === 'list') {
        return options.listOutcome ?? ok('example.invalid/synthetic COMPLETE\n');
      }
      if (subcmd === 'build') {
        if (options.buildOutcome) return options.buildOutcome;
        const outIdx = spec.args.indexOf('-o');
        if (outIdx !== -1 && spec.args[outIdx + 1] && options.fsState) {
          options.fsState.files.set(spec.args[outIdx + 1]!, 'fake-binary');
        }
        return ok('');
      }
      return ok('');
    },
  };

  return { runner, calls };
}

function makeSyntheticDelegateBoundary(
  runBounded: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>,
): ApprovedSandboxBoundary {
  return {
    id: 'go-pack-sandbox',
    supportsNetworkModes: ['none'],
    enforcesReadOnlyInput: true,
    enforcesDisposableScratchOutsideCheckout: true,
    enforcesNoGitMetadata: true,
    enforcesNoHostCredentials: true,
    maxMemoryMb: 2_048,
    maxCpus: 4,
    maxPidsLimit: 256,
    maxOutputBytes: 64 * 1024,
    runBounded,
  };
}

function makeProbeDelegate(
  config: GoReadinessProfileConfig,
  deps: { fs: GoProbeFs; runner: GoProbeCommandRunner },
): ApprovedSandboxBoundary {
  return makeSyntheticDelegateBoundary(async () => {
    const result = await runGoReadinessProbe(
      {
        goPath: config.goPath,
        expectedGoVersion: config.toolchain.goVersion,
        expectedGoos: config.toolchain.goos,
        expectedGoarch: config.toolchain.goarch,
        cgoRequired: config.toolchain.cgoRequired,
        ...(config.cCompilerPath !== undefined ? { cCompilerPath: config.cCompilerPath } : {}),
        network: config.network,
        cacheMode: config.toolchain.cachePolicy.mode,
        ...(config.toolchain.cachePolicy.verifierCacheDir !== undefined
          ? { persistentCacheDir: config.toolchain.cachePolicy.verifierCacheDir }
          : {}),
        ...(config.xdgCacheHome !== undefined ? { xdgCacheHome: config.xdgCacheHome } : {}),
        scratchBaseDir: config.scratchBaseDir,
        checkoutRoots: config.checkoutRoots,
        dependencyMode: config.dependencyMode,
        workspaceMode: config.moduleConfig.workspaceMode,
        moduleRoot:
          config.moduleConfig.moduleRoot === '.'
            ? config.repoRoot
            : join(config.repoRoot, config.moduleConfig.moduleRoot),
        approvedModuleRoots: config.moduleConfig.approvedModuleRoots.map((entry) =>
          entry === '.' ? config.repoRoot : join(config.repoRoot, entry),
        ),
        ...(config.selectedPackages !== undefined
          ? { selectedPackages: config.selectedPackages }
          : {}),
        buildTags: config.toolchain.buildTags,
        ...(config.preparedModuleCachePath !== undefined
          ? { preparedModuleCachePath: config.preparedModuleCachePath }
          : {}),
      },
      deps,
    );
    return {
      kind: 'exited',
      exitCode: 0,
      signal: null,
      stdout: formatSanitizedGoProbeOutput(result),
      outputTruncated: false,
      timedOut: false,
      reaped: true,
    };
  });
}

function makeSyntheticCheckInput(manifest: ApprovedProfileManifest): VerificationCheckInput {
  const refSha = 'a'.repeat(40);
  return {
    checkId: manifest.checkId,
    profileVersion: manifest.profileVersion,
    profileDigest: manifest.profileDigest,
    policyDigest: 'b'.repeat(64),
    inputDigest: manifest.inputsDigest,
    assignmentGeneration: 1,
    requiredChecksDigest: 'c'.repeat(64),
    stage: 'work',
    target: {
      kind: 'candidate',
      scopeId: 'scope-synthetic',
      runId: 'run-synthetic',
      taskId: 'task-g1-synthetic',
      workAttempt: 0,
      originalProducerMemberId: 'member-synthetic-worker',
      originalProducerUserId: 'user-synthetic-worker',
      baseSha: refSha,
      commitSha: 'd'.repeat(40),
      treeSha: 'e'.repeat(40),
      sourceDigest: 'f'.repeat(64),
    },
  };
}

function writeSyntheticModule(
  repoRoot: string,
  goMod = 'module example.invalid/synthetic\n\ngo 1.26.6\n',
  goSum = '',
): { goMod: string; goSum: string } {
  writeFileSync(join(repoRoot, 'go.mod'), goMod, 'utf8');
  writeFileSync(join(repoRoot, 'go.sum'), goSum, 'utf8');
  return { goMod, goSum };
}

function makeBaseProfileConfig(
  overrides: Partial<GoReadinessProfileConfig> = {},
): GoReadinessProfileConfig {
  const scratchBaseDir = overrides.scratchBaseDir ?? makeTempDir('scratch');
  const repoRoot = overrides.repoRoot ?? makeTempDir('repo');
  const fakeProbeBin = join(makeTempDir('bin'), 'go-g1-probe');
  writeFileSync(fakeProbeBin, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(fakeProbeBin, 0o700);

  const { goMod, goSum } = writeSyntheticModule(repoRoot);
  return {
    probeExecutablePath: fakeProbeBin,
    goPath: '/usr/local/go/bin/go',
    repoRoot,
    network: 'none',
    moduleConfig: {
      moduleRoot: '.',
      workspaceMode: 'off',
      approvedModuleRoots: ['.'],
    },
    toolchain: {
      goVersion: 'go1.26.6',
      goos: 'linux',
      goarch: 'amd64',
      cgoRequired: false,
      buildTags: [],
      extraFlags: ['-mod=readonly'],
      cachePolicy: {
        mode: 'trusted_shared_unset',
      },
    },
    dependencyMode: 'readonly_cache',
    preparedModuleCachePath: '/var/cache/go-mod',
    xdgCacheHome: '/var/cache',
    selectedPackages: ['./...'],
    moduleDigests: computeGoModuleDigests({ goMod, goSum }),
    scratchBaseDir,
    checkoutRoots: [repoRoot],
    ...overrides,
  };
}

describe('G1 Go readiness profile integration (portable)', () => {
  it('default production runGoReadinessCheck uses enforcing boundary and fails closed without host Go fallback when sandbox is absent', async () => {
    const emptyBinDir = makeTempDir('no-go');
    const sentinel = join(emptyBinDir, 'go-ran.txt');
    const fakeHostGo = join(emptyBinDir, 'go');
    writeFileSync(fakeHostGo, `#!/bin/sh\necho ran > "${sentinel}"\nexit 0\n`, 'utf8');
    chmodSync(fakeHostGo, 0o700);

    const config = makeBaseProfileConfig({
      goPath: fakeHostGo,
    });
    const profile = createGoReadinessProfile(config);
    const checkInput = makeSyntheticCheckInput(profile.manifest);

    // No delegateBoundary supplied, and point default Linux sandbox paths to missing binaries.
    const outcome = await runGoReadinessCheck(config, {
      checkInput,
      boundaryOptions: {
        bwrapPath: join(emptyBinDir, 'missing-bwrap'),
        systemdRunPath: join(emptyBinDir, 'missing-systemd-run'),
        systemctlPath: join(emptyBinDir, 'missing-systemctl'),
      },
    });

    expect(existsSync(sentinel)).toBe(false);
    expect(outcome.profileResult.status).toBe('unready');
    expect(outcome.profileResult.offer).toBeUndefined();
    expect(outcome.profileResult.isFailClosed).toBe(true);
    expect(outcome.readiness.status).toBe('temporarily_unavailable');
    if (outcome.readiness.status === 'temporarily_unavailable') {
      expect(outcome.readiness.reason).toBe('sandbox_denied');
    }
    expect(outcome.verification.result.outcome).toBe('unavailable');
    expect(outcome.verification.result.reason).toBe('sandbox_denied');
    expect(outcome.verification.evidence.toolExits).toEqual([]);
    expect(outcome.readinessEvidence.probeEvidenceDigest).toBeUndefined();
  });

  it('requires explicit prepared dependencyMode and produces distinct profileDigests for readonly_cache vs vendor and selectedPackages', () => {
    const base = makeBaseProfileConfig();
    const withoutMode = {
      ...base,
      dependencyMode: undefined,
    } as unknown as GoReadinessProfileConfig;
    expect(() => createGoReadinessProfile(withoutMode)).toThrow(PostboxError);

    const noneMode = { ...base, dependencyMode: 'none' } as unknown as GoReadinessProfileConfig;
    expect(() => createGoReadinessProfile(noneMode)).toThrow(PostboxError);

    const readonlyProfile = createGoReadinessProfile({
      ...base,
      dependencyMode: 'readonly_cache',
      selectedPackages: ['./pkg/a'],
    });
    const vendorProfile = createGoReadinessProfile({
      ...base,
      dependencyMode: 'vendor',
      preparedModuleCachePath: undefined,
      selectedPackages: ['./pkg/a'],
    });
    const otherSelectionProfile = createGoReadinessProfile({
      ...base,
      dependencyMode: 'readonly_cache',
      selectedPackages: ['./pkg/b'],
    });

    expect(readonlyProfile.manifest.profileDigest).not.toBe(vendorProfile.manifest.profileDigest);
    expect(readonlyProfile.manifest.profileDigest).not.toBe(
      otherSelectionProfile.manifest.profileDigest,
    );
  });

  it('fails closed when module files change since pinning or when moduleDigests are missing', async () => {
    const config = makeBaseProfileConfig();
    const profile = createGoReadinessProfile(config);
    const checkInput = makeSyntheticCheckInput(profile.manifest);

    // Mutate go.mod on disk after pinning config.moduleDigests.
    writeFileSync(
      join(config.repoRoot, 'go.mod'),
      'module example.invalid/synthetic\n\ngo 1.26.6\nrequire example.invalid/extra v1.0.0\n',
      'utf8',
    );

    let delegateInvoked = false;
    const delegate = makeSyntheticDelegateBoundary(async () => {
      delegateInvoked = true;
      return {
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          ready: true,
          outcome: 'pass',
          reason: 'verified_pass',
          evidenceDigest: 'a'.repeat(64),
        }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      };
    });

    await expect(
      runGoReadinessCheck(config, {
        checkInput,
        delegateBoundary: delegate,
      }),
    ).rejects.toThrow(PostboxError);
    expect(delegateInvoked).toBe(false);

    const noDigests = {
      ...config,
      moduleDigests: undefined,
    } as unknown as GoReadinessProfileConfig;
    expect(() => createGoReadinessProfile(noDigests)).toThrow(PostboxError);
  });

  it('requires valid caller-provided A2 checkInput and binds actual observed wire digest and launch exit into A2 evidence', async () => {
    const config = makeBaseProfileConfig();
    const profile = createGoReadinessProfile(config);

    const launchWithDigest = async (digest: string) => {
      const delegate = makeSyntheticDelegateBoundary(async () => ({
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
      }));
      return runGoReadinessCheck(config, {
        checkInput: makeSyntheticCheckInput(profile.manifest),
        delegateBoundary: delegate,
        now: () => new Date('2026-12-21T20:00:00.000Z'),
      });
    };

    // Missing checkInput fails closed instead of fabricating a fictional candidate identity.
    await expect(
      runGoReadinessCheck(config, {
        delegateBoundary: makeSyntheticDelegateBoundary(async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            ready: true,
            outcome: 'pass',
            reason: 'verified_pass',
            evidenceDigest: 'a'.repeat(64),
          }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
      } as unknown as Parameters<typeof runGoReadinessCheck>[1]),
    ).rejects.toThrow(PostboxError);

    const resA = await launchWithDigest('a'.repeat(64));
    const resB = await launchWithDigest('b'.repeat(64));

    expect(resA.profileResult.status).toBe('ready');
    expect(resB.profileResult.status).toBe('ready');
    expect(resA.readinessEvidence.probeEvidenceDigest).toBe('a'.repeat(64));
    expect(resB.readinessEvidence.probeEvidenceDigest).toBe('b'.repeat(64));
    expect(resA.verification.evidenceDigest).not.toBe(resB.verification.evidenceDigest);
    expect(resA.verification.result.evidenceDigest).not.toBe(
      resB.verification.result.evidenceDigest,
    );
    expect(resA.verification.evidence.toolExits).toEqual([
      {
        tool: profile.manifest.probeRef,
        exitCode: 0,
        signal: null,
        timedOut: false,
      },
    ]);

    // Spawn error produces no fabricated toolExits or probeEvidenceDigest.
    const spawnFailResult = await runGoReadinessCheck(config, {
      checkInput: makeSyntheticCheckInput(profile.manifest),
      delegateBoundary: makeSyntheticDelegateBoundary(async () => ({
        kind: 'spawn_error',
        code: 'ENOENT',
        reaped: true,
      })),
    });
    expect(spawnFailResult.profileResult.status).toBe('unready');
    expect(spawnFailResult.verification.evidence.toolExits).toEqual([]);
    expect(spawnFailResult.readinessEvidence.probeEvidenceDigest).toBeUndefined();
    expect(spawnFailResult.verification.result.outcome).toBe('unavailable');
  });

  it('resolves readiness with post-probe clock and rejects expired offer when clock advances past ttlMs during launch', async () => {
    const config = makeBaseProfileConfig();
    const profile = createGoReadinessProfile(config);
    let currentMs = Date.parse('2026-12-21T20:00:00.000Z');

    const delegate = makeSyntheticDelegateBoundary(async () => {
      // Advance clock 2 seconds during launch while ttlMs is 1ms.
      currentMs += 2_000;
      return {
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          ready: true,
          outcome: 'pass',
          reason: 'verified_pass',
          evidenceDigest: 'a'.repeat(64),
        }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      };
    });

    const outcome = await runGoReadinessCheck(config, {
      checkInput: makeSyntheticCheckInput(profile.manifest),
      delegateBoundary: delegate,
      ttlMs: 1,
      now: () => new Date(currentMs),
    });

    expect(outcome.readiness.status).toBe('temporarily_unavailable');
    expect(outcome.readiness.failClosed).toBe(true);
    expect(outcome.profileResult.status).toBe('unready');
    expect(outcome.profileResult.offer).toBeUndefined();
    expect(outcome.verification.result.outcome).toBe('unavailable');
    expect(outcome.verification.classification.isTrustedPass).toBe(false);
  });

  it('wrong toolchain cannot advertise readiness', async () => {
    const config = makeBaseProfileConfig();
    const profile = createGoReadinessProfile(config);
    const { fs } = createFakeProbeFs({
      repoRoot: config.repoRoot,
      scratchBaseDir: config.scratchBaseDir,
    });
    const { runner } = createFakeGoRunner({
      goVersionStdout: 'go version go1.25.1 linux/amd64\n',
    });

    const outcome = await runGoReadinessCheck(config, {
      checkInput: makeSyntheticCheckInput(profile.manifest),
      delegateBoundary: makeProbeDelegate(config, { fs, runner }),
      now: () => new Date('2026-12-21T20:00:00.000Z'),
    });

    expect(outcome.profileResult.status).toBe('unready');
    expect(outcome.profileResult.offer).toBeUndefined();
    expect(outcome.profileResult.isFailClosed).toBe(true);
    expect(outcome.readiness.status).toBe('temporarily_unavailable');
    expect(outcome.readiness.failClosed).toBe(true);
    expect(outcome.profileResult.reason).toBe('runtime_unavailable');
    expect(outcome.verification.result.outcome).toBe('unavailable');
    expect(conforms(sharedDefinition('VerificationCheckResult'), outcome.verification.result)).toBe(
      true,
    );
  });

  it('missing prepared dependency cannot advertise readiness', async () => {
    const config = makeBaseProfileConfig({
      dependencyMode: 'readonly_cache',
      preparedModuleCachePath: '/var/cache/go-mod',
    });
    const profile = createGoReadinessProfile(config);
    const { fs } = createFakeProbeFs({
      repoRoot: config.repoRoot,
      scratchBaseDir: config.scratchBaseDir,
    });
    const { runner } = createFakeGoRunner({
      listOutcome: {
        kind: 'exited',
        exitCode: 1,
        signal: null,
        stdout: 'go: example.invalid/dep@v1.0.0: module lookup disabled by GOPROXY=off\n',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
        dependencyFailureKind: 'missing_dependency',
      },
    });

    const outcome = await runGoReadinessCheck(config, {
      checkInput: makeSyntheticCheckInput(profile.manifest),
      delegateBoundary: makeProbeDelegate(config, { fs, runner }),
      now: () => new Date('2026-12-21T20:00:00.000Z'),
    });

    expect(outcome.profileResult.status).toBe('unready');
    expect(outcome.profileResult.offer).toBeUndefined();
    expect(outcome.readiness.status).toBe('temporarily_unavailable');
    if (outcome.readiness.status === 'temporarily_unavailable') {
      expect(outcome.readiness.reason).toBe('dependency_unavailable');
    }
    expect(outcome.verification.result.outcome).toBe('unavailable');
    expect(outcome.verification.result.reason).toBe('dependency_unavailable');
    expect(conforms(sharedDefinition('VerificationCheckResult'), outcome.verification.result)).toBe(
      true,
    );
  });

  it('denied cache cannot advertise readiness and does not silently fall back', async () => {
    const verifierCacheDir = makeTempDir('verifier-cache');
    const hostCacheRoot = makeTempDir('host-cache');
    const scratchBaseDir = makeTempDir('scratch');
    const repoRoot = makeTempDir('repo');

    const config = makeBaseProfileConfig({
      repoRoot,
      scratchBaseDir,
      checkoutRoots: [repoRoot],
      toolchain: {
        goVersion: 'go1.26.6',
        goos: 'linux',
        goarch: 'amd64',
        cgoRequired: false,
        buildTags: [],
        extraFlags: ['-mod=readonly'],
        cachePolicy: {
          mode: 'isolated_verifier_persistent',
          verifierCacheDir,
          approvedVerifierCacheDirs: [verifierCacheDir],
          hostCacheRoots: [hostCacheRoot],
          scratchRoots: [scratchBaseDir],
          checkoutRoots: [repoRoot],
        },
      },
    });
    const { fs } = createFakeProbeFs({
      repoRoot,
      scratchBaseDir,
      dirs: [verifierCacheDir],
      nonWritableDirs: [verifierCacheDir],
    });
    const { runner, calls } = createFakeGoRunner({
      goEnvStdout: (spec) =>
        `linux\namd64\n0\n${spec.env.GOMODCACHE ?? '/var/cache/go-mod'}\n${verifierCacheDir}\noff\n`,
    });
    const delegate = makeProbeDelegate(config, { fs, runner });
    const profile = createGoReadinessProfile(config, { delegateBoundary: delegate });

    const outcome = await runGoReadinessCheck(config, {
      checkInput: makeSyntheticCheckInput(profile.manifest),
      delegateBoundary: delegate,
      now: () => new Date('2026-12-21T20:00:00.000Z'),
    });

    expect(outcome.profileResult.status).toBe('unready');
    expect(outcome.profileResult.offer).toBeUndefined();
    expect(outcome.readiness.status).toBe('temporarily_unavailable');
    if (outcome.readiness.status === 'temporarily_unavailable') {
      expect(outcome.readiness.reason).toBe('sandbox_denied');
    }
    expect(calls.some((c) => c.args[0] === 'build')).toBe(false);
    expect(outcome.verification.result.outcome).toBe('unavailable');
    expect(outcome.verification.result.reason).toBe('sandbox_denied');
  });

  it('rejects unapproved nested go.mod without advertising readiness', async () => {
    const config = makeBaseProfileConfig({
      moduleConfig: {
        moduleRoot: 'services/unapproved',
        workspaceMode: 'off',
        approvedModuleRoots: ['.'],
      },
    });

    expect(() => createGoReadinessProfile(config)).toThrow(PostboxError);
    await expect(
      runGoReadinessCheck(config, {
        checkInput: makeSyntheticCheckInput(
          createGoReadinessProfile(makeBaseProfileConfig()).manifest,
        ),
      }),
    ).rejects.toThrow(PostboxError);
  });

  it('CGO required without compiler cannot advertise readiness', async () => {
    const config = makeBaseProfileConfig({
      cCompilerPath: '/usr/bin/missing-cc',
      toolchain: {
        goVersion: 'go1.26.6',
        goos: 'linux',
        goarch: 'amd64',
        cgoRequired: true,
        buildTags: [],
        extraFlags: ['-mod=readonly'],
        cachePolicy: {
          mode: 'trusted_shared_unset',
        },
      },
    });
    const profile = createGoReadinessProfile(config);
    const { fs } = createFakeProbeFs({
      repoRoot: config.repoRoot,
      scratchBaseDir: config.scratchBaseDir,
      executables: ['/usr/local/go/bin/go'],
    });
    const { runner } = createFakeGoRunner({
      goEnvStdout: (spec) =>
        `linux\namd64\n1\n${spec.env.GOMODCACHE ?? '/var/cache/go-mod'}\n/var/cache/go-build\noff\n`,
    });

    const outcome = await runGoReadinessCheck(config, {
      checkInput: makeSyntheticCheckInput(profile.manifest),
      delegateBoundary: makeProbeDelegate(config, { fs, runner }),
      now: () => new Date('2026-12-21T20:00:00.000Z'),
    });

    expect(outcome.profileResult.status).toBe('unready');
    expect(outcome.profileResult.offer).toBeUndefined();
    expect(outcome.readiness.status).toBe('temporarily_unavailable');
    expect(outcome.verification.result.outcome).toBe('unavailable');
    expect(outcome.verification.result.reason).toBe('runtime_unavailable');
  });

  it('approved module builds offline through enforcing delegate and produces ready offer + A2 VerificationCheckResult', async () => {
    const config = makeBaseProfileConfig();
    const { fs, state } = createFakeProbeFs({
      repoRoot: config.repoRoot,
      scratchBaseDir: config.scratchBaseDir,
    });
    const { runner, calls } = createFakeGoRunner({ fsState: state });
    const now = new Date('2026-12-21T20:00:00.000Z');
    const delegate = makeProbeDelegate(config, { fs, runner });

    const profile = createGoReadinessProfile(config, { delegateBoundary: delegate });
    const outcome = await runGoReadinessCheck(config, {
      checkInput: makeSyntheticCheckInput(profile.manifest),
      delegateBoundary: delegate,
      now: () => now,
      ttlMs: 60_000,
    });

    expect(outcome.profileResult.status).toBe('ready');
    expect(outcome.profileResult.isFailClosed).toBe(false);
    expect(outcome.profileResult.offer).toBeDefined();
    expect(outcome.profileResult.offer?.profileDigest).toBe(profile.manifest.profileDigest);
    expect(outcome.profileResult.offer?.inputsDigest).toBe(profile.manifest.inputsDigest);
    expect(outcome.readiness.status).toBe('ready');
    expect(outcome.readiness.failClosed).toBe(false);

    expect(outcome.verification.result.outcome).toBe('pass');
    expect(outcome.verification.result.reason).toBe('verified_pass');
    expect(outcome.verification.classification.isTrustedPass).toBe(true);
    expect(outcome.verification.result.profileDigest).toBe(profile.manifest.profileDigest);
    expect(conforms(sharedDefinition('VerificationCheckResult'), outcome.verification.result)).toBe(
      true,
    );

    expect(outcome.readinessEvidence.toolchainVersion).toBe('go1.26.6');
    expect(outcome.readinessEvidence.goos).toBe('linux');
    expect(outcome.readinessEvidence.goarch).toBe('amd64');
    expect(outcome.readinessEvidence.cgoRequired).toBe(false);
    expect(outcome.readinessEvidence.cacheMode).toBe('trusted_shared_unset');
    expect(outcome.readinessEvidence.moduleRoot).toBe('.');
    expect(outcome.readinessEvidence.workspaceMode).toBe('off');
    expect(outcome.readinessEvidence.moduleDigests.combinedDigest).toMatch(SHA256_HEX);
    expect(outcome.readinessEvidence.probeEvidenceDigest).toMatch(SHA256_HEX);

    const buildCall = calls.find((c) => c.args[0] === 'build');
    expect(buildCall).toBeDefined();
    expect(buildCall?.env.GOTOOLCHAIN).toBe('local');
    expect(buildCall?.env.GOPROXY).toBe('off');
    expect(buildCall?.env.GOSUMDB).toBe('off');
    expect(buildCall?.env.GOMAXPROCS).toBe('2');
    expect('GOCACHE' in (buildCall?.env ?? {})).toBe(false);
    expect(buildCall?.args).toContain('-p');
    expect(buildCall?.args).toContain('2');
  });

  it('rejects stale or tampered manifest digests and loads approved catalog manifests via #79', async () => {
    const config = makeBaseProfileConfig();
    const profile = createGoReadinessProfile(config);
    const manifestDir = makeTempDir('manifests');
    writeFileSync(
      join(manifestDir, 'go-g1.json'),
      JSON.stringify(profile.manifest, null, 2),
      'utf8',
    );

    const loaded = profile.loadManifest(manifestDir, 'go-g1.json');
    expect(loaded.profileDigest).toBe(profile.manifest.profileDigest);

    const tampered: ApprovedProfileManifest = {
      ...profile.manifest,
      profileDigest: computeProfileDigest({
        ...profile.manifest,
        profileVersion: '9.9.9',
      }),
    };
    const { fs, state } = createFakeProbeFs({
      repoRoot: config.repoRoot,
      scratchBaseDir: config.scratchBaseDir,
    });
    const { runner } = createFakeGoRunner({ fsState: state });
    const delegate = makeProbeDelegate(config, { fs, runner });

    await expect(
      runGoReadinessCheck(config, {
        checkInput: makeSyntheticCheckInput(profile.manifest),
        manifest: tampered,
        delegateBoundary: delegate,
      }),
    ).rejects.toThrow(PostboxError);

    await expect(
      runGoReadinessCheck(config, {
        checkInput: makeSyntheticCheckInput(profile.manifest),
        manifestDigest: '0'.repeat(64),
        delegateBoundary: delegate,
      }),
    ).rejects.toThrow(PostboxError);
  });

  it('fails closed as unready when scratch cleanup fails', async () => {
    const config = makeBaseProfileConfig();
    const { fs, state } = createFakeProbeFs({
      repoRoot: config.repoRoot,
      scratchBaseDir: config.scratchBaseDir,
    });
    const { runner } = createFakeGoRunner({ fsState: state });
    const delegate = makeProbeDelegate(config, { fs, runner });
    const profile = createGoReadinessProfile(config, { delegateBoundary: delegate });

    const outcome = await runGoReadinessCheck(config, {
      checkInput: makeSyntheticCheckInput(profile.manifest),
      delegateBoundary: delegate,
      cleanupScratch: () => {
        throw new Error('EACCES cleanup failed');
      },
    });

    expect(outcome.profileResult.status).toBe('unready');
    expect(outcome.profileResult.offer).toBeUndefined();
    expect(outcome.profileResult.diagnosticCode).toBe('scratch_cleanup_failed');
    expect(outcome.readiness.status).toBe('temporarily_unavailable');
    expect(outcome.verification.result.outcome).toBe('unavailable');
    expect(outcome.verification.result.reason).toBe('runtime_unavailable');
    expect(outcome.readinessEvidence.diagnosticCode).toBe('scratch_cleanup_failed');
  });

  it('fails closed when scratch directory is inside checkout root', async () => {
    const repoRoot = makeTempDir('checkout');
    const nestedScratch = join(repoRoot, 'scratch');
    mkdirSync(nestedScratch, { recursive: true });
    const config = makeBaseProfileConfig({
      repoRoot,
      scratchBaseDir: nestedScratch,
      checkoutRoots: [repoRoot],
    });
    const { fs } = createFakeProbeFs({
      repoRoot,
      scratchBaseDir: nestedScratch,
    });
    const { runner, calls } = createFakeGoRunner();
    const delegate = makeProbeDelegate(config, { fs, runner });
    const profile = createGoReadinessProfile(config, { delegateBoundary: delegate });

    const outcome = await runGoReadinessCheck(config, {
      checkInput: makeSyntheticCheckInput(profile.manifest),
      delegateBoundary: delegate,
    });

    expect(outcome.profileResult.status).toBe('unready');
    expect(outcome.profileResult.offer).toBeUndefined();
    expect(outcome.readiness.status).toBe('temporarily_unavailable');
    if (outcome.readiness.status === 'temporarily_unavailable') {
      expect(outcome.readiness.reason).toBe('sandbox_denied');
    }
    expect(calls).toHaveLength(0);
    expect(outcome.verification.result.outcome).toBe('unavailable');
    expect(outcome.verification.evidence.toolExits).toEqual([]);
  });

  it('rejects minimal incomplete wire payload without contradictory ready offer surfaces', async () => {
    const config = makeBaseProfileConfig();
    const profile = createGoReadinessProfile(config);
    const delegate = makeSyntheticDelegateBoundary(async () => ({
      kind: 'exited',
      exitCode: 0,
      signal: null,
      // Minimal payload accepted by #79 defaults but missing explicit outcome/reason.
      stdout: JSON.stringify({
        ready: true,
        evidenceDigest: 'a'.repeat(64),
      }),
      outputTruncated: false,
      timedOut: false,
      reaped: true,
    }));

    const outcome = await runGoReadinessCheck(config, {
      checkInput: makeSyntheticCheckInput(profile.manifest),
      delegateBoundary: delegate,
      now: () => new Date('2026-12-21T20:00:00.000Z'),
    });

    expect(outcome.profileResult.status).toBe('unready');
    expect(outcome.profileResult.offer).toBeUndefined();
    expect(outcome.readiness.status).toBe('temporarily_unavailable');
    expect('offer' in outcome.readiness).toBe(false);
    expect(outcome.readiness.failClosed).toBe(true);
    expect(outcome.verification.result.outcome).not.toBe('pass');
    expect(outcome.verification.classification.isTrustedPass).toBe(false);
    expect(outcome.readinessEvidence.probeEvidenceDigest).toBeUndefined();
    expect(outcome.probeResult).toBeUndefined();
  });

  it('drops invalid freeform wire reason and leaks no marker across serialized results', async () => {
    const marker = 'invalid freeform example marker-xyz';
    const config = makeBaseProfileConfig();
    const profile = createGoReadinessProfile(config);
    const delegate = makeSyntheticDelegateBoundary(async () => ({
      kind: 'exited',
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        ready: false,
        outcome: 'unavailable',
        reason: marker,
        evidenceDigest: 'a'.repeat(64),
      }),
      outputTruncated: false,
      timedOut: false,
      reaped: true,
    }));

    const outcome = await runGoReadinessCheck(config, {
      checkInput: makeSyntheticCheckInput(profile.manifest),
      delegateBoundary: delegate,
      now: () => new Date('2026-12-21T20:00:00.000Z'),
    });

    expect(outcome.profileResult.status).toBe('unready');
    expect(outcome.profileResult.offer).toBeUndefined();
    expect(outcome.readiness.status).toBe('temporarily_unavailable');
    expect('offer' in outcome.readiness).toBe(false);
    expect(outcome.probeResult).toBeUndefined();
    expect(outcome.readinessEvidence.probeEvidenceDigest).toBeUndefined();
    expect(outcome.verification.result.outcome).toBe('unknown');
    expect(JSON.stringify(outcome)).not.toContain(marker);
  });

  it('verifies pinned preparedDepsDigest against observed preparedDepsMetadata and fails closed on missing or stale snapshot', async () => {
    const repoRoot = makeTempDir('prep-repo');
    const { goMod, goSum } = writeSyntheticModule(repoRoot);
    const pinnedMeta = { inventoryVersion: '2026-12-21.1', moduleCount: 3 };
    const staleMeta = { inventoryVersion: '2026-12-20.0', moduleCount: 2 };
    const config = makeBaseProfileConfig({
      repoRoot,
      checkoutRoots: [repoRoot],
      moduleDigests: computeGoModuleDigests({
        goMod,
        goSum,
        preparedDepsMetadata: pinnedMeta,
      }),
    });
    const profile = createGoReadinessProfile(config);
    let delegateCalls = 0;
    const delegate = makeSyntheticDelegateBoundary(async () => {
      delegateCalls += 1;
      return {
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          ready: true,
          outcome: 'pass',
          reason: 'verified_pass',
          evidenceDigest: 'c'.repeat(64),
        }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      };
    });

    // Missing observed preparedDepsMetadata MUST fail closed even with unchanged go.mod/go.sum.
    await expect(
      runGoReadinessCheck(config, {
        checkInput: makeSyntheticCheckInput(profile.manifest),
        delegateBoundary: delegate,
      }),
    ).rejects.toThrow(PostboxError);
    expect(delegateCalls).toBe(0);

    // Stale observed preparedDepsMetadata MUST fail closed even with unchanged go.mod/go.sum.
    await expect(
      runGoReadinessCheck(config, {
        checkInput: makeSyntheticCheckInput(profile.manifest),
        delegateBoundary: delegate,
        preparedDepsMetadata: staleMeta,
      }),
    ).rejects.toThrow(PostboxError);
    expect(delegateCalls).toBe(0);

    // Matching observed preparedDepsMetadata succeeds and yields ready offer + A2 pass.
    const okResult = await runGoReadinessCheck(config, {
      checkInput: makeSyntheticCheckInput(profile.manifest),
      delegateBoundary: delegate,
      preparedDepsMetadata: pinnedMeta,
      now: () => new Date('2026-12-21T20:00:00.000Z'),
    });
    expect(delegateCalls).toBe(1);
    expect(okResult.profileResult.status).toBe('ready');
    expect(okResult.readiness.status).toBe('ready');
    expect(okResult.verification.result.outcome).toBe('pass');
  });

  it('reports unmet real Go host prerequisites honestly when go binary is absent from PATH', () => {
    const emptyDir = makeTempDir('empty-path');
    const prereqs = checkRealGoHostPrerequisites({
      inheritedPath: emptyDir,
      requireCgoCompiler: true,
    });
    expect(prereqs.available).toBe(false);
    expect(prereqs.missing).toContain('go_binary');
    expect(prereqs.missing).toContain('c_compiler');
  });
});

const SMOKE_ENABLED = process.env[GO_G1_REAL_SMOKE_ENV] === '1';

describe.skipIf(!SMOKE_ENABLED)(
  'G1 opt-in trusted local synthetic Go smoke (NOT isolated sandbox acceptance)',
  () => {
    it('compiles a tiny synthetic Go module offline with GOCACHE unset without issuing a production-ready offer', async () => {
      const prereqs = checkRealGoHostPrerequisites();
      if (!prereqs.available) {
        throw new Error(
          `missing real Go smoke prerequisites: ${prereqs.missing.join(', ')} (not a passing proof)`,
        );
      }

      const { goPath, goVersion, goos, goarch, xdgCacheHome, goModCache } = prereqs.details;
      expect(goPath).toBeDefined();
      expect(goVersion).toBeDefined();
      expect(goos).toBeDefined();
      expect(goarch).toBeDefined();
      expect(xdgCacheHome).toBeDefined();
      expect(goModCache).toBeDefined();

      const repoRoot = makeTempDir('synthetic-mod');
      const scratchBaseDir = makeTempDir('smoke-scratch');
      const checkoutRoot = makeTempDir('smoke-checkout');
      const probeBin = join(makeTempDir('smoke-bin'), 'go-g1-probe');
      writeFileSync(probeBin, '#!/bin/sh\nexit 0\n', 'utf8');
      chmodSync(probeBin, 0o700);

      const goMod = `module example.invalid/g1smoke\n\ngo ${goVersion!.replace(/^go/, '')}\n`;
      writeFileSync(join(repoRoot, 'go.mod'), goMod, 'utf8');
      writeFileSync(join(repoRoot, 'go.sum'), '', 'utf8');
      writeFileSync(
        join(repoRoot, 'smoke.go'),
        'package g1smoke\n\nfunc Value() int { return 42 }\n',
        'utf8',
      );

      const matchingConfig: GoReadinessProfileConfig = {
        probeExecutablePath: probeBin,
        goPath: goPath!,
        repoRoot,
        network: 'none',
        moduleConfig: {
          moduleRoot: '.',
          workspaceMode: 'off',
          approvedModuleRoots: ['.'],
        },
        toolchain: {
          goVersion: goVersion!,
          goos: goos!,
          goarch: goarch!,
          cgoRequired: false,
          buildTags: [],
          extraFlags: ['-mod=readonly'],
          cachePolicy: {
            mode: 'trusted_shared_unset',
          },
        },
        dependencyMode: 'readonly_cache',
        preparedModuleCachePath: goModCache!,
        xdgCacheHome,
        selectedPackages: ['./...'],
        moduleDigests: computeGoModuleDigests({
          goMod: readFileSync(join(repoRoot, 'go.mod'), 'utf8'),
          goSum: '',
        }),
        scratchBaseDir,
        checkoutRoots: [checkoutRoot, repoRoot],
        timeoutMs: 20_000,
        maxOutputBytes: 32 * 1024,
        inheritedPath: (process.env.PATH ?? '').split(delimiter).join(delimiter),
      };

      const realRunner = createGoProcessRunner();
      const passResult = await runGoReadinessCheckLocalSmoke(matchingConfig, {
        runner: realRunner,
      });

      expect(passResult.mode).toBe('trusted_local_synthetic_smoke');
      expect(passResult.isolationVerified).toBe(false);
      expect(passResult.offer).toBeUndefined();
      expect(passResult.probeResult.ready).toBe(true);
      expect(passResult.probeResult.outcome).toBe('pass');
      expect(passResult.readinessEvidence.toolchainVersion).toBe(goVersion);
      expect(passResult.readinessEvidence.cacheMode).toBe('trusted_shared_unset');
      expect(passResult.readinessEvidence.probeEvidenceDigest).toMatch(SHA256_HEX);

      const mismatchedResult = await runGoReadinessCheckLocalSmoke(
        {
          ...matchingConfig,
          toolchain: {
            ...matchingConfig.toolchain,
            goVersion: 'go1.0.0-mismatch',
          },
        },
        { runner: realRunner },
      );

      expect(mismatchedResult.mode).toBe('trusted_local_synthetic_smoke');
      expect(mismatchedResult.isolationVerified).toBe(false);
      expect(mismatchedResult.offer).toBeUndefined();
      expect(mismatchedResult.probeResult.ready).toBe(false);
      expect(mismatchedResult.probeResult.diagnosticCode).toBe('toolchain_version_mismatch');
    });
  },
);
