import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { sharedDefinition } from '../../../src/contracts/shared';
import { conforms } from '../../../src/contracts/validation';
import type { VerificationCheckInput } from '../../../src/domain/shared';
import { checkRealGoHostPrerequisites } from '../../../verification-packs/go/g1-readiness';
import {
  DEFAULT_GO_G3_CHECK_ID,
  DEFAULT_GO_G3_RACE_PLATFORMS,
  GO_G3_REAL_SMOKE_ENV,
  createGoRaceProfile,
  probeGoRaceCapability,
  runGoRaceCheck,
  type GoRaceCheckConfig,
  type GoRaceProfileConfig,
} from '../../../verification-packs/go/g3-race';
import {
  createGoExecProcessRunner,
  type GoApprovedToolBinding,
  type GoExecCommandRequest,
  type GoExecRunner,
  type GoScratchFs,
} from '../../../verification-packs/go/go-exec';
import { computeGoModuleDigests } from '../../../verification-packs/go/policy';

const REAL_SMOKE_ENABLED = process.env[GO_G3_REAL_SMOKE_ENV] === '1';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function createFakeGoTool(): GoApprovedToolBinding {
  const dir = makeTempDir('go-race-fakebin-');
  const exePath = join(dir, 'go');
  const content = '#!/bin/sh\necho "fake go"\n';
  writeFileSync(exePath, content, { mode: 0o755 });
  return {
    executablePath: exePath,
    expectedSha256: sha256Hex(content),
  };
}

function makeCheckInputFor(config: GoRaceProfileConfig): VerificationCheckInput {
  const bundle = createGoRaceProfile(config);
  const refSha = 'a'.repeat(40);
  return {
    checkId: bundle.manifest.checkId,
    profileVersion: bundle.manifest.profileVersion,
    profileDigest: bundle.manifest.profileDigest,
    policyDigest: 'b'.repeat(64),
    inputDigest: 'c'.repeat(64),
    assignmentGeneration: 1,
    requiredChecksDigest: 'd'.repeat(64),
    stage: 'work',
    target: {
      kind: 'candidate',
      scopeId: 'scope-g3-synthetic',
      runId: 'run-g3-synthetic',
      taskId: 'task-g3-synthetic',
      workAttempt: 0,
      originalProducerMemberId: 'member-g3-worker',
      originalProducerUserId: 'user-g3-worker',
      baseSha: refSha,
      commitSha: 'e'.repeat(40),
      treeSha: 'f'.repeat(40),
      sourceDigest: '1'.repeat(64),
    },
  };
}

function makeSyntheticFixture(opts?: { withRace?: boolean }): {
  root: string;
  repoRoot: string;
  modDir: string;
  scratchBase: string;
  sharedCache: string;
  goModContent: string;
} {
  const root = makeTempDir('go-race-fixture-');
  const repoRoot = join(root, 'repo');
  const modDir = join(repoRoot, 'services', 'race-demo');
  const scratchBase = join(root, 'scratch');
  const sharedCache = join(root, 'shared-cache');
  mkdirSync(modDir, { recursive: true });
  mkdirSync(scratchBase, { recursive: true });
  mkdirSync(sharedCache, { recursive: true });

  const goModContent = 'module example.invalid/racedemo\n\ngo 1.22\n';
  writeFileSync(join(modDir, 'go.mod'), goModContent);

  if (opts?.withRace) {
    writeFileSync(
      join(modDir, 'race_test.go'),
      [
        'package racedemo',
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
        '\tgo func() {',
        '\t\tdefer wg.Done()',
        '\t\tfor i := 0; i < 1000; i++ {',
        '\t\t\tcount++',
        '\t\t}',
        '\t}()',
        '\tgo func() {',
        '\t\tdefer wg.Done()',
        '\t\tfor i := 0; i < 1000; i++ {',
        '\t\t\tcount++',
        '\t\t}',
        '\t}()',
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
        'package racedemo',
        '',
        'import (',
        '\t"sync"',
        '\t"testing"',
        ')',
        '',
        'func TestConcurrentCounter(t *testing.T) {',
        '\tvar mu sync.Mutex',
        '\tvar count int',
        '\tvar wg sync.WaitGroup',
        '\twg.Add(2)',
        '\tgo func() {',
        '\t\tdefer wg.Done()',
        '\t\tfor i := 0; i < 1000; i++ {',
        '\t\t\tmu.Lock()',
        '\t\t\tcount++',
        '\t\t\tmu.Unlock()',
        '\t\t}',
        '\t}()',
        '\tgo func() {',
        '\t\tdefer wg.Done()',
        '\t\tfor i := 0; i < 1000; i++ {',
        '\t\t\tmu.Lock()',
        '\t\t\tcount++',
        '\t\t\tmu.Unlock()',
        '\t\t}',
        '\t}()',
        '\twg.Wait()',
        '\tif count != 2000 {',
        '\t\tt.Fatalf("expected 2000, got %d", count)',
        '\t}',
        '}',
        '',
      ].join('\n'),
    );
  }

  return { root, repoRoot, modDir, scratchBase, sharedCache, goModContent };
}

function makeBaseProfileConfig(
  fixture: ReturnType<typeof makeSyntheticFixture>,
  overrides: Partial<GoRaceProfileConfig> = {},
): GoRaceProfileConfig {
  const digests = computeGoModuleDigests({ goMod: fixture.goModContent });
  return {
    network: 'none',
    moduleConfig: {
      moduleRoot: 'services/race-demo',
      workspaceMode: 'off',
      approvedModuleRoots: ['services/race-demo'],
    },
    toolchain: {
      goVersion: 'go1.26.6',
      goos: 'linux',
      goarch: 'amd64',
      cgoRequired: true,
      buildTags: [],
      extraFlags: ['-race', '-count=1'],
      cachePolicy: {
        mode: 'trusted_shared_unset',
      },
    },
    selectedPackages: ['.'],
    moduleDigests: digests,
    ...overrides,
  };
}

function makeBaseRaceConfig(
  fixture: ReturnType<typeof makeSyntheticFixture>,
  tool: GoApprovedToolBinding,
  overrides: Partial<GoRaceCheckConfig> = {},
): GoRaceCheckConfig {
  const baseProfile = makeBaseProfileConfig(fixture);
  return {
    ...baseProfile,
    repoRoot: fixture.repoRoot,
    scratchBaseDir: fixture.scratchBase,
    checkoutRoots: [fixture.repoRoot],
    xdgCacheHome: fixture.sharedCache,
    approvedTool: tool,
    cCompilerPath: '/usr/bin/cc',
    expectedPackages: ['example.invalid/racedemo'],
    requiredCases: [{ package: 'example.invalid/racedemo', test: 'TestConcurrentCounter' }],
    executionBoundary: 'in_boundary_runner',
    ...overrides,
  };
}

const HEALTHY_CC_PROBE = async () => ({
  available: true,
  linkVerified: true,
  identity: 'gcc (synthetic 14.0)',
});

