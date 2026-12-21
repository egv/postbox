import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  loadApprovedProfileCatalog,
  probeInstalledProfiles,
  resolveCheckReadinessStatus,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
} from '../../../src/adapters/verification-profiles';
import { sharedDefinition } from '../../../src/contracts/shared';
import { conforms } from '../../../src/contracts/validation';
import type { VerificationCheckInput } from '../../../src/domain/shared';
import { classifyVerificationObservation } from '../../../src/domain/verification';
import {
  DEFAULT_GO_G1_CHECK_ID,
  DEFAULT_GO_G1_EXECUTOR_REF,
  DEFAULT_GO_G1_PROBE_REF,
  DEFAULT_GO_G1_SANDBOX_BOUNDARY_ID,
  DEFAULT_GO_G2_CHECK_ID,
  DEFAULT_GO_G2_EXECUTOR_REF,
  DEFAULT_GO_G2_PROBE_REF,
  DEFAULT_GO_G2_SANDBOX_BOUNDARY_ID,
  DEFAULT_GO_G3_CHECK_ID,
  DEFAULT_GO_G3_EXECUTOR_REF,
  DEFAULT_GO_G3_PROBE_REF,
  DEFAULT_GO_G3_SANDBOX_BOUNDARY_ID,
  DEFAULT_GO_G4_CHECK_ID,
  DEFAULT_GO_G4_EXECUTOR_REF,
  DEFAULT_GO_G4_PROBE_REF,
  DEFAULT_GO_G4_SANDBOX_BOUNDARY_ID,
  DEFAULT_GO_G5_CORE_CHECK_ID,
  DEFAULT_GO_G5_EXECUTOR_REF,
  DEFAULT_GO_G5_FULL_MATRIX_CHECK_ID,
  DEFAULT_GO_G5_PROBE_REF,
  DEFAULT_GO_G5_SANDBOX_BOUNDARY_ID,
  DEFAULT_GO_G6_QUOTE_CHECK_ID,
  DEFAULT_GO_G6_QUOTE_EXECUTOR_REF,
  DEFAULT_GO_G6_QUOTE_PROBE_REF,
  DEFAULT_GO_G6_SANDBOX_BOUNDARY_ID,
  DEFAULT_GO_G6_TAGGED_CHECK_ID,
  DEFAULT_GO_G6_TAGGED_EXECUTOR_REF,
  DEFAULT_GO_G6_TAGGED_PROBE_REF,
  DEFAULT_POSTGRES_VERSION,
  GO_G1_REAL_SMOKE_ENV,
  checkRealGoHostPrerequisites,
  checkRealLiveServicePrerequisites,
  checkRealPostgres176Prerequisites,
  computeGoModuleDigests,
  createGoBusinessProfile,
  createGoCandidateProfile,
  createGoCandidateProfileFromConfig,
  createGoLiveQuoteProfile,
  createGoLiveTaggedProfile,
  createGoMigrationProfile,
  createGoRaceProfile,
  createGoReadinessProfile,
  createGoVerificationPackCatalog,
  discoverRealGoG2Prerequisites,
  runGoBusinessCheck,
  runGoCandidateCheck,
  runGoLiveQuoteCheck,
  runGoLiveTaggedCheck,
  runGoMigrationCheck,
  runGoRaceCheck,
  runGoReadinessCheck,
  runGoReadinessCheckLocalSmoke,
  type EphemeralLiveFixturesAdapter,
  type EphemeralPostgresFixtureAdapter,
  type GoApprovedToolBinding,
  type GoCandidateConfig,
  type GoRaceCheckConfig,
  type GoExecCommandRequest,
  type GoExecRunner,
  type GoLiveFixtureKind,
  type GoToolchainConfig,
  type LiveQuoteRunnerAdapter,
  type MigrationShardRunnerAdapter,
} from '../../../verification-packs/go/index';

const REAL_SMOKE = process.env[GO_G1_REAL_SMOKE_ENV] === '1';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function createFakeExecutable(prefix: string, name: string, body = '#!/bin/sh\nexit 0\n'): string {
  const dir = makeTempDir(prefix);
  const exePath = join(dir, name);
  writeFileSync(exePath, body, { mode: 0o755 });
  return exePath;
}

function makeSyntheticGoRepo(options?: { withRace?: boolean; withCmd?: boolean }) {
  const root = makeTempDir('go-pack-acc-');
  const repoRoot = join(root, 'repo');
  const scratchBaseDir = join(root, 'scratch');
  const sharedCache = join(root, 'shared-cache');
  const modCacheDir = join(root, 'modcache');
  const modDir = join(repoRoot, 'pkg');
  mkdirSync(modDir, { recursive: true });
  mkdirSync(scratchBaseDir, { recursive: true });
  mkdirSync(sharedCache, { recursive: true });
  mkdirSync(modCacheDir, { recursive: true });

  const goMod = 'module example.invalid/packdemo\n\ngo 1.22\n';
  writeFileSync(join(repoRoot, 'go.mod'), goMod);
  writeFileSync(
    join(modDir, 'math.go'),
    'package pkg\n\nfunc Add(a, b int) int { return a + b }\n',
  );
  writeFileSync(
    join(modDir, 'math_test.go'),
    [
      'package pkg',
      '',
      'import "testing"',
      '',
      'func TestAdd(t *testing.T) {',
      '\tif Add(2, 3) != 5 {',
      '\t\tt.Fatalf("unexpected sum")',
      '\t}',
      '}',
      '',
    ].join('\n'),
  );

  if (options?.withRace) {
    writeFileSync(
      join(modDir, 'race_test.go'),
      [
        'package pkg',
        '',
        'import (',
        '\t"sync"',
        '\t"testing"',
        ')',
        '',
        'func TestConcurrentCounter(t *testing.T) {',
        '\tvar count int',
        '\tvar wg sync.WaitGroup',
        '\twg.Add(2)',
        '\tgo func() { defer wg.Done(); for i := 0; i < 1000; i++ { count++ } }()',
        '\tgo func() { defer wg.Done(); for i := 0; i < 1000; i++ { count++ } }()',
        '\twg.Wait()',
        '\t_ = count',
        '}',
        '',
      ].join('\n'),
    );
  } else {
    writeFileSync(
      join(modDir, 'race_test.go'),
      [
        'package pkg',
        '',
        'import (',
        '\t"sync"',
        '\t"sync/atomic"',
        '\t"testing"',
        ')',
        '',
        'func TestConcurrentCounter(t *testing.T) {',
        '\tvar count atomic.Int64',
        '\tvar wg sync.WaitGroup',
        '\twg.Add(2)',
        '\tgo func() { defer wg.Done(); for i := 0; i < 1000; i++ { count.Add(1) } }()',
        '\tgo func() { defer wg.Done(); for i := 0; i < 1000; i++ { count.Add(1) } }()',
        '\twg.Wait()',
        '\tif count.Load() != 2000 { t.Fatalf("unexpected count: %d", count.Load()) }',
        '}',
        '',
      ].join('\n'),
    );
  }

  if (options?.withCmd) {
    const cmdDir = join(repoRoot, 'cmd', 'app');
    mkdirSync(cmdDir, { recursive: true });
    writeFileSync(join(cmdDir, 'main.go'), 'package main\n\nfunc main() {}\n');
  }

  const digests = computeGoModuleDigests({
    goMod,
  });

  return { root, repoRoot, scratchBaseDir, sharedCache, modCacheDir, digests };
}

