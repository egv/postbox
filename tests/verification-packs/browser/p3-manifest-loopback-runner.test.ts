import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  createLinuxCgroupBwrapBoundary,
  loadApprovedProfileCatalog,
  probeVerificationProfile,
  type ApprovedSandboxBoundary,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../../src/adapters/verification-profiles';
import { evaluateP3ColdLoadEvidence } from '../../../verification-packs/browser/p3-evidence';
import {
  getP3SyntheticSiteFixture,
  materializeReadOnlyP3SiteFixture,
} from '../../../verification-packs/browser/p3-fixtures';
import {
  P3_CHECK_ID,
  P3_DEFAULT_SANDBOX_BOUNDARY,
  P3_EXECUTOR_REF,
  P3_PROBE_REF,
  P3_PROFILE_VERSION,
  assertIsolatedLoopbackBoundary,
  createP3ApprovedManifest,
  createP3ProbeRegistry,
  installP3PackManifest,
} from '../../../verification-packs/browser/p3-manifest';
import { executeP3IsolatedLoopbackRun } from '../../../verification-packs/browser/p3-runner';

const REVISION_SHA = 'a'.repeat(40);
const REVISION_SHA_64 = 'd'.repeat(64);
const RUNTIME_DIGEST = 'b'.repeat(64);
const FIXTURE_BUNDLE_DIGEST = 'c'.repeat(64);
const BROWSER_VERSION = '131.0.6778.0';
const REQUESTED_SURFACES = ['surface-landing', 'surface-list', 'surface-detail'] as const;
const DRIVER_PATH = fileURLToPath(
  new URL('../../../verification-packs/browser/scripts/p3-loopback-driver.mjs', import.meta.url),
);
const DRIVER_URL = pathToFileURL(DRIVER_PATH).href;

const IPV4_HEADER =
  'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n';
const IPV6_LO_ROUTE =
  '00000000000000000000000000000001 80 00000000000000000000000000000000 00 00000000000000000000000000000000 00000000 00000001 00000000 00200200 lo\n';
const IPV6_ETH0_ROUTE =
  '00000000000000000000000000000000 00 00000000000000000000000000000000 00 fe800000000000000000000000000001 00000400 00000001 00000000 00000003 eth0\n';

const LOOPBACK_ONLY_INTERFACES = {
  lo: [
    { address: '127.0.0.1', family: 'IPv4', internal: true },
    { address: '::1', family: 'IPv6', internal: true },
  ],
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-p3-runner-test-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const result = fn(dir);
    return Promise.resolve(result).finally(cleanup);
  } catch (err) {
    cleanup();
    throw err;
  }
}

function makeLoopbackBoundary(
  overrides: Partial<ApprovedSandboxBoundary> = {},
  runBoundedImpl?: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>,
): ApprovedSandboxBoundary {
  return {
    id: P3_DEFAULT_SANDBOX_BOUNDARY,
    supportsNetworkModes: ['loopback_isolated'],
    enforcesReadOnlyInput: true,
    enforcesDisposableScratchOutsideCheckout: true,
    enforcesNoGitMetadata: true,
    enforcesNoHostCredentials: true,
    maxMemoryMb: 2048,
    maxCpus: 2,
    maxPidsLimit: 256,
    maxOutputBytes: 64 * 1024,
    runBounded:
      runBoundedImpl ??
      (async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          trusted: true,
          baseline: {
            baselineId: 'baseline-p3-synthetic-v1',
            revisionSha: REVISION_SHA,
            fixtureBundleDigest: FIXTURE_BUNDLE_DIGEST,
            browserVersion: BROWSER_VERSION,
            browserRuntimeDigest: RUNTIME_DIGEST,
            isolationNetworkMode: 'loopback_isolated',
          },
          samples: [],
        }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      })),
    ...overrides,
  };
}

function makeManifest(overrides: Partial<Parameters<typeof createP3ApprovedManifest>[0]> = {}) {
  return createP3ApprovedManifest({
    baselineId: 'baseline-p3-synthetic-v1',
    revisionSha: REVISION_SHA,
    browserVersion: BROWSER_VERSION,
    browserRuntimeDigest: RUNTIME_DIGEST,
    fixtureBundleDigest: FIXTURE_BUNDLE_DIGEST,
    requestedSurfaces: REQUESTED_SURFACES,
    samplesPerSurface: 3,
    ...overrides,
  });
}

function runDriverCli(args: readonly string[], stdinPayload: unknown) {
  return spawnSync(process.execPath, [DRIVER_PATH, ...args], {
    input: JSON.stringify(stdinPayload),
    encoding: 'utf8',
    timeout: 5_000,
    env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
  });
}

interface DriverModuleExports {
  readonly hasOnlyLoopbackRoutes: (routeTableText: string) => boolean;
  readonly hasOnlyLoopbackIpv6Routes: (ipv6RouteTableText: string) => boolean;
  readonly parseCliArgs: (argv: readonly string[]) => {
    readonly forbiddenFlag: boolean;
    readonly unknownFlag: boolean;
  };
  readonly verifySiteFixtureBundle: (
    bundle: unknown,
    expectedBundleDigest: string,
  ) => Record<string, unknown> | null;
  readonly runProbeWithDeps: (
    browserBin: string,
    inputs: Record<string, unknown>,
    deps: Record<string, unknown>,
  ) => Promise<void>;
  readonly runExecuteWithDeps: (
    browserBin: string,
    siteFixturePath: string,
    inputs: Record<string, unknown>,
    deps: Record<string, unknown>,
  ) => Promise<void>;
}

async function loadDriverModule(): Promise<DriverModuleExports> {
  return (await import(DRIVER_URL)) as DriverModuleExports;
}

interface FakeCdpScenario {
  readonly responseUrl?: (targetUrl: string) => string;
  readonly frameId?: string;
  readonly loaderId?: string;
  readonly omitLoaderId?: boolean;
  readonly responseFrameId?: string;
  readonly responseLoaderId?: string;
  readonly httpStatus?: number;
  readonly fromDiskCache?: boolean;
  readonly fromServiceWorker?: boolean;
  readonly responseBody?: (targetUrl: string) => string | null;
  readonly encodedDataLength?: number;
  readonly navMetrics?: (targetUrl: string) => Record<string, unknown>;
  readonly navigateDelayMs?: number;
  readonly closePipeBeforeNavigateResolves?: boolean;
}