function makeHealthyRaceJson(pkg = 'example.invalid/racedemo', test = 'TestConcurrentCounter') {
  return [
    { Time: '2026-12-21T22:00:00Z', Action: 'start', Package: pkg },
    { Time: '2026-12-21T22:00:00Z', Action: 'run', Package: pkg, Test: test },
    { Time: '2026-12-21T22:00:00Z', Action: 'pass', Package: pkg, Test: test, Elapsed: 0.02 },
    {
      Time: '2026-12-21T22:00:00Z',
      Action: 'output',
      Package: pkg,
      Output: `ok  \t${pkg}\t0.021s\n`,
    },
    { Time: '2026-12-21T22:00:00Z', Action: 'pass', Package: pkg, Elapsed: 0.021 },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n');
}

function makeDataRaceJson(pkg = 'example.invalid/racedemo', test = 'TestConcurrentCounter') {
  return [
    { Time: '2026-12-21T22:00:00Z', Action: 'start', Package: pkg },
    { Time: '2026-12-21T22:00:00Z', Action: 'run', Package: pkg, Test: test },
    {
      Time: '2026-12-21T22:00:00Z',
      Action: 'output',
      Package: pkg,
      Test: test,
      Output: 'WARNING: DATA RACE\nWrite at 0x00c00001a0f8 by goroutine 7:\n',
    },
    {
      Time: '2026-12-21T22:00:00Z',
      Action: 'output',
      Package: pkg,
      Test: test,
      Output: '    testing.go:123: race detected during execution of test\n',
    },
    { Time: '2026-12-21T22:00:00Z', Action: 'fail', Package: pkg, Test: test, Elapsed: 0.02 },
    {
      Time: '2026-12-21T22:00:00Z',
      Action: 'output',
      Package: pkg,
      Output: `FAIL\t${pkg}\t0.022s\n`,
    },
    { Time: '2026-12-21T22:00:00Z', Action: 'fail', Package: pkg, Elapsed: 0.022 },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n');
}

function makeMockRunner(opts: {
  versionLine?: string;
  envGoos?: string;
  envGoarch?: string;
  envCgo?: string;
  envCc?: string;
  testStdout?: string;
  testStderr?: string;
  testExitCode?: number | null;
  testTimedOut?: boolean;
  testOutputTruncated?: boolean;
  requests?: GoExecCommandRequest[];
}): GoExecRunner {
  const versionLine = opts.versionLine ?? 'go version go1.26.6 linux/amd64\n';
  const envGoos = opts.envGoos ?? 'linux';
  const envGoarch = opts.envGoarch ?? 'amd64';
  const envCgo = opts.envCgo ?? '1';
  const envCc = opts.envCc ?? '/usr/bin/cc';
  return {
    run: vi.fn(async (req: GoExecCommandRequest) => {
      opts.requests?.push(req);
      if (req.subcommand === 'version') {
        return {
          kind: 'exited' as const,
          exitCode: 0,
          signal: null,
          stdout: versionLine,
          stderr: '',
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      }
      if (req.subcommand === 'env') {
        return {
          kind: 'exited' as const,
          exitCode: 0,
          signal: null,
          stdout: `${envGoos}\n${envGoarch}\n${envCgo}\n${envCc}\n`,
          stderr: '',
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      }
      if (req.subcommand === 'test') {
        return {
          kind: 'exited' as const,
          exitCode: opts.testExitCode === undefined ? 0 : opts.testExitCode,
          signal: opts.testTimedOut ? ('SIGKILL' as const) : null,
          stdout: opts.testStdout ?? makeHealthyRaceJson(),
          stderr: opts.testStderr ?? '',
          outputTruncated: opts.testOutputTruncated ?? false,
          timedOut: opts.testTimedOut ?? false,
          reaped: true,
        };
      }
      return {
        kind: 'exited' as const,
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: `unexpected subcommand: ${req.subcommand}`,
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      };
    }),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('G3 Go race profile (portable)', () => {
  it('creates an approved #79 race profile pinning cgoRequired, supported OS/arch matrix, flags, and separate checkId', () => {
    const fixture = makeSyntheticFixture();
    const bundle = createGoRaceProfile(makeBaseProfileConfig(fixture));

    expect(bundle.manifest.checkId).toBe(DEFAULT_GO_G3_CHECK_ID);
    expect(bundle.manifest.checkId).not.toBe('go.g2-candidate');
    expect(bundle.manifest.requiredCapabilities).toContain('go_race_detector');
    expect(bundle.manifest.requiredCapabilities).toContain('cgo');
    expect(bundle.manifest.requiredCapabilities).toContain('c_compiler');
    expect(bundle.supportedPlatforms).toEqual(DEFAULT_GO_G3_RACE_PLATFORMS);
    expect(bundle.manifest.inputs.cgoRequired).toBe(true);
    expect(bundle.manifest.inputs.raceRequired).toBe(true);
    expect(bundle.pinnedFlags).toEqual(
      expect.arrayContaining([
        '-race',
        '-count=1',
        '-mod=readonly',
        '-p=2',
        '-json',
        '-buildvcs=false',
      ]),
    );

    // Rejects cgoRequired: false and rejects reusing G2's base checkId.
    expect(() =>
      createGoRaceProfile(
        makeBaseProfileConfig(fixture, {
          toolchain: {
            ...makeBaseProfileConfig(fixture).toolchain,
            cgoRequired: false,
          },
        }),
      ),
    ).toThrow();
    expect(() =>
      createGoRaceProfile(makeBaseProfileConfig(fixture, { checkId: 'go.g2-candidate' })),
    ).toThrow();
  });

  it('fails verification as assertion_failure with raceDetected=true when a fixture reports a DATA RACE', async () => {
    const fixture = makeSyntheticFixture({ withRace: true });
    const tool = createFakeGoTool();
    const requests: GoExecCommandRequest[] = [];
    const runner = makeMockRunner({
      requests,
      testStdout: makeDataRaceJson(),
      testExitCode: 1,
    });
    const config = makeBaseRaceConfig(fixture, tool);

    const res = await runGoRaceCheck(makeCheckInputFor(config), config, {
      runner,
      probeCC: HEALTHY_CC_PROBE,
    });

    expect(res.verification.result.outcome).toBe('assertion_failure');
    expect(res.verification.result.reason).toBe('assertion_failed');
    expect(res.raceDetected).toBe(true);
    expect(res.diagnosticCode).toBe('data_race_detected');
    expect(res.toolExitCode).toBe(1);
    expect(res.validatorExitCode).toBe(1);
    expect(res.scratchCleanedUp).toBe(true);
    expect(conforms(sharedDefinition('VerificationCheckResult'), res.verification.result)).toBe(
      true,
    );
    expect(
      requests.some(
        (r) => r.subcommand === 'test' && r.args.includes('-race') && r.args.includes('-count=1'),
      ),
    ).toBe(true);
  });

  it('returns waitable unavailable without running non-race go test for unsupported arch, disabled CGO, or missing C compiler', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();

    // Unsupported arch (linux/386)
    const archRequests: GoExecCommandRequest[] = [];
    const archConfig = makeBaseRaceConfig(fixture, tool, {
      toolchain: {
        ...makeBaseProfileConfig(fixture).toolchain,
        goos: 'linux',
        goarch: '386',
      },
    });
    const unsupportedArch = await runGoRaceCheck(makeCheckInputFor(archConfig), archConfig, {
      runner: makeMockRunner({
        requests: archRequests,
        versionLine: 'go version go1.26.6 linux/386\n',
        envGoos: 'linux',
        envGoarch: '386',
      }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(unsupportedArch.verification.result.outcome).toBe('unavailable');
    expect(unsupportedArch.verification.result.reason).toBe('runtime_unavailable');
    expect(unsupportedArch.diagnosticCode).toBe('race_unsupported_platform');
    expect(unsupportedArch.raceDetected).toBe(false);
    expect(archRequests.some((r) => r.subcommand === 'test')).toBe(false);

    // Disabled CGO reported by go env
    const cgoRequests: GoExecCommandRequest[] = [];
    const cgoConfig = makeBaseRaceConfig(fixture, tool);
    const disabledCgo = await runGoRaceCheck(makeCheckInputFor(cgoConfig), cgoConfig, {
      runner: makeMockRunner({
        requests: cgoRequests,
        envCgo: '0',
      }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(disabledCgo.verification.result.outcome).toBe('unavailable');
    expect(disabledCgo.verification.result.reason).toBe('runtime_unavailable');
    expect(disabledCgo.diagnosticCode).toBe('cgo_disabled');
    expect(cgoRequests.some((r) => r.subcommand === 'test')).toBe(false);

    // Missing C compiler
    const ccRequests: GoExecCommandRequest[] = [];
    const ccConfig = makeBaseRaceConfig(fixture, tool, { cCompilerPath: undefined });
    const missingCc = await runGoRaceCheck(makeCheckInputFor(ccConfig), ccConfig, {
      runner: makeMockRunner({
        requests: ccRequests,
        envCc: '',
      }),
      probeCC: async () => ({ available: false }),
    });
    expect(missingCc.verification.result.outcome).toBe('unavailable');
    expect(missingCc.verification.result.reason).toBe('runtime_unavailable');
    expect(missingCc.diagnosticCode).toBe('c_compiler_unavailable');
    expect(ccRequests.some((r) => r.subcommand === 'test')).toBe(false);

    // Direct probeGoRaceCapability with explicit cgoEnabled='0' returns waitable unavailable.
    const cap = await probeGoRaceCapability(makeBaseRaceConfig(fixture, tool), {
      runner: makeMockRunner({ envCgo: '0' }),
      cgoEnabledOverride: '0',
      scratchDir: makeTempDir('go-race-probe-scratch-'),
    });
    expect(cap.available).toBe(false);
    expect(cap.outcome).toBe('unavailable');
    expect(cap.reason).toBe('runtime_unavailable');
    expect(cap.diagnosticCode).toBe('cgo_disabled');
  });

  it('passes clean race-free fixture with valid A2 VerificationCheckResult and pinned -race evidence', async () => {
    const fixture = makeSyntheticFixture({ withRace: false });
    const tool = createFakeGoTool();
    const requests: GoExecCommandRequest[] = [];
    const runner = makeMockRunner({ requests });
    const config = makeBaseRaceConfig(fixture, tool);

    const res = await runGoRaceCheck(makeCheckInputFor(config), config, {
      runner,
      probeCC: HEALTHY_CC_PROBE,
    });

    expect(res.verification.result.outcome).toBe('pass');
    expect(res.verification.result.reason).toBe('verified_pass');
    expect(res.raceDetected).toBe(false);
    expect(res.diagnosticCode).toBe('ok');
    expect(res.toolExitCode).toBe(0);
    expect(res.validatorExitCode).toBe(0);
    expect(res.cCompilerIdentity).toBe('gcc (synthetic 14.0)');
    expect(res.verification.evidence.cgoRequired).toBe(true);
    expect(res.verification.evidence.extraFlags).toEqual(
      expect.arrayContaining([
        '-race',
        '-count=1',
        '-mod=readonly',
        '-p=2',
        '-json',
        '-buildvcs=false',
      ]),
    );
    expect(res.verification.evidence.fixtureVersions.cCompilerDigest).toBe(
      sha256Hex('gcc (synthetic 14.0)'),
    );
    expect(res.verification.evidence.fixtureVersions.raceDetected).toBe('false');
    expect(res.verification.evidence.counts).toEqual({ passed: 1, failed: 0, skipped: 0 });
    expect(conforms(sharedDefinition('VerificationCheckResult'), res.verification.result)).toBe(
      true,
    );

    const testReq = requests.find((r) => r.subcommand === 'test');
    expect(testReq?.env.CGO_ENABLED).toBe('1');
    expect(testReq?.env.GOPROXY).toBe('off');
    expect(testReq?.env.GOTOOLCHAIN).toBe('local');
    expect(testReq?.env.GOSUMDB).toBe('off');
    expect(Object.hasOwn(testReq?.env ?? {}, 'GOCACHE')).toBe(false);
  });

  it('fails closed on missing expected package, unapproved skip, cached output, and independent exit mismatch', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const pkg = 'example.invalid/racedemo';

    // Missing expected package
    const missingCfg = makeBaseRaceConfig(fixture, tool, {
      expectedPackages: [pkg, 'example.invalid/racedemo/missing'],
    });
    const missingPkg = await runGoRaceCheck(makeCheckInputFor(missingCfg), missingCfg, {
      runner: makeMockRunner({ testStdout: makeHealthyRaceJson(pkg), testExitCode: 0 }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(missingPkg.verification.result.outcome).toBe('assertion_failure');
    expect(missingPkg.toolExitCode).toBe(0);
    expect(missingPkg.validatorExitCode).toBe(1);

    // Unapproved skip
    const skipStdout = [
      { Action: 'start', Package: pkg },
      { Action: 'run', Package: pkg, Test: 'TestConcurrentCounter' },
      { Action: 'pass', Package: pkg, Test: 'TestConcurrentCounter' },
      { Action: 'run', Package: pkg, Test: 'TestSkipped' },
      { Action: 'skip', Package: pkg, Test: 'TestSkipped' },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');
    const skipCfg = makeBaseRaceConfig(fixture, tool);
    const unapprovedSkip = await runGoRaceCheck(makeCheckInputFor(skipCfg), skipCfg, {
      runner: makeMockRunner({ testStdout: skipStdout, testExitCode: 0 }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(unapprovedSkip.verification.result.outcome).toBe('assertion_failure');
    expect(unapprovedSkip.validatorExitCode).toBe(1);

    // Cached package output
    const cachedStdout = [
      { Action: 'start', Package: pkg },
      { Action: 'run', Package: pkg, Test: 'TestConcurrentCounter' },
      { Action: 'pass', Package: pkg, Test: 'TestConcurrentCounter' },
      { Action: 'output', Package: pkg, Output: `ok  \t${pkg}\t(cached)\n` },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');
    const cachedCfg = makeBaseRaceConfig(fixture, tool);
    const cached = await runGoRaceCheck(makeCheckInputFor(cachedCfg), cachedCfg, {
      runner: makeMockRunner({ testStdout: cachedStdout, testExitCode: 0 }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(cached.verification.result.outcome).toBe('assertion_failure');
    expect(cached.validatorExitCode).toBe(1);

    // Non-zero tool exit with otherwise clean JSON is never masked.
    const toolFailCfg = makeBaseRaceConfig(fixture, tool);
    const toolFailed = await runGoRaceCheck(makeCheckInputFor(toolFailCfg), toolFailCfg, {
      runner: makeMockRunner({ testStdout: makeHealthyRaceJson(pkg), testExitCode: 1 }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(toolFailed.verification.result.outcome).toBe('assertion_failure');
    expect(toolFailed.toolExitCode).toBe(1);
    expect(toolFailed.validatorExitCode).toBe(0);
  });

  it('fails closed on source mutation during execution and on scratch cleanup failure', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();

    // Source mutation during test execution
    const mutatingRunner: GoExecRunner = {
      run: vi.fn(async (req: GoExecCommandRequest) => {
        if (req.subcommand === 'version') {
          return {
            kind: 'exited' as const,
            exitCode: 0,
            signal: null,
            stdout: 'go version go1.26.6 linux/amd64\n',
            stderr: '',
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }
        if (req.subcommand === 'env') {
          return {
            kind: 'exited' as const,
            exitCode: 0,
            signal: null,
            stdout: 'linux\namd64\n1\n/usr/bin/cc\n',
            stderr: '',
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }
        writeFileSync(join(fixture.modDir, 'mutated.go'), 'package racedemo\n');
        return {
          kind: 'exited' as const,
          exitCode: 0,
          signal: null,
          stdout: makeHealthyRaceJson(),
          stderr: '',
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      }),
    };

    const mutatedCfg = makeBaseRaceConfig(fixture, tool);
    const mutated = await runGoRaceCheck(makeCheckInputFor(mutatedCfg), mutatedCfg, {
      runner: mutatingRunner,
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(mutated.verification.result.outcome).toBe('assertion_failure');
    expect(mutated.verification.result.reason).toBe('contract_or_output_mismatch');
    expect(mutated.diagnosticCode).toBe('source_mutated');

    // Scratch cleanup failure
    const fixture2 = makeSyntheticFixture();
    const createdScratch = join(fixture2.scratchBase, 'postbox-go-race-fail');
    const failingFs: GoScratchFs = {
      lstat: (p) => lstatSync(p),
      realpath: (p) => p,
      isDirectory: () => true,
      mkdtemp: () => {
        mkdirSync(createdScratch, { recursive: true });
        return createdScratch;
      },
      chmod: () => {},
      removeDir: () => {
        throw new Error('simulated cleanup failure');
      },
    };
    const cleanupCfg = makeBaseRaceConfig(fixture2, tool);
    const cleanupFail = await runGoRaceCheck(makeCheckInputFor(cleanupCfg), cleanupCfg, {
      runner: makeMockRunner({}),
      probeCC: HEALTHY_CC_PROBE,
      scratchFs: failingFs,
    });
    expect(cleanupFail.verification.result.outcome).toBe('unknown');
    expect(cleanupFail.verification.result.reason).toBe('mixed_observations');
    expect(cleanupFail.verification.classification.isTrustedPass).toBe(false);
    expect(cleanupFail.verification.evidence.counts.passed).toBe(1);
    expect(cleanupFail.diagnosticCode).toBe('scratch_cleanup_failed');
    expect(cleanupFail.scratchCleanedUp).toBe(false);
  });

  // Review attempt 1 regressions (Findings 1-5)
  it('rejects mismatched A2 checkId/profileDigest/profileVersion, exceeding bounds, unreconciled selectedCases, and unsupported flags', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const config = makeBaseRaceConfig(fixture, tool);
    const validInput = makeCheckInputFor(config);

    // Mismatched checkId (G2 checkId)
    await expect(
      runGoRaceCheck({ ...validInput, checkId: 'go.g2-candidate' }, config, {
        runner: makeMockRunner({}),
        probeCC: HEALTHY_CC_PROBE,
      }),
    ).rejects.toThrow();

    // Bogus profileDigest
    await expect(
      runGoRaceCheck({ ...validInput, profileDigest: 'a'.repeat(64) }, config, {
        runner: makeMockRunner({}),
        probeCC: HEALTHY_CC_PROBE,
      }),
    ).rejects.toThrow();

    // Wrong profileVersion
    await expect(
      runGoRaceCheck({ ...validInput, profileVersion: '9.9.9' }, config, {
        runner: makeMockRunner({}),
        probeCC: HEALTHY_CC_PROBE,
      }),
    ).rejects.toThrow();

    // timeoutMs exceeding manifest resourceBounds.timeoutMs
    const overBoundCfg = makeBaseRaceConfig(fixture, tool, { timeoutMs: 65_000 });
    await expect(
      runGoRaceCheck(makeCheckInputFor(overBoundCfg), overBoundCfg, {
        runner: makeMockRunner({}),
        probeCC: HEALTHY_CC_PROBE,
      }),
    ).rejects.toThrow();

    // -trimpath pinned in extraFlags MUST be forwarded in dispatched go test argv
    const trimRequests: GoExecCommandRequest[] = [];
    const trimCfg = makeBaseRaceConfig(fixture, tool, {
      toolchain: {
        ...makeBaseProfileConfig(fixture).toolchain,
        extraFlags: ['-race', '-count=1', '-trimpath'],
      },
    });
    const trimRes = await runGoRaceCheck(makeCheckInputFor(trimCfg), trimCfg, {
      runner: makeMockRunner({ requests: trimRequests }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(trimRes.verification.result.outcome).toBe('pass');
    const trimTestReq = trimRequests.find((r) => r.subcommand === 'test');
    expect(trimTestReq?.args).toContain('-trimpath');

    // Unsupported/conflicting flags rejected
    expect(() =>
      createGoRaceProfile(
        makeBaseProfileConfig(fixture, {
          toolchain: {
            ...makeBaseProfileConfig(fixture).toolchain,
            extraFlags: ['-race', '-count=1', '-p=1'],
          },
        }),
      ),
    ).toThrow();
    expect(() =>
      createGoRaceProfile(
        makeBaseProfileConfig(fixture, {
          toolchain: {
            ...makeBaseProfileConfig(fixture).toolchain,
            extraFlags: ['-race', '-count=1', '-short'],
          },
        }),
      ),
    ).toThrow();

    // Unreconciled selectedCases vs requiredCases rejected
    const badCasesCfg = makeBaseRaceConfig(fixture, tool, {
      selectedCases: ['example.invalid/racedemo#OtherTest'],
    });
    expect(() => createGoRaceProfile(badCasesCfg)).toThrow();
    await expect(
      runGoRaceCheck(validInput, badCasesCfg, {
        runner: makeMockRunner({}),
        probeCC: HEALTHY_CC_PROBE,
      }),
    ).rejects.toThrow();
  });

  it('rejects inconsistent go version/env target, missing in-boundary CC probe, unverified link proof, and hung CC probe', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();

    // go version reports darwin/arm64 when linux/amd64 approved
    const verMismatchReqs: GoExecCommandRequest[] = [];
    const verCfg = makeBaseRaceConfig(fixture, tool);
    const verMismatch = await runGoRaceCheck(makeCheckInputFor(verCfg), verCfg, {
      runner: makeMockRunner({
        requests: verMismatchReqs,
        versionLine: 'go version go1.26.6 darwin/arm64\n',
      }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(verMismatch.verification.result.outcome).toBe('unavailable');
    expect(verMismatch.diagnosticCode).toBe('toolchain_target_mismatch');
    expect(verMismatchReqs.some((r) => r.subcommand === 'test')).toBe(false);

    // go env reports GOARCH=arm64 when linux/amd64 approved
    const envMismatchReqs: GoExecCommandRequest[] = [];
    const envCfg = makeBaseRaceConfig(fixture, tool);
    const envMismatch = await runGoRaceCheck(makeCheckInputFor(envCfg), envCfg, {
      runner: makeMockRunner({
        requests: envMismatchReqs,
        envGoarch: 'arm64',
      }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(envMismatch.verification.result.outcome).toBe('unavailable');
    expect(envMismatch.diagnosticCode).toBe('toolchain_target_mismatch');
    expect(envMismatchReqs.some((r) => r.subcommand === 'test')).toBe(false);

    // in_boundary_runner without probeCC cannot fall back to host stat of process.execPath
    const noProbeReqs: GoExecCommandRequest[] = [];
    const noProbeCfg = makeBaseRaceConfig(fixture, tool, { cCompilerPath: process.execPath });
    const noProbe = await runGoRaceCheck(makeCheckInputFor(noProbeCfg), noProbeCfg, {
      runner: makeMockRunner({ requests: noProbeReqs }),
    });
    expect(noProbe.verification.result.outcome).toBe('unavailable');
    expect(noProbe.diagnosticCode).toBe('c_compiler_unavailable');
    expect(noProbeReqs.some((r) => r.subcommand === 'test')).toBe(false);

    // probeCC without linkVerified: true fails closed as unavailable
    const noLinkReqs: GoExecCommandRequest[] = [];
    const noLinkCfg = makeBaseRaceConfig(fixture, tool);
    const noLink = await runGoRaceCheck(makeCheckInputFor(noLinkCfg), noLinkCfg, {
      runner: makeMockRunner({ requests: noLinkReqs }),
      probeCC: async () => ({ available: true, identity: 'cc 1.0' }),
    });
    expect(noLink.verification.result.outcome).toBe('unavailable');
    expect(noLink.diagnosticCode).toBe('c_compiler_unavailable');
    expect(noLinkReqs.some((r) => r.subcommand === 'test')).toBe(false);

    // Hung probeCC settles boundedly as unavailable
    const hungCfg = makeBaseRaceConfig(fixture, tool, { timeoutMs: 250 });
    const hung = await runGoRaceCheck(makeCheckInputFor(hungCfg), hungCfg, {
      runner: makeMockRunner({}),
      probeCC: () => new Promise(() => {}),
    });
    expect(hung.verification.result.outcome).toBe('unavailable');
    expect(hung.diagnosticCode).toBe('c_compiler_unavailable');
  });

  it('excludes canonical repoRoot from scratch and rejects mutated go.mod before probe and during execution', async () => {
    const fixture = makeSyntheticFixture();
    const sibling = makeTempDir('go-race-unrelated-sibling-');
    const tool = createFakeGoTool();

    // checkoutRoots omits repoRoot while scratchBaseDir is inside repoRoot
    const insideCfg = makeBaseRaceConfig(fixture, tool, {
      checkoutRoots: [sibling],
      scratchBaseDir: fixture.repoRoot,
    });
    const insideReqs: GoExecCommandRequest[] = [];
    const insideRes = await runGoRaceCheck(makeCheckInputFor(insideCfg), insideCfg, {
      runner: makeMockRunner({ requests: insideReqs }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(insideRes.verification.result.outcome).toBe('unavailable');
    expect(insideRes.diagnosticCode).toBe('scratch_inside_checkout');
    expect(insideReqs).toHaveLength(0);

    // go.mod mutated after pinning moduleDigests is rejected before dispatch
    const mutatedCfg = makeBaseRaceConfig(fixture, tool);
    const input = makeCheckInputFor(mutatedCfg);
    writeFileSync(join(fixture.modDir, 'go.mod'), `${fixture.goModContent}\n// tampered\n`);
    await expect(
      runGoRaceCheck(input, mutatedCfg, {
        runner: makeMockRunner({}),
        probeCC: HEALTHY_CC_PROBE,
      }),
    ).rejects.toThrow();
  });

  it('preserves observed DATA RACE and failed counts as retained non-retryable mixed across cleanup failure, timeout, and truncation', async () => {
    const fixture = makeSyntheticFixture({ withRace: true });
    const tool = createFakeGoTool();

    // 1. Complete DATA RACE + throwing scratch removeDir
    const createdScratch = join(fixture.scratchBase, 'postbox-go-race-mixed');
    const failingFs: GoScratchFs = {
      lstat: (p) => lstatSync(p),
      realpath: (p) => p,
      isDirectory: () => true,
      mkdtemp: () => {
        mkdirSync(createdScratch, { recursive: true });
        return createdScratch;
      },
      chmod: () => {},
      removeDir: () => {
        throw new Error('simulated cleanup failure');
      },
    };
    const cleanupRaceCfg = makeBaseRaceConfig(fixture, tool);
    const cleanupRace = await runGoRaceCheck(makeCheckInputFor(cleanupRaceCfg), cleanupRaceCfg, {
      runner: makeMockRunner({ testStdout: makeDataRaceJson(), testExitCode: 1 }),
      probeCC: HEALTHY_CC_PROBE,
      scratchFs: failingFs,
    });
    expect(cleanupRace.raceDetected).toBe(true);
    expect(cleanupRace.scratchCleanedUp).toBe(false);
    expect(cleanupRace.verification.result.outcome).toBe('unknown');
    expect(cleanupRace.verification.result.reason).toBe('mixed_observations');
    expect(cleanupRace.verification.classification.isRetainedProductFailure).toBe(true);
    expect(cleanupRace.verification.classification.isRetryableUnavailable).toBe(false);
    expect(cleanupRace.verification.evidence.counts.failed).toBe(1);

    // 2. Timed out with complete DATA RACE output
    const timeoutCfg = makeBaseRaceConfig(fixture, tool);
    const timeoutRace = await runGoRaceCheck(makeCheckInputFor(timeoutCfg), timeoutCfg, {
      runner: makeMockRunner({
        testStdout: makeDataRaceJson(),
        testExitCode: 1,
        testTimedOut: true,
      }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(timeoutRace.raceDetected).toBe(true);
    expect(timeoutRace.verification.result.outcome).toBe('unknown');
    expect(timeoutRace.verification.result.reason).toBe('mixed_observations');
    expect(timeoutRace.verification.classification.isRetainedProductFailure).toBe(true);
    expect(timeoutRace.verification.classification.isRetryableUnavailable).toBe(false);
    expect(timeoutRace.verification.evidence.counts.failed).toBe(1);

    // 3. Truncated output with complete DATA RACE prefix before partial JSON record
    const truncatedCfg = makeBaseRaceConfig(fixture, tool);
    const truncatedRace = await runGoRaceCheck(makeCheckInputFor(truncatedCfg), truncatedCfg, {
      runner: makeMockRunner({
        testStdout: `${makeDataRaceJson()}\n{"Action":"out`,
        testExitCode: 1,
        testOutputTruncated: true,
      }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(truncatedRace.raceDetected).toBe(true);
    expect(truncatedRace.verification.result.outcome).toBe('unknown');
    expect(truncatedRace.verification.result.reason).toBe('mixed_observations');
    expect(truncatedRace.verification.classification.isRetainedProductFailure).toBe(true);
    expect(truncatedRace.verification.classification.isRetryableUnavailable).toBe(false);
    expect(truncatedRace.verification.evidence.counts.failed).toBe(1);
  });

  it('binds actual observed test case identities into A2 evidenceDigest and preserves missing exit codes without fabricating -1', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const pkg = 'example.invalid/racedemo';
    const noReqCfg = makeBaseRaceConfig(fixture, tool, {
      requiredCases: undefined,
      selectedCases: undefined,
    });
    const input = makeCheckInputFor(noReqCfg);

    const runA = await runGoRaceCheck(input, noReqCfg, {
      runner: makeMockRunner({ testStdout: makeHealthyRaceJson(pkg, 'TestcaseA') }),
      probeCC: HEALTHY_CC_PROBE,
    });
    const runB = await runGoRaceCheck(input, noReqCfg, {
      runner: makeMockRunner({ testStdout: makeHealthyRaceJson(pkg, 'TestcaseB') }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(runA.verification.result.outcome).toBe('pass');
    expect(runB.verification.result.outcome).toBe('pass');
    expect(runA.verification.evidenceDigest).not.toBe(runB.verification.evidenceDigest);

    // Missing exit code (null) is preserved instead of fabricating -1
    const nullExitCfg = makeBaseRaceConfig(fixture, tool);
    const nullExit = await runGoRaceCheck(makeCheckInputFor(nullExitCfg), nullExitCfg, {
      runner: makeMockRunner({ testStdout: makeHealthyRaceJson(pkg), testExitCode: null }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(nullExit.toolExitCode).toBeNull();
    expect(nullExit.verification.result.outcome).not.toBe('pass');
    expect(nullExit.verification.evidence.toolExits.some((e) => e.exitCode === -1)).toBe(false);
  });

  it('enforces selectedCases even when requiredCases is omitted while preserving package-only mode', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const pkg = 'example.invalid/racedemo';

    const selectedOnlyCfg = makeBaseRaceConfig(fixture, tool, {
      requiredCases: undefined,
      selectedCases: [`${pkg}#TestRaceTarget`],
    });
    const selectedOnlyRes = await runGoRaceCheck(
      makeCheckInputFor(selectedOnlyCfg),
      selectedOnlyCfg,
      {
        runner: makeMockRunner({ testStdout: makeHealthyRaceJson(pkg, 'TestUnitOnly') }),
        probeCC: HEALTHY_CC_PROBE,
      },
    );
    expect(selectedOnlyRes.verification.result.outcome).not.toBe('pass');
    expect(selectedOnlyRes.verification.classification.isTrustedPass).toBe(false);

    // Malformed selectedCases entry without package#test separator is rejected
    const badSelectedCfg = makeBaseRaceConfig(fixture, tool, {
      requiredCases: undefined,
      selectedCases: ['not-a-qualified-case'],
    });
    expect(() => createGoRaceProfile(badSelectedCfg)).toThrow();

    // Package-only mode when neither selectedCases nor requiredCases is specified still passes
    const pkgOnlyCfg = makeBaseRaceConfig(fixture, tool, {
      requiredCases: undefined,
      selectedCases: undefined,
    });
    const pkgOnlyRes = await runGoRaceCheck(makeCheckInputFor(pkgOnlyCfg), pkgOnlyCfg, {
      runner: makeMockRunner({ testStdout: makeHealthyRaceJson(pkg, 'TestUnitOnly') }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(pkgOnlyRes.verification.result.outcome).toBe('pass');
    expect(pkgOnlyRes.verification.result.reason).toBe('verified_pass');
  });

  it('requires literal boolean true for compiler probe available and linkVerified before dispatching go test', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const badResponses: unknown[] = [
      { available: 'false', linkVerified: true, identity: 'gcc 13' },
      { available: true, linkVerified: 'true', identity: 'gcc 13' },
      { available: true, linkVerified: true, identity: '' },
      null,
      'ok',
    ];

    for (const bad of badResponses) {
      const reqs: GoExecCommandRequest[] = [];
      const cfg = makeBaseRaceConfig(fixture, tool);
      const res = await runGoRaceCheck(makeCheckInputFor(cfg), cfg, {
        runner: makeMockRunner({ requests: reqs }),
        probeCC: async () => bad as Awaited<ReturnType<typeof HEALTHY_CC_PROBE>>,
      });
      expect(res.verification.result.outcome).toBe('unavailable');
      expect(res.diagnosticCode).toBe('c_compiler_unavailable');
      expect(reqs.some((r) => r.subcommand === 'test')).toBe(false);
    }
  });

  it('enforces monotonic elapsed time on synchronous compiler probes that block past timeoutMs', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const reqs: GoExecCommandRequest[] = [];
    const cfg = makeBaseRaceConfig(fixture, tool, { timeoutMs: 40 });
    const res = await runGoRaceCheck(makeCheckInputFor(cfg), cfg, {
      runner: makeMockRunner({ requests: reqs }),
      probeCC: async () => {
        const sab = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(sab), 0, 0, 85);
        return HEALTHY_CC_PROBE();
      },
    });
    expect(res.verification.result.outcome).toBe('unavailable');
    expect(res.diagnosticCode).toBe('c_compiler_unavailable');
    expect(reqs.some((r) => r.subcommand === 'test')).toBe(false);
  });

  it('binds case outcomes into A2 evidenceDigest, retains build-fail in partial/timed-out output, and ignores records after a parse error', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const pkg = 'example.invalid/racedemo';
    const makePairFailureJson = (failFirst: boolean): string => {
      const aAction = failFirst ? 'fail' : 'pass';
      const bAction = failFirst ? 'pass' : 'fail';
      return [
        JSON.stringify({ Action: 'start', Package: pkg }),
        JSON.stringify({ Action: 'run', Package: pkg, Test: 'TestA' }),
        JSON.stringify({ Action: aAction, Package: pkg, Test: 'TestA', Elapsed: 0.01 }),
        JSON.stringify({ Action: 'run', Package: pkg, Test: 'TestB' }),
        JSON.stringify({ Action: bAction, Package: pkg, Test: 'TestB', Elapsed: 0.01 }),
        JSON.stringify({ Action: 'fail', Package: pkg, Elapsed: 0.02 }),
      ].join('\n');
    };

    const noReqCfg = makeBaseRaceConfig(fixture, tool, {
      requiredCases: undefined,
      selectedCases: undefined,
    });
    const input = makeCheckInputFor(noReqCfg);
    const runFailA = await runGoRaceCheck(input, noReqCfg, {
      runner: makeMockRunner({ testStdout: makePairFailureJson(true), testExitCode: 1 }),
      probeCC: HEALTHY_CC_PROBE,
    });
    const runFailB = await runGoRaceCheck(input, noReqCfg, {
      runner: makeMockRunner({ testStdout: makePairFailureJson(false), testExitCode: 1 }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(runFailA.verification.result.outcome).toBe('assertion_failure');
    expect(runFailB.verification.result.outcome).toBe('assertion_failure');
    expect(runFailA.verification.evidenceDigest).not.toBe(runFailB.verification.evidenceDigest);

    // Completed build-fail before trailing partial record under timeout + null exit must be retained
    const buildFailCfg = makeBaseRaceConfig(fixture, tool);
    const buildFailRes = await runGoRaceCheck(makeCheckInputFor(buildFailCfg), buildFailCfg, {
      runner: makeMockRunner({
        testStdout: JSON.stringify({ Action: 'build-fail', ImportPath: pkg }) + '\n{"Action":"out',
        testExitCode: null,
        testTimedOut: true,
      }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(buildFailRes.verification.result.outcome).toBe('unknown');
    expect(buildFailRes.verification.result.reason).toBe('mixed_observations');
    expect(buildFailRes.verification.classification.isRetainedProductFailure).toBe(true);
    expect(buildFailRes.verification.classification.isRetryableUnavailable).toBe(false);
    expect(buildFailRes.diagnosticCode).toBe('build_failed');

    // build-fail appearing AFTER a parse error MUST be ignored (contiguous prefix only)
    const afterErrorCfg = makeBaseRaceConfig(fixture, tool);
    const afterErrorRes = await runGoRaceCheck(makeCheckInputFor(afterErrorCfg), afterErrorCfg, {
      runner: makeMockRunner({
        testStdout:
          '{"Action":"out\n' + JSON.stringify({ Action: 'build-fail', ImportPath: pkg }) + '\n',
        testExitCode: null,
        testTimedOut: true,
      }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(afterErrorRes.verification.result.outcome).toBe('unknown');
    expect(afterErrorRes.verification.result.reason).toBe('unknown_outcome');
    expect(afterErrorRes.verification.classification.isRetainedProductFailure).toBe(false);
    expect(afterErrorRes.diagnosticCode).toBe('execution_timed_out');
  });

  it('requires literal typed completion (reaped===true) for version, env, and test commands while retaining confirmed race failures', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const pkg = 'example.invalid/racedemo';
    const baseCfg = makeBaseRaceConfig(fixture, tool);
    const input = makeCheckInputFor(baseCfg);

    const wrapRunnerWithBadReaped = (
      targetSubcommand: 'version' | 'env' | 'test',
      requests: GoExecCommandRequest[],
      innerOpts?: Parameters<typeof makeMockRunner>[0],
    ): GoExecRunner => {
      const inner = makeMockRunner({ requests, ...innerOpts });
      return {
        async run(req) {
          const res = await inner.run(req);
          if (req.subcommand === targetSubcommand) {
            return { ...res, reaped: 'false' as unknown as boolean };
          }
          return res;
        },
      };
    };

    // Clean pass control digest
    const controlRes = await runGoRaceCheck(input, baseCfg, {
      runner: makeMockRunner({ testStdout: makeHealthyRaceJson(pkg) }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(controlRes.verification.result.outcome).toBe('pass');

    // (a) version returns reaped: 'false' -> unavailable, never dispatches env, probeCC, or test
    const verReqs: GoExecCommandRequest[] = [];
    let verProbeCalled = false;
    const verRes = await runGoRaceCheck(input, baseCfg, {
      runner: wrapRunnerWithBadReaped('version', verReqs),
      probeCC: async () => {
        verProbeCalled = true;
        return HEALTHY_CC_PROBE();
      },
    });
    expect(verRes.verification.result.outcome).toBe('unavailable');
    expect(verRes.diagnosticCode).toBe('toolchain_unavailable');
    expect(verProbeCalled).toBe(false);
    expect(verReqs.map((r) => r.subcommand)).toEqual(['version']);

    // (b) env returns reaped: 'false' -> unavailable, never dispatches probeCC or test
    const envReqs: GoExecCommandRequest[] = [];
    let envProbeCalled = false;
    const envRes = await runGoRaceCheck(input, baseCfg, {
      runner: wrapRunnerWithBadReaped('env', envReqs),
      probeCC: async () => {
        envProbeCalled = true;
        return HEALTHY_CC_PROBE();
      },
    });
    expect(envRes.verification.result.outcome).toBe('unavailable');
    expect(envRes.diagnosticCode).toBe('toolchain_unavailable');
    expect(envProbeCalled).toBe(false);
    expect(envReqs.map((r) => r.subcommand)).toEqual(['version', 'env']);

    // (c) test returns reaped: 'false' -> unknown/execution_interrupted, digest differs from clean control
    const testReqs: GoExecCommandRequest[] = [];
    const testRes = await runGoRaceCheck(input, baseCfg, {
      runner: wrapRunnerWithBadReaped('test', testReqs, {
        testStdout: makeHealthyRaceJson(pkg),
      }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(testRes.verification.result.outcome).toBe('unknown');
    expect(testRes.diagnosticCode).toBe('execution_interrupted');
    expect(testRes.verification.evidenceDigest).not.toBe(controlRes.verification.evidenceDigest);

    // (d) test returns reaped: 'false' alongside confirmed DATA RACE -> retains mixed_observations
    const raceReqs: GoExecCommandRequest[] = [];
    const raceRes = await runGoRaceCheck(input, baseCfg, {
      runner: wrapRunnerWithBadReaped('test', raceReqs, {
        testStdout: makeDataRaceJson(),
        testExitCode: 1,
      }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(raceRes.raceDetected).toBe(true);
    expect(raceRes.verification.result.outcome).toBe('unknown');
    expect(raceRes.verification.result.reason).toBe('mixed_observations');
    expect(raceRes.verification.classification.isRetainedProductFailure).toBe(true);
    expect(raceRes.verification.classification.isRetryableUnavailable).toBe(false);
    expect(raceRes.diagnosticCode).toBe('data_race_detected');
  });

  it('rejects missing, null, and non-boolean timedOut and outputTruncated flags on raw runner outcomes before normalization', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const pkg = 'example.invalid/racedemo';
    const baseCfg = makeBaseRaceConfig(fixture, tool);
    const input = makeCheckInputFor(baseCfg);

    const controlRes = await runGoRaceCheck(input, baseCfg, {
      runner: makeMockRunner({ testStdout: makeHealthyRaceJson(pkg) }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(controlRes.verification.result.outcome).toBe('pass');
    expect(controlRes.verification.classification.isTrustedPass).toBe(true);

    const wrapMutate = (
      targetSubcommand: 'version' | 'env' | 'test',
      requests: GoExecCommandRequest[],
      mutate: (res: Record<string, unknown>) => void,
      innerOpts?: Parameters<typeof makeMockRunner>[0],
    ): GoExecRunner => {
      const inner = makeMockRunner({ requests, ...innerOpts });
      return {
        async run(req) {
          const res = await inner.run(req);
          if (req.subcommand === targetSubcommand) {
            const copy = { ...(res as unknown as Record<string, unknown>) };
            mutate(copy);
            return copy as unknown as typeof res;
          }
          return res;
        },
      };
    };

    const timedOutMutations: ReadonlyArray<{
      readonly label: string;
      readonly mutate: (r: Record<string, unknown>) => void;
    }> = [
      { label: 'omitted', mutate: (r) => delete r.timedOut },
      { label: 'null', mutate: (r) => (r.timedOut = null) },
      { label: 'zero', mutate: (r) => (r.timedOut = 0) },
    ];

    for (const variant of timedOutMutations) {
      // version: stops immediately without env, probeCC, or test
      const verReqs: GoExecCommandRequest[] = [];
      let verProbeCalled = false;
      const verRes = await runGoRaceCheck(input, baseCfg, {
        runner: wrapMutate('version', verReqs, variant.mutate),
        probeCC: async () => {
          verProbeCalled = true;
          return HEALTHY_CC_PROBE();
        },
      });
      expect(verRes.verification.result.outcome, `version timedOut=${variant.label}`).toBe(
        'unavailable',
      );
      expect(verRes.diagnosticCode, `version diag timedOut=${variant.label}`).toBe(
        'toolchain_unavailable',
      );
      expect(verProbeCalled, `version probeCC timedOut=${variant.label}`).toBe(false);
      expect(verReqs.map((r) => r.subcommand)).toEqual(['version']);

      // env: stops immediately without probeCC or test
      const envReqs: GoExecCommandRequest[] = [];
      let envProbeCalled = false;
      const envRes = await runGoRaceCheck(input, baseCfg, {
        runner: wrapMutate('env', envReqs, variant.mutate),
        probeCC: async () => {
          envProbeCalled = true;
          return HEALTHY_CC_PROBE();
        },
      });
      expect(envRes.verification.result.outcome, `env timedOut=${variant.label}`).toBe(
        'unavailable',
      );
      expect(envRes.diagnosticCode, `env diag timedOut=${variant.label}`).toBe(
        'toolchain_unavailable',
      );
      expect(envProbeCalled, `env probeCC timedOut=${variant.label}`).toBe(false);
      expect(envReqs.map((r) => r.subcommand)).toEqual(['version', 'env']);

      // test: distinct nonpass (unconfirmed completion, not confirmed timeout)
      const testReqs: GoExecCommandRequest[] = [];
      const testRes = await runGoRaceCheck(input, baseCfg, {
        runner: wrapMutate('test', testReqs, variant.mutate, {
          testStdout: makeHealthyRaceJson(pkg),
        }),
        probeCC: HEALTHY_CC_PROBE,
      });
      expect(testRes.verification.result.outcome, `test timedOut=${variant.label}`).toBe('unknown');
      expect(testRes.diagnosticCode, `test diag timedOut=${variant.label}`).toBe(
        'execution_interrupted',
      );
      expect(testRes.verification.evidenceDigest).not.toBe(controlRes.verification.evidenceDigest);
    }

    // Confirmed DATA RACE retained when raw timedOut is omitted
    const raceReqs: GoExecCommandRequest[] = [];
    const raceRes = await runGoRaceCheck(input, baseCfg, {
      runner: wrapMutate('test', raceReqs, (r) => delete r.timedOut, {
        testStdout: makeDataRaceJson(),
        testExitCode: 1,
      }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(raceRes.raceDetected).toBe(true);
    expect(raceRes.verification.result.outcome).toBe('unknown');
    expect(raceRes.verification.result.reason).toBe('mixed_observations');
    expect(raceRes.verification.classification.isRetainedProductFailure).toBe(true);
    expect(raceRes.verification.classification.isRetryableUnavailable).toBe(false);
    expect(raceRes.diagnosticCode).toBe('data_race_detected');

    // Malformed outputTruncated / missing reaped on test fail closed as unconfirmed completion
    const badTruncRes = await runGoRaceCheck(input, baseCfg, {
      runner: wrapMutate(
        'test',
        [],
        (r) => {
          r.outputTruncated = 'false';
        },
        { testStdout: makeHealthyRaceJson(pkg) },
      ),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(badTruncRes.verification.result.outcome).toBe('unknown');
    expect(badTruncRes.diagnosticCode).toBe('execution_interrupted');
    expect(badTruncRes.verification.evidenceDigest).not.toBe(
      controlRes.verification.evidenceDigest,
    );

    const missingReapedRes = await runGoRaceCheck(input, baseCfg, {
      runner: wrapMutate(
        'test',
        [],
        (r) => {
          delete r.reaped;
        },
        { testStdout: makeHealthyRaceJson(pkg) },
      ),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(missingReapedRes.verification.result.outcome).toBe('unknown');
    expect(missingReapedRes.diagnosticCode).toBe('execution_interrupted');

    // Genuine literal timedOut=true control still reports execution_timed_out
    const realTimeoutRes = await runGoRaceCheck(input, baseCfg, {
      runner: makeMockRunner({
        testStdout: makeHealthyRaceJson(pkg),
        testTimedOut: true,
      }),
      probeCC: HEALTHY_CC_PROBE,
    });
    expect(realTimeoutRes.verification.result.outcome).toBe('unknown');
    expect(realTimeoutRes.diagnosticCode).toBe('execution_timed_out');
  });

  it('preserves original runner identity for host-only provenance guard without invoking probeCC or spawning host go', async () => {
    const fixture = makeSyntheticFixture();
    // Safe non-executable dummy path guarantees zero host process spawn even if guard fails.
    const dummyDir = makeTempDir('go-race-dummybin-');
    const dummyTool: GoApprovedToolBinding = {
      executablePath: join(dummyDir, 'go'),
      expectedSha256: '0'.repeat(64),
    };
    const cfg = makeBaseRaceConfig(fixture, dummyTool, {
      executionBoundary: 'in_boundary_runner',
    });
    const hostRunner = createGoExecProcessRunner();
    const probeCC = vi.fn(HEALTHY_CC_PROBE);

    await expect(
      probeGoRaceCapability(cfg, {
        runner: hostRunner,
        scratchDir: fixture.scratchBase,
        probeCC,
      }),
    ).rejects.toThrow(/direct host spawn runner/);
    expect(probeCC).not.toHaveBeenCalled();

    await expect(
      runGoRaceCheck(makeCheckInputFor(cfg), cfg, {
        runner: hostRunner,
        probeCC,
      }),
    ).rejects.toThrow(/direct host spawn runner/);
    expect(probeCC).not.toHaveBeenCalled();
  });

  it('preserves process runner post-kill grace and retains observed race and build failures on delayed close', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const pkg = 'example.invalid/racedemo';
    const baseCfg = makeBaseRaceConfig(fixture, tool, {
      timeoutMs: 100,
    });
    const input = makeCheckInputFor(baseCfg);

    const runDelayedFailure = async (failureStdout: string) => {
      const events: string[] = [];
      const runner = createGoExecProcessRunner({
        postKillGraceMs: 80,
        spawnFn: (_cmd, args) => {
          const subcommand = args[0];
          const child = Object.assign(new EventEmitter(), {
            pid: undefined,
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            kill: vi.fn(() => {
              events.push('kill');
              setTimeout(() => {
                events.push('close');
                child.emit('close', 1, null);
              }, 10);
              return true;
            }),
          }) as unknown as ChildProcessWithoutNullStreams;

          setImmediate(() => {
            if (subcommand === 'version') {
              child.stdout.emit('data', Buffer.from('go version go1.26.6 linux/amd64\n', 'utf8'));
              child.emit('close', 0, null);
              return;
            }
            if (subcommand === 'env') {
              child.stdout.emit('data', Buffer.from('linux\namd64\n1\n/usr/bin/cc\n', 'utf8'));
              child.emit('close', 0, null);
              return;
            }
            child.stdout.emit('data', Buffer.from(failureStdout, 'utf8'));
          });
          return child;
        },
      });

      const res = await runGoRaceCheck(input, baseCfg, {
        runner,
        probeCC: HEALTHY_CC_PROBE,
      });
      events.push('result');
      return { res, events };
    };

    const raceCase = await runDelayedFailure(makeDataRaceJson(pkg));
    expect(raceCase.events).toEqual(['kill', 'close', 'result']);
    expect(raceCase.res.raceDetected).toBe(true);
    expect(raceCase.res.verification.result.outcome).toBe('unknown');
    expect(raceCase.res.verification.result.reason).toBe('mixed_observations');
    expect(raceCase.res.verification.classification.isRetainedProductFailure).toBe(true);
    expect(raceCase.res.verification.classification.isRetryableUnavailable).toBe(false);
    expect(raceCase.res.diagnosticCode).toBe('data_race_detected');
    expect(raceCase.res.validation?.counts.failed).toBe(1);

    const buildFailJson = JSON.stringify({ Action: 'build-fail', ImportPath: pkg }) + '\n';
    const buildCase = await runDelayedFailure(buildFailJson);
    expect(buildCase.events).toEqual(['kill', 'close', 'result']);
    expect(buildCase.res.raceDetected).toBe(false);
    expect(buildCase.res.verification.result.outcome).toBe('unknown');
    expect(buildCase.res.verification.result.reason).toBe('mixed_observations');
    expect(buildCase.res.verification.classification.isRetainedProductFailure).toBe(true);
    expect(buildCase.res.verification.classification.isRetryableUnavailable).toBe(false);
    expect(buildCase.res.diagnosticCode).toBe('build_failed');
  });
});

describe.skipIf(!REAL_SMOKE_ENABLED)('G3 Go race profile (opt-in real smoke)', () => {
  it('detects a real synthetic data race and passes a synchronized fixture with GOCACHE unset', async () => {
    const prereqs = checkRealGoHostPrerequisites({ requireCgoCompiler: true });
    if (!prereqs.available || !prereqs.details.goPath || !prereqs.details.cCompilerPath) {
      throw new Error(
        `Opt-in G3 real smoke prerequisites unmet: missing=[${prereqs.missing.join(', ')}]`,
      );
    }

    const goPath = prereqs.details.goPath;
    const ccPath = prereqs.details.cCompilerPath;
    const tool: GoApprovedToolBinding = {
      executablePath: goPath,
      expectedSha256: sha256Hex(readFileSync(goPath)),
    };
    const xdgCacheHome = prereqs.details.xdgCacheHome;
    if (!xdgCacheHome) {
      throw new Error('Opt-in G3 real smoke requires discoverable XDG cache home');
    }

    const raceFixture = makeSyntheticFixture({ withRace: true });
    const raceConfig = makeBaseRaceConfig(raceFixture, tool, {
      xdgCacheHome,
      cCompilerPath: ccPath,
      inheritedPath: process.env.PATH,
      executionBoundary: 'trusted_host_synthetic_only',
      resourceBounds: {
        timeoutMs: 30_000,
        memoryMb: 2_048,
        cpus: 2,
        pidsLimit: 128,
        maxOutputBytes: 64 * 1024,
      },
      toolchain: {
        goVersion: prereqs.details.goVersion ?? 'go1.26.6',
        goos: prereqs.details.goos ?? 'linux',
        goarch: prereqs.details.goarch ?? 'amd64',
        cgoRequired: true,
        buildTags: [],
        extraFlags: ['-race', '-count=1'],
        cachePolicy: { mode: 'trusted_shared_unset' },
      },
    });

    const raceResult = await runGoRaceCheck(makeCheckInputFor(raceConfig), raceConfig);
    expect(raceResult.verification.result.outcome).toBe('assertion_failure');
    expect(raceResult.verification.result.reason).toBe('assertion_failed');
    expect(raceResult.raceDetected).toBe(true);
    expect(raceResult.diagnosticCode).toBe('data_race_detected');
    expect(raceResult.scratchCleanedUp).toBe(true);
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), raceResult.verification.result),
    ).toBe(true);

    const cleanFixture = makeSyntheticFixture({ withRace: false });
    const cleanConfig = makeBaseRaceConfig(cleanFixture, tool, {
      xdgCacheHome,
      cCompilerPath: ccPath,
      inheritedPath: process.env.PATH,
      executionBoundary: 'trusted_host_synthetic_only',
      resourceBounds: {
        timeoutMs: 30_000,
        memoryMb: 2_048,
        cpus: 2,
        pidsLimit: 128,
        maxOutputBytes: 64 * 1024,
      },
      toolchain: {
        goVersion: prereqs.details.goVersion ?? 'go1.26.6',
        goos: prereqs.details.goos ?? 'linux',
        goarch: prereqs.details.goarch ?? 'amd64',
        cgoRequired: true,
        buildTags: [],
        extraFlags: ['-race', '-count=1'],
        cachePolicy: { mode: 'trusted_shared_unset' },
      },
    });

    const cleanResult = await runGoRaceCheck(makeCheckInputFor(cleanConfig), cleanConfig);
    expect(cleanResult.verification.result.outcome).toBe('pass');
    expect(cleanResult.verification.result.reason).toBe('verified_pass');
    expect(cleanResult.raceDetected).toBe(false);
    expect(cleanResult.diagnosticCode).toBe('ok');
    expect(cleanResult.scratchCleanedUp).toBe(true);
    expect(cleanResult.cCompilerIdentity).toBeTruthy();
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), cleanResult.verification.result),
    ).toBe(true);
  }, 120_000);
});
