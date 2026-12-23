import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';

import {
  loadApprovedProfileCatalog,
  resolveCheckReadinessStatus,
  type ApprovedSandboxBoundary,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../../src/adapters/verification-profiles';
import { sharedSchemaDefinitions } from '../../../src/contracts/shared';
import { validatePngScreenshotBytes } from '../../../verification-packs/browser/p1-evidence';
import {
  P1_REQUIRED_VIEWPORTS,
  getP1SyntheticFixture,
  type P1FixtureName,
} from '../../../verification-packs/browser/p1-fixtures';
import {
  P1_DEFAULT_SANDBOX_BOUNDARY,
  installP1PackManifest,
} from '../../../verification-packs/browser/p1-manifest';
import {
  createP1TrustedPackConfig,
  probeP1BrowserReadiness,
  runP1BrowserAcceptanceCheck,
} from '../../../verification-packs/browser/p1-pack';
import {
  computeBrowserRuntimeDigest,
  createLinuxBrowserBwrapBoundary,
} from '../../../verification-packs/browser/p1-sandbox';

const BROWSER_VERSION = '131.0.6778.0';
const RUNTIME_DIGEST = '1'.repeat(64);
const FAKE_BROWSER_BIN = '/browser-runtime/chrome';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

const ajv = new Ajv({
  strict: false,
  coerceTypes: false,
  removeAdditional: false,
  useDefaults: false,
  validateFormats: false,
});
ajv.addSchema({ $id: 'urn:test:p1-acceptance-shared', $defs: sharedSchemaDefinitions });

function assertValidVerificationCheckResult(value: unknown): void {
  const validate = ajv.getSchema('urn:test:p1-acceptance-shared#/$defs/VerificationCheckResult');
  if (!validate) throw new Error('Missing VerificationCheckResult schema');
  const ok = validate(value);
  expect(ok, JSON.stringify(validate.errors ?? [])).toBe(true);
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBytes = Buffer.alloc(4);
  lenBytes.writeUInt32BE(data.length, 0);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([lenBytes, typeBytes, data, crcBytes]);
}

function createSyntheticPngBytes(): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = deflateSync(Buffer.from([0, 255, 255, 255, 255]));
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const VALID_PNG = createSyntheticPngBytes();

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-p1-acceptance-'));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withEnvTmpDir<T>(tmpPath: string, fn: () => Promise<T>): Promise<T> {
  const hadTmpDir = Object.prototype.hasOwnProperty.call(process.env, 'TMPDIR');
  const previousTmpDir = process.env['TMPDIR'];
  process.env['TMPDIR'] = tmpPath;
  try {
    return await fn();
  } finally {
    if (hadTmpDir) {
      process.env['TMPDIR'] = previousTmpDir;
    } else {
      delete process.env['TMPDIR'];
    }
  }
}

function makeFakeBoundary(
  runBounded: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>,
  overrides: Partial<ApprovedSandboxBoundary> = {},
): ApprovedSandboxBoundary {
  return {
    id: P1_DEFAULT_SANDBOX_BOUNDARY,
    supportsNetworkModes: ['none'],
    enforcesReadOnlyInput: true,
    enforcesDisposableScratchOutsideCheckout: true,
    enforcesNoGitMetadata: true,
    enforcesNoHostCredentials: true,
    maxMemoryMb: 2048,
    maxCpus: 2,
    maxPidsLimit: 256,
    maxOutputBytes: 64 * 1024,
    runBounded,
    ...overrides,
  };
}

function buildObservation(
  fixtureName: P1FixtureName,
  options: {
    readonly screenshotBytes?: Buffer;
    readonly viewports?: readonly Record<string, unknown>[];
    readonly screenshots?: readonly Record<string, unknown>[];
  } = {},
): Record<string, unknown> {
  const fixture = getP1SyntheticFixture(fixtureName);
  const pngBytes = options.screenshotBytes ?? VALID_PNG;
  const isWrapping = fixtureName === 'wrapping';

  const viewports =
    options.viewports ??
    P1_REQUIRED_VIEWPORTS.map((spec) => {
      const narrowWrap = isWrapping && spec.category === 'narrow';
      return {
        viewportId: spec.id,
        widthCssPx: spec.width,
        heightCssPx: spec.height,
        scrollWidth: narrowWrap ? 760 : spec.width,
        clientWidth: spec.width,
        scrollHeight: 1200,
        clientHeight: spec.height,
        horizontalOverflowPx: narrowWrap ? 760 - spec.width : 0,
        wrappedElements: [
          {
            selector: '[data-no-wrap="true"]#0',
            lineCount: narrowWrap ? 2 : 1,
            overflowsViewport: narrowWrap,
          },
        ],
      };
    });

  const screenshots =
    options.screenshots ??
    P1_REQUIRED_VIEWPORTS.map((spec) => ({
      viewportId: spec.id,
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      sha256: sha256Hex(pngBytes),
    }));

  return {
    trusted: true,
    browserVersion: BROWSER_VERSION,
    browserRuntimeDigest: RUNTIME_DIGEST,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
    coverageMode: 'css_viewport_emulation_only',
    physicalDeviceClaimed: false,
    viewports,
    screenshots,
  };
}

