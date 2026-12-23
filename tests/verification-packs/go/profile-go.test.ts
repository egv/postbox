import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { sharedDefinition } from '../../../src/contracts/shared';
import { conforms } from '../../../src/contracts/validation';
import type { VerificationCheckInput } from '../../../src/domain/shared';
import {
  DEFAULT_GO_G2_CHECK_ID,
  GO_G2_REAL_SMOKE_ENV,
  createGoCandidateProfile,
  createGoCandidateProfileFromConfig,
  discoverRealGoG2Prerequisites,
  parseGoListInventoryTestPackages,
  runGoCandidateCheck,
  type GoCandidateConfig,
} from '../../../verification-packs/go/g2-candidate';
import {
  defaultGoScratchFs,
  snapshotModuleSourceDigests,
  type GoApprovedToolBinding,
  type GoExecCommandRequest,
  type GoExecRunner,
  type GoExecRunnerOutcome,
  type GoScratchFs,
} from '../../../verification-packs/go/go-exec';
import { computeGoModuleDigests } from '../../../verification-packs/go/policy';

const REAL_SMOKE = process.env[GO_G2_REAL_SMOKE_ENV] === '1';
const MATCHING_GO_VERSION_OUT = 'go version go1.26.6 linux/amd64\n';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function makeFakeGoTool(expectedGoVersion?: string): {
  readonly binDir: string;
  readonly tool: GoApprovedToolBinding;
} {
  const binDir = makeTempDir('go-g2-fakebin-');
  const exePath = join(binDir, 'go');
  const body = '#!/bin/sh\nexit 0\n';
  writeFileSync(exePath, body, { mode: 0o755 });
  return {
    binDir,
    tool: {
      executablePath: exePath,
      expectedSha256: createHash('sha256').update(body).digest('hex'),
      ...(expectedGoVersion !== undefined ? { expectedGoVersion } : {}),
    },
  };
}

function createSyntheticModuleFiles(
  repoRoot: string,
  relModuleRoot: string,
  importPath: string,
  opts: { readonly withCmd?: string; readonly failingTest?: boolean } = {},
): string {
  const modDir = relModuleRoot === '.' ? repoRoot : join(repoRoot, relModuleRoot);
  mkdirSync(join(modDir, 'pkg'), { recursive: true });
  writeFileSync(join(modDir, 'go.mod'), `module ${importPath}\n\ngo 1.22\n`);
  writeFileSync(
    join(modDir, 'pkg', 'math.go'),
    ['package pkg', '', 'func Add(a, b int) int {', '\treturn a + b', '}', ''].join('\n'),
  );
  writeFileSync(
    join(modDir, 'pkg', 'math_test.go'),
    [
      'package pkg',
      '',
      'import "testing"',
      '',
      'func TestAdd(t *testing.T) {',
      opts.failingTest
        ? '\tif Add(2, 2) != 5 {\n\t\tt.Fatalf("expected 5, got %d", Add(2, 2))\n\t}'
        : '\tif Add(2, 2) != 4 {\n\t\tt.Fatalf("expected 4, got %d", Add(2, 2))\n\t}',
      '}',
      '',
    ].join('\n'),
  );
  if (opts.withCmd) {
    const cmdDir = join(modDir, opts.withCmd);
    mkdirSync(cmdDir, { recursive: true });
    writeFileSync(
      join(cmdDir, 'main.go'),
      [
        'package main',
        '',
        `import "${importPath}/pkg"`,
        '',
        'func main() {',
        '\t_ = pkg.Add(1, 2)',
        '}',
        '',
      ].join('\n'),
    );
  }
  return modDir;
}

function makeCheckInput(
  configOrCheckId?: GoCandidateConfig | string,
  overrides?: Record<string, unknown>,
): VerificationCheckInput {
  let checkId = DEFAULT_GO_G2_CHECK_ID;
  let profileVersion = '1.0.0';
  let profileDigest = 'a'.repeat(64);
  if (typeof configOrCheckId === 'string') {
    checkId = configOrCheckId;
  } else if (configOrCheckId !== undefined) {
    const manifest = createGoCandidateProfileFromConfig(configOrCheckId);
    checkId = manifest.checkId;
    profileVersion = manifest.profileVersion;
    profileDigest = manifest.profileDigest;
  }
  return {
    checkId,
    profileVersion,
    profileDigest,
    policyDigest: 'b'.repeat(64),
    inputDigest: 'c'.repeat(64),
    assignmentGeneration: 1,
    requiredChecksDigest: 'd'.repeat(64),
    stage: 'work',
    target: {
      kind: 'candidate',
      scopeId: 'scope-g2-synthetic',
      runId: 'run-g2-synthetic',
      taskId: 'task-g2-synthetic',
      workAttempt: 0,
      originalProducerMemberId: 'member-g2-synthetic',
      originalProducerUserId: 'user-g2-synthetic',
      baseSha: 'a'.repeat(40),
      commitSha: 'b'.repeat(40),
      treeSha: 'c'.repeat(40),
      sourceDigest: 'e'.repeat(64),
    },
    ...overrides,
  } as VerificationCheckInput;
}

function makePassingGoTestJson(pkg: string, testName: string, cached = false): string {
  const pkgOutput = cached ? `ok  \t${pkg}\t(cached)\n` : `ok  \t${pkg}\t0.002s\n`;
  return [
    JSON.stringify({ Action: 'start', Package: pkg }),
    JSON.stringify({ Action: 'run', Package: pkg, Test: testName }),
    JSON.stringify({
      Action: 'output',
      Package: pkg,
      Test: testName,
      Output: `=== RUN   ${testName}\n`,
    }),
    JSON.stringify({
      Action: 'output',
      Package: pkg,
      Test: testName,
      Output: `--- PASS: ${testName} (0.00s)\n`,
    }),
    JSON.stringify({ Action: 'pass', Package: pkg, Test: testName, Elapsed: 0 }),
    JSON.stringify({ Action: 'output', Package: pkg, Output: pkgOutput }),
    JSON.stringify({ Action: 'pass', Package: pkg, Elapsed: 0.002 }),
    '',
  ].join('\n');
}

function makeSkippedGoTestJson(pkg: string, testName: string): string {
  return [
    JSON.stringify({ Action: 'start', Package: pkg }),
    JSON.stringify({ Action: 'run', Package: pkg, Test: testName }),
    JSON.stringify({ Action: 'skip', Package: pkg, Test: testName, Elapsed: 0 }),
    JSON.stringify({ Action: 'pass', Package: pkg, Elapsed: 0.001 }),
    '',
  ].join('\n');
}

function makeFailingGoTestJson(pkg: string, testName: string): string {
  return [
    JSON.stringify({ Action: 'start', Package: pkg }),
    JSON.stringify({ Action: 'run', Package: pkg, Test: testName }),
    JSON.stringify({ Action: 'fail', Package: pkg, Test: testName, Elapsed: 0 }),
    JSON.stringify({ Action: 'fail', Package: pkg, Elapsed: 0.002 }),
    '',
  ].join('\n');
}

function makeListInventoryLine(
  importPath: string,
  name: string,
  dir: string,
  goFiles: string,
  testGoFiles: string,
  xTestGoFiles = '',
): string {
  return [importPath, name, dir, goFiles, testGoFiles, xTestGoFiles].join('\t');
}

