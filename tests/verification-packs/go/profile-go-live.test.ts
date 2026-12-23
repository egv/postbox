import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApprovedProfileManifest } from '../../../src/adapters/verification-profiles';
import { sharedDefinition } from '../../../src/contracts/shared';
import { conforms } from '../../../src/contracts/validation';
import type { VerificationCheckInput } from '../../../src/domain/shared';
import {
  DEFAULT_GO_G6_QUOTE_CHECK_ID,
  DEFAULT_GO_G6_TAGGED_CHECK_ID,
  GO_G6_REAL_SMOKE_ENV,
  checkRealLiveServicePrerequisites,
  createGoLiveQuoteProfile,
  createGoLiveTaggedProfile,
  runGoLiveQuoteCheck,
  runGoLiveTaggedCheck,
  type EphemeralLiveFixturesAdapter,
  type GoLiveFixtureHandle,
  type GoLiveFixtureKind,
  type GoLiveFixtureVersions,
  type GoLiveQuoteCheckConfig,
  type GoLiveQuoteProfileConfig,
  type GoLiveTaggedCheckConfig,
  type GoLiveTaggedProfileConfig,
  type LiveQuoteCaseResult,
  type LiveQuoteRunOutcome,
  type LiveQuoteRunnerAdapter,
} from '../../../verification-packs/go/g6-live-services';
import type {
  GoApprovedToolBinding,
  GoExecCommandRequest,
  GoExecRunner,
  GoExecRunnerOutcome,
  GoScratchFs,
} from '../../../verification-packs/go/go-exec';
import { computeGoModuleDigests } from '../../../verification-packs/go/policy';

const REAL_SMOKE_ENABLED = process.env[GO_G6_REAL_SMOKE_ENV] === '1';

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
  const dir = makeTempDir('go-live-fakebin-');
  const exePath = join(dir, 'go');
  const content = '#!/bin/sh\necho "fake go"\n';
  writeFileSync(exePath, content, { mode: 0o755 });
  return {
    executablePath: exePath,
    expectedSha256: sha256Hex(content),
  };
}

function makeCheckInput(
  manifest: Pick<ApprovedProfileManifest, 'checkId' | 'profileVersion' | 'profileDigest'>,
): VerificationCheckInput {
  const refSha = 'a'.repeat(40);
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
      scopeId: 'scope-g6-synthetic',
      runId: 'run-g6-synthetic',
      taskId: 'task-g6-synthetic',
      workAttempt: 0,
      originalProducerMemberId: 'member-g6-worker',
      originalProducerUserId: 'user-g6-worker',
      baseSha: refSha,
      commitSha: 'e'.repeat(40),
      treeSha: 'f'.repeat(40),
      sourceDigest: '1'.repeat(64),
    },
  };
}

function makeTaggedCheckInput(config: GoLiveTaggedCheckConfig): VerificationCheckInput {
  return makeCheckInput(createGoLiveTaggedProfile(config).manifest);
}

function makeQuoteCheckInput(config: GoLiveQuoteCheckConfig): VerificationCheckInput {
  return makeCheckInput(createGoLiveQuoteProfile(config).manifest);
}

const PINNED_FIXTURE_VERSIONS: GoLiveFixtureVersions = {
  db: 'pg-synthetic-16.2',
  auth: 'auth-synthetic-1.0',
  routing: 'routing-dataset-2026.12',
};

function makeSyntheticFixture(): {
  root: string;
  repoRoot: string;
  modDir: string;
  scratchBase: string;
  sharedCache: string;
  goModContent: string;
} {
  const root = makeTempDir('go-live-fixture-');
  const repoRoot = join(root, 'repo');
  const modDir = join(repoRoot, 'services', 'live-demo');
  const scratchBase = join(root, 'scratch');
  const sharedCache = join(root, 'shared-cache');
  mkdirSync(modDir, { recursive: true });
  mkdirSync(scratchBase, { recursive: true });
  mkdirSync(sharedCache, { recursive: true });

  const goModContent = 'module example.invalid/livedemo\n\ngo 1.22\n';
  writeFileSync(join(modDir, 'go.mod'), goModContent);
  writeFileSync(join(modDir, 'live_test.go'), 'package livedemo\n');

  return { root, repoRoot, modDir, scratchBase, sharedCache, goModContent };
}

function makeBaseTaggedProfileConfig(
  fixture: ReturnType<typeof makeSyntheticFixture>,
  overrides: Partial<GoLiveTaggedProfileConfig> = {},
): GoLiveTaggedProfileConfig {
  const digests = computeGoModuleDigests({ goMod: fixture.goModContent });
  return {
    network: 'loopback_isolated',
    moduleConfig: {
      moduleRoot: 'services/live-demo',
      workspaceMode: 'off',
      approvedModuleRoots: ['services/live-demo'],
    },
    toolchain: {
      goVersion: 'go1.26.6',
      goos: 'linux',
      goarch: 'amd64',
      cgoRequired: false,
      buildTags: ['integration', 'live_routing'],
      extraFlags: ['-count=1'],
      cachePolicy: { mode: 'trusted_shared_unset' },
    },
    selectedPackages: ['.'],
    moduleDigests: digests,
    pinnedFixtureVersions: PINNED_FIXTURE_VERSIONS,
    ...overrides,
  };
}

function makeBaseQuoteProfileConfig(
  fixture: ReturnType<typeof makeSyntheticFixture>,
  overrides: Partial<GoLiveQuoteProfileConfig> = {},
): GoLiveQuoteProfileConfig {
  const digests = computeGoModuleDigests({ goMod: fixture.goModContent });
  return {
    network: 'loopback_isolated',
    moduleConfig: {
      moduleRoot: 'services/live-demo',
      workspaceMode: 'off',
      approvedModuleRoots: ['services/live-demo'],
    },
    toolchain: {
      goVersion: 'go1.26.6',
      goos: 'linux',
      goarch: 'amd64',
      cgoRequired: false,
      buildTags: ['live_quote'],
      extraFlags: ['-count=1'],
      cachePolicy: { mode: 'trusted_shared_unset' },
    },
    selectedPackages: ['.'],
    moduleDigests: digests,
    pinnedFixtureVersions: PINNED_FIXTURE_VERSIONS,
    quoteCases: ['quote_standard_route', 'quote_auth_scoped'],
    ...overrides,
  };
}

function makeBaseTaggedCheckConfig(
  fixture: ReturnType<typeof makeSyntheticFixture>,
  tool: GoApprovedToolBinding,
  overrides: Partial<GoLiveTaggedCheckConfig> = {},
): GoLiveTaggedCheckConfig {
  return {
    ...makeBaseTaggedProfileConfig(fixture),
    repoRoot: fixture.repoRoot,
    scratchBaseDir: fixture.scratchBase,
    checkoutRoots: [fixture.repoRoot],
    xdgCacheHome: fixture.sharedCache,
    approvedTool: tool,
    expectedPackages: ['example.invalid/livedemo'],
    requiredCases: [{ package: 'example.invalid/livedemo', test: 'TestLiveRoutingAndAuth' }],
    executionBoundary: 'in_boundary_runner',
    ...overrides,
  };
}

function makeBaseQuoteCheckConfig(
  fixture: ReturnType<typeof makeSyntheticFixture>,
  overrides: Partial<GoLiveQuoteCheckConfig> = {},
): GoLiveQuoteCheckConfig {
  return {
    ...makeBaseQuoteProfileConfig(fixture),
    repoRoot: fixture.repoRoot,
    scratchBaseDir: fixture.scratchBase,
    checkoutRoots: [fixture.repoRoot],
    ...overrides,
  };
}