function makeFixtureWritingBoundary(
  fixtureName: P1FixtureName,
  options: {
    readonly onScratch?: (dir: string) => void;
    readonly mutateObservation?: (obs: Record<string, unknown>) => Record<string, unknown>;
    readonly screenshotBytes?: Buffer;
    readonly omitScreenshotIds?: readonly string[];
  } = {},
): ApprovedSandboxBoundary {
  const omit = new Set(options.omitScreenshotIds ?? []);
  return makeFakeBoundary(async (spec) => {
    options.onScratch?.(spec.cwd);
    const pngBytes = options.screenshotBytes ?? VALID_PNG;
    for (const vp of P1_REQUIRED_VIEWPORTS) {
      if (!omit.has(vp.id)) {
        writeFileSync(join(spec.cwd, `${vp.id}.png`), pngBytes);
      }
    }
    const baseObs = buildObservation(fixtureName, { screenshotBytes: pngBytes });
    const obs = options.mutateObservation ? options.mutateObservation(baseObs) : baseObs;
    return {
      kind: 'exited',
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(obs),
      outputTruncated: false,
      timedOut: false,
      reaped: true,
    };
  });
}

function toCheckResult(report: {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly evidenceDigest: string;
  readonly classification: { readonly outcome: string; readonly reason: string };
}) {
  return {
    target: {
      kind: 'candidate',
      scopeId: 'scope-p1',
      runId: 'run-p1',
      taskId: 'task-p1',
      workAttempt: 0,
      originalProducerMemberId: 'member-1',
      originalProducerUserId: 'user-1',
      baseSha: SHA_A,
      commitSha: SHA_B,
      treeSha: SHA_C,
      sourceDigest: '4'.repeat(64),
    },
    stage: 'work',
    checkId: report.checkId,
    profileVersion: report.profileVersion,
    profileDigest: report.profileDigest,
    policyDigest: '5'.repeat(64),
    inputDigest: report.inputsDigest,
    assignmentGeneration: 1,
    requiredChecksDigest: '6'.repeat(64),
    evidenceDigest: report.evidenceDigest,
    outcome: report.classification.outcome,
    reason: report.classification.reason,
  };
}