function createFakeBrowserSpawn(
  routesByUrl: ReadonlyMap<string, string>,
  scenario: FakeCdpScenario = {},
) {
  let spawnCount = 0;
  const spawnFn = () => {
    spawnCount += 1;
    const child = new EventEmitter() as EventEmitter & {
      stdio: [null, null, PassThrough, PassThrough, PassThrough];
      stderr: PassThrough;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: (sig: string) => boolean;
    };
    const stderr = new PassThrough();
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    child.stdio = [null, null, stderr, toBrowser, fromBrowser];
    child.stderr = stderr;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = (sig) => {
      child.signalCode = sig as NodeJS.Signals;
      setImmediate(() => {
        fromBrowser.end();
        child.emit('close', null, child.signalCode);
      });
      return true;
    };

    const sendCdp = (msg: Record<string, unknown>) => {
      fromBrowser.write(`${JSON.stringify(msg)}\0`);
    };

    let buffer = '';
    let lastTargetUrl = '';
    let requestCounter = 0;
    const sessionId = 'session-1';
    const frameId = scenario.frameId ?? 'frame-1';
    const loaderId = scenario.loaderId ?? 'loader-1';

    toBrowser.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let nulIdx = buffer.indexOf('\0');
      while (nulIdx !== -1) {
        const raw = buffer.slice(0, nulIdx);
        buffer = buffer.slice(nulIdx + 1);
        if (raw.length > 0) {
          const msg = JSON.parse(raw) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
            sessionId?: string;
          };
          if (msg.method === 'Target.createTarget') {
            sendCdp({ id: msg.id, result: { targetId: 'target-1' } });
          } else if (msg.method === 'Target.attachToTarget') {
            sendCdp({ id: msg.id, result: { sessionId } });
          } else if (
            msg.method === 'Page.enable' ||
            msg.method === 'Network.enable' ||
            msg.method === 'Network.setCacheDisabled'
          ) {
            sendCdp({ id: msg.id, result: {} });
          } else if (msg.method === 'Page.navigate') {
            lastTargetUrl = String(msg.params?.['url'] ?? '');
            requestCounter += 1;
            const requestId = `req-${requestCounter}`;

            if (scenario.closePipeBeforeNavigateResolves) {
              setTimeout(() => {
                fromBrowser.destroy();
              }, 10);
              setTimeout(() => {
                sendCdp({ id: msg.id, result: { frameId, loaderId } });
              }, 50);
              return;
            }

            const navigateResult = scenario.omitLoaderId ? { frameId } : { frameId, loaderId };
            const respond = () => {
              sendCdp({ id: msg.id, result: navigateResult });
              setImmediate(() => {
                sendCdp({
                  method: 'Network.responseReceived',
                  sessionId,
                  params: {
                    requestId,
                    loaderId: scenario.responseLoaderId ?? loaderId,
                    frameId: scenario.responseFrameId ?? frameId,
                    type: 'Document',
                    response: {
                      url: scenario.responseUrl
                        ? scenario.responseUrl(lastTargetUrl)
                        : lastTargetUrl,
                      status: scenario.httpStatus ?? 200,
                      encodedDataLength: scenario.encodedDataLength ?? 222,
                      fromDiskCache: scenario.fromDiskCache ?? false,
                      fromServiceWorker: scenario.fromServiceWorker ?? false,
                    },
                  },
                });
                sendCdp({
                  method: 'Network.loadingFinished',
                  sessionId,
                  params: {
                    requestId,
                    encodedDataLength: scenario.encodedDataLength ?? 222,
                  },
                });
                sendCdp({
                  method: 'Page.loadEventFired',
                  sessionId,
                  params: { timestamp: 100 },
                });
              });
            };
            if (scenario.navigateDelayMs && scenario.navigateDelayMs > 0) {
              setTimeout(respond, scenario.navigateDelayMs);
            } else {
              respond();
            }
          } else if (msg.method === 'Network.getResponseBody') {
            const body = scenario.responseBody
              ? scenario.responseBody(lastTargetUrl)
              : (routesByUrl.get(lastTargetUrl) ?? '');
            if (body === null) {
              sendCdp({
                id: msg.id,
                error: { code: -32000, message: 'No resource with given id' },
              });
            } else {
              sendCdp({ id: msg.id, result: { body, base64Encoded: false } });
            }
          } else if (msg.method === 'Runtime.evaluate') {
            const expr = String(msg.params?.['expression'] ?? '');
            if (expr.includes("getEntriesByType('navigation')")) {
              const metrics = scenario.navMetrics
                ? scenario.navMetrics(lastTargetUrl)
                : {
                    href: lastTargetUrl,
                    readyState: 'complete',
                    hasNavigationEntry: true,
                    navigationStartMs: 0,
                    domContentLoadedMs: 120,
                    loadEventEndMs: 240,
                    firstContentfulPaintMs: 90,
                    transferSize: 1024,
                  };
              sendCdp({ id: msg.id, result: { result: { value: metrics } } });
            } else {
              sendCdp({
                id: msg.id,
                result: { result: { value: { href: lastTargetUrl, readyState: 'complete' } } },
              });
            }
          }
        }
        nulIdx = buffer.indexOf('\0');
      }
    });

    return child;
  };
  return { spawnFn, getSpawnCount: () => spawnCount };
}

function createFakeServerStarter(routesRef: { map: Map<string, Buffer> }) {
  let bindCount = 0;
  let closeCount = 0;
  const startServer = async (routes: Map<string, Buffer>) => {
    bindCount += 1;
    routesRef.map = routes;
    return {
      port: 43210,
      close: async () => {
        closeCount += 1;
      },
    };
  };
  return {
    startServer,
    getBindCount: () => bindCount,
    getCloseCount: () => closeCount,
  };
}

function createInMemoryProfileManager() {
  const created: string[] = [];
  const removed: string[] = [];
  return {
    createProfileDir: () => {
      const id = `/virtual/profile-${created.length}`;
      created.push(id);
      return id;
    },
    removeProfileDir: (dir: string) => {
      removed.push(dir);
    },
    getCreated: () => created,
    getRemoved: () => removed,
  };
}