function makePassingTaggedJson(pkg = 'example.invalid/livedemo', test = 'TestLiveRoutingAndAuth') {
  return [
    { Time: '2026-12-21T22:00:00Z', Action: 'start', Package: pkg },
    { Time: '2026-12-21T22:00:00Z', Action: 'run', Package: pkg, Test: test },
    { Time: '2026-12-21T22:00:00Z', Action: 'pass', Package: pkg, Test: test, Elapsed: 0.03 },
    {
      Time: '2026-12-21T22:00:00Z',
      Action: 'output',
      Package: pkg,
      Output: `ok  \t${pkg}\t0.031s\n`,
    },
    { Time: '2026-12-21T22:00:00Z', Action: 'pass', Package: pkg, Elapsed: 0.031 },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n');
}

function makeFailingTaggedJson(pkg = 'example.invalid/livedemo', test = 'TestLiveRoutingAndAuth') {
  return [
    { Time: '2026-12-21T22:00:00Z', Action: 'start', Package: pkg },
    { Time: '2026-12-21T22:00:00Z', Action: 'run', Package: pkg, Test: test },
    {
      Time: '2026-12-21T22:00:00Z',
      Action: 'output',
      Package: pkg,
      Test: test,
      Output: '    live_test.go:18: expected route distance 4200, got 9999\n',
    },
    { Time: '2026-12-21T22:00:00Z', Action: 'fail', Package: pkg, Test: test, Elapsed: 0.03 },
    {
      Time: '2026-12-21T22:00:00Z',
      Action: 'output',
      Package: pkg,
      Output: `FAIL\t${pkg}\t0.031s\n`,
    },
    { Time: '2026-12-21T22:00:00Z', Action: 'fail', Package: pkg, Elapsed: 0.031 },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n');
}

function makeMockGoRunner(opts: {
  testStdout?: string;
  testExitCode?: number | null;
  versionStdout?: string;
  requests?: GoExecCommandRequest[];
  outputTruncated?: boolean;
  timedOut?: boolean;
  reaped?: boolean;
}): GoExecRunner {
  return {
    run: vi.fn(async (req: GoExecCommandRequest) => {
      opts.requests?.push(req);
      if (req.subcommand === 'version') {
        return {
          kind: 'exited' as const,
          exitCode: 0,
          signal: null,
          stdout: opts.versionStdout ?? 'go version go1.26.6 linux/amd64\n',
          stderr: '',
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      }
      return {
        kind: 'exited' as const,
        exitCode: opts.testExitCode === undefined ? 0 : opts.testExitCode,
        signal: null,
        stdout: opts.testStdout ?? makePassingTaggedJson(),
        stderr: '',
        outputTruncated: opts.outputTruncated ?? false,
        timedOut: opts.timedOut ?? false,
        reaped: opts.reaped ?? true,
      };
    }),
  };
}

function makeSessionBinder(opts?: {
  onBind?: (binding: {
    sessionId: string;
    fixtures: Readonly<Record<GoLiveFixtureKind, GoLiveFixtureHandle>>;
    pinnedFixtureVersions: Readonly<GoLiveFixtureVersions>;
    scratchDir: string;
  }) => void;
  runner?: GoExecRunner;
}) {
  return {
    async bindSession(binding: {
      sessionId: string;
      fixtures: Readonly<Record<GoLiveFixtureKind, GoLiveFixtureHandle>>;
      pinnedFixtureVersions: Readonly<GoLiveFixtureVersions>;
      scratchDir: string;
    }): Promise<GoExecRunner> {
      opts?.onBind?.(binding);
      return opts?.runner ?? makeMockGoRunner({});
    },
  };
}

function makeFixturesAdapter(opts?: {
  started?: GoLiveFixtureKind[];
  stopped?: GoLiveFixtureKind[];
  missing?: GoLiveFixtureKind[];
  unhealthy?: GoLiveFixtureKind[];
  unhealthyAfterStart?: GoLiveFixtureKind[];
  versionOverride?: Partial<Record<GoLiveFixtureKind, string>>;
  healthVersionOverride?: Partial<Record<GoLiveFixtureKind, string | undefined>>;
  endpointOverride?: Partial<Record<GoLiveFixtureKind, string>>;
  kindOverride?: Partial<Record<GoLiveFixtureKind, GoLiveFixtureKind>>;
  identityOverride?: Partial<Record<GoLiveFixtureKind, string>>;
  envOverride?: Partial<Record<GoLiveFixtureKind, Record<string, string>>>;
  failStop?: GoLiveFixtureKind;
  stopDelayMs?: Partial<Record<GoLiveFixtureKind, number>>;
  onStart?: (kind: GoLiveFixtureKind) => void;
}): EphemeralLiveFixturesAdapter {
  const defaultEndpoints: Record<GoLiveFixtureKind, string> = {
    db: 'postgres://127.0.0.1:55432/synthetic_test',
    auth: 'http://127.0.0.1:55080/issuer',
    routing: 'http://localhost:55090/route',
  };
  return {
    async start(kind, context) {
      opts?.onStart?.(kind);
      if (opts?.missing?.includes(kind)) {
        return null;
      }
      opts?.started?.push(kind);
      return {
        kind: opts?.kindOverride?.[kind] ?? kind,
        endpoint: opts?.endpointOverride?.[kind] ?? defaultEndpoints[kind],
        version: opts?.versionOverride?.[kind] ?? context.expectedVersion,
        identity: opts?.identityOverride?.[kind] ?? `synthetic-${kind}-instance-1`,
        healthy: !opts?.unhealthy?.includes(kind),
        ...(opts?.envOverride?.[kind] ? { env: opts.envOverride[kind] } : {}),
      };
    },
    async checkHealth(handle) {
      if (opts?.unhealthyAfterStart?.includes(handle.kind)) {
        return { healthy: false, version: handle.version, detail: 'unhealthy' };
      }
      if (opts?.healthVersionOverride && handle.kind in opts.healthVersionOverride) {
        const hv = opts.healthVersionOverride[handle.kind];
        return hv === undefined
          ? { healthy: handle.healthy }
          : { healthy: handle.healthy, version: hv };
      }
      return { healthy: handle.healthy, version: handle.version };
    },
    async stop(handle) {
      opts?.stopped?.push(handle.kind);
      const delay = opts?.stopDelayMs?.[handle.kind];
      if (delay !== undefined) {
        await new Promise((r) => setTimeout(r, delay));
      }
      if (opts?.failStop === handle.kind) {
        throw new Error(`simulated stop failure for ${handle.kind}`);
      }
    },
  };
}

function makeQuoteRunner(opts?: {
  exitCode?: number | null;
  failingCaseId?: string;
  skippedCaseId?: string;
  cases?: LiveQuoteCaseResult[];
  called?: { count: number };
  rawOutcome?: unknown;
  delayMs?: number;
  throwError?: Error;
  onRun?: () => void;
}): LiveQuoteRunnerAdapter {
  return {
    async runQuotes(context) {
      if (opts?.called) opts.called.count += 1;
      opts?.onRun?.();
      if (opts?.delayMs !== undefined) {
        await new Promise((r) => setTimeout(r, opts.delayMs));
      }
      if (opts?.throwError) {
        throw opts.throwError;
      }
      if (opts?.rawOutcome !== undefined) {
        return opts.rawOutcome as LiveQuoteRunOutcome;
      }
      const cases =
        opts?.cases ??
        context.quoteCases.map((caseId) => ({
          caseId,
          passed: caseId !== opts?.failingCaseId,
          ...(caseId === opts?.skippedCaseId ? { skipped: true } : {}),
        }));
      return {
        exitCode: opts?.exitCode !== undefined ? opts.exitCode : opts?.failingCaseId ? 1 : 0,
        signal: null,
        timedOut: false,
        cases,
      };
    },
  };
}

function makeThrowingScratchFs(
  fixture: ReturnType<typeof makeSyntheticFixture>,
  name: string,
): GoScratchFs {
  const createdScratch = join(fixture.scratchBase, name);
  return {
    lstat: (p) => lstatSync(p),
    realpath: (p) => p,
    isDirectory: () => true,
    mkdtemp: () => {
      mkdirSync(createdScratch, { recursive: true });
      return createdScratch;
    },
    chmod: () => {},
    removeDir: () => {
      throw new Error('simulated scratch cleanup failure');
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('G6 Go live services profile (portable)', () => {
  it('returns unavailable and never falls back to a unit-only run when routing service is absent', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const requests: GoExecCommandRequest[] = [];
    const started: GoLiveFixtureKind[] = [];
    const stopped: GoLiveFixtureKind[] = [];
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);

    const taggedResult = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: makeFixturesAdapter({ started, stopped, missing: ['routing'] }),
      runner: makeMockGoRunner({ requests }),
      fixtureSessionBinder: makeSessionBinder(),
    });

    expect(taggedResult.verification.result.outcome).toBe('unavailable');
    expect(taggedResult.verification.result.reason).toBe('fixture_unavailable');
    expect(taggedResult.diagnosticCode).toBe('fixture_routing_unavailable');
    expect(taggedResult.fixturesCleanedUp).toBe(true);
    expect(requests).toHaveLength(0);
    expect(stopped).toEqual(['auth', 'db']);
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), taggedResult.verification.result),
    ).toBe(true);

    // Same invariant for the separate live-quote check ID.
    const quoteCalled = { count: 0 };
    const quoteStopped: GoLiveFixtureKind[] = [];
    const quoteCfg = makeBaseQuoteCheckConfig(fixture);
    const quoteResult = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter({ stopped: quoteStopped, missing: ['routing'] }),
      quoteRunner: makeQuoteRunner({ called: quoteCalled }),
    });
    expect(quoteResult.verification.result.outcome).toBe('unavailable');
    expect(quoteResult.verification.result.reason).toBe('fixture_unavailable');
    expect(quoteResult.diagnosticCode).toBe('fixture_routing_unavailable');
    expect(quoteCalled.count).toBe(0);
    expect(quoteStopped).toEqual(['auth', 'db']);
  });

  it('keeps failed assertion on healthy services as assertion_failure for both tagged Go and live-quote checks', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const requests: GoExecCommandRequest[] = [];
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);

    const taggedFail = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: makeFixturesAdapter(),
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({
          requests,
          testStdout: makeFailingTaggedJson(),
          testExitCode: 1,
        }),
      }),
    });

    expect(taggedFail.verification.result.outcome).toBe('assertion_failure');
    expect(taggedFail.verification.result.reason).toBe('assertion_failed');
    expect(taggedFail.toolExitCode).toBe(1);
    expect(taggedFail.validatorExitCode).toBe(1);
    expect(taggedFail.fixturesCleanedUp).toBe(true);
    expect(taggedFail.scratchCleanedUp).toBe(true);
    const testRequests = requests.filter((r) => r.subcommand === 'test');
    expect(testRequests).toHaveLength(1);
    expect(testRequests[0]?.args).toContain('-tags=integration,live_routing');
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), taggedFail.verification.result),
    ).toBe(true);

    const quoteCfg = makeBaseQuoteCheckConfig(fixture);
    const quoteFail = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: makeQuoteRunner({ failingCaseId: 'quote_standard_route', exitCode: 1 }),
    });

    expect(quoteFail.verification.result.outcome).toBe('assertion_failure');
    expect(quoteFail.verification.result.reason).toBe('assertion_failed');
    expect(quoteFail.runnerExitCode).toBe(1);
    expect(quoteFail.fixturesCleanedUp).toBe(true);
    expect(quoteFail.scratchCleanedUp).toBe(true);
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), quoteFail.verification.result),
    ).toBe(true);
  });

  it('enforces strict check ID separation, non-empty build tags, and loopback_isolated network', () => {
    const fixture = makeSyntheticFixture();
    const tagged = createGoLiveTaggedProfile(makeBaseTaggedProfileConfig(fixture));
    const quote = createGoLiveQuoteProfile(makeBaseQuoteProfileConfig(fixture));

    expect(tagged.manifest.checkId).toBe(DEFAULT_GO_G6_TAGGED_CHECK_ID);
    expect(quote.manifest.checkId).toBe(DEFAULT_GO_G6_QUOTE_CHECK_ID);
    expect(tagged.manifest.checkId).not.toBe(quote.manifest.checkId);
    expect(tagged.manifest.isolation.network).toBe('loopback_isolated');
    expect(quote.manifest.isolation.network).toBe('loopback_isolated');
    expect(tagged.manifest.isolation.readOnlyInput).toBe(true);
    expect(tagged.manifest.isolation.scratchMode).toBe('disposable_outside_checkout');
    expect(tagged.manifest.isolation.noGitMetadata).toBe(true);
    expect(tagged.manifest.isolation.noHostCredentials).toBe(true);
    expect(quote.manifest.isolation.readOnlyInput).toBe(true);
    expect(quote.manifest.isolation.scratchMode).toBe('disposable_outside_checkout');
    expect(quote.manifest.isolation.noGitMetadata).toBe(true);
    expect(quote.manifest.isolation.noHostCredentials).toBe(true);

    // Reject duplicate/collapsed check IDs.
    expect(() =>
      createGoLiveTaggedProfile(
        makeBaseTaggedProfileConfig(fixture, { checkId: DEFAULT_GO_G6_QUOTE_CHECK_ID }),
      ),
    ).toThrow();
    expect(() =>
      createGoLiveQuoteProfile(
        makeBaseQuoteProfileConfig(fixture, { checkId: DEFAULT_GO_G6_TAGGED_CHECK_ID }),
      ),
    ).toThrow();
    expect(() =>
      createGoLiveTaggedProfile(
        makeBaseTaggedProfileConfig(fixture, {
          checkId: 'go.live-same',
          peerCheckId: 'go.live-same',
        }),
      ),
    ).toThrow();

    // Reject empty build tags for tagged live capability.
    expect(() =>
      createGoLiveTaggedProfile(
        makeBaseTaggedProfileConfig(fixture, {
          toolchain: {
            ...makeBaseTaggedProfileConfig(fixture).toolchain,
            buildTags: [],
          },
        }),
      ),
    ).toThrow();

    // Reject non-loopback network mode.
    expect(() =>
      createGoLiveTaggedProfile(makeBaseTaggedProfileConfig(fixture, { network: 'none' })),
    ).toThrow();
  });

  it('returns unavailable and tears down already-started fixtures when db or auth is absent or unhealthy', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);
    const taggedInput = makeTaggedCheckInput(taggedCfg);

    const dbStopped: GoLiveFixtureKind[] = [];
    const dbMissing = await runGoLiveTaggedCheck(taggedInput, taggedCfg, {
      fixtures: makeFixturesAdapter({ stopped: dbStopped, missing: ['db'] }),
      runner: makeMockGoRunner({}),
      fixtureSessionBinder: makeSessionBinder(),
    });
    expect(dbMissing.verification.result.outcome).toBe('unavailable');
    expect(dbMissing.verification.result.reason).toBe('fixture_unavailable');
    expect(dbMissing.diagnosticCode).toBe('fixture_db_unavailable');
    expect(dbStopped).toEqual([]);

    const authStopped: GoLiveFixtureKind[] = [];
    const authUnhealthy = await runGoLiveTaggedCheck(taggedInput, taggedCfg, {
      fixtures: makeFixturesAdapter({ stopped: authStopped, unhealthyAfterStart: ['auth'] }),
      runner: makeMockGoRunner({}),
      fixtureSessionBinder: makeSessionBinder(),
    });
    expect(authUnhealthy.verification.result.outcome).toBe('unavailable');
    expect(authUnhealthy.verification.result.reason).toBe('fixture_unavailable');
    expect(authUnhealthy.diagnosticCode).toBe('fixture_auth_unavailable');
    expect(authStopped).toEqual(['auth', 'db']);

    const versionStopped: GoLiveFixtureKind[] = [];
    const versionMismatch = await runGoLiveTaggedCheck(taggedInput, taggedCfg, {
      fixtures: makeFixturesAdapter({
        stopped: versionStopped,
        versionOverride: { routing: 'routing-dataset-WRONG' },
      }),
      runner: makeMockGoRunner({}),
      fixtureSessionBinder: makeSessionBinder(),
    });
    expect(versionMismatch.verification.result.outcome).toBe('unavailable');
    expect(versionMismatch.verification.result.reason).toBe('fixture_unavailable');
    expect(versionMismatch.diagnosticCode).toBe('fixture_version_mismatch');
    expect(versionStopped).toEqual(['routing', 'auth', 'db']);
  });

  it('rejects non-loopback endpoints, host container sockets, and real credential env vars fail-closed', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);
    const taggedInput = makeTaggedCheckInput(taggedCfg);
    const quoteCfg = makeBaseQuoteCheckConfig(fixture);
    const quoteInput = makeQuoteCheckInput(quoteCfg);

    const extStopped: GoLiveFixtureKind[] = [];
    const extRequests: GoExecCommandRequest[] = [];
    const externalUrl = await runGoLiveTaggedCheck(taggedInput, taggedCfg, {
      fixtures: makeFixturesAdapter({
        stopped: extStopped,
        endpointOverride: { routing: 'https://routing.example.com/route' },
      }),
      runner: makeMockGoRunner({ requests: extRequests }),
      fixtureSessionBinder: makeSessionBinder(),
    });
    expect(externalUrl.verification.result.outcome).toBe('unavailable');
    expect(externalUrl.verification.result.reason).toBe('sandbox_denied');
    expect(extRequests).toHaveLength(0);
    expect(extStopped).toEqual(['routing', 'auth', 'db']);

    const sockStopped: GoLiveFixtureKind[] = [];
    const hostSocket = await runGoLiveQuoteCheck(quoteInput, quoteCfg, {
      fixtures: makeFixturesAdapter({
        stopped: sockStopped,
        endpointOverride: { db: 'unix:///var/run/docker.sock' },
      }),
      quoteRunner: makeQuoteRunner({}),
    });
    expect(hostSocket.verification.result.outcome).toBe('unavailable');
    expect(hostSocket.verification.result.reason).toBe('sandbox_denied');
    expect(sockStopped).toEqual(['db']);

    const credStopped: GoLiveFixtureKind[] = [];
    const hostCred = await runGoLiveTaggedCheck(taggedInput, taggedCfg, {
      fixtures: makeFixturesAdapter({
        stopped: credStopped,
        envOverride: { auth: { AWS_SECRET_ACCESS_KEY: 'not-real' } },
      }),
      runner: makeMockGoRunner({}),
      fixtureSessionBinder: makeSessionBinder(),
    });
    expect(hostCred.verification.result.outcome).toBe('unavailable');
    expect(hostCred.verification.result.reason).toBe('sandbox_denied');
    expect(credStopped).toEqual(['auth', 'db']);
  });

  it('fails closed on zero executed tagged cases, unapproved skip, or cached run', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const pkg = 'example.invalid/livedemo';
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);
    const taggedInput = makeTaggedCheckInput(taggedCfg);

    const zeroStdout = [
      { Action: 'start', Package: pkg },
      { Action: 'output', Package: pkg, Output: `ok  \t${pkg}\t0.001s [no tests to run]\n` },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');
    const zeroExec = await runGoLiveTaggedCheck(taggedInput, taggedCfg, {
      fixtures: makeFixturesAdapter(),
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({ testStdout: zeroStdout, testExitCode: 0 }),
      }),
    });
    expect(zeroExec.verification.result.outcome).toBe('assertion_failure');
    expect(zeroExec.validatorExitCode).toBe(1);

    const skippedStdout = [
      { Action: 'start', Package: pkg },
      { Action: 'run', Package: pkg, Test: 'TestLiveRoutingAndAuth' },
      { Action: 'skip', Package: pkg, Test: 'TestLiveRoutingAndAuth' },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');
    const skipped = await runGoLiveTaggedCheck(taggedInput, taggedCfg, {
      fixtures: makeFixturesAdapter(),
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({ testStdout: skippedStdout, testExitCode: 0 }),
      }),
    });
    expect(skipped.verification.result.outcome).toBe('assertion_failure');
    expect(skipped.validatorExitCode).toBe(1);

    const cachedStdout = [
      { Action: 'start', Package: pkg },
      { Action: 'run', Package: pkg, Test: 'TestLiveRoutingAndAuth' },
      { Action: 'pass', Package: pkg, Test: 'TestLiveRoutingAndAuth' },
      { Action: 'output', Package: pkg, Output: `ok  \t${pkg}\t(cached)\n` },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');
    const cached = await runGoLiveTaggedCheck(taggedInput, taggedCfg, {
      fixtures: makeFixturesAdapter(),
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({ testStdout: cachedStdout, testExitCode: 0 }),
      }),
    });
    expect(cached.verification.result.outcome).toBe('assertion_failure');
    expect(cached.validatorExitCode).toBe(1);
  });

  it('fails closed on fixture teardown failure and scratch cleanup failure', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);

    const stopFail = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: makeFixturesAdapter({ failStop: 'routing' }),
      runner: makeMockGoRunner({}),
      fixtureSessionBinder: makeSessionBinder(),
    });
    expect(stopFail.verification.result.outcome).toBe('unavailable');
    expect(stopFail.diagnosticCode).toBe('fixture_cleanup_failed');
    expect(stopFail.fixturesCleanedUp).toBe(false);

    const fixture2 = makeSyntheticFixture();
    const quoteCfg = makeBaseQuoteCheckConfig(fixture2);
    const scratchFail = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: makeQuoteRunner({}),
      scratchFs: makeThrowingScratchFs(fixture2, 'postbox-go-live-fail'),
    });
    expect(scratchFail.verification.result.outcome).toBe('unavailable');
    expect(scratchFail.diagnosticCode).toBe('scratch_cleanup_failed');
    expect(scratchFail.scratchCleanedUp).toBe(false);
  });

  it('passes healthy ephemeral fixtures for both tagged Go and live-quote checks with valid A2 VerificationCheckResults', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const requests: GoExecCommandRequest[] = [];
    const stopped: GoLiveFixtureKind[] = [];
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);
    let boundFixtures: Readonly<Record<GoLiveFixtureKind, GoLiveFixtureHandle>> | undefined;

    const taggedPass = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: makeFixturesAdapter({ stopped }),
      fixtureSessionBinder: makeSessionBinder({
        onBind: (binding) => {
          boundFixtures = binding.fixtures;
        },
        runner: makeMockGoRunner({ requests }),
      }),
    });

    expect(taggedPass.verification.result.outcome).toBe('pass');
    expect(taggedPass.verification.result.reason).toBe('verified_pass');
    expect(taggedPass.verification.result.checkId).toBe(DEFAULT_GO_G6_TAGGED_CHECK_ID);
    expect(taggedPass.verification.evidence.buildTags).toEqual(['integration', 'live_routing']);
    expect(taggedPass.verification.evidence.fixtureVersions.dbVersion).toBe(
      PINNED_FIXTURE_VERSIONS.db,
    );
    expect(taggedPass.verification.evidence.fixtureVersions.authVersion).toBe(
      PINNED_FIXTURE_VERSIONS.auth,
    );
    expect(taggedPass.verification.evidence.fixtureVersions.routingVersion).toBe(
      PINNED_FIXTURE_VERSIONS.routing,
    );
    expect(taggedPass.verification.evidence.fixtureVersions.loopbackIsolated).toBe('true');
    expect(taggedPass.fixturesCleanedUp).toBe(true);
    expect(taggedPass.scratchCleanedUp).toBe(true);
    expect(stopped).toEqual(['routing', 'auth', 'db']);
    expect(boundFixtures?.db.kind).toBe('db');
    expect(boundFixtures?.auth.kind).toBe('auth');
    expect(boundFixtures?.routing.kind).toBe('routing');
    const testReq = requests.find((r) => r.subcommand === 'test');
    expect(testReq?.args).toContain('-buildvcs=false');
    expect(testReq?.args).toContain('-count=1');
    expect(testReq?.args).toContain('-mod=readonly');
    expect(testReq?.args).toContain('-p=2');
    expect(Object.hasOwn(testReq?.env ?? {}, 'GOCACHE')).toBe(false);
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), taggedPass.verification.result),
    ).toBe(true);

    const quoteCfg = makeBaseQuoteCheckConfig(fixture);
    const quotePass = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: makeQuoteRunner({}),
    });

    expect(quotePass.verification.result.outcome).toBe('pass');
    expect(quotePass.verification.result.reason).toBe('verified_pass');
    expect(quotePass.verification.result.checkId).toBe(DEFAULT_GO_G6_QUOTE_CHECK_ID);
    expect(quotePass.verification.evidence.fixtureVersions.loopbackIsolated).toBe('true');
    expect(quotePass.fixturesCleanedUp).toBe(true);
    expect(quotePass.scratchCleanedUp).toBe(true);
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), quotePass.verification.result),
    ).toBe(true);
  });

  // --- Attempt 1 Review Regression Tests (Findings 1-6) ---

  it('rejects mismatched checkId/digest before fixture start, excessive timeoutMs/maxOutputBytes, unforwarded flags, and mismatched Go version', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);
    const quoteCfg = makeBaseQuoteCheckConfig(fixture);
    const taggedProfile = createGoLiveTaggedProfile(taggedCfg);
    const quoteProfile = createGoLiveQuoteProfile(quoteCfg);

    const started: GoLiveFixtureKind[] = [];
    // Crossed checkId + bogus digest must throw BEFORE fixture start.
    await expect(
      runGoLiveTaggedCheck(
        makeCheckInput({
          checkId: quoteProfile.manifest.checkId,
          profileVersion: '1.0.0',
          profileDigest: 'a'.repeat(64),
        }),
        taggedCfg,
        {
          fixtures: makeFixturesAdapter({ started }),
          runner: makeMockGoRunner({}),
          fixtureSessionBinder: makeSessionBinder(),
        },
      ),
    ).rejects.toThrow();
    expect(started).toEqual([]);

    await expect(
      runGoLiveQuoteCheck(
        makeCheckInput({
          checkId: taggedProfile.manifest.checkId,
          profileVersion: '1.0.0',
          profileDigest: 'a'.repeat(64),
        }),
        quoteCfg,
        {
          fixtures: makeFixturesAdapter({ started }),
          quoteRunner: makeQuoteRunner({}),
        },
      ),
    ).rejects.toThrow();
    expect(started).toEqual([]);

    // config.timeoutMs > resourceBounds.timeoutMs and config.maxOutputBytes > resourceBounds.maxOutputBytes must reject.
    const overTimeoutCfg = makeBaseTaggedCheckConfig(fixture, tool, { timeoutMs: 65_000 });
    await expect(
      runGoLiveTaggedCheck(makeTaggedCheckInput(overTimeoutCfg), overTimeoutCfg, {
        fixtures: makeFixturesAdapter({ started }),
        runner: makeMockGoRunner({}),
        fixtureSessionBinder: makeSessionBinder(),
      }),
    ).rejects.toThrow();

    const overOutputCfg = makeBaseTaggedCheckConfig(fixture, tool, { maxOutputBytes: 128 * 1024 });
    await expect(
      runGoLiveTaggedCheck(makeTaggedCheckInput(overOutputCfg), overOutputCfg, {
        fixtures: makeFixturesAdapter({ started }),
        runner: makeMockGoRunner({}),
        fixtureSessionBinder: makeSessionBinder(),
      }),
    ).rejects.toThrow();

    // Unsupported unforwarded flag (-trimpath) must be rejected.
    expect(() =>
      createGoLiveTaggedProfile(
        makeBaseTaggedProfileConfig(fixture, {
          toolchain: {
            ...makeBaseTaggedProfileConfig(fixture).toolchain,
            extraFlags: ['-trimpath'],
          },
        }),
      ),
    ).toThrow();

    // Actual observed Go version mismatch must fail closed without running go test.
    const requests: GoExecCommandRequest[] = [];
    const mismatchRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: makeFixturesAdapter(),
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({
          requests,
          versionStdout: 'go version go1.22.0 linux/amd64\n',
        }),
      }),
    });
    expect(mismatchRes.verification.result.outcome).not.toBe('pass');
    expect(requests.filter((r) => r.subcommand === 'test')).toHaveLength(0);
  });

  it('rejects empty requiredCases, unit-only JSON, missing session binding, wrong handle.kind, and conflicting routing query params', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const pkg = 'example.invalid/livedemo';

    // Empty requiredCases must be rejected.
    const emptyReqCfg = makeBaseTaggedCheckConfig(fixture, tool, {
      selectedCases: ['TestLiveRoutingAndAuth'],
      requiredCases: [],
    });
    await expect(
      runGoLiveTaggedCheck(
        makeCheckInput(createGoLiveTaggedProfile(makeBaseTaggedProfileConfig(fixture)).manifest),
        emptyReqCfg,
        {
          fixtures: makeFixturesAdapter(),
          runner: makeMockGoRunner({}),
          fixtureSessionBinder: makeSessionBinder(),
        },
      ),
    ).rejects.toThrow();

    // Unit-only JSON must never satisfy a pinned live case.
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);
    const taggedInput = makeTaggedCheckInput(taggedCfg);
    const unitOnlyRes = await runGoLiveTaggedCheck(taggedInput, taggedCfg, {
      fixtures: makeFixturesAdapter(),
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({ testStdout: makePassingTaggedJson(pkg, 'TestUnitOnly') }),
      }),
    });
    expect(unitOnlyRes.verification.result.outcome).toBe('assertion_failure');

    // Missing fixtureSessionBinder must fail closed with teardown and zero runner invocations.
    const unboundStopped: GoLiveFixtureKind[] = [];
    const unboundRequests: GoExecCommandRequest[] = [];
    const unboundRes = await runGoLiveTaggedCheck(taggedInput, taggedCfg, {
      fixtures: makeFixturesAdapter({ stopped: unboundStopped }),
      runner: makeMockGoRunner({ requests: unboundRequests }),
    });
    expect(unboundRes.verification.result.outcome).toBe('unavailable');
    expect(unboundRes.verification.result.reason).toBe('sandbox_denied');
    expect(unboundRequests).toHaveLength(0);
    expect(unboundStopped).toEqual(['routing', 'auth', 'db']);

    // Returning handle.kind='db' for auth/routing must fail closed for BOTH profiles.
    const wrongKindTaggedStopped: GoLiveFixtureKind[] = [];
    const wrongKindTagged = await runGoLiveTaggedCheck(taggedInput, taggedCfg, {
      fixtures: makeFixturesAdapter({
        stopped: wrongKindTaggedStopped,
        kindOverride: { auth: 'db', routing: 'db' },
      }),
      runner: makeMockGoRunner({}),
      fixtureSessionBinder: makeSessionBinder(),
    });
    expect(wrongKindTagged.verification.result.outcome).toBe('unavailable');
    expect(wrongKindTagged.verification.result.reason).toBe('sandbox_denied');
    expect(wrongKindTaggedStopped).toEqual(['db', 'db']);

    const quoteCfg = makeBaseQuoteCheckConfig(fixture);
    const wrongKindQuote = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter({ kindOverride: { routing: 'db' } }),
      quoteRunner: makeQuoteRunner({}),
    });
    expect(wrongKindQuote.verification.result.outcome).toBe('unavailable');
    expect(wrongKindQuote.verification.result.reason).toBe('sandbox_denied');

    // Duplicate/conflicting query params, multi-host, and service/passfile must be rejected.
    for (const badEndpoint of [
      'postgres://127.0.0.1:55432/db?host=127.0.0.1&host=evil.example',
      'postgres://127.0.0.1:55432/db?service=prod',
      'postgres://127.0.0.1,evil.example:55432/db',
      'postgres://127.0.0.1:55432/db?passfile=/etc/pgpass',
      'postgres://127.0.0.1:55432/db?port=65432',
    ]) {
      const badRes = await runGoLiveTaggedCheck(taggedInput, taggedCfg, {
        fixtures: makeFixturesAdapter({ endpointOverride: { db: badEndpoint } }),
        runner: makeMockGoRunner({}),
        fixtureSessionBinder: makeSessionBinder(),
      });
      expect(badRes.verification.result.outcome).toBe('unavailable');
      expect(badRes.verification.result.reason).toBe('sandbox_denied');
    }
  });

  it('verifies pinned go.mod digests, enforces effective repoRoot checkout exclusion, and detects source mutation across full fixture lifecycle', async () => {
    const fixture = makeSyntheticFixture();
    const siblingCheckout = makeTempDir('go-live-sibling-');
    const tool = createFakeGoTool();
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);
    const quoteCfg = makeBaseQuoteCheckConfig(fixture);
    const taggedInput = makeTaggedCheckInput(taggedCfg);
    const quoteInput = makeQuoteCheckInput(quoteCfg);

    // scratchBaseDir === repoRoot with unrelated checkoutRoots must fail closed for BOTH profiles.
    const inRepoTaggedCfg = makeBaseTaggedCheckConfig(fixture, tool, {
      scratchBaseDir: fixture.repoRoot,
      checkoutRoots: [siblingCheckout],
    });
    const inRepoTagged = await runGoLiveTaggedCheck(
      makeTaggedCheckInput(inRepoTaggedCfg),
      inRepoTaggedCfg,
      {
        fixtures: makeFixturesAdapter(),
        runner: makeMockGoRunner({}),
        fixtureSessionBinder: makeSessionBinder(),
      },
    );
    expect(inRepoTagged.verification.result.outcome).toBe('unavailable');
    expect(inRepoTagged.diagnosticCode).toBe('scratch_inside_checkout');

    const inRepoQuoteCfg = makeBaseQuoteCheckConfig(fixture, {
      scratchBaseDir: fixture.repoRoot,
      checkoutRoots: [siblingCheckout],
    });
    const inRepoQuote = await runGoLiveQuoteCheck(
      makeQuoteCheckInput(inRepoQuoteCfg),
      inRepoQuoteCfg,
      {
        fixtures: makeFixturesAdapter(),
        quoteRunner: makeQuoteRunner({}),
      },
    );
    expect(inRepoQuote.verification.result.outcome).toBe('unavailable');
    expect(inRepoQuote.diagnosticCode).toBe('scratch_inside_checkout');

    // Mutate go.mod AFTER pinning: both profiles must reject.
    writeFileSync(join(fixture.modDir, 'go.mod'), 'module example.invalid/livedemo\n\ngo 1.23\n');
    await expect(
      runGoLiveTaggedCheck(taggedInput, taggedCfg, {
        fixtures: makeFixturesAdapter(),
        runner: makeMockGoRunner({}),
        fixtureSessionBinder: makeSessionBinder(),
      }),
    ).rejects.toThrow();

    await expect(
      runGoLiveQuoteCheck(quoteInput, quoteCfg, {
        fixtures: makeFixturesAdapter(),
        quoteRunner: makeQuoteRunner({}),
      }),
    ).rejects.toThrow();

    // Restore go.mod and verify quote profile catches source mutation during fixture lifecycle.
    writeFileSync(join(fixture.modDir, 'go.mod'), fixture.goModContent);
    const mutatedQuote = await runGoLiveQuoteCheck(quoteInput, quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: makeQuoteRunner({
        onRun: () => {
          writeFileSync(join(fixture.modDir, 'live_test.go'), 'package livedemo\n// mutated\n');
        },
      }),
    });
    expect(mutatedQuote.verification.result.outcome).toBe('assertion_failure');
    expect(mutatedQuote.diagnosticCode).toBe('source_mutated');
  });

  it('retains observed product failures across scratch cleanup failures without inventing -1 exit codes', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);

    const taggedFailPlusCleanup = await runGoLiveTaggedCheck(
      makeTaggedCheckInput(taggedCfg),
      taggedCfg,
      {
        fixtures: makeFixturesAdapter(),
        fixtureSessionBinder: makeSessionBinder({
          runner: makeMockGoRunner({ testStdout: makeFailingTaggedJson(), testExitCode: 1 }),
        }),
        scratchFs: makeThrowingScratchFs(fixture, 'postbox-go-live-retain'),
      },
    );
    expect(taggedFailPlusCleanup.verification.classification.isRetainedProductFailure).toBe(true);
    expect(taggedFailPlusCleanup.verification.evidence.counts.failed).toBeGreaterThan(0);
    expect(taggedFailPlusCleanup.toolExitCode).toBe(1);
    expect(taggedFailPlusCleanup.scratchCleanedUp).toBe(false);

    const fixture2 = makeSyntheticFixture();
    const quoteCfg = makeBaseQuoteCheckConfig(fixture2);
    const quoteFailPlusCleanup = await runGoLiveQuoteCheck(
      makeQuoteCheckInput(quoteCfg),
      quoteCfg,
      {
        fixtures: makeFixturesAdapter(),
        quoteRunner: makeQuoteRunner({ failingCaseId: 'quote_standard_route', exitCode: 1 }),
        scratchFs: makeThrowingScratchFs(fixture2, 'postbox-go-quote-retain'),
      },
    );
    expect(quoteFailPlusCleanup.verification.classification.isRetainedProductFailure).toBe(true);
    expect(quoteFailPlusCleanup.verification.evidence.counts.failed).toBeGreaterThan(0);
    expect(quoteFailPlusCleanup.runnerExitCode).toBe(1);
    expect(quoteFailPlusCleanup.scratchCleanedUp).toBe(false);

    // Null exit code must NOT fabricate exitCode: -1 in toolExits.
    const nullExitQuote = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: makeQuoteRunner({ exitCode: null }),
    });
    expect(nullExitQuote.verification.result.outcome).toBe('unknown');
    expect(nullExitQuote.verification.evidence.toolExits.every((e) => e.exitCode !== -1)).toBe(
      true,
    );
  });

  it('rejects non-boolean/duplicate/contradictory quote cases and binds case-level outcomes into observationDigest', async () => {
    const fixture = makeSyntheticFixture();
    const quoteCfg = makeBaseQuoteCheckConfig(fixture);
    const quoteInput = makeQuoteCheckInput(quoteCfg);

    // String 'false' for passed must never pass.
    const stringFalse = await runGoLiveQuoteCheck(quoteInput, quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: makeQuoteRunner({
        rawOutcome: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          cases: [
            { caseId: 'quote_standard_route', passed: 'false' },
            { caseId: 'quote_auth_scoped', passed: 'false' },
          ],
        },
      }),
    });
    expect(stringFalse.verification.result.outcome).toBe('assertion_failure');

    // Duplicate caseId and contradictory passed+skipped must fail closed.
    const dupRes = await runGoLiveQuoteCheck(quoteInput, quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: makeQuoteRunner({
        cases: [
          { caseId: 'quote_standard_route', passed: true },
          { caseId: 'quote_standard_route', passed: true },
          { caseId: 'quote_auth_scoped', passed: true },
        ],
      }),
    });
    expect(dupRes.verification.result.outcome).toBe('assertion_failure');

    const contradictoryRes = await runGoLiveQuoteCheck(quoteInput, quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: makeQuoteRunner({
        cases: [
          { caseId: 'quote_standard_route', passed: true, skipped: true },
          { caseId: 'quote_auth_scoped', passed: true },
        ],
      }),
    });
    expect(contradictoryRes.verification.result.outcome).toBe('assertion_failure');

    // Switching which quote case failed must produce distinct observationDigests.
    const failFirst = await runGoLiveQuoteCheck(quoteInput, quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: makeQuoteRunner({ failingCaseId: 'quote_standard_route', exitCode: 1 }),
    });
    const failSecond = await runGoLiveQuoteCheck(quoteInput, quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: makeQuoteRunner({ failingCaseId: 'quote_auth_scoped', exitCode: 1 }),
    });
    expect(failFirst.verification.evidence.fixtureVersions.observationDigest).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(failFirst.verification.evidence.fixtureVersions.observationDigest).not.toBe(
      failSecond.verification.evidence.fixtureVersions.observationDigest,
    );
  });

  it('enforces monotonic deadlines on quote runner, catches thrown runQuotes errors, and bounds stalled stop teardown', async () => {
    const fixture = makeSyntheticFixture();
    const shortQuoteCfg = makeBaseQuoteCheckConfig(fixture, {
      resourceBounds: {
        timeoutMs: 25,
        memoryMb: 2_048,
        cpus: 2,
        pidsLimit: 128,
        maxOutputBytes: 64 * 1024,
      },
    });
    const shortInput = makeQuoteCheckInput(shortQuoteCfg);

    // 80ms delayed quote under 25ms timeout must time out fail-closed.
    const timedOut = await runGoLiveQuoteCheck(shortInput, shortQuoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: makeQuoteRunner({ delayMs: 80 }),
    });
    expect(timedOut.verification.result.outcome).toBe('unknown');
    expect(timedOut.diagnosticCode).toBe('execution_timed_out');

    // Thrown runQuotes must return a structured A2 VerificationCheckResult instead of rejecting.
    const thrown = await runGoLiveQuoteCheck(shortInput, shortQuoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: makeQuoteRunner({ throwError: new Error('quote runner crashed') }),
    });
    expect(thrown.verification.result.outcome).toBe('unavailable');
    expect(conforms(sharedDefinition('VerificationCheckResult'), thrown.verification.result)).toBe(
      true,
    );

    // Stalled stop on routing must time out and still stop auth and db in reverse order, with fixturesCleanedUp=false.
    const stoppedOrder: GoLiveFixtureKind[] = [];
    const stalledStop = await runGoLiveQuoteCheck(shortInput, shortQuoteCfg, {
      fixtures: makeFixturesAdapter({
        stopped: stoppedOrder,
        stopDelayMs: { routing: 200 },
      }),
      quoteRunner: makeQuoteRunner({}),
    });
    expect(stalledStop.fixturesCleanedUp).toBe(false);
    expect(stoppedOrder).toEqual(['routing', 'auth', 'db']);
    expect(stalledStop.verification.result.outcome).toBe('unavailable');
  });

  it('requires an affirmative session-bound runner from bindSession and rejects conflicting routing fixture env overrides', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const requests: GoExecCommandRequest[] = [];
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);

    // 1. void bindSession() {} with independent options.runner must fail closed without invoking options.runner.
    const voidBindRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: makeFixturesAdapter(),
      runner: makeMockGoRunner({ requests }),
      fixtureSessionBinder: {
        async bindSession() {},
      } as unknown as Parameters<typeof runGoLiveTaggedCheck>[2]['fixtureSessionBinder'],
    });
    expect(voidBindRes.verification.result.outcome).toBe('unavailable');
    expect(voidBindRes.verification.result.reason).toBe('sandbox_denied');
    expect(voidBindRes.diagnosticCode).toBe('sandbox_denied');
    expect(requests).toHaveLength(0);
    expect(voidBindRes.fixturesCleanedUp).toBe(true);

    // 2. Conflicting routing env overrides on db handle must be rejected fail-closed on BOTH profiles.
    const routingEnv = { PGHOST: 'db.invalid', PGPORT: '55333' };
    const taggedEnvReqs: GoExecCommandRequest[] = [];
    const taggedEnvRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: makeFixturesAdapter({ envOverride: { db: routingEnv } }),
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({ requests: taggedEnvReqs }),
      }),
    });
    expect(taggedEnvRes.verification.result.outcome).toBe('unavailable');
    expect(taggedEnvRes.verification.result.reason).toBe('sandbox_denied');
    expect(taggedEnvReqs).toHaveLength(0);

    const quoteCfg = makeBaseQuoteCheckConfig(fixture);
    const quoteCalled = { count: 0 };
    const quoteEnvRes = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter({ envOverride: { db: routingEnv } }),
      quoteRunner: makeQuoteRunner({ called: quoteCalled }),
    });
    expect(quoteEnvRes.verification.result.outcome).toBe('unavailable');
    expect(quoteEnvRes.verification.result.reason).toBe('sandbox_denied');
    expect(quoteCalled.count).toBe(0);
  });

  it('enforces monotonic elapsed time on synchronous Atomics.wait blocking in quoteRunner and fixture stop', async () => {
    const sleepSync = (ms: number) => {
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, ms);
    };
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const shortBounds = {
      timeoutMs: 40,
      memoryMb: 2_048,
      cpus: 2,
      pidsLimit: 128,
      maxOutputBytes: 64 * 1024,
    };

    // 1. Sync-blocking quoteRunner (120ms under 40ms timeout) returning healthy quote must NOT pass.
    const quoteCfg = makeBaseQuoteCheckConfig(fixture, { resourceBounds: shortBounds });
    const blockedQuoteRes = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: {
        async runQuotes({ quoteCases }) {
          sleepSync(120);
          return {
            exitCode: 0,
            cases: quoteCases.map((caseId) => ({ caseId, passed: true })),
          };
        },
      },
    });
    expect(blockedQuoteRes.verification.result.outcome).toBe('unknown');
    expect(blockedQuoteRes.diagnosticCode).toBe('execution_timed_out');
    expect(blockedQuoteRes.verification.classification.isTrustedPass).toBe(false);

    // 2. Sync-blocking routing stop() (120ms under 40ms timeout) must mark fixturesCleanedUp=false on BOTH profiles.
    const baseQuoteFixtures = makeFixturesAdapter();
    const stoppedQuote: GoLiveFixtureKind[] = [];
    const blockedQuoteStop = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: {
        ...baseQuoteFixtures,
        async stop(handle, ctx) {
          stoppedQuote.push(handle.kind);
          if (handle.kind === 'routing') sleepSync(120);
          await baseQuoteFixtures.stop(handle, ctx);
        },
      },
      quoteRunner: makeQuoteRunner({}),
    });
    expect(stoppedQuote).toEqual(['routing', 'auth', 'db']);
    expect(blockedQuoteStop.fixturesCleanedUp).toBe(false);
    expect(blockedQuoteStop.verification.result.outcome).toBe('unavailable');

    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool, { resourceBounds: shortBounds });
    const baseTaggedFixtures = makeFixturesAdapter();
    const stoppedTagged: GoLiveFixtureKind[] = [];
    const blockedTaggedStop = await runGoLiveTaggedCheck(
      makeTaggedCheckInput(taggedCfg),
      taggedCfg,
      {
        fixtures: {
          ...baseTaggedFixtures,
          async stop(handle, ctx) {
            stoppedTagged.push(handle.kind);
            if (handle.kind === 'routing') sleepSync(120);
            await baseTaggedFixtures.stop(handle, ctx);
          },
        },
        fixtureSessionBinder: makeSessionBinder({
          runner: makeMockGoRunner({}),
        }),
      },
    );
    expect(stoppedTagged).toEqual(['routing', 'auth', 'db']);
    expect(blockedTaggedStop.fixturesCleanedUp).toBe(false);
    expect(blockedTaggedStop.verification.result.outcome).toBe('unavailable');
  });

  it('marks fixturesCleanedUp false on late or hung fixture start and sends one bounded best-effort stop to late handles', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const shortBounds = {
      timeoutMs: 40,
      memoryMb: 2_048,
      cpus: 2,
      pidsLimit: 128,
      maxOutputBytes: 64 * 1024,
    };

    // 1. Late routing start (resolves after 70ms under 40ms timeout)
    const stoppedLate: GoLiveFixtureKind[] = [];
    const baseAdapter = makeFixturesAdapter();
    const lateQuoteCfg = makeBaseQuoteCheckConfig(fixture, { resourceBounds: shortBounds });
    const quoteCalled = { count: 0 };
    const lateRes = await runGoLiveQuoteCheck(makeQuoteCheckInput(lateQuoteCfg), lateQuoteCfg, {
      fixtures: {
        ...baseAdapter,
        async start(kind, ctx) {
          if (kind === 'routing') {
            await new Promise((r) => setTimeout(r, 70));
          }
          return baseAdapter.start(kind, ctx);
        },
        async stop(handle, ctx) {
          stoppedLate.push(handle.kind);
          await baseAdapter.stop(handle, ctx);
        },
      },
      quoteRunner: makeQuoteRunner({ called: quoteCalled }),
    });
    expect(lateRes.verification.result.outcome).toBe('unknown');
    expect(lateRes.diagnosticCode).toBe('execution_timed_out');
    expect(lateRes.fixturesCleanedUp).toBe(false);
    expect(quoteCalled.count).toBe(0);
    await new Promise((r) => setTimeout(r, 90));
    expect(stoppedLate.filter((k) => k === 'routing')).toHaveLength(1);
    expect(stoppedLate).toContain('auth');
    expect(stoppedLate).toContain('db');

    // 2. Hung routing start on tagged check must also mark fixturesCleanedUp=false and stop auth/db
    const stoppedHung: GoLiveFixtureKind[] = [];
    const hungBase = makeFixturesAdapter();
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool, { resourceBounds: shortBounds });
    const hungRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: {
        ...hungBase,
        async start(kind, ctx) {
          if (kind === 'routing') return new Promise(() => {});
          return hungBase.start(kind, ctx);
        },
        async stop(handle, ctx) {
          stoppedHung.push(handle.kind);
          await hungBase.stop(handle, ctx);
        },
      },
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({}),
      }),
    });
    expect(hungRes.verification.result.outcome).toBe('unknown');
    expect(hungRes.diagnosticCode).toBe('execution_timed_out');
    expect(hungRes.fixturesCleanedUp).toBe(false);
    expect(stoppedHung).toEqual(['auth', 'db']);
  });

  it('retains completed failures as non-retryable mixed on timeout/truncation without cleanup error, parses contiguous prefix only, and binds per-case outcomes in observationDigest', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const pkg = 'example.invalid/livedemo';
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);

    // 1. Tagged timeout with completed failed case (clean cleanup!) must be retained non-retryable mixed.
    const taggedTimedOutFail = await runGoLiveTaggedCheck(
      makeTaggedCheckInput(taggedCfg),
      taggedCfg,
      {
        fixtures: makeFixturesAdapter(),
        fixtureSessionBinder: makeSessionBinder({
          runner: makeMockGoRunner({
            testStdout: makeFailingTaggedJson(),
            testExitCode: null,
            timedOut: true,
          }),
        }),
      },
    );
    expect(taggedTimedOutFail.fixturesCleanedUp).toBe(true);
    expect(taggedTimedOutFail.scratchCleanedUp).toBe(true);
    expect(taggedTimedOutFail.verification.result.outcome).toBe('unknown');
    expect(taggedTimedOutFail.verification.result.reason).toBe('mixed_observations');
    expect(taggedTimedOutFail.verification.classification.isRetainedProductFailure).toBe(true);
    expect(taggedTimedOutFail.verification.classification.isRetryableUnavailable).toBe(false);
    expect(taggedTimedOutFail.verification.evidence.counts.failed).toBe(1);

    // 2. Tagged failure appearing AFTER an invalid line MUST be ignored (contiguous prefix only).
    const taggedAfterError = await runGoLiveTaggedCheck(
      makeTaggedCheckInput(taggedCfg),
      taggedCfg,
      {
        fixtures: makeFixturesAdapter(),
        fixtureSessionBinder: makeSessionBinder({
          runner: makeMockGoRunner({
            testStdout: '{"Action":"out\n' + makeFailingTaggedJson(),
            testExitCode: null,
            timedOut: true,
          }),
        }),
      },
    );
    expect(taggedAfterError.verification.result.outcome).toBe('unknown');
    expect(taggedAfterError.verification.result.reason).toBe('unknown_outcome');
    expect(taggedAfterError.verification.classification.isRetainedProductFailure).toBe(false);
    expect(taggedAfterError.verification.evidence.counts.failed).toBe(0);

    // 3. Quote truncation with completed failed case (clean cleanup!) must be retained non-retryable mixed.
    const quoteCfg = makeBaseQuoteCheckConfig(fixture);
    const quoteTruncatedFail = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: {
        async runQuotes({ quoteCases }) {
          return {
            exitCode: 1,
            outputTruncated: true,
            cases: quoteCases.map((caseId, idx) => ({ caseId, passed: idx !== 0 })),
          };
        },
      },
    });
    expect(quoteTruncatedFail.fixturesCleanedUp).toBe(true);
    expect(quoteTruncatedFail.verification.result.outcome).toBe('unknown');
    expect(quoteTruncatedFail.verification.result.reason).toBe('mixed_observations');
    expect(quoteTruncatedFail.verification.classification.isRetainedProductFailure).toBe(true);
    expect(quoteTruncatedFail.verification.classification.isRetryableUnavailable).toBe(false);
    expect(quoteTruncatedFail.verification.evidence.counts.failed).toBe(1);

    // 4. Switching extra passing test case TestExtraA -> TestExtraB alongside required case must change observationDigest/evidenceDigest.
    const makeWithExtra = (extra: string) =>
      [
        JSON.stringify({ Action: 'start', Package: pkg }),
        JSON.stringify({ Action: 'run', Package: pkg, Test: 'TestLiveRoutingAndAuth' }),
        JSON.stringify({
          Action: 'pass',
          Package: pkg,
          Test: 'TestLiveRoutingAndAuth',
          Elapsed: 0.01,
        }),
        JSON.stringify({ Action: 'run', Package: pkg, Test: extra }),
        JSON.stringify({ Action: 'pass', Package: pkg, Test: extra, Elapsed: 0.01 }),
        JSON.stringify({ Action: 'pass', Package: pkg, Elapsed: 0.02 }),
      ].join('\n');

    const extraARes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: makeFixturesAdapter(),
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({ testStdout: makeWithExtra('TestExtraA') }),
      }),
    });
    const extraBRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: makeFixturesAdapter(),
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({ testStdout: makeWithExtra('TestExtraB') }),
      }),
    });
    expect(extraARes.verification.result.outcome).toBe('pass');
    expect(extraBRes.verification.result.outcome).toBe('pass');
    expect(extraARes.verification.evidenceDigest).not.toBe(extraBRes.verification.evidenceDigest);
  });
  it('fails closed on non-boolean reaped on go version without dispatching test and tears down in reverse order', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);

    const cleanRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: makeFixturesAdapter(),
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({}),
      }),
    });
    expect(cleanRes.verification.result.outcome).toBe('pass');

    const requests: GoExecCommandRequest[] = [];
    const stopped: GoLiveFixtureKind[] = [];
    const baseFixtures = makeFixturesAdapter();
    const badVersionRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: {
        ...baseFixtures,
        async stop(handle, ctx) {
          stopped.push(handle.kind);
          await baseFixtures.stop(handle, ctx);
        },
      },
      fixtureSessionBinder: makeSessionBinder({
        runner: {
          run: vi.fn(async (req: GoExecCommandRequest) => {
            requests.push(req);
            if (req.subcommand === 'version') {
              return {
                kind: 'exited' as const,
                exitCode: 0,
                signal: null,
                stdout: 'go version go1.26.6 linux/amd64\n',
                stderr: '',
                outputTruncated: false,
                timedOut: false,
                reaped: 'false' as unknown as boolean,
              };
            }
            return {
              kind: 'exited' as const,
              exitCode: 0,
              signal: null,
              stdout: makePassingTaggedJson(),
              stderr: '',
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          }),
        },
      }),
    });

    expect(badVersionRes.verification.result.outcome).not.toBe('pass');
    expect(badVersionRes.verification.classification.isTrustedPass).toBe(false);
    expect(badVersionRes.diagnosticCode).toBe('execution_interrupted');
    expect(badVersionRes.verification.evidenceDigest).not.toBe(
      cleanRes.verification.evidenceDigest,
    );
    expect(requests.map((r) => r.subcommand)).toEqual(['version']);
    expect(stopped).toEqual(['routing', 'auth', 'db']);
  });

  it('fails closed on non-boolean reaped on tagged go test while preserving confirmed failures and reverse teardown', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);

    const cleanRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: makeFixturesAdapter(),
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({}),
      }),
    });
    expect(cleanRes.verification.result.outcome).toBe('pass');

    const stoppedPass: GoLiveFixtureKind[] = [];
    const baseFixturesPass = makeFixturesAdapter();
    const badTestRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: {
        ...baseFixturesPass,
        async stop(handle, ctx) {
          stoppedPass.push(handle.kind);
          await baseFixturesPass.stop(handle, ctx);
        },
      },
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({
          reaped: 'false' as unknown as boolean,
        }),
      }),
    });

    expect(badTestRes.verification.result.outcome).not.toBe('pass');
    expect(badTestRes.verification.classification.isTrustedPass).toBe(false);
    expect(badTestRes.diagnosticCode).toBe('execution_interrupted');
    expect(badTestRes.verification.evidenceDigest).not.toBe(cleanRes.verification.evidenceDigest);
    expect(stoppedPass).toEqual(['routing', 'auth', 'db']);

    const stoppedFail: GoLiveFixtureKind[] = [];
    const baseFixturesFail = makeFixturesAdapter();
    const badTestWithFailRes = await runGoLiveTaggedCheck(
      makeTaggedCheckInput(taggedCfg),
      taggedCfg,
      {
        fixtures: {
          ...baseFixturesFail,
          async stop(handle, ctx) {
            stoppedFail.push(handle.kind);
            await baseFixturesFail.stop(handle, ctx);
          },
        },
        fixtureSessionBinder: makeSessionBinder({
          runner: makeMockGoRunner({
            testStdout: makeFailingTaggedJson(),
            reaped: 'false' as unknown as boolean,
          }),
        }),
      },
    );

    expect(badTestWithFailRes.verification.result.outcome).toBe('unknown');
    expect(badTestWithFailRes.verification.result.reason).toBe('mixed_observations');
    expect(badTestWithFailRes.verification.classification.isRetainedProductFailure).toBe(true);
    expect(badTestWithFailRes.verification.classification.isRetryableUnavailable).toBe(false);
    expect(badTestWithFailRes.verification.evidenceDigest).not.toBe(
      cleanRes.verification.evidenceDigest,
    );
    expect(stoppedFail).toEqual(['routing', 'auth', 'db']);
  });

  it('fails closed on missing, null, or numeric timedOut on go version without dispatching test and tears down in reverse order', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);

    // Positive control: literal timedOut: false succeeds and dispatches version + test.
    const cleanRequests: GoExecCommandRequest[] = [];
    const cleanStopped: GoLiveFixtureKind[] = [];
    const baseCleanFixtures = makeFixturesAdapter();
    const cleanRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: {
        ...baseCleanFixtures,
        async stop(handle, ctx) {
          cleanStopped.push(handle.kind);
          await baseCleanFixtures.stop(handle, ctx);
        },
      },
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({ requests: cleanRequests }),
      }),
    });
    expect(cleanRes.verification.result.outcome).toBe('pass');
    expect(cleanRes.verification.classification.isTrustedPass).toBe(true);
    expect(cleanRequests.map((r) => r.subcommand)).toEqual(['version', 'test']);
    expect(cleanStopped).toEqual(['routing', 'auth', 'db']);

    for (const mode of ['missing', 'null', 'zero'] as const) {
      const requests: GoExecCommandRequest[] = [];
      const stopped: GoLiveFixtureKind[] = [];
      const baseFixtures = makeFixturesAdapter();
      const badVersionRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
        fixtures: {
          ...baseFixtures,
          async stop(handle, ctx) {
            stopped.push(handle.kind);
            await baseFixtures.stop(handle, ctx);
          },
        },
        fixtureSessionBinder: makeSessionBinder({
          runner: {
            run: vi.fn(async (req: GoExecCommandRequest) => {
              requests.push(req);
              if (req.subcommand === 'version') {
                const raw: Record<string, unknown> = {
                  kind: 'exited',
                  exitCode: 0,
                  signal: null,
                  stdout: 'go version go1.26.6 linux/amd64\n',
                  stderr: '',
                  outputTruncated: false,
                  reaped: true,
                };
                if (mode === 'null') raw.timedOut = null;
                if (mode === 'zero') raw.timedOut = 0;
                return raw as unknown as GoExecRunnerOutcome;
              }
              return {
                kind: 'exited' as const,
                exitCode: 0,
                signal: null,
                stdout: makePassingTaggedJson(),
                stderr: '',
                outputTruncated: false,
                timedOut: false,
                reaped: true,
              };
            }),
          },
        }),
      });

      expect(badVersionRes.verification.result.outcome, `version timedOut=${mode}`).not.toBe(
        'pass',
      );
      expect(
        badVersionRes.verification.classification.isTrustedPass,
        `version timedOut=${mode}`,
      ).toBe(false);
      expect(badVersionRes.diagnosticCode, `version timedOut=${mode}`).toBe(
        'execution_interrupted',
      );
      expect(badVersionRes.verification.evidenceDigest, `version timedOut=${mode}`).not.toBe(
        cleanRes.verification.evidenceDigest,
      );
      expect(
        requests.map((r) => r.subcommand),
        `version timedOut=${mode}`,
      ).toEqual(['version']);
      expect(stopped, `version timedOut=${mode}`).toEqual(['routing', 'auth', 'db']);
    }
  });

  it('fails closed on missing, null, or numeric timedOut on tagged go test while preserving confirmed failures and reverse teardown', async () => {
    const fixture = makeSyntheticFixture();
    const tool = createFakeGoTool();
    const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);

    // Positive control: literal timedOut: false succeeds cleanly.
    const cleanRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
      fixtures: makeFixturesAdapter(),
      fixtureSessionBinder: makeSessionBinder({
        runner: makeMockGoRunner({}),
      }),
    });
    expect(cleanRes.verification.result.outcome).toBe('pass');
    expect(cleanRes.verification.classification.isTrustedPass).toBe(true);

    for (const mode of ['missing', 'null', 'zero'] as const) {
      const stoppedPass: GoLiveFixtureKind[] = [];
      const baseFixturesPass = makeFixturesAdapter();
      const badTestRes = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
        fixtures: {
          ...baseFixturesPass,
          async stop(handle, ctx) {
            stoppedPass.push(handle.kind);
            await baseFixturesPass.stop(handle, ctx);
          },
        },
        fixtureSessionBinder: makeSessionBinder({
          runner: {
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
              const raw: Record<string, unknown> = {
                kind: 'exited',
                exitCode: 0,
                signal: null,
                stdout: makePassingTaggedJson(),
                stderr: '',
                outputTruncated: false,
                reaped: true,
              };
              if (mode === 'null') raw.timedOut = null;
              if (mode === 'zero') raw.timedOut = 0;
              return raw as unknown as GoExecRunnerOutcome;
            }),
          },
        }),
      });

      expect(badTestRes.verification.result.outcome, `test timedOut=${mode}`).not.toBe('pass');
      expect(badTestRes.verification.classification.isTrustedPass, `test timedOut=${mode}`).toBe(
        false,
      );
      expect(badTestRes.diagnosticCode, `test timedOut=${mode}`).toBe('execution_interrupted');
      expect(badTestRes.verification.evidenceDigest, `test timedOut=${mode}`).not.toBe(
        cleanRes.verification.evidenceDigest,
      );
      expect(stoppedPass, `test timedOut=${mode}`).toEqual(['routing', 'auth', 'db']);

      const stoppedFail: GoLiveFixtureKind[] = [];
      const baseFixturesFail = makeFixturesAdapter();
      const badTestWithFailRes = await runGoLiveTaggedCheck(
        makeTaggedCheckInput(taggedCfg),
        taggedCfg,
        {
          fixtures: {
            ...baseFixturesFail,
            async stop(handle, ctx) {
              stoppedFail.push(handle.kind);
              await baseFixturesFail.stop(handle, ctx);
            },
          },
          fixtureSessionBinder: makeSessionBinder({
            runner: {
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
                const raw: Record<string, unknown> = {
                  kind: 'exited',
                  exitCode: 1,
                  signal: null,
                  stdout: makeFailingTaggedJson(),
                  stderr: '',
                  outputTruncated: false,
                  reaped: true,
                };
                if (mode === 'null') raw.timedOut = null;
                if (mode === 'zero') raw.timedOut = 0;
                return raw as unknown as GoExecRunnerOutcome;
              }),
            },
          }),
        },
      );

      expect(badTestWithFailRes.verification.result.outcome, `test-fail timedOut=${mode}`).toBe(
        'unknown',
      );
      expect(badTestWithFailRes.verification.result.reason, `test-fail timedOut=${mode}`).toBe(
        'mixed_observations',
      );
      expect(
        badTestWithFailRes.verification.classification.isRetainedProductFailure,
        `test-fail timedOut=${mode}`,
      ).toBe(true);
      expect(
        badTestWithFailRes.verification.classification.isRetryableUnavailable,
        `test-fail timedOut=${mode}`,
      ).toBe(false);
      expect(badTestWithFailRes.verification.evidenceDigest, `test-fail timedOut=${mode}`).not.toBe(
        cleanRes.verification.evidenceDigest,
      );
      expect(stoppedFail, `test-fail timedOut=${mode}`).toEqual(['routing', 'auth', 'db']);
    }
  });

  it('validates optional quote streams and accounts for case detail bytes under maxOutputBytes without echoing detail', async () => {
    const fixture = makeSyntheticFixture();
    const quoteCfg = {
      ...makeBaseQuoteCheckConfig(fixture),
      resourceBounds: {
        timeoutMs: 10_000,
        memoryMb: 1024,
        cpus: 2,
        pidsLimit: 64,
        maxOutputBytes: 65_536,
      },
    };

    // 1. Positive control: omitted stdout/stderr passes cleanly.
    const omittedStreamsRes = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: {
        async runQuotes({ quoteCases }) {
          return {
            exitCode: 0,
            cases: quoteCases.map((caseId) => ({ caseId, passed: true })),
          };
        },
      },
    });
    expect(omittedStreamsRes.verification.result.outcome).toBe('pass');
    expect(omittedStreamsRes.verification.classification.isTrustedPass).toBe(true);

    // 2. Positive control: combined stdout + stderr + detail exactly at 65536 bytes passes and omits detail.
    const atLimitRes = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: {
        async runQuotes({ quoteCases }) {
          return {
            exitCode: 0,
            stdout: 'a'.repeat(20_000),
            stderr: 'b'.repeat(20_000),
            cases: quoteCases.map((caseId, idx) => ({
              caseId,
              passed: true,
              ...(idx === 0 ? { detail: 'c'.repeat(25_536) } : {}),
            })),
          };
        },
      },
    });
    expect(atLimitRes.verification.result.outcome).toBe('pass');
    expect(atLimitRes.verification.classification.isTrustedPass).toBe(true);
    expect(JSON.stringify(atLimitRes).length).toBeLessThan(20_000);
    expect(atLimitRes.quoteCases.every((c) => c.detail === undefined)).toBe(true);

    // 3. Negative malformed: stdout Buffer fails closed (and retains failing case when present).
    const bufferStdoutRes = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: {
        async runQuotes({ quoteCases }) {
          return {
            exitCode: 0,
            stdout: Buffer.alloc(70_000) as unknown as string,
            cases: quoteCases.map((caseId) => ({ caseId, passed: true })),
          };
        },
      },
    });
    expect(bufferStdoutRes.verification.result.outcome).not.toBe('pass');
    expect(bufferStdoutRes.verification.classification.isTrustedPass).toBe(false);
    expect(bufferStdoutRes.diagnosticCode).toBe('quote_invalid_report');

    const bufferStdoutWithFailRes = await runGoLiveQuoteCheck(
      makeQuoteCheckInput(quoteCfg),
      quoteCfg,
      {
        fixtures: makeFixturesAdapter(),
        quoteRunner: {
          async runQuotes({ quoteCases }) {
            return {
              exitCode: 1,
              stdout: Buffer.alloc(70_000) as unknown as string,
              cases: quoteCases.map((caseId, idx) => ({ caseId, passed: idx !== 0 })),
            };
          },
        },
      },
    );
    expect(bufferStdoutWithFailRes.verification.result.outcome).toBe('assertion_failure');
    expect(bufferStdoutWithFailRes.verification.classification.isRetainedProductFailure).toBe(true);
    expect(bufferStdoutWithFailRes.verification.evidence.counts.failed).toBe(1);

    // 4. Negative malformed: stderr null fails closed.
    const nullStderrRes = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: {
        async runQuotes({ quoteCases }) {
          return {
            exitCode: 0,
            stderr: null as unknown as string,
            cases: quoteCases.map((caseId) => ({ caseId, passed: true })),
          };
        },
      },
    });
    expect(nullStderrRes.verification.result.outcome).not.toBe('pass');
    expect(nullStderrRes.verification.classification.isTrustedPass).toBe(false);
    expect(nullStderrRes.diagnosticCode).toBe('quote_invalid_report');

    // 5. Negative over-limit detail: two 70KB detail strings fail closed as output_truncated without echoing raw detail.
    const hugeDetailRes = await runGoLiveQuoteCheck(makeQuoteCheckInput(quoteCfg), quoteCfg, {
      fixtures: makeFixturesAdapter(),
      quoteRunner: {
        async runQuotes({ quoteCases }) {
          return {
            exitCode: 0,
            cases: quoteCases.map((caseId) => ({
              caseId,
              passed: true,
              detail: 'x'.repeat(70_000),
            })),
          };
        },
      },
    });
    expect(hugeDetailRes.verification.result.outcome).not.toBe('pass');
    expect(hugeDetailRes.verification.classification.isTrustedPass).toBe(false);
    expect(hugeDetailRes.diagnosticCode).toBe('output_truncated');
    expect(JSON.stringify(hugeDetailRes).length).toBeLessThan(20_000);
    expect(hugeDetailRes.quoteCases.every((c) => c.detail === undefined)).toBe(true);

    const hugeDetailWithFailRes = await runGoLiveQuoteCheck(
      makeQuoteCheckInput(quoteCfg),
      quoteCfg,
      {
        fixtures: makeFixturesAdapter(),
        quoteRunner: {
          async runQuotes({ quoteCases }) {
            return {
              exitCode: 1,
              cases: quoteCases.map((caseId, idx) => ({
                caseId,
                passed: idx !== 0,
                detail: 'x'.repeat(70_000),
              })),
            };
          },
        },
      },
    );
    expect(hugeDetailWithFailRes.verification.result.outcome).toBe('unknown');
    expect(hugeDetailWithFailRes.verification.result.reason).toBe('mixed_observations');
    expect(hugeDetailWithFailRes.verification.classification.isRetainedProductFailure).toBe(true);
    expect(hugeDetailWithFailRes.verification.classification.isRetryableUnavailable).toBe(false);
    expect(hugeDetailWithFailRes.verification.evidence.counts.failed).toBe(1);
    expect(JSON.stringify(hugeDetailWithFailRes).length).toBeLessThan(20_000);
  });
});