function makeDefaultConfig(overrides?: {
  readonly repoRoot?: string;
  readonly checkoutRoots?: readonly string[];
  readonly scratchBaseDir?: string;
  readonly tool?: GoApprovedToolBinding;
  readonly executionBoundary?: GoCandidateConfig['executionBoundary'];
  readonly buildTargets?: readonly string[];
  readonly requiredCases?: readonly { readonly package: string; readonly test: string }[];
  readonly repeatWarmCacheRuns?: number;
  readonly sharedPaths?: readonly string[];
  readonly fixturePaths?: readonly string[];
  readonly rootSharedPaths?: readonly string[];
  readonly extraModule?: boolean;
  readonly workspaceFile?: string;
  readonly buildTags?: readonly string[];
  readonly moduleBuildTags?: readonly string[];
  readonly extraFlags?: readonly string[];
  readonly cgoRequired?: boolean;
  readonly checkId?: string;
  readonly profileVersion?: string;
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
}): {
  readonly repoRoot: string;
  readonly scratchBaseDir: string;
  readonly config: GoCandidateConfig;
  readonly primaryModDir: string;
} {
  const repoRoot = overrides?.repoRoot ?? makeTempDir('go-g2-repo-');
  const scratchBaseDir = overrides?.scratchBaseDir ?? makeTempDir('go-g2-scratch-');
  const tool = overrides?.tool ?? makeFakeGoTool().tool;
  const primaryModDir = overrides?.extraModule
    ? createSyntheticModuleFiles(repoRoot, 'mod-a', 'example.test/mod-a', { withCmd: 'cmd/api' })
    : createSyntheticModuleFiles(repoRoot, '.', 'example.test/demo', { withCmd: 'cmd/app' });

  if (overrides?.extraModule) {
    createSyntheticModuleFiles(repoRoot, 'mod-b', 'example.test/mod-b', { withCmd: 'cmd/worker' });
  }

  const workspaceMode = overrides?.workspaceFile ? 'approved_file' : 'off';
  if (overrides?.workspaceFile) {
    writeFileSync(
      join(repoRoot, overrides.workspaceFile),
      overrides.extraModule ? 'go 1.22\n\nuse (\n\t./mod-a\n\t./mod-b\n)\n' : 'go 1.22\n\nuse .\n',
    );
  }

  const modules: GoCandidateConfig['modules'] = overrides?.extraModule
    ? [
        {
          moduleRoot: 'mod-a',
          workspaceMode,
          ...(overrides.workspaceFile ? { workspaceFile: overrides.workspaceFile } : {}),
          gatePackages: ['./...'],
          buildTargets: ['./cmd/api'],
          ...(overrides.fixturePaths ? { fixturePaths: overrides.fixturePaths } : {}),
          requiredCases: overrides.requiredCases ?? [
            { package: 'example.test/mod-a/pkg', test: 'TestAdd' },
          ],
          ...(overrides.moduleBuildTags !== undefined
            ? { buildTags: overrides.moduleBuildTags }
            : {}),
        },
        {
          moduleRoot: 'mod-b',
          workspaceMode,
          ...(overrides.workspaceFile ? { workspaceFile: overrides.workspaceFile } : {}),
          gatePackages: ['./...'],
          buildTargets: ['./cmd/worker'],
          ...(overrides.fixturePaths ? { fixturePaths: overrides.fixturePaths } : {}),
          requiredCases: overrides.requiredCases ?? [
            { package: 'example.test/mod-b/pkg', test: 'TestAdd' },
          ],
          ...(overrides.moduleBuildTags !== undefined
            ? { buildTags: overrides.moduleBuildTags }
            : {}),
        },
      ]
    : [
        {
          moduleRoot: '.',
          workspaceMode,
          ...(overrides?.workspaceFile ? { workspaceFile: overrides.workspaceFile } : {}),
          gatePackages: ['./...'],
          buildTargets: overrides?.buildTargets ?? ['./cmd/app'],
          ...(overrides?.sharedPaths ? { sharedPaths: overrides.sharedPaths } : {}),
          ...(overrides?.fixturePaths ? { fixturePaths: overrides.fixturePaths } : {}),
          requiredCases: overrides?.requiredCases ?? [
            { package: 'example.test/demo/pkg', test: 'TestAdd' },
          ],
          ...(overrides?.moduleBuildTags !== undefined
            ? { buildTags: overrides.moduleBuildTags }
            : {}),
        },
      ];

  return {
    repoRoot,
    scratchBaseDir,
    primaryModDir,
    config: {
      ...(overrides?.checkId !== undefined ? { checkId: overrides.checkId } : {}),
      ...(overrides?.profileVersion !== undefined
        ? { profileVersion: overrides.profileVersion }
        : {}),
      repoRoot,
      checkoutRoots: overrides?.checkoutRoots ?? [repoRoot],
      scratchBaseDir,
      approvedTool: tool,
      executionBoundary: overrides?.executionBoundary ?? 'in_boundary_runner',
      xdgCacheHome: '/fixture/cache',
      ...(overrides?.rootSharedPaths ? { rootSharedPaths: overrides.rootSharedPaths } : {}),
      ...(overrides?.repeatWarmCacheRuns !== undefined
        ? { repeatWarmCacheRuns: overrides.repeatWarmCacheRuns }
        : {}),
      ...(overrides?.maxOutputBytes !== undefined
        ? { maxOutputBytes: overrides.maxOutputBytes }
        : {}),
      ...(overrides?.timeoutMs !== undefined ? { timeoutMs: overrides.timeoutMs } : {}),
      toolchain: {
        goVersion: 'go1.26.6',
        goos: 'linux',
        goarch: 'amd64',
        cgoRequired: overrides?.cgoRequired ?? false,
        buildTags: overrides?.buildTags ?? [],
        extraFlags: overrides?.extraFlags ?? [
          '-mod=readonly',
          '-p=2',
          '-buildvcs=false',
          '-count=1',
        ],
        cachePolicy: { mode: 'trusted_shared_unset' },
      },
      modules,
    },
  };
}

function makeScriptedRunner(
  handler: (req: GoExecCommandRequest, index: number) => GoExecRunnerOutcome,
): { readonly runner: GoExecRunner; readonly requests: GoExecCommandRequest[] } {
  const requests: GoExecCommandRequest[] = [];
  return {
    requests,
    runner: {
      async run(req) {
        const idx = requests.length;
        requests.push(req);
        return handler(req, idx);
      },
    },
  };
}

function okExit(stdout = '', stderr = ''): GoExecRunnerOutcome {
  return {
    kind: 'exited',
    exitCode: 0,
    signal: null,
    stdout,
    stderr,
    outputTruncated: false,
    timedOut: false,
    reaped: true,
  };
}