describe('P1 combined browser acceptance', () => {
  it('end-to-end P1 browser acceptance fails on known wrapping fixture, passes on fitting fixture with 360/390/554/desktop geometry and PNG artifacts, and classifies launch denial as unavailable', async () => {
    await withTempDir(async (dir) => {
      // 1. Wrapping fixture -> assertion_failure with 360, 390, 554 failing and 1280 passing.
      const wrappingBoundary = makeFixtureWritingBoundary('wrapping');
      const wrappingConfig = createP1TrustedPackConfig({
        fixtureName: 'wrapping',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: wrappingBoundary,
      });
      const wrappingResult = await runP1BrowserAcceptanceCheck({
        config: wrappingConfig,
        boundary: wrappingBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dir,
      });

      expect(wrappingResult.report.classification.outcome).toBe('assertion_failure');
      expect(wrappingResult.report.classification.reason).toBe('assertion_failed');
      expect(wrappingResult.report.classification.isRetainedProductFailure).toBe(true);
      expect(wrappingResult.report.classification.isTrustedPass).toBe(false);
      expect(wrappingResult.report.coverageMode).toBe('css_viewport_emulation_only');
      expect(wrappingResult.report.physicalDeviceClaimed).toBe(false);
      expect(wrappingResult.report.viewports.map((v) => v.widthCssPx)).toEqual([
        360, 390, 554, 1280,
      ]);
      expect(wrappingResult.report.viewports.find((v) => v.widthCssPx === 360)?.passed).toBe(false);
      expect(wrappingResult.report.viewports.find((v) => v.widthCssPx === 390)?.passed).toBe(false);
      expect(wrappingResult.report.viewports.find((v) => v.widthCssPx === 554)?.passed).toBe(false);
      expect(wrappingResult.report.viewports.find((v) => v.widthCssPx === 1280)?.passed).toBe(true);
      for (const spec of P1_REQUIRED_VIEWPORTS) {
        expect(wrappingResult.screenshots[spec.id]).toEqual(new Uint8Array(VALID_PNG));
      }
      assertValidVerificationCheckResult(toCheckResult(wrappingResult.report));

      // 2. Fitting fixture -> trusted pass across 360, 390, 554, and 1280 CSS px.
      const fittingBoundary = makeFixtureWritingBoundary('fitting');
      const fittingConfig = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: fittingBoundary,
      });
      const fittingResult = await runP1BrowserAcceptanceCheck({
        config: fittingConfig,
        boundary: fittingBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dir,
      });

      expect(fittingResult.report.classification.outcome).toBe('pass');
      expect(fittingResult.report.classification.reason).toBe('verified_pass');
      expect(fittingResult.report.classification.isTrustedPass).toBe(true);
      expect(fittingResult.report.coverageMode).toBe('css_viewport_emulation_only');
      expect(fittingResult.report.physicalDeviceClaimed).toBe(false);
      expect(fittingResult.report.viewports).toHaveLength(4);
      expect(fittingResult.report.viewports.every((v) => v.passed)).toBe(true);
      for (const spec of P1_REQUIRED_VIEWPORTS) {
        expect(fittingResult.screenshots[spec.id]).toEqual(new Uint8Array(VALID_PNG));
      }
      assertValidVerificationCheckResult(toCheckResult(fittingResult.report));

      // 3. Denied launch -> unavailable sandbox_denied, never assertion_failure or pass.
      const deniedBoundary = makeFakeBoundary(async () => ({
        kind: 'spawn_error',
        code: 'EACCES',
        reaped: true,
      }));
      const deniedConfig = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: deniedBoundary,
      });
      const deniedResult = await runP1BrowserAcceptanceCheck({
        config: deniedConfig,
        boundary: deniedBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dir,
      });

      expect(deniedResult.report.classification.outcome).toBe('unavailable');
      expect(deniedResult.report.classification.reason).toBe('sandbox_denied');
      expect(deniedResult.report.classification.isRetryableUnavailable).toBe(true);
      expect(deniedResult.report.classification.isRetainedProductFailure).toBe(false);
      expect(deniedResult.report.classification.isTrustedPass).toBe(false);
      expect(deniedResult.screenshots).toEqual({});
      assertValidVerificationCheckResult(toCheckResult(deniedResult.report));
    });
  });

  it('enforces outside-checkout scratch and fixture isolation before creating dirs, writing files, or launching', async () => {
    await withTempDir(async (dir) => {
      const fakeCheckout = join(dir, 'checkout');
      const dotDotCache = join(fakeCheckout, '..cache');
      const fixtureInCheckout = join(fakeCheckout, 'fixtures');
      const tmpInCheckout = join(fakeCheckout, 'tmp');
      const externalScratch = join(dir, 'external-scratch');
      mkdirSync(fakeCheckout);
      mkdirSync(dotDotCache);
      mkdirSync(fixtureInCheckout);
      mkdirSync(tmpInCheckout);
      mkdirSync(externalScratch);

      let launched = false;
      const neverBoundary = makeFakeBoundary(async () => {
        launched = true;
        throw new Error('must not be invoked');
      });
      const config = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: neverBoundary,
      });

      // Probe with REPO_ROOT and omitted checkoutRoots.
      const probeRepoRoot = await probeP1BrowserReadiness(config, {
        scratchBaseDir: REPO_ROOT,
      });
      expect(probeRepoRoot.status).toBe('unready');
      expect(probeRepoRoot.reason).toBe('sandbox_denied');
      expect(launched).toBe(false);

      // Probe with segment-tricky `..cache` inside checkoutRoot.
      const probeDotDot = await probeP1BrowserReadiness(config, {
        scratchBaseDir: dotDotCache,
        checkoutRoots: [fakeCheckout],
      });
      expect(probeDotDot.status).toBe('unready');
      expect(probeDotDot.reason).toBe('sandbox_denied');
      expect(launched).toBe(false);

      // Probe with TMPDIR inside checkoutRoot when scratchBaseDir is omitted.
      const probeTmpInCheckout = await withEnvTmpDir(tmpInCheckout, () =>
        probeP1BrowserReadiness(config, {
          checkoutRoots: [fakeCheckout],
        }),
      );
      expect(probeTmpInCheckout.status).toBe('unready');
      expect(probeTmpInCheckout.reason).toBe('sandbox_denied');
      expect(launched).toBe(false);

      // Run with segment-tricky `..cache` inside checkoutRoot -> zero writes, zero launch.
      const runDotDot = await runP1BrowserAcceptanceCheck({
        config,
        boundary: neverBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dotDotCache,
        checkoutRoots: [fakeCheckout],
      });
      expect(runDotDot.report.classification.outcome).toBe('unavailable');
      expect(runDotDot.report.classification.reason).toBe('sandbox_denied');
      expect(runDotDot.screenshots).toEqual({});
      expect(launched).toBe(false);
      expect(readdirSync(dotDotCache)).toEqual([]);

      // Run with REPO_ROOT and omitted checkoutRoots -> zero launch.
      const runRepoRoot = await runP1BrowserAcceptanceCheck({
        config,
        boundary: neverBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: REPO_ROOT,
      });
      expect(runRepoRoot.report.classification.outcome).toBe('unavailable');
      expect(runRepoRoot.report.classification.reason).toBe('sandbox_denied');
      expect(runRepoRoot.screenshots).toEqual({});
      expect(launched).toBe(false);

      // Run with explicit fixtureDir inside checkoutRoot -> zero writes, zero launch.
      const runFixtureInCheckout = await runP1BrowserAcceptanceCheck({
        config,
        boundary: neverBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        fixtureDir: fixtureInCheckout,
        scratchBaseDir: externalScratch,
        checkoutRoots: [fakeCheckout],
      });
      expect(runFixtureInCheckout.report.classification.outcome).toBe('unavailable');
      expect(runFixtureInCheckout.report.classification.reason).toBe('sandbox_denied');
      expect(runFixtureInCheckout.screenshots).toEqual({});
      expect(launched).toBe(false);
      expect(readdirSync(fixtureInCheckout)).toEqual([]);
      expect(readdirSync(externalScratch)).toEqual([]);

      // Run with TMPDIR inside checkoutRoot when scratchBaseDir is omitted -> zero writes, zero launch.
      const runTmpInCheckout = await withEnvTmpDir(tmpInCheckout, () =>
        runP1BrowserAcceptanceCheck({
          config,
          boundary: neverBoundary,
          browserExecutableInSandbox: FAKE_BROWSER_BIN,
          checkoutRoots: [fakeCheckout],
        }),
      );
      expect(runTmpInCheckout.report.classification.outcome).toBe('unavailable');
      expect(runTmpInCheckout.report.classification.reason).toBe('sandbox_denied');
      expect(runTmpInCheckout.screenshots).toEqual({});
      expect(launched).toBe(false);
      expect(readdirSync(tmpInCheckout)).toEqual([]);
    });
  });

  it('installs P1 manifest into catalog dir, loads via #79 loader, and transitions readiness cleanly', async () => {
    await withTempDir(async (dir) => {
      const catalogDir = join(dir, 'catalog');
      const scratchDir = join(dir, 'scratch');
      mkdirSync(catalogDir);
      mkdirSync(scratchDir);

      const readyBoundary = makeFakeBoundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({ ready: true, evidenceDigest: '7'.repeat(64) }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));
      const config = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: readyBoundary,
      });

      const installedPath = installP1PackManifest(catalogDir, 'p1-browser.json', config.manifest);
      try {
        const catalog = loadApprovedProfileCatalog(catalogDir, config.registry);
        expect(catalog.has(config.manifest.checkId)).toBe(true);

        const now = new Date('2026-12-21T20:00:00.000Z');
        const readyProbe = await probeP1BrowserReadiness(config, {
          scratchBaseDir: scratchDir,
          now: () => now,
        });
        expect(readyProbe.status).toBe('ready');

        const readyResolution = resolveCheckReadinessStatus(
          config.manifest.checkId,
          catalog,
          new Map([[config.manifest.checkId, readyProbe]]),
          { now },
        );
        expect(readyResolution.status).toBe('ready');

        // Denied probe -> temporarily_unavailable.
        const deniedBoundary = makeFakeBoundary(async () => ({
          kind: 'spawn_error',
          code: 'EACCES',
          reaped: true,
        }));
        const deniedConfig = createP1TrustedPackConfig({
          fixtureName: 'fitting',
          browserVersion: BROWSER_VERSION,
          browserRuntimeDigest: RUNTIME_DIGEST,
          browserExecutableInSandbox: FAKE_BROWSER_BIN,
          boundary: deniedBoundary,
        });
        const deniedProbe = await probeP1BrowserReadiness(deniedConfig, {
          scratchBaseDir: scratchDir,
          now: () => now,
        });
        expect(deniedProbe.status).toBe('unready');
        expect(deniedProbe.reason).toBe('sandbox_denied');

        const unavailableResolution = resolveCheckReadinessStatus(
          config.manifest.checkId,
          catalog,
          new Map([[config.manifest.checkId, deniedProbe]]),
          { now },
        );
        expect(unavailableResolution.status).toBe('temporarily_unavailable');
        if (unavailableResolution.status === 'temporarily_unavailable') {
          expect(unavailableResolution.reason).toBe('sandbox_denied');
          expect(unavailableResolution.waitable).toBe(true);
        }

        // Unknown checkId -> unconfigured_profile.
        const unknownResolution = resolveCheckReadinessStatus(
          'browser.not-installed',
          catalog,
          new Map([[config.manifest.checkId, readyProbe]]),
          { now },
        );
        expect(unknownResolution.status).toBe('unconfigured_profile');
      } finally {
        chmodSync(installedPath, 0o600);
      }
    });
  });

  it('classifies missing runtime, timeout, incompatible boundary, and fixture dir failure strictly as unavailable', async () => {
    await withTempDir(async (dir) => {
      const cases: ReadonlyArray<{
        readonly label: string;
        readonly boundary: ApprovedSandboxBoundary;
        readonly expectedReason: string;
      }> = [
        {
          label: 'runtime_unavailable',
          boundary: makeFakeBoundary(async () => ({
            kind: 'spawn_error',
            code: 'ENOENT',
            reaped: true,
          })),
          expectedReason: 'runtime_unavailable',
        },
        {
          label: 'execution_timed_out',
          boundary: makeFakeBoundary(async () => ({
            kind: 'exited',
            exitCode: null,
            signal: 'SIGKILL',
            stdout: '',
            outputTruncated: false,
            timedOut: true,
            reaped: true,
          })),
          expectedReason: 'execution_timed_out',
        },
        {
          label: 'incompatible_boundary',
          boundary: makeFakeBoundary(
            async () => {
              throw new Error('must not be invoked');
            },
            { id: 'unapproved-boundary' },
          ),
          expectedReason: 'sandbox_denied',
        },
      ];

      for (const testCase of cases) {
        const config = createP1TrustedPackConfig({
          fixtureName: 'fitting',
          browserVersion: BROWSER_VERSION,
          browserRuntimeDigest: RUNTIME_DIGEST,
          browserExecutableInSandbox: FAKE_BROWSER_BIN,
          boundary: makeFakeBoundary(async () => ({
            kind: 'spawn_error',
            code: 'ENOENT',
            reaped: true,
          })),
        });
        const result = await runP1BrowserAcceptanceCheck({
          config,
          boundary: testCase.boundary,
          browserExecutableInSandbox: FAKE_BROWSER_BIN,
          scratchBaseDir: dir,
        });
        expect(result.report.classification.outcome, testCase.label).toBe('unavailable');
        expect(result.report.classification.reason, testCase.label).toBe(testCase.expectedReason);
        expect(result.report.classification.isRetainedProductFailure, testCase.label).toBe(false);
        expect(result.report.classification.isTrustedPass, testCase.label).toBe(false);
        expect(result.screenshots, testCase.label).toEqual({});
      }

      // Symlink fixtureDir must fail closed as unavailable (never follow symlink).
      const linkDir = join(dir, 'fixture-link');
      symlinkSync(dir, linkDir);
      const validBoundary = makeFakeBoundary(async () => {
        throw new Error('must not be invoked');
      });
      const config = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: validBoundary,
      });
      const symlinkResult = await runP1BrowserAcceptanceCheck({
        config,
        boundary: validBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        fixtureDir: linkDir,
        scratchBaseDir: dir,
      });
      expect(symlinkResult.report.classification.outcome).toBe('unavailable');
      expect(symlinkResult.report.classification.reason).toBe('fixture_unavailable');
      expect(symlinkResult.screenshots).toEqual({});
    });
  });

  it('fails closed as unknown on missing viewport, missing screenshot, corrupt screenshot, fixture tamper, pin mismatch, or physical device claim', async () => {
    await withTempDir(async (dir) => {
      const cases: ReadonlyArray<{
        readonly label: string;
        readonly boundary: ApprovedSandboxBoundary;
      }> = [
        {
          label: 'missing_viewport',
          boundary: makeFixtureWritingBoundary('fitting', {
            mutateObservation: (obs) => ({
              ...obs,
              viewports: (obs['viewports'] as readonly unknown[]).slice(0, 3),
            }),
          }),
        },
        {
          label: 'missing_screenshot',
          boundary: makeFixtureWritingBoundary('fitting', {
            omitScreenshotIds: ['compact-554'],
          }),
        },
        {
          label: 'corrupt_screenshot_crc',
          boundary: makeFixtureWritingBoundary('fitting', {
            screenshotBytes: (() => {
              const corrupt = Buffer.from(VALID_PNG);
              corrupt[corrupt.length - 1] = (corrupt[corrupt.length - 1] ?? 0) ^ 0xff;
              return corrupt;
            })(),
          }),
        },
        {
          label: 'fixture_digest_tamper',
          boundary: makeFixtureWritingBoundary('fitting', {
            mutateObservation: (obs) => ({
              ...obs,
              fixtureDigest: 'f'.repeat(64),
            }),
          }),
        },
        {
          label: 'physical_device_claim',
          boundary: makeFixtureWritingBoundary('fitting', {
            mutateObservation: (obs) => ({
              ...obs,
              physicalDeviceClaimed: true,
            }),
          }),
        },
        {
          label: 'touch_coverage_mode',
          boundary: makeFixtureWritingBoundary('fitting', {
            mutateObservation: (obs) => ({
              ...obs,
              coverageMode: 'physical_device_touch',
            }),
          }),
        },
      ];

      for (const testCase of cases) {
        const config = createP1TrustedPackConfig({
          fixtureName: 'fitting',
          browserVersion: BROWSER_VERSION,
          browserRuntimeDigest: RUNTIME_DIGEST,
          browserExecutableInSandbox: FAKE_BROWSER_BIN,
          boundary: testCase.boundary,
        });
        const result = await runP1BrowserAcceptanceCheck({
          config,
          boundary: testCase.boundary,
          browserExecutableInSandbox: FAKE_BROWSER_BIN,
          scratchBaseDir: dir,
        });
        expect(result.report.classification.outcome, testCase.label).toBe('unknown');
        expect(result.report.classification.isTrustedPass, testCase.label).toBe(false);
        expect(result.screenshots, testCase.label).toEqual({});
      }

      // Config pin mismatch between manifest and config.fixture fails closed before launching.
      const unusedBoundary = makeFakeBoundary(async () => {
        throw new Error('must not be invoked');
      });
      const validConfig = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: unusedBoundary,
      });
      const mismatchedConfig = {
        ...validConfig,
        fixture: getP1SyntheticFixture('wrapping'),
      };
      const mismatchResult = await runP1BrowserAcceptanceCheck({
        config: mismatchedConfig,
        boundary: unusedBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dir,
      });
      expect(mismatchResult.report.classification.outcome).toBe('unknown');
      expect(mismatchResult.report.classification.reason).toBe('contradictory_observation');
      expect(mismatchResult.report.classification.isTrustedPass).toBe(false);
      expect(mismatchResult.screenshots).toEqual({});
    });
  });

  it('fails closed as unknown on materialized fixture tampering and tampered config fixture html', async () => {
    await withTempDir(async (dir) => {
      // 1. Materialized HTML file modified in-place while boundary reports input_unavailable.
      const contentTamperBoundary = makeFakeBoundary(async (spec) => {
        const fixturePath = spec.readOnlyFiles?.[1];
        if (!fixturePath) throw new Error('expected materialized fixture in readOnlyFiles');
        chmodSync(fixturePath, 0o600);
        writeFileSync(
          fixturePath,
          `${getP1SyntheticFixture('fitting').html}\n<!-- tampered -->`,
          'utf8',
        );
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ unavailable: true, reason: 'input_unavailable' }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const contentTamperConfig = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: contentTamperBoundary,
      });
      const contentTamperResult = await runP1BrowserAcceptanceCheck({
        config: contentTamperConfig,
        boundary: contentTamperBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dir,
      });
      expect(contentTamperResult.report.classification.outcome).toBe('unknown');
      expect(contentTamperResult.report.classification.reason).toBe('contradictory_observation');
      expect(contentTamperResult.report.classification.isTrustedPass).toBe(false);
      expect(contentTamperResult.report.classification.isRetryableUnavailable).toBe(false);
      expect(contentTamperResult.screenshots).toEqual({});

      // 2. Materialized HTML replaced by symlink while boundary reports input_unavailable;
      //    cleanup must not chmod the symlink target.
      const targetFile = join(dir, 'target.txt');
      writeFileSync(targetFile, getP1SyntheticFixture('fitting').html, 'utf8');
      chmodSync(targetFile, 0o444);
      const symlinkTamperBoundary = makeFakeBoundary(async (spec) => {
        const fixturePath = spec.readOnlyFiles?.[1];
        if (!fixturePath) throw new Error('expected materialized fixture in readOnlyFiles');
        chmodSync(fixturePath, 0o600);
        unlinkSync(fixturePath);
        symlinkSync(targetFile, fixturePath);
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ unavailable: true, reason: 'input_unavailable' }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const symlinkTamperConfig = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: symlinkTamperBoundary,
      });
      const symlinkTamperResult = await runP1BrowserAcceptanceCheck({
        config: symlinkTamperConfig,
        boundary: symlinkTamperBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dir,
      });
      expect(symlinkTamperResult.report.classification.outcome).toBe('unknown');
      expect(symlinkTamperResult.report.classification.reason).toBe('contradictory_observation');
      expect(symlinkTamperResult.screenshots).toEqual({});
      expect(statSync(targetFile).mode & 0o777).toBe(0o444);
      chmodSync(targetFile, 0o600);

      // 3. Tampered config.fixture.html (even with recomputed digest) fails closed before launch.
      let launched = false;
      const neverBoundary = makeFakeBoundary(async () => {
        launched = true;
        throw new Error('must not be invoked');
      });
      const baseConfig = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: neverBoundary,
      });
      const tamperedHtml = `${baseConfig.fixture.html}\n<!-- tampered -->`;
      const tamperedConfig = {
        ...baseConfig,
        fixture: {
          ...baseConfig.fixture,
          html: tamperedHtml,
          contentDigest: sha256Hex(tamperedHtml),
        },
      };
      const tamperedResult = await runP1BrowserAcceptanceCheck({
        config: tamperedConfig,
        boundary: neverBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dir,
      });
      expect(tamperedResult.report.classification.outcome).toBe('unknown');
      expect(tamperedResult.report.classification.reason).toBe('contradictory_observation');
      expect(tamperedResult.report.classification.isTrustedPass).toBe(false);
      expect(tamperedResult.screenshots).toEqual({});
      expect(launched).toBe(false);

      // 4. Materialized HTML modified in-place + nominal fitting observation must fail closed as unknown.
      const obsTamperBoundary = makeFakeBoundary(async (spec) => {
        const fixturePath = spec.readOnlyFiles?.[1];
        if (!fixturePath) throw new Error('expected materialized fixture in readOnlyFiles');
        chmodSync(fixturePath, 0o600);
        writeFileSync(
          fixturePath,
          `${getP1SyntheticFixture('fitting').html}
<!-- tampered after launch -->`,
          'utf8',
        );
        for (const vp of P1_REQUIRED_VIEWPORTS) {
          writeFileSync(join(spec.cwd, `${vp.id}.png`), VALID_PNG);
        }
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(buildObservation('fitting')),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const obsTamperConfig = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: obsTamperBoundary,
      });
      const obsTamperResult = await runP1BrowserAcceptanceCheck({
        config: obsTamperConfig,
        boundary: obsTamperBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dir,
      });
      expect(obsTamperResult.report.classification.outcome).toBe('unknown');
      expect(obsTamperResult.report.classification.reason).toBe('contradictory_observation');
      expect(obsTamperResult.report.classification.isTrustedPass).toBe(false);
      expect(obsTamperResult.screenshots).toEqual({});

      // 5. Materialized HTML replaced by a new inode (even with identical HTML) + nominal observation -> unknown.
      const obsReplaceBoundary = makeFakeBoundary(async (spec) => {
        const fixturePath = spec.readOnlyFiles?.[1];
        if (!fixturePath) throw new Error('expected materialized fixture in readOnlyFiles');
        chmodSync(fixturePath, 0o600);
        unlinkSync(fixturePath);
        writeFileSync(fixturePath, getP1SyntheticFixture('fitting').html, 'utf8');
        for (const vp of P1_REQUIRED_VIEWPORTS) {
          writeFileSync(join(spec.cwd, `${vp.id}.png`), VALID_PNG);
        }
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(buildObservation('fitting')),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const obsReplaceConfig = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: obsReplaceBoundary,
      });
      const obsReplaceResult = await runP1BrowserAcceptanceCheck({
        config: obsReplaceConfig,
        boundary: obsReplaceBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dir,
      });
      expect(obsReplaceResult.report.classification.outcome).toBe('unknown');
      expect(obsReplaceResult.report.classification.reason).toBe('contradictory_observation');
      expect(obsReplaceResult.report.classification.isTrustedPass).toBe(false);
      expect(obsReplaceResult.screenshots).toEqual({});

      // 6. Materialized HTML removed during run + nominal observation -> unknown.
      const obsMissingBoundary = makeFakeBoundary(async (spec) => {
        const fixturePath = spec.readOnlyFiles?.[1];
        if (!fixturePath) throw new Error('expected materialized fixture in readOnlyFiles');
        chmodSync(fixturePath, 0o600);
        unlinkSync(fixturePath);
        for (const vp of P1_REQUIRED_VIEWPORTS) {
          writeFileSync(join(spec.cwd, `${vp.id}.png`), VALID_PNG);
        }
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(buildObservation('fitting')),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const obsMissingConfig = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: obsMissingBoundary,
      });
      const obsMissingResult = await runP1BrowserAcceptanceCheck({
        config: obsMissingConfig,
        boundary: obsMissingBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dir,
      });
      expect(obsMissingResult.report.classification.outcome).toBe('unknown');
      expect(obsMissingResult.report.classification.reason).toBe('contradictory_observation');
      expect(obsMissingResult.report.classification.isTrustedPass).toBe(false);
      expect(obsMissingResult.screenshots).toEqual({});

      // 7. True missing materialized file + unavailable/input_unavailable stays unavailable.
      const unavailMissingBoundary = makeFakeBoundary(async (spec) => {
        const fixturePath = spec.readOnlyFiles?.[1];
        if (!fixturePath) throw new Error('expected materialized fixture in readOnlyFiles');
        chmodSync(fixturePath, 0o600);
        unlinkSync(fixturePath);
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ unavailable: true, reason: 'input_unavailable' }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const unavailMissingConfig = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: unavailMissingBoundary,
      });
      const unavailMissingResult = await runP1BrowserAcceptanceCheck({
        config: unavailMissingConfig,
        boundary: unavailMissingBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dir,
      });
      expect(unavailMissingResult.report.classification.outcome).toBe('unavailable');
      expect(unavailMissingResult.report.classification.reason).toBe('input_unavailable');
      expect(unavailMissingResult.report.classification.isRetryableUnavailable).toBe(true);
      expect(unavailMissingResult.screenshots).toEqual({});

      // 8. In explicit caller fixtureDir, replacing the fixture file during execution must preserve
      //    the unrelated replacement file untouched (no chmod, no unlink).
      const callerFixtureDir = join(dir, 'caller-fixtures');
      mkdirSync(callerFixtureDir);
      let replacementPath = '';
      let replacementInode = -1;
      const replacementContent = '<!-- caller unrelated replacement -->';
      const callerReplaceBoundary = makeFakeBoundary(async (spec) => {
        const fixturePath = spec.readOnlyFiles?.[1];
        if (!fixturePath) throw new Error('expected materialized fixture in readOnlyFiles');
        replacementPath = fixturePath;
        unlinkSync(fixturePath);
        writeFileSync(fixturePath, replacementContent, 'utf8');
        chmodSync(fixturePath, 0o444);
        replacementInode = statSync(fixturePath).ino;
        for (const vp of P1_REQUIRED_VIEWPORTS) {
          writeFileSync(join(spec.cwd, `${vp.id}.png`), VALID_PNG);
        }
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(buildObservation('fitting')),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const callerReplaceConfig = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: callerReplaceBoundary,
      });
      const callerReplaceResult = await runP1BrowserAcceptanceCheck({
        config: callerReplaceConfig,
        boundary: callerReplaceBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        fixtureDir: callerFixtureDir,
        scratchBaseDir: dir,
      });
      expect(callerReplaceResult.report.classification.outcome).toBe('unknown');
      expect(callerReplaceResult.report.classification.reason).toBe('contradictory_observation');
      expect(callerReplaceResult.screenshots).toEqual({});
      expect(existsSync(replacementPath)).toBe(true);
      const preservedStat = statSync(replacementPath);
      expect(preservedStat.ino).toBe(replacementInode);
      expect(preservedStat.mode & 0o777).toBe(0o444);
      expect(readFileSync(replacementPath, 'utf8')).toBe(replacementContent);
      chmodSync(replacementPath, 0o600);
      unlinkSync(replacementPath);

      // 9. Clean run with explicit caller fixtureDir still cleans up the owned fixture file.
      const cleanCallerBoundary = makeFixtureWritingBoundary('fitting');
      const cleanCallerConfig = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: cleanCallerBoundary,
      });
      const cleanCallerResult = await runP1BrowserAcceptanceCheck({
        config: cleanCallerConfig,
        boundary: cleanCallerBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        fixtureDir: callerFixtureDir,
        scratchBaseDir: dir,
      });
      expect(cleanCallerResult.report.classification.outcome).toBe('pass');
      expect(readdirSync(callerFixtureDir)).toEqual([]);
    });
  });

  it('cleans up temporary scratch and fixture dirs and omits host paths from reports', async () => {
    await withTempDir(async (dir) => {
      let observedScratchDir = '';
      const boundary = makeFixtureWritingBoundary('fitting', {
        onScratch: (scratchDir) => {
          observedScratchDir = scratchDir;
        },
      });
      const config = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary,
      });

      const result = await runP1BrowserAcceptanceCheck({
        config,
        boundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: dir,
      });

      expect(result.report.classification.outcome).toBe('pass');
      expect(observedScratchDir).not.toBe('');
      expect(existsSync(observedScratchDir)).toBe(false);
      expect(readdirSync(dir)).toEqual([]);

      const serialized = JSON.stringify(result.report);
      expect(serialized).not.toContain(dir);
      expect(serialized).not.toContain(REPO_ROOT);
      expect(serialized).not.toContain('/home/');
    });
  });
});