function makeCheckInput(manifest: ApprovedProfileManifest): VerificationCheckInput {
  return {
    checkId: manifest.checkId,
    profileVersion: manifest.profileVersion,
    profileDigest: manifest.profileDigest,
    policyDigest: 'b'.repeat(64),
    inputDigest: 'c'.repeat(64),
    assignmentGeneration: 1,
    requiredChecksDigest: 'd'.repeat(64),
    stage: 'work',
    target: {
      kind: 'candidate',
      scopeId: 'scope-go-pack-acc',
      runId: 'run-go-pack-acc',
      taskId: 'task-go-pack-acc',
      workAttempt: 0,
      originalProducerMemberId: 'member-worker',
      originalProducerUserId: 'user-worker',
      baseSha: 'a'.repeat(40),
      commitSha: 'e'.repeat(40),
      treeSha: 'f'.repeat(40),
      sourceDigest: '1'.repeat(64),
    },
  };
}

function makeBoundary(
  id: string,
  supportsNetworkModes: readonly ('none' | 'loopback_isolated')[],
  onLaunch: (spec: { executablePath: string; args: readonly string[] }) => {
    ready: boolean;
    outcome: 'pass' | 'unavailable';
    reason: string;
    evidenceDigest?: string;
  },
): ApprovedSandboxBoundary {
  return {
    id,
    supportsNetworkModes,
    enforcesReadOnlyInput: true,
    enforcesDisposableScratchOutsideCheckout: true,
    enforcesNoGitMetadata: true,
    enforcesNoHostCredentials: true,
    maxMemoryMb: 4096,
    maxCpus: 4,
    maxPidsLimit: 512,
    maxOutputBytes: 256 * 1024,
    runBounded: async (spec) => ({
      kind: 'exited',
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(onLaunch(spec)),
      outputTruncated: false,
      timedOut: false,
      reaped: true,
    }),
  };
}

function makeMockGoTestJson(
  pkg: string,
  test: string,
  extra?: { buildTagCheck?: boolean },
): string {
  const events = [
    { Time: '2026-12-21T23:00:00Z', Action: 'start', Package: pkg },
    { Time: '2026-12-21T23:00:00Z', Action: 'run', Package: pkg, Test: test },
    ...(extra?.buildTagCheck
      ? [
          {
            Time: '2026-12-21T23:00:00Z',
            Action: 'output',
            Package: pkg,
            Test: test,
            Output: 'tagged ok\n',
          },
        ]
      : []),
    { Time: '2026-12-21T23:00:00Z', Action: 'pass', Package: pkg, Test: test, Elapsed: 0.01 },
    {
      Time: '2026-12-21T23:00:00Z',
      Action: 'output',
      Package: pkg,
      Output: `ok  \t${pkg}\t0.011s\n`,
    },
    { Time: '2026-12-21T23:00:00Z', Action: 'pass', Package: pkg, Elapsed: 0.011 },
  ];
  return events.map((e) => JSON.stringify(e)).join('\n');
}