function failExit(exitCode = 1, stdout = '', stderr = ''): GoExecRunnerOutcome {
  return {
    kind: 'exited',
    exitCode,
    signal: null,
    stdout,
    stderr,
    outputTruncated: false,
    timedOut: false,
    reaped: true,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('g2-candidate', () => {
  it('builds an approved #79 profile manifest with pinned candidate gate inputs and network none', () => {
    const repoRoot = makeTempDir('go-g2-prof-');
    createSyntheticModuleFiles(repoRoot, '.', 'example.test/demo', { withCmd: 'cmd/app' });
    const digests = computeGoModuleDigests({
      goMod: 'module example.test/demo\n\ngo 1.22\n',
    });

    const manifest = createGoCandidateProfile({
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
        extraFlags: ['-mod=readonly', '-p=2', '-buildvcs=false', '-count=1'],
        cachePolicy: { mode: 'trusted_shared_unset' },
      },
      moduleDigests: digests,
      selectedPackages: ['./...'],
      buildTargets: ['./cmd/app'],
      repeatWarmCacheRuns: 2,
    });

    expect(manifest.checkId).toBe(DEFAULT_GO_G2_CHECK_ID);
    expect(manifest.isolation.network).toBe('none');
    expect(manifest.isolation.readOnlyInput).toBe(true);
    expect(manifest.isolation.scratchMode).toBe('disposable_outside_checkout');
    expect(manifest.isolation.noGitMetadata).toBe(true);
    expect(manifest.isolation.noHostCredentials).toBe(true);
    expect(manifest.inputs.buildTargets).toEqual(['./cmd/app']);
    expect(manifest.resourceBounds.maxOutputBytes).toBe(64 * 1024);

    expect(() =>
      createGoCandidateProfile({
        network: 'loopback_isolated',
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
          extraFlags: ['-mod=readonly', '-p=2'],
          cachePolicy: { mode: 'trusted_shared_unset' },
        },
      }),
    ).toThrow();
  });

  it('rejects mismatched manifest identity, wrong checkId/version/stage, and weakening overrides', async () => {
    const { config } = makeDefaultConfig({ repeatWarmCacheRuns: 2, timeoutMs: 10_000 });
    const { runner, requests } = makeScriptedRunner(() => okExit());
    const validInput = makeCheckInput(config);

    // Wrong checkId (e.g. G6 live quote)
    await expect(
      runGoCandidateCheck(makeCheckInput(config, { checkId: 'go.g6-live-quote' }), config, {
        changedPaths: ['pkg/math.go'],
        runner,
      }),
    ).rejects.toThrow();

    // Mismatched profileVersion
    await expect(
      runGoCandidateCheck(makeCheckInput(config, { profileVersion: '42.0.0' }), config, {
        changedPaths: ['pkg/math.go'],
        runner,
      }),
    ).rejects.toThrow();

    // Mismatched profileDigest
    await expect(
      runGoCandidateCheck(makeCheckInput(config, { profileDigest: 'f'.repeat(64) }), config, {
        changedPaths: ['pkg/math.go'],
        runner,
      }),
    ).rejects.toThrow();

    // Wrong manifestDigest option pin
    await expect(
      runGoCandidateCheck(validInput, config, {
        changedPaths: ['pkg/math.go'],
        runner,
        manifestDigest: 'f'.repeat(64),
      }),
    ).rejects.toThrow();

    // Wrong stage
    await expect(
      runGoCandidateCheck(makeCheckInput(config, { stage: 'review' }), config, {
        changedPaths: ['pkg/math.go'],
        runner,
      }),
    ).rejects.toThrow();

    // Weakening repeatWarmCacheRuns override
    await expect(
      runGoCandidateCheck(validInput, config, {
        changedPaths: ['pkg/math.go'],
        runner,
        repeatWarmCacheRuns: 1,
      }),
    ).rejects.toThrow();

    // Weakening timeoutMs override above pinned bound
    await expect(
      runGoCandidateCheck(validInput, config, {
        changedPaths: ['pkg/math.go'],
        runner,
        timeoutMs: 25_000,
      }),
    ).rejects.toThrow();

    // Mismatched approvedTool.expectedGoVersion vs toolchain.goVersion
    const conflictTool = makeFakeGoTool('go1.25.0').tool;
    const conflictCfg: GoCandidateConfig = { ...config, approvedTool: conflictTool };
    await expect(
      runGoCandidateCheck(makeCheckInput(conflictCfg), conflictCfg, {
        changedPaths: ['pkg/math.go'],
        runner,
      }),
    ).rejects.toThrow();

    // maxOutputBytes exceeding resourceBounds
    const overBoundCfg: GoCandidateConfig = {
      ...config,
      maxOutputBytes: 128 * 1024,
    };
    await expect(
      runGoCandidateCheck(validInput, overBoundCfg, {
        changedPaths: ['pkg/math.go'],
        runner,
      }),
    ).rejects.toThrow();

    // Zero commands dispatched for all rejected configs
    expect(requests).toHaveLength(0);
  });

  it('pins fixturePaths and packageResolver selection in manifest and broadens unpinned resolver narrowing', async () => {
    const base = makeDefaultConfig({
      extraModule: true,
      fixturePaths: ['fixtures'],
    });
    mkdirSync(join(base.repoRoot, 'fixtures'), { recursive: true });
    writeFileSync(join(base.repoRoot, 'fixtures', 'test.sql'), 'SELECT 1;\n');

    const baseManifest = createGoCandidateProfileFromConfig(base.config);
    const baseInput = makeCheckInput(base.config);

    // 1. Removing fixturePaths must change profileDigest and reject original manifest.
    const withoutFixtures: GoCandidateConfig = {
      ...base.config,
      modules: base.config.modules.map((m) => {
        const rest = { ...m };
        delete (rest as { fixturePaths?: readonly string[] }).fixturePaths;
        return rest;
      }),
    };
    const withoutFixturesManifest = createGoCandidateProfileFromConfig(withoutFixtures);
    expect(withoutFixturesManifest.profileDigest).not.toBe(baseManifest.profileDigest);

    const { runner: unusedRunner, requests: unusedReqs } = makeScriptedRunner(() => okExit());
    await expect(
      runGoCandidateCheck(baseInput, withoutFixtures, {
        changedPaths: ['mod-a/pkg/math.go', 'fixtures/test.sql'],
        manifest: baseManifest,
        runner: unusedRunner,
      }),
    ).rejects.toThrow(/manifest does not match approved Go G2 profile/);
    expect(unusedReqs).toHaveLength(0);

    // 2. Adding packageResolver must change profileDigest and reject original manifest.
    const withResolver: GoCandidateConfig = {
      ...base.config,
      modules: [
        {
          ...base.config.modules[0]!,
          packageResolver: () => ['./pkg'],
        },
        base.config.modules[1]!,
      ],
    };
    const withResolverManifest = createGoCandidateProfileFromConfig(withResolver);
    expect(withResolverManifest.profileDigest).not.toBe(baseManifest.profileDigest);

    await expect(
      runGoCandidateCheck(baseInput, withResolver, {
        changedPaths: ['mod-a/pkg/math.go'],
        manifest: baseManifest,
        runner: unusedRunner,
      }),
    ).rejects.toThrow(/manifest does not match approved Go G2 profile/);
    expect(unusedReqs).toHaveLength(0);

    // 3. Fresh manifest with packageResolver but WITHOUT approvedPackageMap conservatively broadens to gatePackages.
    const { runner: broadenRunner, requests: broadenReqs } = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') {
        return okExit(
          makeListInventoryLine(
            'example.test/mod-a/pkg',
            'pkg',
            join(req.cwd, 'pkg'),
            'math.go',
            'math_test.go',
          ),
        );
      }
      if (req.subcommand === 'test') {
        return okExit(makePassingGoTestJson('example.test/mod-a/pkg', 'TestAdd'));
      }
      return okExit();
    });
    const broadenRes = await runGoCandidateCheck(makeCheckInput(withResolver), withResolver, {
      changedPaths: ['mod-a/pkg/math.go'],
      manifest: withResolverManifest,
      runner: broadenRunner,
    });
    expect(broadenRes.overall.result.outcome).toBe('pass');
    expect(broadenRes.moduleResults[0]!.broadened).toBe(true);
    expect(broadenRes.moduleResults[0]!.selectedPackages).toEqual(['./...']);
    expect(broadenReqs.find((r) => r.subcommand === 'vet')!.args).toContain('./...');

    // 4. Fresh manifest with packageResolver narrower than pinned approvedPackageMap also broadens.
    const narrowerResolver: GoCandidateConfig = {
      ...base.config,
      modules: [
        {
          ...base.config.modules[0]!,
          packageResolver: () => ['./pkg'],
          approvedPackageMap: {
            'pkg/math.go': ['./pkg', './extra'],
          },
        },
        base.config.modules[1]!,
      ],
    };
    const narrowerRes = await runGoCandidateCheck(
      makeCheckInput(narrowerResolver),
      narrowerResolver,
      {
        changedPaths: ['mod-a/pkg/math.go'],
        runner: broadenRunner,
      },
    );
    expect(narrowerRes.moduleResults[0]!.broadened).toBe(true);
    expect(narrowerRes.moduleResults[0]!.selectedPackages).toEqual(['./...']);

    // 5. Fresh manifest with matching pinned approvedPackageMap allows focused narrowing.
    const pinnedResolver: GoCandidateConfig = {
      ...base.config,
      modules: [
        {
          ...base.config.modules[0]!,
          packageResolver: () => ['./pkg'],
          approvedPackageMap: {
            'pkg/math.go': ['./pkg'],
          },
        },
        base.config.modules[1]!,
      ],
    };
    const pinnedRes = await runGoCandidateCheck(makeCheckInput(pinnedResolver), pinnedResolver, {
      changedPaths: ['mod-a/pkg/math.go'],
      runner: broadenRunner,
    });
    expect(pinnedRes.moduleResults[0]!.broadened).toBe(false);
    expect(pinnedRes.moduleResults[0]!.selectedPackages).toEqual(['./pkg']);
  });

  it('validates bounded go version in both execution boundary modes and classifies mismatch as unavailable', async () => {
    for (const mode of ['in_boundary_runner', 'trusted_host_synthetic_only'] as const) {
      const { config, primaryModDir } = makeDefaultConfig({ executionBoundary: mode });

      // 1. Mismatched version/GOOS/GOARCH must report unavailable (not retained product failure) and skip vet/build/list/test.
      const mismatch = makeScriptedRunner((req) => {
        if (req.subcommand === 'version') return okExit('go version go1.15.0 darwin/arm64\n');
        return okExit();
      });
      const mismatchRes = await runGoCandidateCheck(makeCheckInput(config), config, {
        changedPaths: ['pkg/math.go'],
        runner: mismatch.runner,
      });
      expect(mismatchRes.overall.result.outcome).toBe('unavailable');
      expect(mismatchRes.overall.result.reason).toBe('runtime_unavailable');
      expect(mismatchRes.diagnosticCode).toBe('toolchain_mismatch');
      expect(mismatchRes.overall.classification.isRetainedProductFailure).toBe(false);
      expect(mismatch.requests.map((r) => r.subcommand)).toEqual(['version']);

      // 2. Empty / unparseable version output must report unavailable and skip vet/build/list/test.
      const emptyVer = makeScriptedRunner(() => okExit(''));
      const emptyVerRes = await runGoCandidateCheck(makeCheckInput(config), config, {
        changedPaths: ['pkg/math.go'],
        runner: emptyVer.runner,
      });
      expect(emptyVerRes.overall.result.outcome).toBe('unavailable');
      expect(emptyVerRes.overall.result.reason).toBe('runtime_unavailable');
      expect(emptyVerRes.diagnosticCode).toBe('toolchain_mismatch');
      expect(emptyVerRes.overall.classification.isRetainedProductFailure).toBe(false);
      expect(emptyVer.requests.map((r) => r.subcommand)).toEqual(['version']);

      // 3. Matching control passes in both modes and executes version first.
      const matching = makeScriptedRunner((req) => {
        if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
        if (req.subcommand === 'list') {
          return okExit(
            makeListInventoryLine(
              'example.test/demo/pkg',
              'pkg',
              join(primaryModDir, 'pkg'),
              'math.go',
              'math_test.go',
            ),
          );
        }
        if (req.subcommand === 'test') {
          return okExit(makePassingGoTestJson('example.test/demo/pkg', 'TestAdd'));
        }
        return okExit();
      });
      const matchRes = await runGoCandidateCheck(makeCheckInput(config), config, {
        changedPaths: ['pkg/math.go'],
        runner: matching.runner,
      });
      expect(matchRes.overall.result.outcome).toBe('pass');
      expect(matching.requests[0]!.subcommand).toBe('version');
      expect(matchRes.moduleResults[0]!.versionResult?.stdout).toBe(MATCHING_GO_VERSION_OUT);
    }
  });

  it('enforces manifest output bound 65536, rejects dropped buildTags and -race even with cgo, and forwards valid non-race flags', async () => {
    // 1. Toolchain buildTags dropped by module.buildTags=[] must fail closed with the intended reason.
    const dropTags = makeDefaultConfig({
      buildTags: ['integration'],
      moduleBuildTags: [],
    });
    const { runner: unusedRunner, requests: unusedReqs } = makeScriptedRunner(() => okExit());
    expect(() => createGoCandidateProfileFromConfig(dropTags.config)).toThrow(
      /cannot drop pinned toolchain build tag: integration/,
    );
    await expect(
      runGoCandidateCheck(makeCheckInput(), dropTags.config, {
        changedPaths: ['pkg/math.go'],
        runner: unusedRunner,
      }),
    ).rejects.toThrow(/cannot drop pinned toolchain build tag: integration/);
    expect(unusedReqs).toHaveLength(0);

    // 2. -race must be rejected in base G2 for BOTH cgoRequired=false and cgoRequired=true.
    for (const cgoRequired of [false, true]) {
      const raceCfg = makeDefaultConfig({
        cgoRequired,
        extraFlags: ['-mod=readonly', '-p=2', '-buildvcs=false', '-count=1', '-race'],
      });
      expect(() => createGoCandidateProfileFromConfig(raceCfg.config)).toThrow(
        /-race is unsupported in base G2 candidate gate/,
      );
      await expect(
        runGoCandidateCheck(makeCheckInput(), raceCfg.config, {
          changedPaths: ['pkg/math.go'],
          runner: unusedRunner,
        }),
      ).rejects.toThrow(/-race is unsupported in base G2 candidate gate/);
      expect(unusedReqs).toHaveLength(0);
    }

    // 3. Valid non-race buildTags + extraFlags (-p=1, -trimpath, -short, -v) + default 65536 byte bound appear in actual argv/request.
    const validFlags = makeDefaultConfig({
      cgoRequired: false,
      buildTags: ['integration'],
      moduleBuildTags: ['integration', 'linuxonly'],
      extraFlags: [
        '-mod=readonly',
        '-p=1',
        '-buildvcs=false',
        '-count=1',
        '-trimpath',
        '-short',
        '-v',
      ],
    });
    const { runner, requests } = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') {
        return okExit(
          makeListInventoryLine(
            'example.test/demo/pkg',
            'pkg',
            join(validFlags.primaryModDir, 'pkg'),
            'math.go',
            'math_test.go',
          ),
        );
      }
      if (req.subcommand === 'test') {
        return okExit(makePassingGoTestJson('example.test/demo/pkg', 'TestAdd'));
      }
      return okExit();
    });

    const res = await runGoCandidateCheck(makeCheckInput(validFlags.config), validFlags.config, {
      changedPaths: ['pkg/math.go'],
      runner,
    });
    expect(res.overall.result.outcome).toBe('pass');
    const vetReq = requests.find((r) => r.subcommand === 'vet')!;
    expect(vetReq.args).toContain('-p=1');
    expect(vetReq.args).toContain('-v');
    expect(vetReq.args).toContain('-tags=integration,linuxonly');
    expect(vetReq.args).not.toContain('-race');

    const buildReq = requests.find((r) => r.subcommand === 'build')!;
    expect(buildReq.maxOutputBytes).toBe(64 * 1024);
    expect(buildReq.args).toContain('-p=1');
    expect(buildReq.args).toContain('-trimpath');
    expect(buildReq.args).toContain('-v');
    expect(buildReq.args).toContain('-tags=integration,linuxonly');
    expect(buildReq.args).not.toContain('-race');

    const listReq = requests.find((r) => r.subcommand === 'list')!;
    expect(listReq.args).toContain('-p=1');
    expect(listReq.args).toContain('-tags=integration,linuxonly');
    expect(listReq.args).not.toContain('-race');

    const testReq = requests.find((r) => r.subcommand === 'test')!;
    expect(testReq.maxOutputBytes).toBe(64 * 1024);
    expect(testReq.args).toContain('-p=1');
    expect(testReq.args).toContain('-trimpath');
    expect(testReq.args).toContain('-short');
    expect(testReq.args).toContain('-v');
    expect(testReq.args).toContain('-tags=integration,linuxonly');
    expect(testReq.args).not.toContain('-race');
    expect(res.moduleResults[0]!.verification.evidence.buildTags).toEqual([
      'integration',
      'linuxonly',
    ]);
  });

  it('verifies pinned moduleDigests and preparedDepsMetadata against disk and detects parent go.work mutation', async () => {
    const { config, repoRoot } = makeDefaultConfig({
      extraModule: true,
      workspaceFile: 'go.work',
    });

    // Wrong pinned go.mod digest must fail closed before dispatch.
    const badPinnedCfg: GoCandidateConfig = {
      ...config,
      modules: [
        {
          ...config.modules[0]!,
          moduleDigests: computeGoModuleDigests({
            goMod: 'module example.test/wrong\n\ngo 1.22\n',
          }),
        },
        config.modules[1]!,
      ],
    };
    const { runner: noOpRunner, requests: noOpReqs } = makeScriptedRunner(() => okExit());
    await expect(
      runGoCandidateCheck(makeCheckInput(badPinnedCfg), badPinnedCfg, {
        changedPaths: ['mod-a/pkg/math.go'],
        runner: noOpRunner,
      }),
    ).rejects.toThrow();
    expect(noOpReqs).toHaveLength(0);

    // Pinned preparedDepsDigest without observed preparedDepsMetadata must fail closed.
    const modAGoMod = readFileSync(join(repoRoot, 'mod-a', 'go.mod'), 'utf8');
    const goWork = readFileSync(join(repoRoot, 'go.work'), 'utf8');
    const prepPinnedCfg: GoCandidateConfig = {
      ...config,
      modules: [
        {
          ...config.modules[0]!,
          moduleDigests: computeGoModuleDigests({
            goMod: modAGoMod,
            goWork,
            preparedDepsMetadata: { mode: 'readonly_cache', lockVersion: '1' },
          }),
        },
        config.modules[1]!,
      ],
    };
    await expect(
      runGoCandidateCheck(makeCheckInput(prepPinnedCfg), prepPinnedCfg, {
        changedPaths: ['mod-a/pkg/math.go'],
        runner: noOpRunner,
      }),
    ).rejects.toThrow();

    // Mutating parent go.work during go test must be detected as source_mutated.
    const { runner: mutatingRunner } = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') {
        return okExit(
          makeListInventoryLine(
            'example.test/mod-a/pkg',
            'pkg',
            join(req.cwd, 'pkg'),
            'math.go',
            'math_test.go',
          ),
        );
      }
      if (req.subcommand === 'test') {
        writeFileSync(join(repoRoot, 'go.work'), 'go 1.22\n\nuse ./mod-a\n// mutated\n');
        return okExit(makePassingGoTestJson('example.test/mod-a/pkg', 'TestAdd'));
      }
      return okExit();
    });
    const mutRes = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['mod-a/pkg/math.go'],
      runner: mutatingRunner,
    });
    expect(mutRes.moduleResults[0]!.sourceImmutable).toBe(false);
    expect(mutRes.moduleResults[0]!.diagnosticCode).toBe('source_mutated');
    expect(mutRes.overall.result.outcome).toBe('assertion_failure');
  });

  it('detects cross-module source mutations in both directions against pre-dispatch baseline', async () => {
    // Direction 1: mod-b/pkg/math.go mutated during mod-a test.
    const dir1 = makeDefaultConfig({ extraModule: true, rootSharedPaths: ['shared'] });
    mkdirSync(join(dir1.repoRoot, 'shared'), { recursive: true });
    writeFileSync(join(dir1.repoRoot, 'shared', 'config.go'), 'package shared\n');
    const dir1Runner = makeScriptedRunner((req) => {
      const isA = req.cwd.endsWith('mod-a');
      const pkg = isA ? 'example.test/mod-a/pkg' : 'example.test/mod-b/pkg';
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') {
        return okExit(
          makeListInventoryLine(pkg, 'pkg', join(req.cwd, 'pkg'), 'math.go', 'math_test.go'),
        );
      }
      if (req.subcommand === 'test') {
        if (isA) {
          writeFileSync(
            join(dir1.repoRoot, 'mod-b', 'pkg', 'math.go'),
            'package pkg\n\nfunc Add(a, b int) int { return a + b + 1 }\n',
          );
        }
        return okExit(makePassingGoTestJson(pkg, 'TestAdd'));
      }
      return okExit();
    });
    const res1 = await runGoCandidateCheck(makeCheckInput(dir1.config), dir1.config, {
      changedPaths: ['shared/config.go'],
      runner: dir1Runner.runner,
    });
    const modBRes1 = res1.moduleResults.find((m) => m.moduleRoot === 'mod-b')!;
    expect(modBRes1.sourceImmutable).toBe(false);
    expect(modBRes1.diagnosticCode).toBe('source_mutated');
    expect(modBRes1.verification.result.outcome).toBe('assertion_failure');
    expect(res1.diagnosticCode).toBe('source_mutated');
    expect(res1.overall.result.outcome).toBe('unknown');
    expect(res1.overall.result.reason).toBe('mixed_observations');
    expect(res1.overall.classification.isRetainedProductFailure).toBe(true);
    expect(res1.overall.classification.isRetryableUnavailable).toBe(false);

    // Direction 2: mod-a/pkg/math.go mutated during mod-b test.
    const dir2 = makeDefaultConfig({ extraModule: true, rootSharedPaths: ['shared'] });
    mkdirSync(join(dir2.repoRoot, 'shared'), { recursive: true });
    writeFileSync(join(dir2.repoRoot, 'shared', 'config.go'), 'package shared\n');
    const dir2Runner = makeScriptedRunner((req) => {
      const isA = req.cwd.endsWith('mod-a');
      const pkg = isA ? 'example.test/mod-a/pkg' : 'example.test/mod-b/pkg';
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') {
        return okExit(
          makeListInventoryLine(pkg, 'pkg', join(req.cwd, 'pkg'), 'math.go', 'math_test.go'),
        );
      }
      if (req.subcommand === 'test') {
        if (!isA) {
          writeFileSync(
            join(dir2.repoRoot, 'mod-a', 'pkg', 'math.go'),
            'package pkg\n\nfunc Add(a, b int) int { return a + b + 2 }\n',
          );
        }
        return okExit(makePassingGoTestJson(pkg, 'TestAdd'));
      }
      return okExit();
    });
    const res2 = await runGoCandidateCheck(makeCheckInput(dir2.config), dir2.config, {
      changedPaths: ['shared/config.go'],
      runner: dir2Runner.runner,
    });
    const modARes2 = res2.moduleResults.find((m) => m.moduleRoot === 'mod-a')!;
    expect(modARes2.sourceImmutable).toBe(false);
    expect(modARes2.diagnosticCode).toBe('source_mutated');
    expect(modARes2.verification.result.outcome).toBe('assertion_failure');
    expect(res2.diagnosticCode).toBe('source_mutated');
    expect(res2.overall.result.outcome).toBe('unknown');
    expect(res2.overall.result.reason).toBe('mixed_observations');
    expect(res2.overall.classification.isRetainedProductFailure).toBe(true);
    expect(res2.overall.classification.isRetryableUnavailable).toBe(false);
  });

  it('always excludes canonical actual repoRoot from scratchBaseDir before dispatch', async () => {
    const repoRoot = makeTempDir('go-g2-excl-repo-');
    const unrelatedCheckout = makeTempDir('go-g2-excl-other-');
    const { config } = makeDefaultConfig({
      repoRoot,
      checkoutRoots: [unrelatedCheckout],
      scratchBaseDir: repoRoot,
    });
    const { runner, requests } = makeScriptedRunner(() => okExit());

    const res = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner,
    });
    expect(requests).toHaveLength(0);
    expect(res.overall.result.outcome).toBe('unavailable');
    expect(res.diagnosticCode).toBe('scratch_inside_checkout');
  });

  it('parses go list inventory lines selecting only packages with test files and fails closed on corrupt rows', async () => {
    const stdout = [
      makeListInventoryLine('example.test/demo/cmd/app', 'main', '/fixture/cmd/app', 'main.go', ''),
      makeListInventoryLine(
        'example.test/demo/pkg',
        'pkg',
        '/fixture/pkg',
        'math.go',
        'math_test.go',
      ),
      makeListInventoryLine(
        'example.test/demo/xpkg',
        'xpkg',
        '/fixture/xpkg',
        'x.go',
        '',
        'x_test.go',
      ),
    ].join('\n');

    expect(parseGoListInventoryTestPackages(stdout)).toEqual([
      'example.test/demo/pkg',
      'example.test/demo/xpkg',
    ]);

    const corruptStdout = [
      makeListInventoryLine(
        'example.test/demo/pkg',
        'pkg',
        '/fixture/pkg',
        'math.go',
        'math_test.go',
      ),
      'example.test/demo/other\tother\t/fixture/other\tx.go\tx_test.go',
    ].join('\n');
    expect(() => parseGoListInventoryTestPackages(corruptStdout)).toThrow();

    const { config } = makeDefaultConfig();
    const { runner, requests } = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') return okExit(corruptStdout);
      return okExit();
    });
    const res = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner,
    });
    expect(res.overall.result.outcome).toBe('assertion_failure');
    expect(res.diagnosticCode).toBe('list_inventory_invalid');
    expect(requests.filter((r) => r.subcommand === 'test')).toHaveLength(0);
  });

  it('binds executed packages, test case names without requiredCases, and all module digests into A2 evidenceDigest', async () => {
    const single = makeDefaultConfig({ requiredCases: [] });
    const runWith = async (pkg: string, testName: string) => {
      const { runner } = makeScriptedRunner((req) => {
        if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
        if (req.subcommand === 'list') {
          return okExit(
            makeListInventoryLine(
              pkg,
              'pkg',
              join(single.primaryModDir, 'pkg'),
              'a.go',
              'a_test.go',
            ),
          );
        }
        if (req.subcommand === 'test') {
          return okExit(makePassingGoTestJson(pkg, testName));
        }
        return okExit();
      });
      return runGoCandidateCheck(makeCheckInput(single.config), single.config, {
        changedPaths: ['pkg/math.go'],
        runner,
      });
    };

    const resA = await runWith('example.test/demo/pkg', 'TestAlpha');
    const resB = await runWith('example.test/demo/pkg', 'TestBeta');
    const resC = await runWith('example.test/demo/other', 'TestAlpha');
    expect(resA.overall.evidenceDigest).not.toBe(resB.overall.evidenceDigest);
    expect(resA.overall.evidenceDigest).not.toBe(resC.overall.evidenceDigest);

    // Multi-module: editing mod-b/go.mod must change overall A2 evidenceDigest!
    const multi = makeDefaultConfig({ extraModule: true, rootSharedPaths: ['shared'] });
    mkdirSync(join(multi.repoRoot, 'shared'), { recursive: true });
    writeFileSync(join(multi.repoRoot, 'shared', 'config.go'), 'package shared\n');
    const runMulti = async () => {
      const { runner } = makeScriptedRunner((req) => {
        const isA = req.cwd.endsWith('mod-a');
        const pkg = isA ? 'example.test/mod-a/pkg' : 'example.test/mod-b/pkg';
        if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
        if (req.subcommand === 'list') {
          return okExit(
            makeListInventoryLine(pkg, 'pkg', join(req.cwd, 'pkg'), 'math.go', 'math_test.go'),
          );
        }
        if (req.subcommand === 'test') {
          return okExit(makePassingGoTestJson(pkg, 'TestAdd'));
        }
        return okExit();
      });
      return runGoCandidateCheck(makeCheckInput(multi.config), multi.config, {
        changedPaths: ['shared/config.go'],
        runner,
      });
    };

    const multiBefore = await runMulti();
    writeFileSync(
      join(multi.repoRoot, 'mod-b', 'go.mod'),
      'module example.test/mod-b\n\ngo 1.23\n',
    );
    const multiAfter = await runMulti();
    expect(multiBefore.overall.evidenceDigest).not.toBe(multiAfter.overall.evidenceDigest);
  });

  it('preserves product failures and counts across cleanup errors and truncation, and keeps null exit unknown', async () => {
    const { config, primaryModDir } = makeDefaultConfig();
    const listOut = makeListInventoryLine(
      'example.test/demo/pkg',
      'pkg',
      join(primaryModDir, 'pkg'),
      'math.go',
      'math_test.go',
    );

    // 1. Failing TestAdd (exit 1) + throwing removeDir must retain failed=1 and non-retryable mixed outcome.
    const failingCleanupFs: GoScratchFs = {
      ...defaultGoScratchFs,
      removeDir: () => {
        throw new Error('simulated cleanup failure');
      },
    };
    const resFailCleanup = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      scratchFs: failingCleanupFs,
      runner: makeScriptedRunner((req) => {
        if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
        if (req.subcommand === 'list') return okExit(listOut);
        if (req.subcommand === 'test') {
          return failExit(1, makeFailingGoTestJson('example.test/demo/pkg', 'TestAdd'));
        }
        return okExit();
      }).runner,
    });
    expect(resFailCleanup.overall.evidence.counts.failed).toBe(1);
    expect(resFailCleanup.overall.result.outcome).toBe('unknown');
    expect(resFailCleanup.overall.result.reason).toBe('mixed_observations');
    expect(resFailCleanup.overall.classification.isRetainedProductFailure).toBe(true);
    expect(resFailCleanup.overall.classification.isRetryableUnavailable).toBe(false);
    expect(resFailCleanup.moduleResults[0]!.scratchCleanedUp).toBe(false);

    // 2. Failing TestAdd + outputTruncated preserves failed=1 and non-retryable mixed outcome.
    const resFailTrunc = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner: makeScriptedRunner((req) => {
        if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
        if (req.subcommand === 'list') return okExit(listOut);
        if (req.subcommand === 'test') {
          return {
            kind: 'exited',
            exitCode: 1,
            signal: null,
            stdout: makeFailingGoTestJson('example.test/demo/pkg', 'TestAdd'),
            stderr: '',
            outputTruncated: true,
            timedOut: false,
            reaped: true,
          };
        }
        return okExit();
      }).runner,
    });
    expect(resFailTrunc.overall.evidence.counts.failed).toBe(1);
    expect(resFailTrunc.overall.result.outcome).toBe('unknown');
    expect(resFailTrunc.overall.result.reason).toBe('mixed_observations');
    expect(resFailTrunc.overall.classification.isRetainedProductFailure).toBe(true);
    expect(resFailTrunc.overall.classification.isRetryableUnavailable).toBe(false);

    // 3. Truncation alone (exit 0) is NOT runtime_unavailable; it is non-retryable unknown/missing_evidence.
    const resTruncOnly = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner: makeScriptedRunner((req) => {
        if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
        if (req.subcommand === 'list') return okExit(listOut);
        if (req.subcommand === 'test') {
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: makePassingGoTestJson('example.test/demo/pkg', 'TestAdd'),
            stderr: '',
            outputTruncated: true,
            timedOut: false,
            reaped: true,
          };
        }
        return okExit();
      }).runner,
    });
    expect(resTruncOnly.overall.result.outcome).toBe('unknown');
    expect(resTruncOnly.overall.result.reason).toBe('missing_evidence');
    expect(resTruncOnly.overall.classification.isRetryableUnavailable).toBe(false);

    // 4. Null exit / no signal on healthy JSON stays unknown/unknown_outcome without inventing -1 exit.
    const resNullExit = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner: makeScriptedRunner((req) => {
        if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
        if (req.subcommand === 'list') return okExit(listOut);
        if (req.subcommand === 'test') {
          return {
            kind: 'exited',
            exitCode: null,
            signal: null,
            stdout: makePassingGoTestJson('example.test/demo/pkg', 'TestAdd'),
            stderr: '',
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }
        return okExit();
      }).runner,
    });
    expect(resNullExit.overall.result.outcome).toBe('unknown');
    expect(resNullExit.overall.result.reason).toBe('unknown_outcome');
    expect(resNullExit.moduleResults[0]!.testRuns[0]!.testResult.exitCode).toBeNull();
    expect(
      resNullExit.overall.evidence.toolExits.some((e) => e.tool === 'go:test' && e.exitCode === -1),
    ).toBe(false);
  });

  it('retains completed test failures from valid prefix of partial JSON tail on timeout, interruption, or truncation while keeping clean timeout retryable', async () => {
    const { config, primaryModDir } = makeDefaultConfig({
      requiredCases: [{ package: 'example.test/demo/pkg', test: 'TestAdd' }],
    });
    const listOut = [
      makeListInventoryLine(
        'example.test/demo/pkg',
        'pkg',
        join(primaryModDir, 'pkg'),
        'math.go',
        'math_test.go',
      ),
      makeListInventoryLine(
        'example.test/demo/slow',
        'slow',
        join(primaryModDir, 'slow'),
        'slow.go',
        'slow_test.go',
      ),
    ].join('\n');
    const partialTail = '{"Action":"output","Package":"example.test/demo/slow","Output":"';
    const damagedFailStdout =
      makeFailingGoTestJson('example.test/demo/pkg', 'TestAdd') +
      JSON.stringify({ Action: 'start', Package: 'example.test/demo/slow' }) +
      '\n' +
      partialTail;
    const damagedPassStdout =
      makePassingGoTestJson('example.test/demo/pkg', 'TestAdd') +
      JSON.stringify({ Action: 'start', Package: 'example.test/demo/slow' }) +
      '\n' +
      partialTail;

    // a. Completed failed TestAdd + slow start + partial trailing JSON line under timeout.
    const timeoutRes = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner: makeScriptedRunner((req) => {
        if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
        if (req.subcommand === 'list') return okExit(listOut);
        if (req.subcommand === 'test') {
          return {
            kind: 'exited',
            exitCode: null,
            signal: 'SIGKILL',
            stdout: damagedFailStdout,
            stderr: '',
            outputTruncated: false,
            timedOut: true,
            reaped: true,
          };
        }
        return okExit();
      }).runner,
    });
    expect(timeoutRes.overall.result.outcome).toBe('unknown');
    expect(timeoutRes.overall.result.reason).toBe('mixed_observations');
    expect(timeoutRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(timeoutRes.overall.classification.isRetryableUnavailable).toBe(false);
    expect(timeoutRes.overall.evidence.counts.failed).toBe(1);
    expect(timeoutRes.moduleResults[0]!.testRuns[0]!.validation.valid).toBe(false);
    expect(timeoutRes.moduleResults[0]!.testRuns[0]!.validation.parseError).toBe('malformed_json');

    // b. Same damaged stream under !reaped interruption.
    const interruptedRes = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner: makeScriptedRunner((req) => {
        if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
        if (req.subcommand === 'list') return okExit(listOut);
        if (req.subcommand === 'test') {
          return {
            kind: 'exited',
            exitCode: null,
            signal: null,
            stdout: damagedFailStdout,
            stderr: '',
            outputTruncated: false,
            timedOut: false,
            reaped: false,
          };
        }
        return okExit();
      }).runner,
    });
    expect(interruptedRes.overall.result.outcome).toBe('unknown');
    expect(interruptedRes.overall.result.reason).toBe('mixed_observations');
    expect(interruptedRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(interruptedRes.overall.classification.isRetryableUnavailable).toBe(false);
    expect(interruptedRes.overall.evidence.counts.failed).toBe(1);

    // c. Same damaged stream under outputTruncated alone.
    const truncatedRes = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner: makeScriptedRunner((req) => {
        if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
        if (req.subcommand === 'list') return okExit(listOut);
        if (req.subcommand === 'test') {
          return {
            kind: 'exited',
            exitCode: null,
            signal: null,
            stdout: damagedFailStdout,
            stderr: '',
            outputTruncated: true,
            timedOut: false,
            reaped: true,
          };
        }
        return okExit();
      }).runner,
    });
    expect(truncatedRes.overall.result.outcome).toBe('unknown');
    expect(truncatedRes.overall.result.reason).toBe('mixed_observations');
    expect(truncatedRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(truncatedRes.overall.classification.isRetryableUnavailable).toBe(false);
    expect(truncatedRes.overall.evidence.counts.failed).toBe(1);

    // d. Clean timeout control with same partial next line and NO failure stays retryable unavailable with distinct digest.
    const cleanTimeoutRes = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner: makeScriptedRunner((req) => {
        if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
        if (req.subcommand === 'list') return okExit(listOut);
        if (req.subcommand === 'test') {
          return {
            kind: 'exited',
            exitCode: null,
            signal: 'SIGKILL',
            stdout: damagedPassStdout,
            stderr: '',
            outputTruncated: false,
            timedOut: true,
            reaped: true,
          };
        }
        return okExit();
      }).runner,
    });
    expect(cleanTimeoutRes.overall.result.outcome).toBe('unavailable');
    expect(cleanTimeoutRes.overall.result.reason).toBe('execution_timed_out');
    expect(cleanTimeoutRes.overall.classification.isRetainedProductFailure).toBe(false);
    expect(cleanTimeoutRes.overall.classification.isRetryableUnavailable).toBe(true);
    expect(cleanTimeoutRes.overall.evidence.counts.failed).toBe(0);
    expect(cleanTimeoutRes.observationDigest).not.toBe(timeoutRes.observationDigest);
  });

  it('preserves nonzero vet/build/list exit alongside timeout or interruption as non-retryable mixed while keeping clean timeout retryable', async () => {
    const { config } = makeDefaultConfig();

    for (const subcommand of ['vet', 'build', 'list'] as const) {
      // Reaped exit 1 + timedOut=true -> non-retryable mixed_observations, retained=true.
      const mixedTimeoutRes = await runGoCandidateCheck(makeCheckInput(config), config, {
        changedPaths: ['pkg/math.go'],
        runner: makeScriptedRunner((req) => {
          if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
          if (req.subcommand === subcommand) {
            return {
              kind: 'exited',
              exitCode: 1,
              signal: null,
              stdout: '',
              stderr: `${subcommand} failure`,
              outputTruncated: false,
              timedOut: true,
              reaped: true,
            };
          }
          return okExit();
        }).runner,
      });
      expect(mixedTimeoutRes.overall.result.outcome).toBe('unknown');
      expect(mixedTimeoutRes.overall.result.reason).toBe('mixed_observations');
      expect(mixedTimeoutRes.overall.classification.isRetainedProductFailure).toBe(true);
      expect(mixedTimeoutRes.overall.classification.isRetryableUnavailable).toBe(false);
      expect(mixedTimeoutRes.diagnosticCode).toBe(`${subcommand}_failed`);

      // Non-reaped exit 1 -> non-retryable mixed_observations, retained=true.
      const mixedInterruptedRes = await runGoCandidateCheck(makeCheckInput(config), config, {
        changedPaths: ['pkg/math.go'],
        runner: makeScriptedRunner((req) => {
          if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
          if (req.subcommand === subcommand) {
            return {
              kind: 'exited',
              exitCode: 1,
              signal: null,
              stdout: '',
              stderr: `${subcommand} failure`,
              outputTruncated: false,
              timedOut: false,
              reaped: false,
            };
          }
          return okExit();
        }).runner,
      });
      expect(mixedInterruptedRes.overall.result.outcome).toBe('unknown');
      expect(mixedInterruptedRes.overall.result.reason).toBe('mixed_observations');
      expect(mixedInterruptedRes.overall.classification.isRetainedProductFailure).toBe(true);
      expect(mixedInterruptedRes.overall.classification.isRetryableUnavailable).toBe(false);

      // Clean timeout with no observed failure (exitCode=null, timedOut=true) -> retryable unavailable.
      const cleanTimeoutRes = await runGoCandidateCheck(makeCheckInput(config), config, {
        changedPaths: ['pkg/math.go'],
        runner: makeScriptedRunner((req) => {
          if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
          if (req.subcommand === subcommand) {
            return {
              kind: 'exited',
              exitCode: null,
              signal: 'SIGKILL',
              stdout: '',
              stderr: '',
              outputTruncated: false,
              timedOut: true,
              reaped: true,
            };
          }
          return okExit();
        }).runner,
      });
      expect(cleanTimeoutRes.overall.result.outcome).toBe('unavailable');
      expect(cleanTimeoutRes.overall.result.reason).toBe('execution_timed_out');
      expect(cleanTimeoutRes.overall.classification.isRetainedProductFailure).toBe(false);
      expect(cleanTimeoutRes.overall.classification.isRetryableUnavailable).toBe(true);
    }
  });

  it('handles approved_file fallback paths cleanly and resolves selection before missing tool', async () => {
    const missingTool = {
      executablePath: join(makeTempDir('go-g2-missing-ws-'), 'go'),
      expectedSha256: '0'.repeat(64),
    };
    const { config } = makeDefaultConfig({
      workspaceFile: 'go.work',
      tool: missingTool,
    });
    const { runner } = makeScriptedRunner(() => okExit());

    // Unrelated change resolves to no_go_changes even when Go binary is missing.
    const noGoRes = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['README.md'],
      runner,
    });
    expect(noGoRes.status).toBe('no_go_changes');
    expect(noGoRes.overall.evidence.workspaceFile).toBe('go.work');
    expect(noGoRes.overall.result.outcome).toBe('unavailable');

    // Go change with missing binary returns structured unavailable (does NOT throw missing workspaceFile).
    const unavailRes = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner,
    });
    expect(unavailRes.status).toBe('unavailable');
    expect(unavailRes.diagnosticCode).toBe('toolchain_unavailable');
    expect(unavailRes.overall.evidence.workspaceFile).toBe('go.work');
    expect(unavailRes.overall.result.outcome).toBe('unavailable');
  });

  it('missing expected package cannot pass and returns A2 assertion_failure', async () => {
    const { config, primaryModDir } = makeDefaultConfig({
      requiredCases: [{ package: 'example.test/demo/pkg', test: 'TestAdd' }],
    });

    const { runner } = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') {
        return okExit(
          [
            makeListInventoryLine(
              'example.test/demo/pkg',
              'pkg',
              join(primaryModDir, 'pkg'),
              'math.go',
              'math_test.go',
            ),
            makeListInventoryLine(
              'example.test/demo/extra',
              'extra',
              join(primaryModDir, 'extra'),
              'e.go',
              'e_test.go',
            ),
          ].join('\n'),
        );
      }
      if (req.subcommand === 'test') {
        return okExit(makePassingGoTestJson('example.test/demo/pkg', 'TestAdd'));
      }
      return okExit();
    });

    const res = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner,
    });

    expect(res.overall.result.outcome).toBe('assertion_failure');
    expect(conforms(sharedDefinition('VerificationCheckResult'), res.overall.result)).toBe(true);
    expect(res.moduleResults[0]!.testRuns[0]!.validation.missingPackages).toEqual([
      'example.test/demo/extra',
    ]);
    expect(res.moduleResults[0]!.testRuns[0]!.validation.validatorExitCode).toBe(1);
  });

  it('skipped required case cannot pass', async () => {
    const { config, primaryModDir } = makeDefaultConfig();
    const { runner } = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') {
        return okExit(
          makeListInventoryLine(
            'example.test/demo/pkg',
            'pkg',
            join(primaryModDir, 'pkg'),
            'math.go',
            'math_test.go',
          ),
        );
      }
      if (req.subcommand === 'test') {
        return okExit(makeSkippedGoTestJson('example.test/demo/pkg', 'TestAdd'));
      }
      return okExit();
    });

    const res = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner,
    });

    expect(res.overall.result.outcome).toBe('assertion_failure');
    expect(res.moduleResults[0]!.testRuns[0]!.validation.unapprovedSkips.length).toBeGreaterThan(0);
  });

  it('failed build cannot pass and builds write only into disposable scratch', async () => {
    const { config, repoRoot, scratchBaseDir } = makeDefaultConfig({
      buildTargets: ['./cmd/app'],
    });
    const { runner, requests } = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'build') {
        return failExit(2, '', 'cannot find package\n');
      }
      return okExit();
    });

    const res = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['cmd/app/main.go'],
      runner,
    });

    expect(res.overall.result.outcome).toBe('assertion_failure');
    expect(res.overall.result.reason).toBe('build_or_validation_failed');
    const buildReq = requests.find((r) => r.subcommand === 'build');
    expect(buildReq).toBeDefined();
    const outFlag = buildReq!.args.find((a) => a.startsWith('-o='));
    expect(outFlag).toBeDefined();
    expect(outFlag!.slice(3)).toContain(scratchBaseDir);
    expect(outFlag!.slice(3)).not.toContain(repoRoot);
  });

  it('vet failure cannot pass', async () => {
    const { config } = makeDefaultConfig();
    const { runner } = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'vet') {
        return failExit(1, '', 'unreachable code\n');
      }
      return okExit();
    });

    const res = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner,
    });

    expect(res.overall.result.outcome).toBe('assertion_failure');
    expect(res.overall.result.reason).toBe('build_or_validation_failed');
  });

  it('failing go test exit cannot be masked by passing JSON and vice versa', async () => {
    const { config, primaryModDir } = makeDefaultConfig();

    const runnerToolFail = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') {
        return okExit(
          makeListInventoryLine(
            'example.test/demo/pkg',
            'pkg',
            join(primaryModDir, 'pkg'),
            'math.go',
            'math_test.go',
          ),
        );
      }
      if (req.subcommand === 'test') {
        return failExit(1, makePassingGoTestJson('example.test/demo/pkg', 'TestAdd'));
      }
      return okExit();
    });
    const resA = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner: runnerToolFail.runner,
    });
    expect(resA.overall.result.outcome).toBe('assertion_failure');
    expect(resA.moduleResults[0]!.testRuns[0]!.testResult.exitCode).toBe(1);
    expect(resA.moduleResults[0]!.testRuns[0]!.validation.validatorExitCode).toBe(0);
    expect(resA.moduleResults[0]!.testRuns[0]!.validation.valid).toBe(false);
    expect(resA.moduleResults[0]!.testRuns[0]!.validation.violations).toContain(
      'go_tool_nonzero_exit',
    );

    const runnerJsonFail = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') {
        return okExit(
          makeListInventoryLine(
            'example.test/demo/pkg',
            'pkg',
            join(primaryModDir, 'pkg'),
            'math.go',
            'math_test.go',
          ),
        );
      }
      if (req.subcommand === 'test') {
        return okExit(makeFailingGoTestJson('example.test/demo/pkg', 'TestAdd'));
      }
      return okExit();
    });
    const resB = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner: runnerJsonFail.runner,
    });
    expect(resB.overall.result.outcome).toBe('assertion_failure');
    expect(resB.moduleResults[0]!.testRuns[0]!.testResult.exitCode).toBe(0);
    expect(resB.moduleResults[0]!.testRuns[0]!.validation.validatorExitCode).toBe(1);
  });

  it('warm cache executes tests twice on request and rejects cached test output', async () => {
    const { config, primaryModDir } = makeDefaultConfig({ repeatWarmCacheRuns: 2 });

    const okScript = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') {
        return okExit(
          makeListInventoryLine(
            'example.test/demo/pkg',
            'pkg',
            join(primaryModDir, 'pkg'),
            'math.go',
            'math_test.go',
          ),
        );
      }
      if (req.subcommand === 'test') {
        return okExit(makePassingGoTestJson('example.test/demo/pkg', 'TestAdd', false));
      }
      return okExit();
    });

    const okRes = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner: okScript.runner,
    });
    expect(okRes.overall.result.outcome).toBe('pass');
    expect(okRes.overall.result.reason).toBe('verified_pass');
    expect(okScript.requests.filter((r) => r.subcommand === 'test')).toHaveLength(2);
    expect(okRes.moduleResults[0]!.testRuns).toHaveLength(2);
    expect(conforms(sharedDefinition('VerificationCheckResult'), okRes.overall.result)).toBe(true);

    let testCalls = 0;
    const cachedScript = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') {
        return okExit(
          makeListInventoryLine(
            'example.test/demo/pkg',
            'pkg',
            join(primaryModDir, 'pkg'),
            'math.go',
            'math_test.go',
          ),
        );
      }
      if (req.subcommand === 'test') {
        testCalls += 1;
        return okExit(makePassingGoTestJson('example.test/demo/pkg', 'TestAdd', testCalls === 2));
      }
      return okExit();
    });

    const cachedRes = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner: cachedScript.runner,
    });
    expect(cachedRes.overall.result.outcome).toBe('assertion_failure');
    expect(cachedRes.moduleResults[0]!.testRuns[1]!.validation.cachedPackages).toEqual([
      'example.test/demo/pkg',
    ]);
  });

  it('broadens shared changes safely and executes multi-module changes separately', async () => {
    const { config, repoRoot } = makeDefaultConfig({
      extraModule: true,
      rootSharedPaths: ['shared'],
    });
    mkdirSync(join(repoRoot, 'shared'), { recursive: true });
    writeFileSync(join(repoRoot, 'shared', 'config.go'), 'package shared\n');

    const { runner, requests } = makeScriptedRunner((req) => {
      if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
      if (req.subcommand === 'list') {
        const isA = req.cwd.endsWith('mod-a');
        const pkg = isA ? 'example.test/mod-a/pkg' : 'example.test/mod-b/pkg';
        return okExit(
          makeListInventoryLine(pkg, 'pkg', join(req.cwd, 'pkg'), 'math.go', 'math_test.go'),
        );
      }
      if (req.subcommand === 'test') {
        const pkg = req.cwd.endsWith('mod-a') ? 'example.test/mod-a/pkg' : 'example.test/mod-b/pkg';
        return okExit(makePassingGoTestJson(pkg, 'TestAdd'));
      }
      return okExit();
    });

    const res = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['shared/config.go'],
      runner,
    });

    expect(res.status).toBe('completed');
    expect(res.overall.result.outcome).toBe('pass');
    expect(res.moduleResults).toHaveLength(2);
    expect(res.moduleResults.map((m) => m.moduleRoot)).toEqual(['mod-a', 'mod-b']);
    expect(res.moduleResults.every((m) => m.broadened)).toBe(true);
    expect(requests.some((r) => r.cwd.endsWith('mod-a') && r.subcommand === 'test')).toBe(true);
    expect(requests.some((r) => r.cwd.endsWith('mod-b') && r.subcommand === 'test')).toBe(true);
  });

  it('empty selection cannot pass and missing preinstalled Go reports unavailable separately', async () => {
    const { config } = makeDefaultConfig();
    const { runner } = makeScriptedRunner(() => okExit());

    const noGoRes = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['README.md'],
      runner,
    });
    expect(noGoRes.status).toBe('no_go_changes');
    expect(noGoRes.overall.result.outcome).toBe('unavailable');
    expect(noGoRes.overall.result.reason).toBe('input_unavailable');

    const emptyListRes = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
      runner: makeScriptedRunner((req) => {
        if (req.subcommand === 'version') return okExit(MATCHING_GO_VERSION_OUT);
        if (req.subcommand === 'list') {
          return okExit(
            makeListInventoryLine(
              'example.test/demo/cmd/app',
              'main',
              '/fixture/cmd/app',
              'main.go',
              '',
            ),
          );
        }
        return okExit();
      }).runner,
    });
    expect(emptyListRes.overall.result.outcome).toBe('assertion_failure');

    const missingToolConfig: GoCandidateConfig = {
      ...config,
      approvedTool: {
        executablePath: join(makeTempDir('go-g2-missing-'), 'go'),
        expectedSha256: '0'.repeat(64),
      },
    };
    const missingRes = await runGoCandidateCheck(
      makeCheckInput(missingToolConfig),
      missingToolConfig,
      {
        changedPaths: ['pkg/math.go'],
        runner,
      },
    );
    expect(missingRes.overall.result.outcome).toBe('unavailable');
    expect(missingRes.overall.result.reason).toBe('runtime_unavailable');
  });
});