describe.skipIf(!REAL_SMOKE_ENABLED)(
  'G6 Go live services prerequisites (opt-in real smoke)',
  () => {
    it('surfaces unmet local DB and routing prerequisites honestly as unavailable/unmet', async () => {
      const prereqs = checkRealLiveServicePrerequisites();
      if (prereqs.available) {
        expect(prereqs.missing).toEqual([]);
        return;
      }
      expect(prereqs.available).toBe(false);
      expect(prereqs.missing.length).toBeGreaterThan(0);

      const fixture = makeSyntheticFixture();
      const tool = createFakeGoTool();
      const taggedCfg = makeBaseTaggedCheckConfig(fixture, tool);
      const missingKinds: GoLiveFixtureKind[] = [];
      if (prereqs.missing.includes('postgres')) missingKinds.push('db');
      if (prereqs.missing.includes('osrm-routed')) missingKinds.push('routing');
      const result = await runGoLiveTaggedCheck(makeTaggedCheckInput(taggedCfg), taggedCfg, {
        fixtures: makeFixturesAdapter({
          missing: missingKinds.length > 0 ? missingKinds : ['routing'],
        }),
        runner: makeMockGoRunner({}),
        fixtureSessionBinder: makeSessionBinder(),
      });
      expect(result.verification.result.outcome).toBe('unavailable');
      expect(result.verification.result.reason).toBe('fixture_unavailable');
    });
  },
);