function makeMockCatalogSetup() {
  const fixture = makeSyntheticGoRepo({ withCmd: true });
  const goExe = createFakeExecutable('go-pack-acc-go-', 'go');
  const goTool: GoApprovedToolBinding = {
    executablePath: goExe,
    expectedSha256: sha256Hex(readFileSync(goExe)),
    expectedGoVersion: 'go1.26.6',
  };
  const probeExec = createFakeExecutable('go-pack-acc-probe-', 'probe');
  const evidenceDigest = '2'.repeat(64);

  const makePerProbeBoundary = (id: string) =>
    makeBoundary(id, ['none', 'loopback_isolated'], (spec) => {
      if (spec.args[0] === 'g1' || spec.args[0] === 'g2') {
        return {
          ready: true,
          outcome: 'pass',
          reason: 'verified_pass',
          evidenceDigest,
        };
      }
      return {
        ready: false,
        outcome: 'unavailable',
        reason: 'runtime_unavailable',
      };
    });

  const baseToolchain: GoToolchainConfig = {
    goVersion: 'go1.26.6',
    goos: 'linux',
    goarch: 'amd64',
    cgoRequired: false,
    buildTags: [],
    extraFlags: ['-mod=readonly', '-p=2', '-buildvcs=false', '-count=1'],
    cachePolicy: { mode: 'trusted_shared_unset' },
  };

  const raceToolchain: GoToolchainConfig = {
    goVersion: 'go1.26.6',
    goos: 'linux',
    goarch: 'amd64',
    cgoRequired: true,
    buildTags: [],
    extraFlags: ['-race', '-count=1'],
    cachePolicy: { mode: 'trusted_shared_unset' },
  };

  const liveToolchain: GoToolchainConfig = {
    goVersion: 'go1.26.6',
    goos: 'linux',
    goarch: 'amd64',
    cgoRequired: false,
    buildTags: ['integration'],
    extraFlags: ['-mod=readonly', '-p=2', '-buildvcs=false', '-count=1'],
    cachePolicy: { mode: 'trusted_shared_unset' },
  };

  const registry: ApprovedProbeHandlerRegistry = {
    probes: {
      [DEFAULT_GO_G1_PROBE_REF]: { executablePath: probeExec, args: ['g1'] },
      [DEFAULT_GO_G2_PROBE_REF]: { executablePath: probeExec, args: ['g2'] },
      [DEFAULT_GO_G3_PROBE_REF]: { executablePath: probeExec, args: ['g3'] },
      [DEFAULT_GO_G4_PROBE_REF]: { executablePath: probeExec, args: ['g4'] },
      [DEFAULT_GO_G5_PROBE_REF]: { executablePath: probeExec, args: ['g5'] },
      [DEFAULT_GO_G6_TAGGED_PROBE_REF]: { executablePath: probeExec, args: ['g6-tagged'] },
      [DEFAULT_GO_G6_QUOTE_PROBE_REF]: { executablePath: probeExec, args: ['g6-quote'] },
    },
    executors: new Set([
      DEFAULT_GO_G1_EXECUTOR_REF,
      DEFAULT_GO_G2_EXECUTOR_REF,
      DEFAULT_GO_G3_EXECUTOR_REF,
      DEFAULT_GO_G4_EXECUTOR_REF,
      DEFAULT_GO_G5_EXECUTOR_REF,
      DEFAULT_GO_G6_TAGGED_EXECUTOR_REF,
      DEFAULT_GO_G6_QUOTE_EXECUTOR_REF,
    ]),
    sandboxBoundaries: Object.fromEntries(
      [
        ...new Set([
          DEFAULT_GO_G1_SANDBOX_BOUNDARY_ID,
          DEFAULT_GO_G2_SANDBOX_BOUNDARY_ID,
          DEFAULT_GO_G3_SANDBOX_BOUNDARY_ID,
          DEFAULT_GO_G4_SANDBOX_BOUNDARY_ID,
          DEFAULT_GO_G5_SANDBOX_BOUNDARY_ID,
          DEFAULT_GO_G6_SANDBOX_BOUNDARY_ID,
        ]),
      ].map((id) => [id, makePerProbeBoundary(id)]),
    ),
  };

  const pkg = 'example.invalid/packdemo/pkg';
  const g1Config = {
    probeExecutablePath: probeExec,
    network: 'none' as const,
    moduleConfig: {
      workspaceMode: 'off' as const,
      moduleRoot: '.',
      approvedModuleRoots: ['.'],
    },
    repoRoot: fixture.repoRoot,
    goPath: goExe,
    toolchain: baseToolchain,
    dependencyMode: 'readonly_cache' as const,
    preparedModuleCachePath: fixture.modCacheDir,
    xdgCacheHome: fixture.sharedCache,
    selectedPackages: ['./pkg'],
    moduleDigests: fixture.digests,
    scratchBaseDir: fixture.scratchBaseDir,
    checkoutRoots: [fixture.repoRoot],
  };
  const g2Config: GoCandidateConfig = {
    repoRoot: fixture.repoRoot,
    checkoutRoots: [fixture.repoRoot],
    scratchBaseDir: fixture.scratchBaseDir,
    approvedTool: goTool,
    executionBoundary: 'in_boundary_runner',
    xdgCacheHome: fixture.sharedCache,
    toolchain: baseToolchain,
    modules: [
      {
        moduleRoot: '.',
        workspaceMode: 'off',
        moduleDigests: fixture.digests,
        gatePackages: ['./pkg'],
        buildTargets: ['./cmd/app'],
        requiredCases: [{ package: pkg, test: 'TestAdd' }],
      },
    ],
  };
  const g3Config: GoRaceCheckConfig = {
    repoRoot: fixture.repoRoot,
    checkoutRoots: [fixture.repoRoot],
    scratchBaseDir: fixture.scratchBaseDir,
    approvedTool: goTool,
    executionBoundary: 'in_boundary_runner',
    xdgCacheHome: fixture.sharedCache,
    cCompilerPath: '/usr/bin/cc',
    network: 'none',
    moduleConfig: {
      workspaceMode: 'off',
      moduleRoot: '.',
      approvedModuleRoots: ['.'],
    },
    toolchain: raceToolchain,
    selectedPackages: ['./pkg'],
    expectedPackages: [pkg],
    requiredCases: [{ package: pkg, test: 'TestConcurrentCounter' }],
    moduleDigests: fixture.digests,
  };
  const g4Config = {
    repoRoot: fixture.repoRoot,
    checkoutRoots: [fixture.repoRoot],
    scratchBaseDir: fixture.scratchBaseDir,
    network: 'loopback_isolated' as const,
    postgresVersion: DEFAULT_POSTGRES_VERSION,
    shardId: 'shard-01',
    migrationAdapterRef: 'pg-migration-adapter-v1',
    expectedMigrationCount: 2,
    moduleConfig: {
      workspaceMode: 'off' as const,
      moduleRoot: '.',
      approvedModuleRoots: ['.'],
    },
    toolchain: baseToolchain,
    moduleDigests: fixture.digests,
  };
  const g5CoreConfig = {
    repoRoot: fixture.repoRoot,
    checkoutRoots: [fixture.repoRoot],
    scratchBaseDir: fixture.scratchBaseDir,
    mode: 'core' as const,
    coreShards: ['core-a'],
    inventoryRef: 'business-inventory-v1',
    runnerRef: 'business-runner-v1',
    moduleConfig: {
      workspaceMode: 'off' as const,
      moduleRoot: '.',
      approvedModuleRoots: ['.'],
    },
    moduleDigests: fixture.digests,
    toolchain: baseToolchain,
  };
  const g5FullConfig = {
    mode: 'full_matrix' as const,
    inventoryRef: 'business-inventory-v1',
    runnerRef: 'business-runner-v1',
    moduleConfig: {
      workspaceMode: 'off' as const,
      moduleRoot: '.',
      approvedModuleRoots: ['.'],
    },
    moduleDigests: fixture.digests,
    toolchain: baseToolchain,
  };
  const g6TaggedConfig = {
    repoRoot: fixture.repoRoot,
    checkoutRoots: [fixture.repoRoot],
    scratchBaseDir: fixture.scratchBaseDir,
    approvedTool: goTool,
    executionBoundary: 'in_boundary_runner' as const,
    xdgCacheHome: fixture.sharedCache,
    network: 'loopback_isolated' as const,
    moduleConfig: {
      workspaceMode: 'off' as const,
      moduleRoot: '.',
      approvedModuleRoots: ['.'],
    },
    toolchain: liveToolchain,
    selectedPackages: ['./pkg'],
    expectedPackages: [pkg],
    requiredCases: [{ package: pkg, test: 'TestAdd' }],
    moduleDigests: fixture.digests,
    pinnedFixtureVersions: { db: '17.6', auth: '1.0.0', routing: '1.0.0' },
  };
  const g6QuoteConfig = {
    repoRoot: fixture.repoRoot,
    checkoutRoots: [fixture.repoRoot],
    scratchBaseDir: fixture.scratchBaseDir,
    approvedTool: goTool,
    executionBoundary: 'in_boundary_runner' as const,
    xdgCacheHome: fixture.sharedCache,
    network: 'loopback_isolated' as const,
    moduleConfig: {
      workspaceMode: 'off' as const,
      moduleRoot: '.',
      approvedModuleRoots: ['.'],
    },
    toolchain: liveToolchain,
    selectedPackages: ['./pkg'],
    quoteCases: ['quote-basic'],
    moduleDigests: fixture.digests,
    pinnedFixtureVersions: { db: '17.6', auth: '1.0.0', routing: '1.0.0' },
  };

  const moduleConfig = {
    workspaceMode: 'off' as const,
    moduleRoot: '.',
    approvedModuleRoots: ['.'],
  };

  const catalog = createGoVerificationPackCatalog({
    registry,
    g1: g1Config,
    g2: g2Config,
    g3: g3Config,
    g4: g4Config,
    g5: [g5CoreConfig, g5FullConfig],
    g6Tagged: g6TaggedConfig,
    g6Quote: g6QuoteConfig,
  });

  return {
    fixture,
    goExe,
    goTool,
    probeExec,
    registry,
    catalog,
    baseToolchain,
    raceToolchain,
    liveToolchain,
    moduleConfig,
    g1Config,
    g2Config,
    g3Config,
    g4Config,
    g5CoreConfig,
    g5FullConfig,
    g6TaggedConfig,
    g6QuoteConfig,
  };
}

