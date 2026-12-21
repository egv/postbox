import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';

import {
  createLinuxCgroupBwrapBoundary,
  loadApprovedProfileCatalog,
  resolveCheckReadinessStatus,
  type ApprovedProbeHandlerRegistry,
  type ApprovedSandboxBoundary,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../../src/adapters/verification-profiles';
import { sharedSchemaDefinitions } from '../../../src/contracts/shared';
import {
  P1_DEFAULT_SANDBOX_BOUNDARY,
  P3_DEFAULT_SANDBOX_BOUNDARY,
  computeBrowserRuntimeDigest,
  createLinuxBrowserBwrapBoundary,
  createP1TrustedPackConfig,
  createP3TrustedPackConfig,
  getP3SyntheticSiteFixture,
  installP1PackManifest,
  installP3PackManifest,
  probeP1BrowserReadiness,
  probeP3WebMeasureReadiness,
  runP1BrowserAcceptanceCheck,
  runP3WebMeasurementCheck,
  type P3BaselineIdentity,
  type P3MeasurementReport,
  type P3TrustedPackConfig,
} from '../../../verification-packs/browser';

const BROWSER_VERSION = '131.0.6778.0';
const RUNTIME_DIGEST = '1'.repeat(64);
const BASELINE_ID = 'baseline-p3-combined-01';
const REVISION_SHA = 'a'.repeat(40);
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
ajv.addSchema({ $id: 'urn:test:p3-combined-acceptance-shared', $defs: sharedSchemaDefinitions });

function assertValidVerificationCheckResult(value: unknown): void {
  const validate = ajv.getSchema(
    'urn:test:p3-combined-acceptance-shared#/$defs/VerificationCheckResult',
  );
  if (!validate) throw new Error('Missing VerificationCheckResult schema');
  const ok = validate(value);
  expect(ok, JSON.stringify(validate.errors ?? [])).toBe(true);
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
      scopeId: 'scope-browser-combined',
      runId: 'run-browser-combined',
      taskId: 'task-browser-combined',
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

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-browser-combined-'));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeFakeP1Boundary(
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

function makeFakeP3Boundary(
  runBounded: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>,
  overrides: Partial<ApprovedSandboxBoundary> = {},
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
    runBounded,
    ...overrides,
  };
}

function mergeRegistries(
  a: ApprovedProbeHandlerRegistry,
  b: ApprovedProbeHandlerRegistry,
): ApprovedProbeHandlerRegistry {
  return {
    probes: { ...a.probes, ...b.probes },
    executors: new Set([...a.executors, ...b.executors]),
    sandboxBoundaries: { ...a.sandboxBoundaries, ...b.sandboxBoundaries },
  };
}

function buildGoodSamples(
  samplesPerSurface: number,
  timingScale = 1,
): Array<Record<string, unknown>> {
  const site = getP3SyntheticSiteFixture();
  const samples: Array<Record<string, unknown>> = [];
  for (const surface of site.surfaces) {
    for (let sampleIndex = 0; sampleIndex < samplesPerSurface; sampleIndex += 1) {
      samples.push({
        surfaceId: surface.surfaceId,
        sampleIndex,
        coldContextIsolated: true,
        cacheDisabled: true,
        httpStatus: 200,
        navigationStartMs: 0,
        domContentLoadedMs: (40 + sampleIndex * 5) * timingScale,
        loadEventEndMs: (100 + sampleIndex * 10) * timingScale,
        firstContentfulPaintMs: (55 + sampleIndex * 5) * timingScale,
        transferBytes: Buffer.byteLength(surface.html, 'utf8'),
        documentDigest: surface.contentDigest,
      });
    }
  }
  return samples;
}

function buildGoodObservation(
  baseline: P3BaselineIdentity,
  samplesPerSurface: number,
  options: {
    readonly timingScale?: number;
    readonly mutateSamples?: (
      samples: Array<Record<string, unknown>>,
    ) => Array<Record<string, unknown>>;
    readonly mutateBaseline?: (b: Record<string, unknown>) => Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  const rawSamples = buildGoodSamples(samplesPerSurface, options.timingScale ?? 1);
  const samples = options.mutateSamples ? options.mutateSamples(rawSamples) : rawSamples;
  const baselineRecord = options.mutateBaseline
    ? options.mutateBaseline({ ...baseline })
    : { ...baseline };
  return {
    trusted: true,
    baseline: baselineRecord,
    samples,
  };
}

function createMutableConfigCopy(source: P3TrustedPackConfig): {
  -readonly [K in keyof P3TrustedPackConfig]: P3TrustedPackConfig[K];
} {
  return {
    manifest: structuredClone(source.manifest),
    registry: source.registry,
    site: structuredClone(source.site),
    baseline: structuredClone(source.baseline),
    requestedSurfaces: [...source.requestedSurfaces],
    samplesPerSurface: source.samplesPerSurface,
  };
}

describe('P3 and combined P1+P3 browser pack acceptance', () => {
  it('combined P1 and P3 browser pack installs cleanly into an approved catalog, enforces P3 loopback_isolated boundary rejection on network-none boundaries, and rejects incomplete P3 samples', async () => {
    await withTempDir(async (dir) => {
      const catalogDir = join(dir, 'catalog');
      const scratchDir = join(dir, 'scratch');
      mkdirSync(catalogDir);
      mkdirSync(scratchDir);

      const now = new Date('2026-12-21T21:00:00.000Z');
      const p1ReadyBoundary = makeFakeP1Boundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({ ready: true, evidenceDigest: '7'.repeat(64) }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));
      const p3ReadyBoundary = makeFakeP3Boundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({ ready: true, evidenceDigest: '8'.repeat(64) }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));

      const p1Config = createP1TrustedPackConfig({
        fixtureName: 'fitting',
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: p1ReadyBoundary,
      });
      const p3Config = createP3TrustedPackConfig({
        baselineId: BASELINE_ID,
        revisionSha: REVISION_SHA,
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: p3ReadyBoundary,
        samplesPerSurface: 3,
      });

      const p1Path = installP1PackManifest(catalogDir, 'p1-browser.json', p1Config.manifest);
      const p3Path = installP3PackManifest(catalogDir, 'p3-browser.json', p3Config.manifest);
      try {
        const combinedRegistry = mergeRegistries(p1Config.registry, p3Config.registry);
        const catalog = loadApprovedProfileCatalog(catalogDir, combinedRegistry);
        expect(catalog.has(p1Config.manifest.checkId)).toBe(true);
        expect(catalog.has(p3Config.manifest.checkId)).toBe(true);
        expect(catalog.size).toBe(2);

        const p1Probe = await probeP1BrowserReadiness(p1Config, {
          scratchBaseDir: scratchDir,
          now: () => now,
        });
        const p3Probe = await probeP3WebMeasureReadiness(p3Config, {
          scratchBaseDir: scratchDir,
          now: () => now,
        });
        expect(p1Probe.status).toBe('ready');
        expect(p3Probe.status).toBe('ready');

        const p1Readiness = resolveCheckReadinessStatus(
          p1Config.manifest.checkId,
          catalog,
          new Map([[p1Config.manifest.checkId, p1Probe]]),
          { now },
        );
        const p3Readiness = resolveCheckReadinessStatus(
          p3Config.manifest.checkId,
          catalog,
          new Map([[p3Config.manifest.checkId, p3Probe]]),
          { now },
        );
        expect(p1Readiness.status).toBe('ready');
        expect(p3Readiness.status).toBe('ready');

        // Built-in #79 network:'none' boundary must be rejected fail-closed in BOTH probe and run.
        const noneBoundary = createLinuxCgroupBwrapBoundary(P3_DEFAULT_SANDBOX_BOUNDARY);
        const p3NoneConfig = createP3TrustedPackConfig({
          baselineId: BASELINE_ID,
          revisionSha: REVISION_SHA,
          browserVersion: BROWSER_VERSION,
          browserRuntimeDigest: RUNTIME_DIGEST,
          browserExecutableInSandbox: FAKE_BROWSER_BIN,
          boundary: noneBoundary,
          samplesPerSurface: 3,
        });

        const p3NoneProbe = await probeP3WebMeasureReadiness(p3NoneConfig, {
          scratchBaseDir: scratchDir,
          now: () => now,
        });
        expect(p3NoneProbe.status).toBe('unready');
        expect(p3NoneProbe.outcome).toBe('unavailable');
        expect(p3NoneProbe.reason).toBe('sandbox_denied');

        const p3NoneReadiness = resolveCheckReadinessStatus(
          p3NoneConfig.manifest.checkId,
          catalog,
          new Map([
            [p1Config.manifest.checkId, p1Probe],
            [p3NoneConfig.manifest.checkId, p3NoneProbe],
          ]),
          { now },
        );
        expect(p3NoneReadiness.status).toBe('temporarily_unavailable');
        if (p3NoneReadiness.status === 'temporarily_unavailable') {
          expect(p3NoneReadiness.reason).toBe('sandbox_denied');
          expect(p3NoneReadiness.waitable).toBe(true);
        }

        const p3NoneReport = await runP3WebMeasurementCheck({
          config: p3NoneConfig,
          boundary: noneBoundary,
          browserExecutableInSandbox: FAKE_BROWSER_BIN,
          scratchBaseDir: scratchDir,
        });
        expect(p3NoneReport.classification.outcome).toBe('unavailable');
        expect(p3NoneReport.classification.reason).toBe('sandbox_denied');
        expect(p3NoneReport.classification.isTrustedPass).toBe(false);
        expect(p3NoneReport.classification.isRetainedProductFailure).toBe(false);
        expect(p3NoneReport.surfaces).toEqual([]);
        assertValidVerificationCheckResult(toCheckResult(p3NoneReport));

        // Undefined boundary also rejected immediately as sandbox_denied.
        const p3MissingBoundary = await runP3WebMeasurementCheck({
          config: p3Config,
          boundary: undefined,
          browserExecutableInSandbox: FAKE_BROWSER_BIN,
          scratchBaseDir: scratchDir,
        });
        expect(p3MissingBoundary.classification.outcome).toBe('unavailable');
        expect(p3MissingBoundary.classification.reason).toBe('sandbox_denied');
        assertValidVerificationCheckResult(toCheckResult(p3MissingBoundary));

        // Incomplete / invalid P3 samples fail closed as unknown.
        const invalidCases: ReadonlyArray<{
          readonly label: string;
          readonly observation: Record<string, unknown>;
        }> = [
          {
            label: 'missing_surface',
            observation: buildGoodObservation(p3Config.baseline, 3, {
              mutateSamples: (samples) => samples.filter((s) => s['surfaceId'] !== 'surface-list'),
            }),
          },
          {
            label: 'missing_sample_index',
            observation: buildGoodObservation(p3Config.baseline, 3, {
              mutateSamples: (samples) =>
                samples.filter(
                  (s) => !(s['surfaceId'] === 'surface-detail' && s['sampleIndex'] === 1),
                ),
            }),
          },
          {
            label: 'cached_sample',
            observation: buildGoodObservation(p3Config.baseline, 3, {
              mutateSamples: (samples) =>
                samples.map((s, idx) => (idx === 0 ? { ...s, cacheDisabled: false } : s)),
            }),
          },
          {
            label: 'non_cold_context',
            observation: buildGoodObservation(p3Config.baseline, 3, {
              mutateSamples: (samples) =>
                samples.map((s, idx) => (idx === 0 ? { ...s, coldContextIsolated: false } : s)),
            }),
          },
          {
            label: 'baseline_mismatch',
            observation: buildGoodObservation(p3Config.baseline, 3, {
              mutateBaseline: (b) => ({ ...b, revisionSha: 'f'.repeat(40) }),
            }),
          },
        ];

        for (const testCase of invalidCases) {
          const boundary = makeFakeP3Boundary(async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify(testCase.observation),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          }));
          const report: P3MeasurementReport = await runP3WebMeasurementCheck({
            config: p3Config,
            boundary,
            browserExecutableInSandbox: FAKE_BROWSER_BIN,
            scratchBaseDir: scratchDir,
          });
          expect(report.classification.outcome, testCase.label).toBe('unknown');
          expect(report.classification.isTrustedPass, testCase.label).toBe(false);
          expect(report.classification.isRetainedProductFailure, testCase.label).toBe(false);
          expect(report.surfaces, testCase.label).toEqual([]);
          assertValidVerificationCheckResult(toCheckResult(report));
        }

        // Verify zero leaked host paths or secrets.
        const serializedNone = JSON.stringify(p3NoneReport);
        expect(serializedNone).not.toContain('/home/');
        expect(serializedNone).not.toContain(dir);
        expect(serializedNone).not.toContain(REPO_ROOT);
      } finally {
        chmodSync(p1Path, 0o600);
        chmodSync(p3Path, 0o600);
      }
    });
  });

  it('P3 end-to-end accepts slow finite cold-load runs without invented performance budgets and fails closed on scratch-in-checkout, pin mismatch, and fixture tampering', async () => {
    await withTempDir(async (dir) => {
      const scratchDir = join(dir, 'scratch');
      const fakeCheckout = join(dir, 'checkout');
      mkdirSync(scratchDir);
      mkdirSync(fakeCheckout);

      let launched = false;
      const slowGoodBoundary = makeFakeP3Boundary(async () => {
        launched = true;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(
            buildGoodObservation(config.baseline, 3, {
              timingScale: 1000,
            }),
          ),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });

      const config = createP3TrustedPackConfig({
        baselineId: BASELINE_ID,
        revisionSha: REVISION_SHA,
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: slowGoodBoundary,
        samplesPerSurface: 3,
      });

      const passReport = await runP3WebMeasurementCheck({
        config,
        boundary: slowGoodBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: scratchDir,
      });
      expect(launched).toBe(true);
      expect(passReport.classification.outcome).toBe('pass');
      expect(passReport.classification.reason).toBe('verified_pass');
      expect(passReport.classification.isTrustedPass).toBe(true);
      expect(passReport.surfaces).toHaveLength(3);
      expect(passReport.surfaces.every((s) => s.sampleCount === 3)).toBe(true);
      expect(passReport.surfaces[0]?.medianLoadEventEndMs).toBe(110_000);
      assertValidVerificationCheckResult(toCheckResult(passReport));

      const serializedPass = JSON.stringify(passReport);
      expect(serializedPass).not.toContain('/home/');
      expect(serializedPass).not.toContain(dir);
      expect(serializedPass).not.toContain(REPO_ROOT);
      expect(readdirSync(scratchDir)).toEqual([]);

      // Scratch inside checkout fails closed before creating files or launching.
      let neverLaunched = false;
      const neverBoundary = makeFakeP3Boundary(async () => {
        neverLaunched = true;
        throw new Error('must not be invoked');
      });
      const inCheckoutReport = await runP3WebMeasurementCheck({
        config,
        boundary: neverBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: fakeCheckout,
        checkoutRoots: [fakeCheckout],
      });
      expect(inCheckoutReport.classification.outcome).toBe('unavailable');
      expect(inCheckoutReport.classification.reason).toBe('sandbox_denied');
      expect(neverLaunched).toBe(false);
      expect(readdirSync(fakeCheckout)).toEqual([]);

      // Pin mismatch between config.baseline and manifest.inputs fails closed as unknown.
      const mismatchedConfig = {
        ...config,
        baseline: { ...config.baseline, baselineId: 'tampered-baseline' },
      };
      const mismatchReport = await runP3WebMeasurementCheck({
        config: mismatchedConfig,
        boundary: neverBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: scratchDir,
      });
      expect(mismatchReport.classification.outcome).toBe('unknown');
      expect(mismatchReport.classification.reason).toBe('contradictory_observation');
      expect(mismatchReport.classification.isTrustedPass).toBe(false);
      expect(neverLaunched).toBe(false);

      // Materialized site fixture tampered in-place during run -> fail closed unknown.
      const tamperBoundary = makeFakeP3Boundary(async (spec) => {
        const fixturePath = spec.readOnlyFiles?.[1];
        if (!fixturePath) throw new Error('expected materialized site fixture in readOnlyFiles');
        chmodSync(fixturePath, 0o600);
        writeFileSync(fixturePath, '{"tampered":true}', 'utf8');
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(buildGoodObservation(config.baseline, 3)),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const tamperReport = await runP3WebMeasurementCheck({
        config,
        boundary: tamperBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: scratchDir,
      });
      expect(tamperReport.classification.outcome).toBe('unknown');
      expect(tamperReport.classification.isTrustedPass).toBe(false);
      expect(tamperReport.surfaces).toEqual([]);
      expect(readdirSync(scratchDir)).toEqual([]);
      assertValidVerificationCheckResult(toCheckResult(tamperReport));
    });
  });

  it('snapshots immutable P3 config before launch against in-flight mutations and rejects mismatched baseline in probeP3WebMeasureReadiness', async () => {
    await withTempDir(async (dir) => {
      const scratchDir = join(dir, 'scratch');
      mkdirSync(scratchDir);

      let probeLaunched = false;
      const probeNeverBoundary = makeFakeP3Boundary(async () => {
        probeLaunched = true;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ ready: true, evidenceDigest: '9'.repeat(64) }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });

      const baseRevA = createP3TrustedPackConfig({
        baselineId: BASELINE_ID,
        revisionSha: SHA_A,
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: probeNeverBoundary,
        samplesPerSurface: 3,
      });
      const revB = createP3TrustedPackConfig({
        baselineId: BASELINE_ID,
        revisionSha: SHA_B,
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: probeNeverBoundary,
        samplesPerSurface: 3,
      });

      // probeP3WebMeasureReadiness must reject mismatched baseline config before launch/offer.
      const mismatchedProbeConfig = {
        ...baseRevA,
        baseline: { ...baseRevA.baseline, baselineId: 'mismatched-baseline' },
      };
      const mismatchedProbe = await probeP3WebMeasureReadiness(mismatchedProbeConfig, {
        scratchBaseDir: scratchDir,
      });
      expect(mismatchedProbe.status).toBe('unready');
      expect(mismatchedProbe.outcome).toBe('unavailable');
      expect(mismatchedProbe.reason).toBe('sandbox_denied');
      expect(probeLaunched).toBe(false);

      // 1. In-flight samplesPerSurface mutation (3 -> 2) with only indices 0,1 returned -> unknown.
      const samplesConfig = createMutableConfigCopy(baseRevA);
      const samplesBoundary = makeFakeP3Boundary(async () => {
        await Promise.resolve();
        samplesConfig.samplesPerSurface = 2;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(buildGoodObservation(baseRevA.baseline, 2)),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const samplesReport = await runP3WebMeasurementCheck({
        config: samplesConfig,
        boundary: samplesBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: scratchDir,
      });
      expect(samplesReport.classification.outcome).toBe('unknown');
      expect(samplesReport.classification.isTrustedPass).toBe(false);
      expect(samplesReport.requestedSamplesPerSurface).toBe(3);
      expect(samplesReport.surfaces).toEqual([]);

      // 2. In-flight requestedSurfaces mutation (3 -> 2) with missing surface -> unknown.
      const surfacesConfig = createMutableConfigCopy(baseRevA);
      const surfacesBoundary = makeFakeP3Boundary(async () => {
        await Promise.resolve();
        surfacesConfig.requestedSurfaces = ['surface-landing', 'surface-list'];
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(
            buildGoodObservation(baseRevA.baseline, 3, {
              mutateSamples: (samples) =>
                samples.filter((s) => s['surfaceId'] !== 'surface-detail'),
            }),
          ),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const surfacesReport = await runP3WebMeasurementCheck({
        config: surfacesConfig,
        boundary: surfacesBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: scratchDir,
      });
      expect(surfacesReport.classification.outcome).toBe('unknown');
      expect(surfacesReport.classification.isTrustedPass).toBe(false);
      expect(surfacesReport.requestedSurfaces).toEqual([
        'surface-landing',
        'surface-list',
        'surface-detail',
      ]);
      expect(surfacesReport.surfaces).toEqual([]);

      // 3. In-flight manifest swap (rev A -> valid rev B) must stay bound to rev A.
      const swapConfig = createMutableConfigCopy(baseRevA);
      const swapBoundary = makeFakeP3Boundary(async () => {
        await Promise.resolve();
        swapConfig.manifest = structuredClone(revB.manifest);
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(buildGoodObservation(baseRevA.baseline, 3)),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const swapReport = await runP3WebMeasurementCheck({
        config: swapConfig,
        boundary: swapBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: scratchDir,
      });
      expect(swapReport.classification.outcome).toBe('pass');
      expect(swapReport.profileDigest).toBe(baseRevA.manifest.profileDigest);
      expect(swapReport.inputsDigest).toBe(baseRevA.manifest.inputsDigest);
      expect(swapReport.baseline.revisionSha).toBe(SHA_A);

      // 4. In-flight nested manifest.inputs mutation must not affect snapshot evaluation.
      const nestedConfig = createMutableConfigCopy(baseRevA);
      const nestedBoundary = makeFakeP3Boundary(async () => {
        await Promise.resolve();
        const mutableInputs = nestedConfig.manifest.inputs as Record<string, unknown>;
        mutableInputs['revisionSha'] = SHA_B;
        const mutableSurfaces = mutableInputs['requestedSurfaces'] as string[];
        mutableSurfaces.pop();
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(buildGoodObservation(baseRevA.baseline, 3)),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const nestedReport = await runP3WebMeasurementCheck({
        config: nestedConfig,
        boundary: nestedBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: scratchDir,
      });
      expect(nestedReport.classification.outcome).toBe('pass');
      expect(nestedReport.profileDigest).toBe(baseRevA.manifest.profileDigest);
      expect(nestedReport.inputsDigest).toBe(baseRevA.manifest.inputsDigest);
      expect(nestedReport.baseline.revisionSha).toBe(SHA_A);
      expect(nestedReport.requestedSurfaces).toEqual([
        'surface-landing',
        'surface-list',
        'surface-detail',
      ]);
    });
  });

  it('checks pinned site fixture integrity on driver fixture_unavailable reply and preserves unavailable when truly missing', async () => {
    await withTempDir(async (dir) => {
      const scratchDir = join(dir, 'scratch');
      mkdirSync(scratchDir);

      const baseBoundary = makeFakeP3Boundary(async () => {
        throw new Error('unused');
      });
      const config = createP3TrustedPackConfig({
        baselineId: BASELINE_ID,
        revisionSha: SHA_A,
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        boundary: baseBoundary,
        samplesPerSurface: 3,
      });

      // Exact driver reply (`{ unavailable: true, reason: 'fixture_unavailable' }`) with tampered bytes -> unknown.
      const tamperedReplyBoundary = makeFakeP3Boundary(async (spec) => {
        const fixturePath = spec.readOnlyFiles?.[1];
        if (!fixturePath) throw new Error('expected materialized site fixture in readOnlyFiles');
        chmodSync(fixturePath, 0o600);
        writeFileSync(fixturePath, '{"tampered":true}', 'utf8');
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ unavailable: true, reason: 'fixture_unavailable' }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const tamperedReport = await runP3WebMeasurementCheck({
        config,
        boundary: tamperedReplyBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: scratchDir,
      });
      expect(tamperedReport.classification.outcome).toBe('unknown');
      expect(tamperedReport.classification.reason).toBe('contradictory_observation');
      expect(tamperedReport.classification.isTrustedPass).toBe(false);
      expect(tamperedReport.surfaces).toEqual([]);
      assertValidVerificationCheckResult(toCheckResult(tamperedReport));

      // Truly missing fixture with `{ unavailable: true, reason: 'fixture_unavailable' }` -> unavailable/fixture_unavailable.
      const missingReplyBoundary = makeFakeP3Boundary(async (spec) => {
        const fixturePath = spec.readOnlyFiles?.[1];
        if (!fixturePath) throw new Error('expected materialized site fixture in readOnlyFiles');
        chmodSync(fixturePath, 0o600);
        rmSync(fixturePath, { force: true });
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ unavailable: true, reason: 'fixture_unavailable' }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const missingReport = await runP3WebMeasurementCheck({
        config,
        boundary: missingReplyBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: scratchDir,
      });
      expect(missingReport.classification.outcome).toBe('unavailable');
      expect(missingReport.classification.reason).toBe('fixture_unavailable');
      expect(missingReport.surfaces).toEqual([]);

      // Untouched fixture with `{ unavailable: true, reason: 'fixture_unavailable' }` -> unavailable/fixture_unavailable.
      const untouchedReplyBoundary = makeFakeP3Boundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({ unavailable: true, reason: 'fixture_unavailable' }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));
      const untouchedReport = await runP3WebMeasurementCheck({
        config,
        boundary: untouchedReplyBoundary,
        browserExecutableInSandbox: FAKE_BROWSER_BIN,
        scratchBaseDir: scratchDir,
      });
      expect(untouchedReport.classification.outcome).toBe('unavailable');
      expect(untouchedReport.classification.reason).toBe('fixture_unavailable');
      expect(untouchedReport.surfaces).toEqual([]);
    });
  });
});

describe.runIf(process.env['POSTBOX_BROWSER_REAL_SMOKE'] === '1')(
  'combined explicitly gated real isolated browser smoke',
  () => {
    it('fails P3 closed on built-in network-none boundary and exercises P1 real Linux bwrap boundary without --no-sandbox', async () => {
      const smokeBin = process.env['POSTBOX_BROWSER_SMOKE_BIN'];
      const smokeVersion = process.env['POSTBOX_BROWSER_SMOKE_VERSION'];
      expect(typeof smokeBin === 'string' && smokeBin.length > 0 && existsSync(smokeBin)).toBe(
        true,
      );
      expect(typeof smokeVersion === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(smokeVersion)).toBe(
        true,
      );

      const browserBin = smokeBin!;
      const browserVersion = smokeVersion!;
      const runtimeDigest = computeBrowserRuntimeDigest(browserBin);
      const guestBin = `/browser-runtime/${browserBin.split('/').pop() ?? ''}`;

      await withTempDir(async (scratchBase) => {
        // 1. P3 must fail closed against #79 built-in network:'none' boundary.
        const noneBoundary = createLinuxCgroupBwrapBoundary(P3_DEFAULT_SANDBOX_BOUNDARY);
        const p3Config = createP3TrustedPackConfig({
          baselineId: 'smoke-p3-baseline',
          revisionSha: REVISION_SHA,
          browserVersion,
          browserRuntimeDigest: runtimeDigest,
          browserExecutableInSandbox: guestBin,
          boundary: noneBoundary,
          samplesPerSurface: 2,
        });
        const p3Probe = await probeP3WebMeasureReadiness(p3Config, {
          scratchBaseDir: scratchBase,
          checkoutRoots: [REPO_ROOT],
        });
        const p3Report = await runP3WebMeasurementCheck({
          config: p3Config,
          boundary: noneBoundary,
          browserExecutableInSandbox: guestBin,
          scratchBaseDir: scratchBase,
          checkoutRoots: [REPO_ROOT],
        });
        expect(p3Probe.status).toBe('unready');
        expect(p3Probe.outcome).toBe('unavailable');
        expect(p3Probe.reason).toBe('sandbox_denied');
        expect(p3Report.classification.outcome).toBe('unavailable');
        expect(p3Report.classification.reason).toBe('sandbox_denied');
        assertValidVerificationCheckResult(toCheckResult(p3Report));

        // 2. P1 runs inside real unweakened Linux bwrap boundary (no --no-sandbox).
        const p1Boundary = createLinuxBrowserBwrapBoundary(P1_DEFAULT_SANDBOX_BOUNDARY, {
          browserRuntimeDir: dirname(browserBin),
        });
        const p1Config = createP1TrustedPackConfig({
          fixtureName: 'fitting',
          browserVersion,
          browserRuntimeDigest: runtimeDigest,
          browserExecutableInSandbox: guestBin,
          boundary: p1Boundary,
        });
        const p1Probe = await probeP1BrowserReadiness(p1Config, {
          scratchBaseDir: scratchBase,
          checkoutRoots: [REPO_ROOT],
        });
        const p1Result = await runP1BrowserAcceptanceCheck({
          config: p1Config,
          boundary: p1Boundary,
          browserExecutableInSandbox: guestBin,
          scratchBaseDir: scratchBase,
          checkoutRoots: [REPO_ROOT],
        });
        assertValidVerificationCheckResult(toCheckResult(p1Result.report));

        if (p1Probe.status === 'ready') {
          expect(p1Result.report.classification.outcome).toBe('pass');
          expect(p1Result.report.classification.isTrustedPass).toBe(true);
        } else {
          expect(p1Probe.status).toBe('unready');
          expect(p1Probe.outcome).toBe('unavailable');
          expect(p1Probe.reason).toBe('sandbox_denied');
          expect(p1Result.report.classification.outcome).toBe('unavailable');
          expect(p1Result.report.classification.reason).toBe('sandbox_denied');
        }
      });
    });
  },
);