describe.skipIf(!REAL_SMOKE)('g2-candidate trusted_host_synthetic_only smoke', () => {
  it('runs trusted_host_synthetic_only G2 gate twice with GOCACHE unset and fails closed on deliberate assertion failure', async () => {
    const prereqs = discoverRealGoG2Prerequisites();
    expect(prereqs.available).toBe(true);
    const goPath = prereqs.details.goPath!;
    const goVersion = prereqs.details.goVersion!;
    const goos = prereqs.details.goos!;
    const goarch = prereqs.details.goarch!;
    const xdgCacheHome = prereqs.details.xdgCacheHome!;

    const repoRoot = makeTempDir('go-g2-real-repo-');
    const scratchBaseDir = makeTempDir('go-g2-real-scratch-');
    createSyntheticModuleFiles(repoRoot, '.', 'example.test/smoke', { withCmd: 'cmd/app' });

    const beforeSnap = snapshotModuleSourceDigests(repoRoot);
    const tool: GoApprovedToolBinding = {
      executablePath: goPath,
      expectedSha256: sha256File(goPath),
      expectedGoVersion: goVersion,
    };

    const config: GoCandidateConfig = {
      checkId: 'go.g2-smoke',
      repoRoot,
      checkoutRoots: [repoRoot],
      scratchBaseDir,
      approvedTool: tool,
      executionBoundary: 'trusted_host_synthetic_only',
      xdgCacheHome,
      repeatWarmCacheRuns: 2,
      toolchain: {
        goVersion,
        goos,
        goarch,
        cgoRequired: false,
        buildTags: [],
        extraFlags: ['-mod=readonly', '-p=2', '-buildvcs=false', '-count=1'],
        cachePolicy: { mode: 'trusted_shared_unset' },
      },
      modules: [
        {
          moduleRoot: '.',
          workspaceMode: 'off',
          gatePackages: ['./...'],
          buildTargets: ['./cmd/app'],
          requiredCases: [{ package: 'example.test/smoke/pkg', test: 'TestAdd' }],
        },
      ],
    };

    const passRes = await runGoCandidateCheck(makeCheckInput(config), config, {
      changedPaths: ['pkg/math.go'],
    });
    expect(passRes.executionBoundary).toBe('trusted_host_synthetic_only');
    expect(passRes.isolationVerified).toBe(false);
    expect(passRes.overall.result.outcome).toBe('pass');
    expect(passRes.overall.result.reason).toBe('verified_pass');
    expect(passRes.moduleResults[0]!.versionResult?.stdout).toContain(goVersion);
    expect(passRes.moduleResults[0]!.testRuns).toHaveLength(2);
    expect(passRes.moduleResults[0]!.testRuns[0]!.validation.cachedPackages).toEqual([]);
    expect(passRes.moduleResults[0]!.testRuns[1]!.validation.cachedPackages).toEqual([]);
    expect(passRes.moduleResults[0]!.sourceImmutable).toBe(true);
    expect(passRes.moduleResults[0]!.scratchCleanedUp).toBe(true);
    expect(snapshotModuleSourceDigests(repoRoot).combinedDigest).toBe(beforeSnap.combinedDigest);
    expect(conforms(sharedDefinition('VerificationCheckResult'), passRes.overall.result)).toBe(
      true,
    );

    const failRepo = makeTempDir('go-g2-real-fail-');
    createSyntheticModuleFiles(failRepo, '.', 'example.test/smokefail', {
      withCmd: 'cmd/app',
      failingTest: true,
    });
    const failConfig: GoCandidateConfig = {
      ...config,
      checkId: 'go.g2-smoke-fail',
      repoRoot: failRepo,
      checkoutRoots: [failRepo],
      repeatWarmCacheRuns: 1,
      modules: [
        {
          moduleRoot: '.',
          workspaceMode: 'off',
          gatePackages: ['./...'],
          buildTargets: ['./cmd/app'],
          requiredCases: [{ package: 'example.test/smokefail/pkg', test: 'TestAdd' }],
        },
      ],
    };
    const failRes = await runGoCandidateCheck(makeCheckInput(failConfig), failConfig, {
      changedPaths: ['pkg/math_test.go'],
    });
    expect(failRes.overall.result.outcome).toBe('assertion_failure');
    expect(failRes.overall.result.reason).toBe('assertion_failed');
  });
});