describe('Go verification pack combined acceptance (G1–G6 portable)', () => {
  it('exposes clean opt-in exports for all G1–G6 builders, runners, and prerequisite checkers', () => {
    expect(typeof createGoVerificationPackCatalog).toBe('function');
    expect(typeof createGoReadinessProfile).toBe('function');
    expect(typeof createGoCandidateProfile).toBe('function');
    expect(typeof createGoRaceProfile).toBe('function');
    expect(typeof createGoMigrationProfile).toBe('function');
    expect(typeof createGoBusinessProfile).toBe('function');
    expect(typeof createGoLiveTaggedProfile).toBe('function');
    expect(typeof createGoLiveQuoteProfile).toBe('function');
    expect(typeof runGoReadinessCheck).toBe('function');
    expect(typeof runGoCandidateCheck).toBe('function');
    expect(typeof runGoRaceCheck).toBe('function');
    expect(typeof runGoMigrationCheck).toBe('function');
    expect(typeof runGoBusinessCheck).toBe('function');
    expect(typeof runGoLiveTaggedCheck).toBe('function');
    expect(typeof runGoLiveQuoteCheck).toBe('function');
    expect(typeof checkRealGoHostPrerequisites).toBe('function');
    expect(typeof discoverRealGoG2Prerequisites).toBe('function');
    expect(typeof checkRealPostgres176Prerequisites).toBe('function');
    expect(typeof checkRealLiveServicePrerequisites).toBe('function');
  });

  it('loads the full G1–G6 catalog via #79 core APIs and keeps specialist unavailability separate from green G1/G2', async () => {
    const { catalog, registry } = makeMockCatalogSetup();
    const manifestDir = makeTempDir('go-pack-manifests-');

    const expectedIds = [
      DEFAULT_GO_G1_CHECK_ID,
      DEFAULT_GO_G2_CHECK_ID,
      DEFAULT_GO_G3_CHECK_ID,
      DEFAULT_GO_G4_CHECK_ID,
      DEFAULT_GO_G5_CORE_CHECK_ID,
      DEFAULT_GO_G5_FULL_MATRIX_CHECK_ID,
      DEFAULT_GO_G6_TAGGED_CHECK_ID,
      DEFAULT_GO_G6_QUOTE_CHECK_ID,
    ].sort();

    expect(catalog.manifests.map((m) => m.checkId)).toEqual(expectedIds);
    expect(Object.keys(catalog.manifestFiles)).toHaveLength(expectedIds.length);

    for (const [fileName, json] of Object.entries(catalog.manifestFiles)) {
      writeFileSync(join(manifestDir, fileName), json, 'utf8');
    }

    const loaded = loadApprovedProfileCatalog(manifestDir, registry);
    expect([...loaded.keys()].sort()).toEqual(expectedIds);
    for (const manifest of catalog.manifests) {
      const fromDisk = loaded.get(manifest.checkId);
      expect(fromDisk?.profileDigest).toBe(manifest.profileDigest);
      expect(fromDisk?.inputsDigest).toBe(manifest.inputsDigest);
    }

    const now = new Date('2026-12-21T23:30:00.000Z');
    const probeResults = await probeInstalledProfiles(loaded, registry, { now: () => now });

    // Base G1/G2 checks are ready.
    for (const baseId of [DEFAULT_GO_G1_CHECK_ID, DEFAULT_GO_G2_CHECK_ID]) {
      expect(probeResults.get(baseId), baseId).toMatchObject({
        status: 'ready',
        reason: 'verified_pass',
      });
      const res = resolveCheckReadinessStatus(baseId, loaded, probeResults, { now });
      expect(res.status, baseId).toBe('ready');
      expect(res.failClosed, baseId).toBe(false);
    }

    // Specialist G3/G4/G5/G6 checks remain waitably unavailable, never masked or passed.
    for (const specId of [
      DEFAULT_GO_G3_CHECK_ID,
      DEFAULT_GO_G4_CHECK_ID,
      DEFAULT_GO_G5_CORE_CHECK_ID,
      DEFAULT_GO_G5_FULL_MATRIX_CHECK_ID,
      DEFAULT_GO_G6_TAGGED_CHECK_ID,
      DEFAULT_GO_G6_QUOTE_CHECK_ID,
    ]) {
      const res = resolveCheckReadinessStatus(specId, loaded, probeResults, { now });
      expect(res.status, specId).toBe('temporarily_unavailable');
      if (res.status !== 'ready') {
        expect(res.waitable, specId).toBe(true);
      }
      expect(res.failClosed, specId).toBe(true);
    }

    // Unknown checkId is unconfigured_profile (not waitable, fail closed).
    const unknown = resolveCheckReadinessStatus('go.unknown-check', loaded, probeResults, { now });
    expect(unknown.status).toBe('unconfigured_profile');
    if (unknown.status !== 'ready') {
      expect(unknown.waitable).toBe(false);
    }
    expect(unknown.failClosed).toBe(true);
  });

  it('rejects empty catalogs, duplicate checkIds, and registries missing required refs', () => {
    const { registry, baseToolchain, fixture, moduleConfig } = makeMockCatalogSetup();

    expect(() => createGoVerificationPackCatalog({ registry })).toThrow(/at least one/i);

    const { g2Config, g3Config } = makeMockCatalogSetup();
    expect(() =>
      createGoVerificationPackCatalog({
        registry,
        g2: g2Config,
        g3: {
          ...g3Config,
          checkId: DEFAULT_GO_G2_CHECK_ID,
        },
      }),
    ).toThrow();

    expect(() =>
      createGoVerificationPackCatalog({
        registry,
        g5: [
          {
            mode: 'core',
            checkId: 'go.g5-dup',
            coreShards: ['core-a'],
            inventoryRef: 'inv',
            runnerRef: 'run',
            moduleConfig,
            moduleDigests: fixture.digests,
            toolchain: baseToolchain,
          },
          {
            mode: 'full_matrix',
            checkId: 'go.g5-dup',
            inventoryRef: 'inv',
            runnerRef: 'run',
            moduleConfig,
            moduleDigests: fixture.digests,
            toolchain: baseToolchain,
          },
        ],
      }),
    ).toThrow(/duplicate checkId/i);

    const incompleteRegistry: ApprovedProbeHandlerRegistry = {
      probes: {},
      executors: new Set(),
      sandboxBoundaries: {},
    };
    expect(() =>
      createGoVerificationPackCatalog({
        registry: incompleteRegistry,
        g2: g2Config,
      }),
    ).toThrow();
  });

  it('enforces single trusted registry source of truth for G1 catalog probing and rejects boundary overrides or mismatched probe executables', async () => {
    const setup = makeMockCatalogSetup();
    const otherProbeExec = createFakeExecutable('go-pack-acc-other-probe-', 'probe');
    const delegateBoundary = makeBoundary(DEFAULT_GO_G1_SANDBOX_BOUNDARY_ID, ['none'], () => ({
      ready: false,
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
    }));

    // Conflicting/unsupported g1BoundaryOptions must be rejected rather than silently dropped.
    expect(() =>
      createGoVerificationPackCatalog({
        registry: setup.registry,
        g1: setup.g1Config,
        g1BoundaryOptions: { delegateBoundary },
      } as Parameters<typeof createGoVerificationPackCatalog>[0]),
    ).toThrow(/g1BoundaryOptions|boundary override/i);

    // Mismatched registry probe executablePath vs g1.probeExecutablePath must be rejected.
    const mismatchedRegistry: ApprovedProbeHandlerRegistry = {
      ...setup.registry,
      probes: {
        ...setup.registry.probes,
        [DEFAULT_GO_G1_PROBE_REF]: { executablePath: otherProbeExec, args: ['g1'] },
      },
    };
    expect(() =>
      createGoVerificationPackCatalog({
        registry: mismatchedRegistry,
        g1: setup.g1Config,
      }),
    ).toThrow(/executablePath|probe binding|mismatch/i);

    // Explicit denial via catalog.registry returns unready/temporarily_unavailable.
    const denyBoundary = vi.fn(async () => ({
      kind: 'exited' as const,
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        ready: false,
        outcome: 'unavailable',
        reason: 'runtime_unavailable',
      }),
      outputTruncated: false,
      timedOut: false,
      reaped: true,
    }));
    const denyRegistry: ApprovedProbeHandlerRegistry = {
      probes: {
        [DEFAULT_GO_G1_PROBE_REF]: { executablePath: setup.probeExec, args: ['g1'] },
      },
      executors: new Set([DEFAULT_GO_G1_EXECUTOR_REF]),
      sandboxBoundaries: {
        [DEFAULT_GO_G1_SANDBOX_BOUNDARY_ID]: {
          ...makeBoundary(DEFAULT_GO_G1_SANDBOX_BOUNDARY_ID, ['none'], () => ({
            ready: false,
            outcome: 'unavailable',
            reason: 'runtime_unavailable',
          })),
          runBounded: denyBoundary,
        },
      },
    };
    const denyCatalog = createGoVerificationPackCatalog({
      registry: denyRegistry,
      g1: setup.g1Config,
    });
    const denyDir = makeTempDir('go-pack-g1-deny-');
    for (const [fileName, json] of Object.entries(denyCatalog.manifestFiles)) {
      writeFileSync(join(denyDir, fileName), json, 'utf8');
    }
    const denyLoaded = loadApprovedProfileCatalog(denyDir, denyCatalog.registry);
    const now = new Date('2026-12-21T23:30:00.000Z');
    const denyProbes = await probeInstalledProfiles(denyLoaded, denyCatalog.registry, {
      now: () => now,
    });
    expect(denyBoundary).toHaveBeenCalledTimes(1);
    expect(denyProbes.get(DEFAULT_GO_G1_CHECK_ID)).toMatchObject({
      status: 'unready',
      outcome: 'unavailable',
    });
    const denyResolution = resolveCheckReadinessStatus(
      DEFAULT_GO_G1_CHECK_ID,
      denyLoaded,
      denyProbes,
      { now },
    );
    expect(denyResolution.status).toBe('temporarily_unavailable');
    expect(denyResolution.failClosed).toBe(true);

    // Ready control via catalog.registry returns ready/verified_pass.
    const readyDir = makeTempDir('go-pack-g1-ready-');
    for (const [fileName, json] of Object.entries(setup.catalog.manifestFiles)) {
      writeFileSync(join(readyDir, fileName), json, 'utf8');
    }
    const readyLoaded = loadApprovedProfileCatalog(readyDir, setup.catalog.registry);
    const readyProbes = await probeInstalledProfiles(readyLoaded, setup.catalog.registry, {
      now: () => now,
    });
    expect(readyProbes.get(DEFAULT_GO_G1_CHECK_ID)).toMatchObject({
      status: 'ready',
      reason: 'verified_pass',
    });
    const readyResolution = resolveCheckReadinessStatus(
      DEFAULT_GO_G1_CHECK_ID,
      readyLoaded,
      readyProbes,
      { now },
    );
    expect(readyResolution.status).toBe('ready');
    expect(readyResolution.failClosed).toBe(false);
  });

  it('rejects malformed or non-object registries and incomplete G2/G3 catalog configurations', () => {
    const setup = makeMockCatalogSetup();

    for (const badRegistry of [
      undefined,
      null,
      false,
      0,
      'registry',
      [],
      {},
      { probes: null, executors: new Set(), sandboxBoundaries: {} },
      { probes: {}, executors: [], sandboxBoundaries: {} },
      { probes: {}, executors: new Set(), sandboxBoundaries: null },
    ]) {
      expect(
        () =>
          createGoVerificationPackCatalog({
            registry: badRegistry as unknown as ApprovedProbeHandlerRegistry,
            g2: setup.g2Config,
          }),
        `registry=${String(badRegistry)}`,
      ).toThrow();
    }

    // Incomplete G2 config (empty modules / non-runnable profile config) must be rejected.
    expect(() =>
      createGoVerificationPackCatalog({
        registry: setup.registry,
        g2: {
          ...setup.g2Config,
          modules: [],
        },
      }),
    ).toThrow(/modules/i);

    expect(() =>
      createGoVerificationPackCatalog({
        registry: setup.registry,
        g2: {
          network: 'none',
          executionBoundary: 'in_boundary_runner',
          moduleConfig: setup.moduleConfig,
          toolchain: setup.baseToolchain,
          moduleDigests: setup.fixture.digests,
          selectedPackages: ['./pkg'],
        } as unknown as GoCandidateConfig,
      }),
    ).toThrow(/modules/i);

    // Incomplete G3 config (missing or empty expectedPackages) must be rejected.
    expect(() =>
      createGoVerificationPackCatalog({
        registry: setup.registry,
        g3: {
          ...setup.g3Config,
          expectedPackages: [],
        },
      }),
    ).toThrow(/expectedPackages/i);

    expect(() =>
      createGoVerificationPackCatalog({
        registry: setup.registry,
        g3: {
          network: 'none',
          moduleConfig: setup.moduleConfig,
          toolchain: setup.raceToolchain,
          selectedPackages: ['./pkg'],
          moduleDigests: setup.fixture.digests,
        } as unknown as GoRaceCheckConfig,
      }),
    ).toThrow(/expectedPackages/i);
  });

  it('rejects malformed referenced sandboxBoundaries descriptors at catalog assembly while leaving absent or empty-mode boundaries to #79', async () => {
    const setup = makeMockCatalogSetup();
    const boundaryId = DEFAULT_GO_G1_SANDBOX_BOUNDARY_ID;
    const baseBoundary = setup.registry.sandboxBoundaries[boundaryId]!;
    const makeWithBoundary = (boundary: unknown): ApprovedProbeHandlerRegistry => ({
      probes: {
        [DEFAULT_GO_G1_PROBE_REF]: setup.registry.probes[DEFAULT_GO_G1_PROBE_REF]!,
        [DEFAULT_GO_G2_PROBE_REF]: setup.registry.probes[DEFAULT_GO_G2_PROBE_REF]!,
      },
      executors: new Set([DEFAULT_GO_G1_EXECUTOR_REF, DEFAULT_GO_G2_EXECUTOR_REF]),
      sandboxBoundaries: {
        [boundaryId]: boundary as ApprovedSandboxBoundary,
      },
    });

    const malformedCases: ReadonlyArray<[string, unknown]> = [
      ['null', null],
      ['string-modes', { ...baseBoundary, supportsNetworkModes: 'not-none' }],
      ['null-modes', { ...baseBoundary, supportsNetworkModes: null }],
      ['unknown-mode-token', { ...baseBoundary, supportsNetworkModes: ['none', 'bogus'] }],
      ['string-maxCpus', { ...baseBoundary, maxCpus: '4' }],
      ['infinite-maxMemoryMb', { ...baseBoundary, maxMemoryMb: Number.POSITIVE_INFINITY }],
      ['nan-maxPidsLimit', { ...baseBoundary, maxPidsLimit: Number.NaN }],
      ['zero-maxOutputBytes', { ...baseBoundary, maxOutputBytes: 0 }],
      ['non-boolean-flag', { ...baseBoundary, enforcesNoHostCredentials: 'true' }],
      ['missing-runBounded', { ...baseBoundary, runBounded: 'nope' }],
    ];

    for (const [label, badBoundary] of malformedCases) {
      expect(
        () =>
          createGoVerificationPackCatalog({
            registry: makeWithBoundary(badBoundary),
            g1: setup.g1Config,
            g2: setup.g2Config,
          }),
        label,
      ).toThrow(/sandbox boundar/i);
    }

    // Valid-but-insufficient control: empty supportsNetworkModes array passes assembly,
    // dispatches zero launches, and resolves both G1 and G2 as temporarily_unavailable.
    const emptyModesRun = vi.fn(baseBoundary.runBounded);
    const emptyModesRegistry = makeWithBoundary({
      ...baseBoundary,
      supportsNetworkModes: [],
      runBounded: emptyModesRun,
    });
    const emptyModesCatalog = createGoVerificationPackCatalog({
      registry: emptyModesRegistry,
      g1: setup.g1Config,
      g2: setup.g2Config,
    });
    const emptyDir = makeTempDir('go-pack-empty-modes-');
    for (const [fileName, json] of Object.entries(emptyModesCatalog.manifestFiles)) {
      writeFileSync(join(emptyDir, fileName), json, 'utf8');
    }
    const now = new Date('2026-12-21T23:30:00.000Z');
    const emptyLoaded = loadApprovedProfileCatalog(emptyDir, emptyModesCatalog.registry);
    const emptyProbes = await probeInstalledProfiles(emptyLoaded, emptyModesCatalog.registry, {
      now: () => now,
    });
    expect(emptyModesRun).toHaveBeenCalledTimes(0);
    for (const id of [DEFAULT_GO_G1_CHECK_ID, DEFAULT_GO_G2_CHECK_ID]) {
      expect(resolveCheckReadinessStatus(id, emptyLoaded, emptyProbes, { now }).status, id).toBe(
        'temporarily_unavailable',
      );
    }

    // Genuinely absent boundary entry also passes assembly and resolves unavailable with zero launches.
    const absentRegistry: ApprovedProbeHandlerRegistry = {
      probes: {
        [DEFAULT_GO_G1_PROBE_REF]: setup.registry.probes[DEFAULT_GO_G1_PROBE_REF]!,
        [DEFAULT_GO_G2_PROBE_REF]: setup.registry.probes[DEFAULT_GO_G2_PROBE_REF]!,
      },
      executors: new Set([DEFAULT_GO_G1_EXECUTOR_REF, DEFAULT_GO_G2_EXECUTOR_REF]),
      sandboxBoundaries: {},
    };
    const absentCatalog = createGoVerificationPackCatalog({
      registry: absentRegistry,
      g1: setup.g1Config,
      g2: setup.g2Config,
    });
    const absentDir = makeTempDir('go-pack-absent-boundary-');
    for (const [fileName, json] of Object.entries(absentCatalog.manifestFiles)) {
      writeFileSync(join(absentDir, fileName), json, 'utf8');
    }
    const absentLoaded = loadApprovedProfileCatalog(absentDir, absentCatalog.registry);
    const absentProbes = await probeInstalledProfiles(absentLoaded, absentCatalog.registry, {
      now: () => now,
    });
    for (const id of [DEFAULT_GO_G1_CHECK_ID, DEFAULT_GO_G2_CHECK_ID]) {
      expect(resolveCheckReadinessStatus(id, absentLoaded, absentProbes, { now }).status, id).toBe(
        'temporarily_unavailable',
      );
    }
  });

  it('validates every G1–G6 VerificationCheckResult using the same disk-loaded catalog manifests against #79 A2 schema and classifyVerificationObservation', async () => {
    const {
      fixture,
      registry,
      catalog,
      g1Config,
      g2Config,
      g3Config,
      g4Config,
      g5CoreConfig,
      g6TaggedConfig,
      g6QuoteConfig,
    } = makeMockCatalogSetup();

    const manifestDir = makeTempDir('go-pack-a2-manifests-');
    for (const [fileName, json] of Object.entries(catalog.manifestFiles)) {
      writeFileSync(join(manifestDir, fileName), json, 'utf8');
    }
    const loaded = loadApprovedProfileCatalog(manifestDir, registry);

    const requireLoaded = (checkId: string): ApprovedProfileManifest => {
      const manifest = loaded.get(checkId);
      if (!manifest) {
        throw new Error(`missing disk-loaded manifest for ${checkId}`);
      }
      return manifest;
    };

    const pkg = 'example.invalid/packdemo/pkg';
    const assertValidResult = (
      label: string,
      bundle: {
        result: unknown;
        classification: { isTrustedPass: boolean; isRetryableUnavailable: boolean };
      },
      expectedOutcome: 'pass' | 'unavailable',
    ) => {
      expect(conforms(sharedDefinition('VerificationCheckResult'), bundle.result), label).toBe(
        true,
      );
      const classified = classifyVerificationObservation({
        ...(bundle.result as Record<string, unknown>),
        trusted: true,
      });
      expect(classified.outcome, label).toBe(expectedOutcome);
      expect(bundle.classification.isTrustedPass, label).toBe(expectedOutcome === 'pass');
      expect(bundle.classification.isRetryableUnavailable, label).toBe(
        expectedOutcome === 'unavailable',
      );
      expect(classified.isTrustedPass, label).toBe(expectedOutcome === 'pass');
      expect(classified.isRetryableUnavailable, label).toBe(expectedOutcome === 'unavailable');
    };

    // G1 readiness (disk-loaded catalog manifest)
    const g1Manifest = requireLoaded(DEFAULT_GO_G1_CHECK_ID);
    const g1Res = await runGoReadinessCheck(g1Config, {
      checkInput: makeCheckInput(g1Manifest),
      manifest: g1Manifest,
      delegateBoundary: makeBoundary(DEFAULT_GO_G1_SANDBOX_BOUNDARY_ID, ['none'], () => ({
        ready: true,
        outcome: 'pass',
        reason: 'verified_pass',
        evidenceDigest: '3'.repeat(64),
      })),
    });
    assertValidResult('G1', g1Res.verification, 'pass');

    // G2 candidate (disk-loaded catalog manifest + mock in-boundary runner)
    const g2Manifest = requireLoaded(DEFAULT_GO_G2_CHECK_ID);
    const g2MockRunner: GoExecRunner = {
      run: vi.fn(async (req: GoExecCommandRequest) => {
        let stdout = '';
        if (req.subcommand === 'version') stdout = 'go version go1.26.6 linux/amd64\n';
        else if (req.subcommand === 'list')
          stdout = `${pkg}\tpkg\t${join(fixture.repoRoot, 'pkg')}\tmath.go\tmath_test.go\t\n`;
        else if (req.subcommand === 'test') stdout = makeMockGoTestJson(pkg, 'TestAdd');
        return {
          kind: 'exited' as const,
          exitCode: 0,
          signal: null,
          stdout,
          stderr: '',
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      }),
    };
    const g2Res = await runGoCandidateCheck(makeCheckInput(g2Manifest), g2Config, {
      changedPaths: ['pkg/math.go'],
      manifest: g2Manifest,
      runner: g2MockRunner,
    });
    assertValidResult('G2', g2Res.overall, 'pass');

    // G3 race (disk-loaded catalog manifest; specialist unavailable when CGO disabled)
    const g3Manifest = requireLoaded(DEFAULT_GO_G3_CHECK_ID);
    const g3Res = await runGoRaceCheck(makeCheckInput(g3Manifest), g3Config, {
      runner: g2MockRunner,
      cgoEnabledOverride: '0',
    });
    assertValidResult('G3-unavailable', g3Res.verification, 'unavailable');

    // G4 migrations (disk-loaded catalog manifest)
    const g4Manifest = requireLoaded(DEFAULT_GO_G4_CHECK_ID);
    const fixtureAdapter: EphemeralPostgresFixtureAdapter = {
      adapterRef: 'pg-migration-adapter-v1',
      start: async () => ({
        status: 'started',
        exitCode: 0,
        handle: {
          fixtureId: 'pg-1',
          endpoint: { kind: 'tcp', host: '127.0.0.1', port: 54321 },
          dsn: 'postgres://test@127.0.0.1:54321/testdb?sslmode=disable',
          detectedVersion: DEFAULT_POSTGRES_VERSION,
          ready: true,
        },
      }),
      probeReadiness: async () => ({
        version: DEFAULT_POSTGRES_VERSION,
        ready: true,
        exitCode: 0,
      }),
      teardown: async () => ({ cleanedUp: true, exitCode: 0 }),
    };
    const migrationRunner: MigrationShardRunnerAdapter = {
      adapterRef: 'pg-migration-adapter-v1',
      runShard: async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        reaped: true,
        outputTruncated: false,
        stdout: 'ok\n',
        stderr: '',
        validation: {
          valid: true,
          expectedCount: 2,
          appliedCount: 2,
        },
      }),
    };
    const g4Res = await runGoMigrationCheck(makeCheckInput(g4Manifest), g4Config, {
      fixtureAdapter,
      migrationRunner,
      manifest: g4Manifest,
    });
    assertValidResult('G4', g4Res.overall, 'pass');

    // G5 business (disk-loaded catalog manifest)
    const g5Manifest = requireLoaded(DEFAULT_GO_G5_CORE_CHECK_ID);
    const g5Res = await runGoBusinessCheck(makeCheckInput(g5Manifest), g5CoreConfig, {
      inventoryAdapter: {
        inventoryRef: 'business-inventory-v1',
        listInventory: async () => ({
          status: 'ok',
          exitCode: 0,
          reaped: true,
          shards: [{ shardId: 'core-a', isCore: true, expectedScenarios: ['scenario-1'] }],
        }),
      },
      runnerAdapter: {
        runnerRef: 'business-runner-v1',
        runShard: async () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'ok\n',
          stderr: '',
          scenarios: [{ id: 'scenario-1', status: 'passed' }],
          report: { valid: true },
        }),
      },
      expectedManifest: g5Manifest,
    });
    assertValidResult('G5', g5Res.overall, 'pass');

    // G6 tagged & quote (disk-loaded catalog manifests)
    const g6Fixtures: EphemeralLiveFixturesAdapter = {
      start: async (kind: GoLiveFixtureKind) => ({
        kind,
        identity: `${kind}-1`,
        version: kind === 'db' ? '17.6' : '1.0.0',
        healthy: true,
        endpoint:
          kind === 'db'
            ? 'postgres://127.0.0.1:55432/synthetic_test'
            : kind === 'auth'
              ? 'http://127.0.0.1:55080/issuer'
              : 'http://127.0.0.1:55090/route',
      }),
      checkHealth: async (handle) => ({ healthy: true, version: handle.version }),
      stop: async () => {},
    };
    const g6TaggedManifest = requireLoaded(DEFAULT_GO_G6_TAGGED_CHECK_ID);
    const g6TaggedRunner: GoExecRunner = {
      run: vi.fn(async (req: GoExecCommandRequest) => ({
        kind: 'exited' as const,
        exitCode: 0,
        signal: null,
        stdout:
          req.subcommand === 'version'
            ? 'go version go1.26.6 linux/amd64\n'
            : makeMockGoTestJson(pkg, 'TestAdd', { buildTagCheck: true }),
        stderr: '',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      })),
    };
    const g6TaggedRes = await runGoLiveTaggedCheck(
      makeCheckInput(g6TaggedManifest),
      g6TaggedConfig,
      {
        fixtures: g6Fixtures,
        fixtureSessionBinder: {
          bindSession: async () => g6TaggedRunner,
        },
      },
    );
    assertValidResult('G6-tagged', g6TaggedRes.verification, 'pass');

    const g6QuoteManifest = requireLoaded(DEFAULT_GO_G6_QUOTE_CHECK_ID);
    const quoteRunner: LiveQuoteRunnerAdapter = {
      runQuotes: async () => ({
        exitCode: 0,
        signal: null,
        cases: [{ caseId: 'quote-basic', passed: true }],
        outputTruncated: false,
        timedOut: false,
      }),
    };
    const g6QuoteRes = await runGoLiveQuoteCheck(makeCheckInput(g6QuoteManifest), g6QuoteConfig, {
      fixtures: g6Fixtures,
      quoteRunner,
    });
    assertValidResult('G6-quote', g6QuoteRes.verification, 'pass');
  });

  it('recursively audits all files across both trees for private strings, user paths, personal hostnames, credentials, and non-regular entries', () => {
    // Construct forbidden patterns indirectly so this audit file never embeds literals it forbids.
    const forbidden: ReadonlyArray<{ label: string; pattern: RegExp }> = [
      { label: 'private-project-name', pattern: new RegExp(['oro', 'bas'].join(''), 'i') },
      { label: 'macos-user-path', pattern: new RegExp(['/Us', 'ers/'].join('')) },
      { label: 'linux-user-path', pattern: new RegExp(['/ho', 'me/'].join('')) },
      {
        label: 'personal-hostname',
        pattern: new RegExp(
          [
            '\\.(?:lo',
            'cal|home\\.arpa)\\b|',
            '\\b(?:mac',
            'book|im',
            'ac|lap',
            'top|desk',
            'top)-[a-z0-9-]+',
          ].join(''),
          'i',
        ),
      },
      { label: 'github-pat', pattern: new RegExp(['gh', 'p_[A-Za-z0-9]{20,}'].join('')) },
      { label: 'aws-key-id', pattern: new RegExp(['AK', 'IA[0-9A-Z]{16}'].join('')) },
      {
        label: 'private-key-header',
        pattern: new RegExp(['-----BEGIN ', '(?:RSA |EC |OPENSSH )?PRIVATE KEY-----'].join('')),
      },
    ];

    const scanTree = (absRoot: string, relRoot: string): { scanned: number; hits: string[] } => {
      const hits: string[] = [];
      let scanned = 0;

      const rootStat = lstatSync(absRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return { scanned: 0, hits: [`${relRoot}: root-not-real-directory`] };
      }

      const walk = (dirPath: string, relPrefix: string) => {
        const entries = readdirSync(dirPath).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const name of entries) {
          const entryAbs = join(dirPath, name);
          const entryRel = `${relPrefix}/${name}`;
          const stat = lstatSync(entryAbs);
          if (stat.isSymbolicLink()) {
            hits.push(`${entryRel}: symlink-not-allowed`);
            continue;
          }
          if (stat.isDirectory()) {
            walk(entryAbs, entryRel);
            continue;
          }
          if (!stat.isFile()) {
            hits.push(`${entryRel}: non-regular-entry`);
            continue;
          }
          scanned += 1;
          const text = readFileSync(entryAbs, 'utf8');
          for (const rule of forbidden) {
            if (rule.pattern.test(text)) {
              // Never echo matched content in diagnostics.
              hits.push(`${entryRel}: matched ${rule.label}`);
            }
          }
        }
      };

      walk(absRoot, relRoot);
      return { scanned, hits };
    };

    // Synthetic self-test: nested non-TS marker, personal hostname, and symlink must all fail closed without echoing raw text.
    const syntheticRoot = makeTempDir('go-pack-hygiene-');
    const nestedDir = join(syntheticRoot, 'nested', 'sub');
    mkdirSync(nestedDir, { recursive: true });
    const markerValue = ['oro', 'bas'].join('');
    const hostValue = ['dev-machine', '.lo', 'cal'].join('');
    const targetFile = join(nestedDir, 'notes.txt');
    const hostFile = join(nestedDir, 'host.yaml');
    writeFileSync(targetFile, `synthetic ${markerValue} entry\n`, 'utf8');
    writeFileSync(hostFile, `host: ${hostValue}\n`, 'utf8');
    symlinkSync(targetFile, join(nestedDir, 'link.txt'));

    const syntheticScan = scanTree(syntheticRoot, 'synthetic');
    expect(syntheticScan.scanned).toBe(2);
    expect(syntheticScan.hits).toEqual([
      'synthetic/nested/sub/host.yaml: matched personal-hostname',
      'synthetic/nested/sub/link.txt: symlink-not-allowed',
      'synthetic/nested/sub/notes.txt: matched private-project-name',
    ]);
    const joinedHits = syntheticScan.hits.join('\n');
    expect(joinedHits.includes(markerValue)).toBe(false);
    expect(joinedHits.includes(hostValue)).toBe(false);

    // Real repository scan over ALL files under both Go verification pack trees.
    const repoRoot = resolve(import.meta.dirname, '../../..');
    const scanDirs = ['verification-packs/go', 'tests/verification-packs/go'];
    const allHits: string[] = [];
    for (const relDir of scanDirs) {
      const result = scanTree(join(repoRoot, relDir), relDir);
      expect(result.scanned, relDir).toBeGreaterThan(0);
      allHits.push(...result.hits);
    }
    expect(allHits).toEqual([]);
  });
});