describe.runIf(process.env['POSTBOX_BROWSER_REAL_SMOKE'] === '1')(
  'P1 explicitly gated real isolated browser smoke',
  () => {
    it('runs fitting and wrapping fixtures inside real Linux bwrap boundary without weakening sandbox', async () => {
      const smokeBin = process.env['POSTBOX_BROWSER_SMOKE_BIN'];
      const smokeVersion = process.env['POSTBOX_BROWSER_SMOKE_VERSION'];
      expect(typeof smokeBin === 'string' && smokeBin.length > 0).toBe(true);
      expect(typeof smokeVersion === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(smokeVersion)).toBe(
        true,
      );
      const browserBin = smokeBin!;
      const browserVersion = smokeVersion!;
      const runtimeDigest = computeBrowserRuntimeDigest(browserBin);

      await withTempDir(async (scratchBase) => {
        const boundary = createLinuxBrowserBwrapBoundary(P1_DEFAULT_SANDBOX_BOUNDARY, {
          browserRuntimeDir: dirname(browserBin),
        });
        const guestBin = `/browser-runtime/${browserBin.split('/').pop() ?? ''}`;

        const fittingConfig = createP1TrustedPackConfig({
          fixtureName: 'fitting',
          browserVersion,
          browserRuntimeDigest: runtimeDigest,
          browserExecutableInSandbox: guestBin,
          boundary,
        });
        const wrappingConfig = createP1TrustedPackConfig({
          fixtureName: 'wrapping',
          browserVersion,
          browserRuntimeDigest: runtimeDigest,
          browserExecutableInSandbox: guestBin,
          boundary,
        });

        const fittingProbe = await probeP1BrowserReadiness(fittingConfig, {
          scratchBaseDir: scratchBase,
          checkoutRoots: [REPO_ROOT],
        });
        const wrappingProbe = await probeP1BrowserReadiness(wrappingConfig, {
          scratchBaseDir: scratchBase,
          checkoutRoots: [REPO_ROOT],
        });

        const fittingResult = await runP1BrowserAcceptanceCheck({
          config: fittingConfig,
          boundary,
          browserExecutableInSandbox: guestBin,
          scratchBaseDir: scratchBase,
          checkoutRoots: [REPO_ROOT],
        });
        const wrappingResult = await runP1BrowserAcceptanceCheck({
          config: wrappingConfig,
          boundary,
          browserExecutableInSandbox: guestBin,
          scratchBaseDir: scratchBase,
          checkoutRoots: [REPO_ROOT],
        });

        assertValidVerificationCheckResult(toCheckResult(fittingResult.report));
        assertValidVerificationCheckResult(toCheckResult(wrappingResult.report));

        // Either real isolated execution succeeded for BOTH fixtures with exact per-width results
        // and valid PNG artifacts, or the unweakened sandbox consistently denied BOTH probes and
        // BOTH executions with precise `sandbox_denied`.
        if (fittingProbe.status === 'ready' && wrappingProbe.status === 'ready') {
          expect(fittingResult.report.classification.outcome).toBe('pass');
          expect(fittingResult.report.classification.reason).toBe('verified_pass');
          expect(fittingResult.report.classification.isTrustedPass).toBe(true);
          expect(fittingResult.report.coverageMode).toBe('css_viewport_emulation_only');
          expect(fittingResult.report.physicalDeviceClaimed).toBe(false);
          expect(fittingResult.report.viewports.map((v) => v.widthCssPx)).toEqual([
            360, 390, 554, 1280,
          ]);
          expect(fittingResult.report.viewports.every((v) => v.passed)).toBe(true);
          for (const spec of P1_REQUIRED_VIEWPORTS) {
            const bytes = fittingResult.screenshots[spec.id];
            expect(bytes, `fitting screenshot ${spec.id}`).toBeDefined();
            expect(
              validatePngScreenshotBytes(bytes!, spec.id),
              `fitting png ${spec.id}`,
            ).not.toBeNull();
          }

          expect(wrappingResult.report.classification.outcome).toBe('assertion_failure');
          expect(wrappingResult.report.classification.reason).toBe('assertion_failed');
          expect(wrappingResult.report.classification.isRetainedProductFailure).toBe(true);
          expect(wrappingResult.report.classification.isTrustedPass).toBe(false);
          expect(wrappingResult.report.coverageMode).toBe('css_viewport_emulation_only');
          expect(wrappingResult.report.physicalDeviceClaimed).toBe(false);
          expect(wrappingResult.report.viewports.map((v) => v.widthCssPx)).toEqual([
            360, 390, 554, 1280,
          ]);
          expect(wrappingResult.report.viewports.find((v) => v.widthCssPx === 360)?.passed).toBe(
            false,
          );
          expect(wrappingResult.report.viewports.find((v) => v.widthCssPx === 390)?.passed).toBe(
            false,
          );
          expect(wrappingResult.report.viewports.find((v) => v.widthCssPx === 554)?.passed).toBe(
            false,
          );
          expect(wrappingResult.report.viewports.find((v) => v.widthCssPx === 1280)?.passed).toBe(
            true,
          );
          for (const spec of P1_REQUIRED_VIEWPORTS) {
            const bytes = wrappingResult.screenshots[spec.id];
            expect(bytes, `wrapping screenshot ${spec.id}`).toBeDefined();
            expect(
              validatePngScreenshotBytes(bytes!, spec.id),
              `wrapping png ${spec.id}`,
            ).not.toBeNull();
          }
        } else {
          expect(fittingProbe.status).toBe('unready');
          expect(fittingProbe.outcome).toBe('unavailable');
          expect(fittingProbe.reason).toBe('sandbox_denied');
          expect(wrappingProbe.status).toBe('unready');
          expect(wrappingProbe.outcome).toBe('unavailable');
          expect(wrappingProbe.reason).toBe('sandbox_denied');

          expect(fittingResult.report.classification.outcome).toBe('unavailable');
          expect(fittingResult.report.classification.reason).toBe('sandbox_denied');
          expect(fittingResult.report.classification.isRetryableUnavailable).toBe(true);
          expect(fittingResult.report.classification.isRetainedProductFailure).toBe(false);
          expect(fittingResult.report.classification.isTrustedPass).toBe(false);
          expect(fittingResult.screenshots).toEqual({});

          expect(wrappingResult.report.classification.outcome).toBe('unavailable');
          expect(wrappingResult.report.classification.reason).toBe('sandbox_denied');
          expect(wrappingResult.report.classification.isRetryableUnavailable).toBe(true);
          expect(wrappingResult.report.classification.isRetainedProductFailure).toBe(false);
          expect(wrappingResult.report.classification.isTrustedPass).toBe(false);
          expect(wrappingResult.screenshots).toEqual({});
        }
      });
    });
  },
);