describe('P3 manifest and isolated loopback runner', () => {
  it('P3 rejects built-in network-none Linux boundary as sandbox_denied and never falls back to host network or unsandboxed execution', async () => {
    await withTempDir(async (dir) => {
      const scratchBaseDir = join(dir, 'scratch');
      const fixturePath = join(dir, 'site-fixture.json');
      writeFileSync(
        fixturePath,
        JSON.stringify({ surfaces: [], bundleDigest: FIXTURE_BUNDLE_DIGEST }),
      );

      const manifest = makeManifest();
      const builtInBoundary = createLinuxCgroupBwrapBoundary(P3_DEFAULT_SANDBOX_BOUNDARY);
      expect(builtInBoundary.supportsNetworkModes).toEqual(['none']);

      const compatibility = assertIsolatedLoopbackBoundary(builtInBoundary, manifest);
      expect(compatibility.compatible).toBe(false);
      if (!compatibility.compatible) {
        expect(compatibility.reason).toBe('sandbox_denied');
      }

      const registry = createP3ProbeRegistry({
        browserExecutableInSandbox: '/usr/bin/chromium',
        boundary: builtInBoundary,
      });
      const probeResult = await probeVerificationProfile(manifest, registry, {
        scratchBaseDir,
        now: () => new Date('2026-12-21T20:00:00.000Z'),
      });
      expect(probeResult.status).toBe('unready');
      expect(probeResult.outcome).toBe('unavailable');
      expect(probeResult.reason).toBe('sandbox_denied');
      expect(probeResult.isFailClosed).toBe(true);

      const runOutcome = await executeP3IsolatedLoopbackRun({
        manifest,
        boundary: builtInBoundary,
        siteFixturePath: fixturePath,
        browserExecutableInSandbox: '/usr/bin/chromium',
        scratchBaseDir,
      });
      expect(runOutcome).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });
      expect(existsSync(scratchBaseDir)).toBe(false);
    });
  });

  it('rejects undefined boundary, mismatched boundary id, missing isolation flags, wrong network mode, and exceeded or invalid resource bounds without launching or creating scratch', async () => {
    await withTempDir(async (dir) => {
      const scratchBaseDir = join(dir, 'scratch');
      const fixturePath = join(dir, 'site-fixture.json');
      writeFileSync(fixturePath, '{}');
      const manifest = makeManifest();

      expect(assertIsolatedLoopbackBoundary(undefined, manifest)).toMatchObject({
        compatible: false,
        reason: 'sandbox_denied',
      });
      expect(
        await executeP3IsolatedLoopbackRun({
          manifest,
          boundary: undefined,
          siteFixturePath: fixturePath,
          browserExecutableInSandbox: '/usr/bin/chromium',
          scratchBaseDir,
        }),
      ).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });
      expect(existsSync(scratchBaseDir)).toBe(false);

      expect(
        assertIsolatedLoopbackBoundary(makeLoopbackBoundary({ id: 'other-boundary' }), manifest),
      ).toMatchObject({ compatible: false, reason: 'sandbox_denied' });

      expect(
        assertIsolatedLoopbackBoundary(makeLoopbackBoundary(), {
          ...manifest,
          isolation: { ...manifest.isolation, network: 'none' },
        }),
      ).toMatchObject({ compatible: false, reason: 'sandbox_denied' });

      const weakBoundary = {
        ...makeLoopbackBoundary(),
        enforcesNoHostCredentials: false,
      } as unknown as ApprovedSandboxBoundary;
      expect(assertIsolatedLoopbackBoundary(weakBoundary, manifest)).toMatchObject({
        compatible: false,
        reason: 'sandbox_denied',
      });

      expect(
        assertIsolatedLoopbackBoundary(makeLoopbackBoundary({ maxMemoryMb: 512 }), manifest),
      ).toMatchObject({ compatible: false, reason: 'sandbox_denied' });
      expect(
        assertIsolatedLoopbackBoundary(makeLoopbackBoundary({ maxPidsLimit: 64 }), manifest),
      ).toMatchObject({ compatible: false, reason: 'sandbox_denied' });

      const capKeys = ['maxMemoryMb', 'maxCpus', 'maxPidsLimit', 'maxOutputBytes'] as const;
      const badValues: readonly unknown[] = [
        undefined,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        0,
        -1,
      ];
      let launched = false;
      for (const capKey of capKeys) {
        for (const badValue of badValues) {
          const badBoundary = {
            ...makeLoopbackBoundary({}, async () => {
              launched = true;
              return { kind: 'spawn_error', code: 'ENOENT', reaped: true };
            }),
            [capKey]: badValue,
          } as unknown as ApprovedSandboxBoundary;
          expect(
            assertIsolatedLoopbackBoundary(badBoundary, manifest),
            `${capKey}=${String(badValue)}`,
          ).toMatchObject({ compatible: false, reason: 'sandbox_denied' });
          expect(
            await executeP3IsolatedLoopbackRun({
              manifest,
              boundary: badBoundary,
              siteFixturePath: fixturePath,
              browserExecutableInSandbox: '/usr/bin/chromium',
              scratchBaseDir,
            }),
            `run ${capKey}=${String(badValue)}`,
          ).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });
        }
      }
      expect(launched).toBe(false);
      expect(existsSync(scratchBaseDir)).toBe(false);
    });
  });

  it('creates valid P3 manifests with expected isolation and evidence, validates inputs, and installs read-only manifests loadable via catalog', async () => {
    const manifest = makeManifest({ revisionSha: REVISION_SHA_64 });
    expect(manifest.checkId).toBe(P3_CHECK_ID);
    expect(manifest.profileVersion).toBe(P3_PROFILE_VERSION);
    expect(manifest.probeRef).toBe(P3_PROBE_REF);
    expect(manifest.executorRef).toBe(P3_EXECUTOR_REF);
    expect(manifest.isolation).toEqual({
      network: 'loopback_isolated',
      readOnlyInput: true,
      scratchMode: 'disposable_outside_checkout',
      noGitMetadata: true,
      noHostCredentials: true,
      sandboxBoundary: P3_DEFAULT_SANDBOX_BOUNDARY,
    });
    expect(manifest.expectedEvidence).toEqual([
      {
        kind: 'browser_cold_load_measurements',
        requiredDigests: ['samples', 'baseline', 'fixture', 'runtime'],
      },
    ]);

    expect(() => makeManifest({ samplesPerSurface: 0 })).toThrow();
    expect(() => makeManifest({ samplesPerSurface: 21 })).toThrow();
    expect(() => makeManifest({ samplesPerSurface: 2.5 })).toThrow();
    expect(() => makeManifest({ requestedSurfaces: [] })).toThrow();
    expect(() =>
      makeManifest({ requestedSurfaces: ['surface-landing', 'surface-landing'] }),
    ).toThrow();
    expect(() => makeManifest({ requestedSurfaces: ['bad surface'] })).toThrow();
    expect(() => makeManifest({ revisionSha: 'not-a-sha' })).toThrow();
    expect(() => makeManifest({ browserRuntimeDigest: 'bad' })).toThrow();
    expect(() => makeManifest({ fixtureBundleDigest: 'bad' })).toThrow();
    expect(() => makeManifest({ baselineId: 'bad id' })).toThrow();

    await withTempDir((dir) => {
      const manifestDir = join(dir, 'manifests');
      const linkDir = join(dir, 'manifest-link');
      const realDir = mkdtempSync(join(dir, 'real-'));
      chmodSync(realDir, 0o700);
      symlinkSync(realDir, linkDir);

      expect(() => installP3PackManifest(linkDir, 'p3.json', manifest)).toThrow();
      expect(() => installP3PackManifest(realDir, '../escape.json', manifest)).toThrow();
      expect(() => installP3PackManifest(realDir, 'p3.txt', manifest)).toThrow();
      expect(existsSync(manifestDir)).toBe(false);

      const installedPath = installP3PackManifest(realDir, 'p3-cold-load.json', manifest);
      try {
        expect(statSync(installedPath).mode & 0o777).toBe(0o444);
        expect(() => installP3PackManifest(realDir, 'p3-cold-load.json', manifest)).toThrow();

        const registry = createP3ProbeRegistry({
          browserExecutableInSandbox: '/usr/bin/chromium',
          boundary: makeLoopbackBoundary(),
        });
        const catalog = loadApprovedProfileCatalog(realDir, registry);
        expect(catalog.get(P3_CHECK_ID)).toEqual(manifest);
      } finally {
        chmodSync(installedPath, 0o600);
      }
    });
  });

  it('rejects scratch inside checkout and invalid/symlink site fixtures before launching', async () => {
    await withTempDir(async (dir) => {
      const checkoutDir = mkdtempSync(join(dir, 'checkout-'));
      const scratchInside = join(checkoutDir, 'scratch');
      const outsideScratch = mkdtempSync(join(dir, 'outside-'));
      const fixtureFile = join(dir, 'fixture.json');
      writeFileSync(fixtureFile, '{}');
      const fixtureLink = join(dir, 'fixture-link.json');
      symlinkSync(fixtureFile, fixtureLink);

      let launched = false;
      const boundary = makeLoopbackBoundary({}, async () => {
        launched = true;
        return { kind: 'spawn_error', code: 'ENOENT', reaped: true };
      });
      const manifest = makeManifest();

      expect(
        await executeP3IsolatedLoopbackRun({
          manifest,
          boundary,
          siteFixturePath: fixtureFile,
          browserExecutableInSandbox: '/usr/bin/chromium',
          scratchBaseDir: checkoutDir,
          checkoutRoots: [checkoutDir],
        }),
      ).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });
      expect(existsSync(scratchInside)).toBe(false);

      expect(
        await executeP3IsolatedLoopbackRun({
          manifest,
          boundary,
          siteFixturePath: fixtureFile,
          browserExecutableInSandbox: '/usr/bin/chromium',
          scratchBaseDir: process.cwd(),
        }),
      ).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });

      expect(
        await executeP3IsolatedLoopbackRun({
          manifest,
          boundary,
          siteFixturePath: 'relative.json',
          browserExecutableInSandbox: '/usr/bin/chromium',
          scratchBaseDir: outsideScratch,
        }),
      ).toEqual({ kind: 'unavailable', reason: 'fixture_unavailable' });
      expect(
        await executeP3IsolatedLoopbackRun({
          manifest,
          boundary,
          siteFixturePath: fixtureLink,
          browserExecutableInSandbox: '/usr/bin/chromium',
          scratchBaseDir: outsideScratch,
        }),
      ).toEqual({ kind: 'unavailable', reason: 'fixture_unavailable' });

      expect(launched).toBe(false);
    });
  });

  it('executes under a loopback_isolated boundary and fails closed on spawn, timeout, unreaped, truncation, contradictory output, and cleanup errors', async () => {
    await withTempDir(async (dir) => {
      const scratchBase = mkdtempSync(join(dir, 'scratch-'));
      const fixtureDir = mkdtempSync(join(dir, 'fixture-'));
      const { filePath, site } = materializeReadOnlyP3SiteFixture(fixtureDir);
      try {
        const manifest = makeManifest({ fixtureBundleDigest: site.bundleDigest });
        const capturedSpecs: SandboxLaunchSpec[] = [];
        const okBoundary = makeLoopbackBoundary({}, async (spec) => {
          capturedSpecs.push(spec);
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              trusted: true,
              baseline: {
                baselineId: 'baseline-p3-synthetic-v1',
                revisionSha: REVISION_SHA,
                fixtureBundleDigest: site.bundleDigest,
                browserVersion: BROWSER_VERSION,
                browserRuntimeDigest: RUNTIME_DIGEST,
                isolationNetworkMode: 'loopback_isolated',
              },
              samples: [],
            }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        });

        const okOutcome = await executeP3IsolatedLoopbackRun({
          manifest,
          boundary: okBoundary,
          siteFixturePath: filePath,
          browserExecutableInSandbox: '/usr/bin/chromium',
          scratchBaseDir: scratchBase,
        });
        expect(okOutcome.kind).toBe('observation');
        expect(capturedSpecs).toHaveLength(1);
        const capturedSpec = capturedSpecs[0]!;
        expect(capturedSpec.args).toContain('--mode=execute');
        expect(capturedSpec.args).toContain('--site-fixture-path');
        expect(Object.keys(capturedSpec.env).sort()).toEqual(['HOME', 'LANG', 'LC_ALL', 'TMPDIR']);
        expect(readdirSync(scratchBase)).toEqual([]);

        const cases: Array<{
          readonly launch: SandboxLaunchOutcome;
          readonly expected: Record<string, unknown>;
        }> = [
          {
            launch: {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: '{}',
              outputTruncated: false,
              timedOut: false,
              reaped: false,
            },
            expected: { kind: 'unavailable', reason: 'execution_interrupted' },
          },
          {
            launch: { kind: 'spawn_error', code: 'EACCES', reaped: true },
            expected: { kind: 'unavailable', reason: 'sandbox_denied' },
          },
          {
            launch: { kind: 'spawn_error', code: 'ENOENT', reaped: true },
            expected: { kind: 'unavailable', reason: 'runtime_unavailable' },
          },
          {
            launch: {
              kind: 'exited',
              exitCode: null,
              signal: 'SIGKILL',
              stdout: '',
              outputTruncated: false,
              timedOut: true,
              reaped: true,
            },
            expected: { kind: 'unavailable', reason: 'execution_timed_out' },
          },
          {
            launch: {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: '{}',
              outputTruncated: true,
              timedOut: false,
              reaped: true,
            },
            expected: { kind: 'unavailable', reason: 'runtime_unavailable' },
          },
          {
            launch: {
              kind: 'exited',
              exitCode: 1,
              signal: null,
              stdout: '',
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            },
            expected: { kind: 'unavailable', reason: 'runtime_unavailable' },
          },
          {
            launch: {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: 'not-json',
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            },
            expected: { kind: 'unknown', reason: 'untrusted_observation' },
          },
          {
            launch: {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({
                unavailable: true,
                reason: 'sandbox_denied',
                trusted: true,
              }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            },
            expected: { kind: 'unknown', reason: 'contradictory_observation' },
          },
          {
            launch: {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ trusted: true, baseline: {}, samples: [], ready: true }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            },
            expected: { kind: 'unknown', reason: 'contradictory_observation' },
          },
          {
            launch: {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ unavailable: true, reason: 'sandbox_denied' }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            },
            expected: { kind: 'unavailable', reason: 'sandbox_denied' },
          },
        ];

        for (const testCase of cases) {
          const result = await executeP3IsolatedLoopbackRun({
            manifest,
            boundary: makeLoopbackBoundary({}, async () => testCase.launch),
            siteFixturePath: filePath,
            browserExecutableInSandbox: '/usr/bin/chromium',
            scratchBaseDir: scratchBase,
          });
          expect(result).toEqual(testCase.expected);
        }

        const cleanupFailureResult = await executeP3IsolatedLoopbackRun({
          manifest,
          boundary: okBoundary,
          siteFixturePath: filePath,
          browserExecutableInSandbox: '/usr/bin/chromium',
          scratchBaseDir: scratchBase,
          cleanupScratch: () => {
            throw new Error('rm failed');
          },
        });
        expect(cleanupFailureResult).toEqual({
          kind: 'unavailable',
          reason: 'runtime_unavailable',
          diagnosticCode: 'scratch_cleanup_failed',
        });
      } finally {
        chmodSync(filePath, 0o600);
      }
    });
  });

  it('simulated driver rejects missing/zero/negative/cached timings, missing loaderId, measures real response bytes & HTTP 500, validates response identity, and passes good multi-sample runs without touching checkout', async () => {
    const mod = await loadDriverModule();
    const site = getP3SyntheticSiteFixture();
    const expectedSurfaceDigests = Object.fromEntries(
      site.surfaces.map((s) => [s.surfaceId, s.contentDigest]),
    );
    const routesByUrl = new Map(
      site.surfaces.map((s) => [`http://127.0.0.1:43210${s.routePath}`, s.html]),
    );
    const expectedBaseline = {
      baselineId: 'baseline-p3-synthetic-v1',
      revisionSha: REVISION_SHA,
      fixtureBundleDigest: site.bundleDigest,
      browserVersion: BROWSER_VERSION,
      browserRuntimeDigest: RUNTIME_DIGEST,
      isolationNetworkMode: 'loopback_isolated' as const,
    };
    const baseInputs = {
      baselineId: expectedBaseline.baselineId,
      revisionSha: REVISION_SHA,
      browserVersion: BROWSER_VERSION,
      browserRuntimeDigest: RUNTIME_DIGEST,
      fixtureBundleDigest: site.bundleDigest,
      requestedSurfaces: [...REQUESTED_SURFACES],
      samplesPerSurface: 2,
      isolationNetworkMode: 'loopback_isolated',
    };

    const runSimulatedExecute = async (
      scenario: FakeCdpScenario,
      inputsOverride: Record<string, unknown> = {},
    ) => {
      const emitted: Record<string, unknown>[] = [];
      const routesRef = { map: new Map<string, Buffer>() };
      const fakeServer = createFakeServerStarter(routesRef);
      const fakeBrowser = createFakeBrowserSpawn(routesByUrl, scenario);
      const profileManager = createInMemoryProfileManager();
      await mod.runExecuteWithDeps(
        '/usr/bin/chromium',
        '/sandbox/site-fixture.json',
        { ...baseInputs, ...inputsOverride },
        {
          readFixtureBundle: () => site,
          listNetworkInterfaces: () => LOOPBACK_ONLY_INTERFACES,
          readIpv4Routes: () => IPV4_HEADER,
          readIpv6Routes: () => IPV6_LO_ROUTE,
          verifyRuntime: async () => ({ ok: true, runtimeDigest: RUNTIME_DIGEST }),
          startServer: fakeServer.startServer,
          spawnFn: fakeBrowser.spawnFn,
          createProfileDir: profileManager.createProfileDir,
          removeProfileDir: profileManager.removeProfileDir,
          emit: (payload: Record<string, unknown>) => emitted.push(payload),
        },
      );
      expect(profileManager.getRemoved()).toEqual(profileManager.getCreated());
      return { emitted, fakeServer, fakeBrowser, profileManager };
    };

    // 1. Good multi-sample run emits real measured timings, transferBytes, and documentDigest.
    const good = await runSimulatedExecute({});
    expect(good.emitted).toHaveLength(1);
    expect(good.fakeServer.getBindCount()).toBe(1);
    expect(good.fakeServer.getCloseCount()).toBe(1);
    expect(good.fakeBrowser.getSpawnCount()).toBe(REQUESTED_SURFACES.length * 2);
    expect(good.profileManager.getCreated()).toHaveLength(REQUESTED_SURFACES.length * 2);
    const goodReport = evaluateP3ColdLoadEvidence({
      checkId: P3_CHECK_ID,
      profileVersion: P3_PROFILE_VERSION,
      profileDigest: '1'.repeat(64),
      inputsDigest: '2'.repeat(64),
      expectedBaseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 2,
      observation: good.emitted[0],
    });
    expect(goodReport.classification.outcome).toBe('pass');
    expect(goodReport.classification.reason).toBe('verified_pass');

    // 2. Missing navigation entry + encodedDataLength 222 MUST NOT pass.
    const missingNav = await runSimulatedExecute({
      encodedDataLength: 222,
      navMetrics: (url) => ({ href: url, readyState: 'complete', hasNavigationEntry: false }),
    });
    expect(missingNav.emitted).toEqual([{ unavailable: true, reason: 'runtime_unavailable' }]);

    // 3. Real navigation entry with transferSize 0 MUST NOT fall back.
    const zeroTransfer = await runSimulatedExecute({
      encodedDataLength: 222,
      navMetrics: (url) => ({
        href: url,
        readyState: 'complete',
        hasNavigationEntry: true,
        navigationStartMs: 0,
        domContentLoadedMs: 50,
        loadEventEndMs: 100,
        firstContentfulPaintMs: 30,
        transferSize: 0,
      }),
    });
    expect(zeroTransfer.emitted).toEqual([{ unavailable: true, reason: 'runtime_unavailable' }]);

    // 4. Negative timing MUST be rejected (never clamped to 0).
    const negativeTiming = await runSimulatedExecute({
      navMetrics: (url) => ({
        href: url,
        readyState: 'complete',
        hasNavigationEntry: true,
        navigationStartMs: 0,
        domContentLoadedMs: -5,
        loadEventEndMs: 100,
        firstContentfulPaintMs: null,
        transferSize: 512,
      }),
    });
    expect(negativeTiming.emitted).toEqual([{ unavailable: true, reason: 'runtime_unavailable' }]);

    // 5. Cached response MUST be rejected.
    const cachedResp = await runSimulatedExecute({ fromDiskCache: true });
    expect(cachedResp.emitted).toEqual([{ unavailable: true, reason: 'runtime_unavailable' }]);

    // 6. Changed response body emits REAL SHA-256 -> evaluator classifies as assertion_failure.
    const tamperedHtml = '<!doctype html><html><body>changed</body></html>';
    const changedBody = await runSimulatedExecute({ responseBody: () => tamperedHtml });
    expect(changedBody.emitted).toHaveLength(1);
    const changedObs = changedBody.emitted[0] as {
      trusted: boolean;
      samples: Array<{ documentDigest: string }>;
    };
    expect(changedObs.trusted).toBe(true);
    expect(changedObs.samples[0]?.documentDigest).toBe(sha256Hex(tamperedHtml));
    const changedReport = evaluateP3ColdLoadEvidence({
      checkId: P3_CHECK_ID,
      profileVersion: P3_PROFILE_VERSION,
      profileDigest: '1'.repeat(64),
      inputsDigest: '2'.repeat(64),
      expectedBaseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 2,
      observation: changedObs,
    });
    expect(changedReport.classification.outcome).toBe('assertion_failure');
    expect(changedReport.classification.reason).toBe('contract_or_output_mismatch');

    // 7. Wrong response frame/loader identity AND missing loaderId MUST fail closed.
    const wrongFrame = await runSimulatedExecute({ responseFrameId: 'other-frame' });
    expect(wrongFrame.emitted).toEqual([{ unavailable: true, reason: 'runtime_unavailable' }]);
    const wrongLoader = await runSimulatedExecute({ responseLoaderId: 'other-loader' });
    expect(wrongLoader.emitted).toEqual([{ unavailable: true, reason: 'runtime_unavailable' }]);
    const missingLoader = await runSimulatedExecute({
      omitLoaderId: true,
      responseLoaderId: 'different',
    });
    expect(missingLoader.emitted).toEqual([{ unavailable: true, reason: 'runtime_unavailable' }]);

    // 8. Missing response body evidence MUST fail closed.
    const noBody = await runSimulatedExecute({ responseBody: () => null });
    expect(noBody.emitted).toEqual([{ unavailable: true, reason: 'runtime_unavailable' }]);

    // 9. Healthy HTTP 500 preserves real httpStatus & documentDigest -> assertion_failure.
    const healthy500 = await runSimulatedExecute({ httpStatus: 500 });
    expect(healthy500.emitted).toHaveLength(1);
    const http500Report = evaluateP3ColdLoadEvidence({
      checkId: P3_CHECK_ID,
      profileVersion: P3_PROFILE_VERSION,
      profileDigest: '1'.repeat(64),
      inputsDigest: '2'.repeat(64),
      expectedBaseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 2,
      observation: healthy500.emitted[0],
    });
    expect(http500Report.classification.outcome).toBe('assertion_failure');
    expect(http500Report.classification.reason).toBe('contract_or_output_mismatch');

    // 10. Probe MUST still require HTTP 200 and a non-empty navigation loaderId.
    for (const scenario of [
      { label: 'probe_http_500', cfg: { httpStatus: 500 } },
      { label: 'probe_missing_loader', cfg: { omitLoaderId: true, responseLoaderId: 'different' } },
    ]) {
      const probeEmitted: Record<string, unknown>[] = [];
      const probeServer = createFakeServerStarter({ map: new Map() });
      const probeBrowser = createFakeBrowserSpawn(
        new Map([['http://127.0.0.1:43210/__probe', '<!doctype html><p>ok</p>']]),
        scenario.cfg,
      );
      const probeProfiles = createInMemoryProfileManager();
      await mod.runProbeWithDeps('/usr/bin/chromium', baseInputs, {
        listNetworkInterfaces: () => LOOPBACK_ONLY_INTERFACES,
        readIpv4Routes: () => IPV4_HEADER,
        readIpv6Routes: () => IPV6_LO_ROUTE,
        verifyRuntime: async () => ({ ok: true, runtimeDigest: RUNTIME_DIGEST }),
        startServer: probeServer.startServer,
        spawnFn: probeBrowser.spawnFn,
        createProfileDir: probeProfiles.createProfileDir,
        removeProfileDir: probeProfiles.removeProfileDir,
        emit: (payload: Record<string, unknown>) => probeEmitted.push(payload),
      });
      expect(probeEmitted, scenario.label).toEqual([
        { ready: false, outcome: 'unavailable', reason: 'runtime_unavailable' },
      ]);
      expect(probeProfiles.getRemoved(), scenario.label).toEqual(probeProfiles.getCreated());
    }

    // 11. Pipe close before Page.navigate finishes cleans up without unhandledRejection.
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const closedPipe = await runSimulatedExecute({ closePipeBeforeNavigateResolves: true });
      expect(closedPipe.emitted).toEqual([{ unavailable: true, reason: 'runtime_unavailable' }]);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('simulated entry points fail closed on partial deps or blanket checkNetworkIsolation override before any real side effect', async () => {
    const mod = await loadDriverModule();
    const site = getP3SyntheticSiteFixture();
    const baseInputs = {
      baselineId: 'baseline-p3-synthetic-v1',
      revisionSha: REVISION_SHA,
      browserVersion: BROWSER_VERSION,
      browserRuntimeDigest: RUNTIME_DIGEST,
      fixtureBundleDigest: site.bundleDigest,
      requestedSurfaces: [...REQUESTED_SURFACES],
      samplesPerSurface: 1,
      isolationNetworkMode: 'loopback_isolated',
    };

    const makeCountingDeps = () => {
      let calls = 0;
      const emitted: Record<string, unknown>[] = [];
      return {
        getCalls: () => calls,
        getEmitted: () => emitted,
        deps: {
          readFixtureBundle: () => {
            calls += 1;
            return site;
          },
          listNetworkInterfaces: () => {
            calls += 1;
            return LOOPBACK_ONLY_INTERFACES;
          },
          readIpv4Routes: () => {
            calls += 1;
            return IPV4_HEADER;
          },
          readIpv6Routes: () => {
            calls += 1;
            return IPV6_LO_ROUTE;
          },
          verifyRuntime: async () => {
            calls += 1;
            return { ok: true, runtimeDigest: RUNTIME_DIGEST };
          },
          startServer: async () => {
            calls += 1;
            throw new Error('must not bind');
          },
          spawnFn: () => {
            calls += 1;
            throw new Error('must not spawn');
          },
          createProfileDir: () => {
            calls += 1;
            return '/virtual/never';
          },
          removeProfileDir: () => {
            calls += 1;
          },
          emit: (payload: Record<string, unknown>) => emitted.push(payload),
        } as Record<string, unknown>,
      };
    };

    const omittedKeys = [
      'readFixtureBundle',
      'listNetworkInterfaces',
      'readIpv4Routes',
      'readIpv6Routes',
      'verifyRuntime',
      'startServer',
      'spawnFn',
      'createProfileDir',
      'removeProfileDir',
    ] as const;

    for (const key of omittedKeys) {
      const holder = makeCountingDeps();
      delete holder.deps[key];
      await mod.runExecuteWithDeps(
        '/usr/bin/chromium',
        '/sandbox/site-fixture.json',
        baseInputs,
        holder.deps,
      );
      expect(holder.getCalls(), `execute missing ${key}`).toBe(0);
      expect(holder.getEmitted(), `execute missing ${key}`).toEqual([
        { unavailable: true, reason: 'runtime_unavailable' },
      ]);
    }

    // Blanket checkNetworkIsolation override must be rejected without calling any dep.
    const overrideHolder = makeCountingDeps();
    overrideHolder.deps['checkNetworkIsolation'] = () => ({ ok: true });
    await mod.runProbeWithDeps('/usr/bin/chromium', baseInputs, overrideHolder.deps);
    expect(overrideHolder.getCalls()).toBe(0);
    expect(overrideHolder.getEmitted()).toEqual([
      { ready: false, outcome: 'unavailable', reason: 'runtime_unavailable' },
    ]);

    // Partial probe deps (missing createProfileDir) fail closed with zero calls.
    const probeHolder = makeCountingDeps();
    delete probeHolder.deps['createProfileDir'];
    await mod.runProbeWithDeps('/usr/bin/chromium', baseInputs, probeHolder.deps);
    expect(probeHolder.getCalls()).toBe(0);
    expect(probeHolder.getEmitted()).toEqual([
      { ready: false, outcome: 'unavailable', reason: 'runtime_unavailable' },
    ]);
  });

  it('network self-check checks IPv4 routes, IPv6 routes, and interface inventory and blocks bind/launch on denial', async () => {
    const mod = await loadDriverModule();
    expect(mod.hasOnlyLoopbackRoutes(IPV4_HEADER)).toBe(true);
    expect(
      mod.hasOnlyLoopbackRoutes(`${IPV4_HEADER}lo\t0100007F\t00000000\t0001\t0\t0\t0\tFFFFFFFF\n`),
    ).toBe(true);
    expect(
      mod.hasOnlyLoopbackRoutes(
        `${IPV4_HEADER}eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\n`,
      ),
    ).toBe(false);
    expect(mod.hasOnlyLoopbackIpv6Routes('')).toBe(true);
    expect(mod.hasOnlyLoopbackIpv6Routes(IPV6_LO_ROUTE)).toBe(true);
    expect(mod.hasOnlyLoopbackIpv6Routes(IPV6_ETH0_ROUTE)).toBe(false);
    expect(mod.hasOnlyLoopbackIpv6Routes('bad short line\n')).toBe(false);

    const site = getP3SyntheticSiteFixture();
    const baseInputs = {
      baselineId: 'baseline-p3-synthetic-v1',
      revisionSha: REVISION_SHA,
      browserVersion: BROWSER_VERSION,
      browserRuntimeDigest: RUNTIME_DIGEST,
      fixtureBundleDigest: site.bundleDigest,
      requestedSurfaces: [...REQUESTED_SURFACES],
      samplesPerSurface: 1,
      isolationNetworkMode: 'loopback_isolated',
    };

    const topologies: ReadonlyArray<{
      readonly label: string;
      readonly ipv4Routes: string;
      readonly ipv6Routes: string;
      readonly interfaces: Record<
        string,
        Array<{ address: string; family: string; internal: boolean }>
      >;
      readonly expectAllowed: boolean;
    }> = [
      {
        label: 'header-only IPv4 with exposed eth0 interface',
        ipv4Routes: IPV4_HEADER,
        ipv6Routes: '',
        interfaces: {
          ...LOOPBACK_ONLY_INTERFACES,
          eth0: [{ address: '192.0.2.10', family: 'IPv4', internal: false }],
        },
        expectAllowed: false,
      },
      {
        label: 'header-only IPv4 with lo-only interface but IPv6 eth0 route',
        ipv4Routes: IPV4_HEADER,
        ipv6Routes: IPV6_ETH0_ROUTE,
        interfaces: LOOPBACK_ONLY_INTERFACES,
        expectAllowed: false,
      },
      {
        label: 'loopback-only IPv4 + IPv6 + lo interface',
        ipv4Routes: IPV4_HEADER,
        ipv6Routes: IPV6_LO_ROUTE,
        interfaces: LOOPBACK_ONLY_INTERFACES,
        expectAllowed: true,
      },
      {
        label: 'lo interface carrying non-loopback address',
        ipv4Routes: IPV4_HEADER,
        ipv6Routes: '',
        interfaces: { lo: [{ address: '10.0.0.1', family: 'IPv4', internal: false }] },
        expectAllowed: false,
      },
    ];

    for (const topo of topologies) {
      let runtimeCalls = 0;
      let bindCalls = 0;
      let spawnCalls = 0;
      const profileManager = createInMemoryProfileManager();
      const emitted: Record<string, unknown>[] = [];
      await mod.runProbeWithDeps('/usr/bin/chromium', baseInputs, {
        readIpv4Routes: () => topo.ipv4Routes,
        readIpv6Routes: () => topo.ipv6Routes,
        listNetworkInterfaces: () => topo.interfaces,
        verifyRuntime: async () => {
          runtimeCalls += 1;
          return { ok: false, reason: 'runtime_unavailable' };
        },
        startServer: async () => {
          bindCalls += 1;
          throw new Error('should not bind');
        },
        spawnFn: () => {
          spawnCalls += 1;
          throw new Error('should not spawn');
        },
        createProfileDir: profileManager.createProfileDir,
        removeProfileDir: profileManager.removeProfileDir,
        emit: (payload: Record<string, unknown>) => emitted.push(payload),
      });

      if (topo.expectAllowed) {
        expect(runtimeCalls, topo.label).toBe(1);
        expect(emitted, topo.label).toEqual([
          { ready: false, outcome: 'unavailable', reason: 'runtime_unavailable' },
        ]);
      } else {
        expect(runtimeCalls, topo.label).toBe(0);
        expect(bindCalls, topo.label).toBe(0);
        expect(spawnCalls, topo.label).toBe(0);
        expect(profileManager.getCreated(), topo.label).toEqual([]);
        expect(emitted, topo.label).toEqual([
          { ready: false, outcome: 'unavailable', reason: 'sandbox_denied' },
        ]);
      }
    }
  });

  it('driver rejects forbidden sandbox flags and tampered fixture bundles without emitting host paths', async () => {
    const mod = await loadDriverModule();
    expect(
      mod.parseCliArgs(['--mode=probe', '--browser-bin', '/usr/bin/chromium', '--no-sandbox'])
        .forbiddenFlag,
    ).toBe(true);
    expect(
      mod.parseCliArgs(['--mode=execute', '--browser-bin', '--disable-setuid-sandbox'])
        .forbiddenFlag,
    ).toBe(true);
    expect(
      mod.parseCliArgs(['--mode=execute', '--disable-web-security=true', '--browser-bin', '/x'])
        .forbiddenFlag,
    ).toBe(true);

    const site = getP3SyntheticSiteFixture();
    expect(mod.verifySiteFixtureBundle(site, site.bundleDigest)).not.toBeNull();
    expect(mod.verifySiteFixtureBundle(site, 'f'.repeat(64))).toBeNull();
    expect(
      mod.verifySiteFixtureBundle(
        {
          ...site,
          surfaces: [
            { ...site.surfaces[0]!, html: `${site.surfaces[0]!.html}<!-- tampered -->` },
            ...site.surfaces.slice(1),
          ],
        },
        site.bundleDigest,
      ),
    ).toBeNull();
    expect(
      mod.verifySiteFixtureBundle(
        {
          ...site,
          surfaces: [{ ...site.surfaces[0]!, routePath: '/../etc/passwd' }],
        },
        site.bundleDigest,
      ),
    ).toBeNull();

    await withTempDir((dir) => {
      const fixtureDir = mkdtempSync(join(dir, 'fixture-'));
      const { filePath, site: matSite } = materializeReadOnlyP3SiteFixture(fixtureDir);
      try {
        const inputs = {
          baselineId: 'baseline-p3-synthetic-v1',
          revisionSha: REVISION_SHA,
          browserVersion: BROWSER_VERSION,
          browserRuntimeDigest: RUNTIME_DIGEST,
          fixtureBundleDigest: matSite.bundleDigest,
          requestedSurfaces: REQUESTED_SURFACES,
          samplesPerSurface: 1,
          isolationNetworkMode: 'loopback_isolated',
        };

        for (const flag of ['--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security']) {
          const probeRes = runDriverCli(['--mode=probe', '--browser-bin', '/usr/bin/false', flag], {
            inputs,
          });
          expect(probeRes.status).toBe(0);
          expect(probeRes.stdout).not.toContain('/home/');
          expect(JSON.parse(probeRes.stdout)).toEqual({
            ready: false,
            outcome: 'unavailable',
            reason: 'sandbox_denied',
          });

          const execRes = runDriverCli(
            [
              '--mode=execute',
              '--browser-bin',
              '/usr/bin/false',
              '--site-fixture-path',
              filePath,
              flag,
            ],
            { inputs },
          );
          expect(execRes.status).toBe(0);
          expect(execRes.stdout).not.toContain('/home/');
          expect(JSON.parse(execRes.stdout)).toEqual({
            unavailable: true,
            reason: 'sandbox_denied',
          });
        }

        const badFixtureRes = runDriverCli(
          ['--mode=execute', '--browser-bin', '/usr/bin/false', '--site-fixture-path', filePath],
          { inputs: { ...inputs, fixtureBundleDigest: '0'.repeat(64) } },
        );
        expect(badFixtureRes.status).toBe(0);
        expect(JSON.parse(badFixtureRes.stdout)).toEqual({
          unavailable: true,
          reason: 'fixture_unavailable',
        });

        const missingSurfaceRes = runDriverCli(
          ['--mode=execute', '--browser-bin', '/usr/bin/false', '--site-fixture-path', filePath],
          { inputs: { ...inputs, requestedSurfaces: ['surface-missing'] } },
        );
        expect(missingSurfaceRes.status).toBe(0);
        expect(JSON.parse(missingSurfaceRes.stdout)).toEqual({
          unavailable: true,
          reason: 'fixture_unavailable',
        });
      } finally {
        chmodSync(filePath, 0o600);
      }
    });
  });
});