describe.skipIf(!REAL_SMOKE)('Go verification pack combined acceptance (opt-in real smoke)', () => {
  it('runs real G1 offline compile, real G2 warm-cache twice, real G3 race & clean control with GOCACHE unset, and reports G4/G6 host prerequisites honestly', async () => {
    const goPrereqs = checkRealGoHostPrerequisites({ requireCgoCompiler: true });
    if (!goPrereqs.available || !goPrereqs.details.goPath || !goPrereqs.details.cCompilerPath) {
      throw new Error(
        `Opt-in combined real smoke requires Go + C compiler; missing=[${goPrereqs.missing.join(', ')}]`,
      );
    }

    const g2Prereqs = discoverRealGoG2Prerequisites();
    expect(g2Prereqs.available).toBe(true);

    const goPath = goPrereqs.details.goPath;
    const ccPath = goPrereqs.details.cCompilerPath;
    const goVersion = goPrereqs.details.goVersion!;
    const goos = goPrereqs.details.goos!;
    const goarch = goPrereqs.details.goarch!;
    const xdgCacheHome = goPrereqs.details.xdgCacheHome!;
    const goTool: GoApprovedToolBinding = {
      executablePath: goPath,
      expectedSha256: sha256Hex(readFileSync(goPath)),
      expectedGoVersion: goVersion,
    };

    // 1. Real G1 offline readiness compile smoke (GOCACHE unset)
    const g1Fixture = makeSyntheticGoRepo({ withCmd: true });
    const g1Res = await runGoReadinessCheckLocalSmoke({
      probeExecutablePath: goPath,
      network: 'none',
      moduleConfig: { workspaceMode: 'off', moduleRoot: '.', approvedModuleRoots: ['.'] },
      repoRoot: g1Fixture.repoRoot,
      goPath,
      toolchain: {
        goVersion,
        goos,
        goarch,
        cgoRequired: false,
        buildTags: [],
        extraFlags: ['-mod=readonly', '-p=2', '-buildvcs=false'],
        cachePolicy: { mode: 'trusted_shared_unset' },
      },
      dependencyMode: 'readonly_cache',
      preparedModuleCachePath: g1Fixture.modCacheDir,
      xdgCacheHome,
      selectedPackages: ['./pkg'],
      moduleDigests: g1Fixture.digests,
      scratchBaseDir: g1Fixture.scratchBaseDir,
      checkoutRoots: [g1Fixture.repoRoot],
      inheritedPath: process.env.PATH,
    });
    expect(g1Res.probeResult.outcome).toBe('pass');
    expect(g1Res.probeResult.ready).toBe(true);
    expect(g1Res.isolationVerified).toBe(false);
    expect(g1Res.offer).toBeUndefined();

    // 2. Real G2 vet/build/list/test-twice-warm-cache smoke (GOCACHE unset)
    const g2Fixture = makeSyntheticGoRepo({ withCmd: true });
    const g2Cfg = {
      checkId: DEFAULT_GO_G2_CHECK_ID,
      repoRoot: g2Fixture.repoRoot,
      checkoutRoots: [g2Fixture.repoRoot],
      scratchBaseDir: g2Fixture.scratchBaseDir,
      approvedTool: goTool,
      executionBoundary: 'trusted_host_synthetic_only' as const,
      xdgCacheHome,
      repeatWarmCacheRuns: 2,
      toolchain: {
        goVersion,
        goos,
        goarch,
        cgoRequired: false,
        buildTags: [],
        extraFlags: ['-mod=readonly', '-p=2', '-buildvcs=false', '-count=1'],
        cachePolicy: { mode: 'trusted_shared_unset' as const },
      },
      modules: [
        {
          moduleRoot: '.',
          workspaceMode: 'off' as const,
          gatePackages: ['./...'],
          buildTargets: ['./cmd/app'],
          requiredCases: [{ package: 'example.invalid/packdemo/pkg', test: 'TestAdd' }],
        },
      ],
    };
    const g2Manifest = createGoCandidateProfileFromConfig(g2Cfg);
    const g2Res = await runGoCandidateCheck(makeCheckInput(g2Manifest), g2Cfg, {
      changedPaths: ['pkg/math.go'],
    });
    expect(g2Res.overall.result.outcome).toBe('pass');
    expect(g2Res.moduleResults[0]?.testRuns).toHaveLength(2);
    expect(g2Res.moduleResults[0]?.testRuns[0]?.validation.cachedPackages).toEqual([]);
    expect(g2Res.moduleResults[0]?.testRuns[1]?.validation.cachedPackages).toEqual([]);
    expect(conforms(sharedDefinition('VerificationCheckResult'), g2Res.overall.result)).toBe(true);

    // 3. Real G3 race detection + clean synchronized control (GOCACHE unset)
    const makeRaceCfg = (fixture: ReturnType<typeof makeSyntheticGoRepo>) => ({
      repoRoot: fixture.repoRoot,
      checkoutRoots: [fixture.repoRoot],
      scratchBaseDir: fixture.scratchBaseDir,
      approvedTool: goTool,
      cCompilerPath: ccPath,
      inheritedPath: process.env.PATH,
      xdgCacheHome,
      executionBoundary: 'trusted_host_synthetic_only' as const,
      network: 'none' as const,
      moduleConfig: { workspaceMode: 'off' as const, moduleRoot: '.', approvedModuleRoots: ['.'] },
      selectedPackages: ['./pkg'],
      expectedPackages: ['example.invalid/packdemo/pkg'],
      requiredCases: [{ package: 'example.invalid/packdemo/pkg', test: 'TestConcurrentCounter' }],
      moduleDigests: fixture.digests,
      resourceBounds: {
        timeoutMs: 30_000,
        memoryMb: 2_048,
        cpus: 2,
        pidsLimit: 128,
        maxOutputBytes: 64 * 1024,
      },
      toolchain: {
        goVersion,
        goos,
        goarch,
        cgoRequired: true,
        buildTags: [],
        extraFlags: ['-race', '-count=1'],
        cachePolicy: { mode: 'trusted_shared_unset' as const },
      },
    });

    const raceFixture = makeSyntheticGoRepo({ withRace: true });
    const raceCfg = makeRaceCfg(raceFixture);
    const raceBundle = createGoRaceProfile(raceCfg);
    const raceRes = await runGoRaceCheck(makeCheckInput(raceBundle.manifest), raceCfg);
    expect(raceRes.verification.result.outcome).toBe('assertion_failure');
    expect(raceRes.raceDetected).toBe(true);
    expect(raceRes.scratchCleanedUp).toBe(true);
    expect(conforms(sharedDefinition('VerificationCheckResult'), raceRes.verification.result)).toBe(
      true,
    );

    const cleanFixture = makeSyntheticGoRepo({ withRace: false });
    const cleanCfg = makeRaceCfg(cleanFixture);
    const cleanBundle = createGoRaceProfile(cleanCfg);
    const cleanRes = await runGoRaceCheck(makeCheckInput(cleanBundle.manifest), cleanCfg);
    expect(cleanRes.verification.result.outcome).toBe('pass');
    expect(cleanRes.raceDetected).toBe(false);
    expect(cleanRes.scratchCleanedUp).toBe(true);
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), cleanRes.verification.result),
    ).toBe(true);

    // 4. Explicitly check & report G4/G6 real specialist host prerequisites (never claiming pass if absent)
    const g4Prereqs = checkRealPostgres176Prerequisites();
    const g6Prereqs = checkRealLiveServicePrerequisites();
    expect(typeof g4Prereqs.available).toBe('boolean');
    expect(typeof g6Prereqs.available).toBe('boolean');
    console.info(
      JSON.stringify({
        combinedRealSmoke: {
          g1: 'pass',
          g2: 'pass (warm-cache twice)',
          g3RaceDetected: raceRes.raceDetected,
          g3Clean: cleanRes.verification.result.outcome,
          g4Postgres176: { available: g4Prereqs.available, missing: g4Prereqs.missing },
          g6LiveServices: { available: g6Prereqs.available, missing: g6Prereqs.missing },
        },
      }),
    );
  }, 120_000);
});
