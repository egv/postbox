import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  classifyP3Unavailable,
  evaluateP3ColdLoadEvidence,
  type P3BaselineIdentity,
  type P3ColdLoadSample,
} from '../../../verification-packs/browser/p3-evidence';
import {
  getP3SyntheticSiteFixture,
  materializeReadOnlyP3SiteFixture,
  verifyP3SiteFixtureDigests,
} from '../../../verification-packs/browser/p3-fixtures';

const CHECK_ID = 'browser.p3.cold-load';
const PROFILE_VERSION = '1.0.0';
const PROFILE_DIGEST = '1'.repeat(64);
const INPUTS_DIGEST = '2'.repeat(64);
const REVISION_SHA = 'a'.repeat(40);
const BROWSER_VERSION = '131.0.6778.0';
const RUNTIME_DIGEST = '3'.repeat(64);
const REQUESTED_SURFACES = ['surface-landing', 'surface-list', 'surface-detail'] as const;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-p3-fixtures-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeBaseline(overrides: Partial<P3BaselineIdentity> = {}): P3BaselineIdentity {
  const site = getP3SyntheticSiteFixture();
  return {
    baselineId: 'baseline-p3-synthetic-v1',
    revisionSha: REVISION_SHA,
    fixtureBundleDigest: site.bundleDigest,
    browserVersion: BROWSER_VERSION,
    browserRuntimeDigest: RUNTIME_DIGEST,
    isolationNetworkMode: 'loopback_isolated',
    ...overrides,
  };
}

function makeExpectedSurfaceDigests(): Record<string, string> {
  const site = getP3SyntheticSiteFixture();
  return Object.fromEntries(
    site.surfaces.map((surface) => [surface.surfaceId, surface.contentDigest]),
  );
}

function makeSamples(
  samplesPerSurface: number,
  options: {
    readonly loadMs?: (surfaceId: string, index: number) => number;
    readonly dclMs?: (surfaceId: string, index: number) => number;
    readonly fcpMs?: (surfaceId: string, index: number) => number | null;
    readonly mutateSample?: (sample: P3ColdLoadSample) => Record<string, unknown>;
  } = {},
): Record<string, unknown>[] {
  const digests = makeExpectedSurfaceDigests();
  const samples: Record<string, unknown>[] = [];
  for (const surfaceId of REQUESTED_SURFACES) {
    for (let sampleIndex = 0; sampleIndex < samplesPerSurface; sampleIndex += 1) {
      const domContentLoadedMs = options.dclMs
        ? options.dclMs(surfaceId, sampleIndex)
        : 120 + sampleIndex * 10;
      const loadEventEndMs = options.loadMs
        ? options.loadMs(surfaceId, sampleIndex)
        : domContentLoadedMs + 80;
      const firstContentfulPaintMs = options.fcpMs
        ? options.fcpMs(surfaceId, sampleIndex)
        : domContentLoadedMs - 10;
      const base: P3ColdLoadSample = {
        surfaceId,
        sampleIndex,
        coldContextIsolated: true,
        cacheDisabled: true,
        httpStatus: 200,
        navigationStartMs: 0,
        domContentLoadedMs,
        loadEventEndMs,
        firstContentfulPaintMs,
        transferBytes: 1024 + sampleIndex * 16,
        documentDigest: digests[surfaceId] ?? '0'.repeat(64),
      };
      samples.push(options.mutateSample ? options.mutateSample(base) : { ...base });
    }
  }
  return samples;
}

describe('P3 synthetic site fixtures', () => {
  it('exposes immutable self-contained landing, list, and detail surfaces with verified SHA-256 digests and zero external URLs', () => {
    const site = getP3SyntheticSiteFixture();
    expect(site.surfaces.map((s) => ({ surfaceId: s.surfaceId, routePath: s.routePath }))).toEqual([
      { surfaceId: 'surface-landing', routePath: '/' },
      { surfaceId: 'surface-list', routePath: '/list' },
      { surfaceId: 'surface-detail', routePath: '/detail' },
    ]);
    expect(Object.isFrozen(site)).toBe(true);
    expect(Object.isFrozen(site.surfaces)).toBe(true);
    expect(verifyP3SiteFixtureDigests(site)).toBe(true);

    for (const surface of site.surfaces) {
      expect(Object.isFrozen(surface)).toBe(true);
      expect(surface.contentDigest).toBe(sha256Hex(surface.html));
      expect(surface.html).not.toMatch(/https?:\/\//i);
      expect(surface.html).not.toMatch(/orobas/i);
      expect(surface.html).not.toContain('src="//');
      expect(surface.html).not.toContain('href="//');
    }

    // Tampered HTML or bundleDigest must fail timing-safe verification.
    expect(
      verifyP3SiteFixtureDigests({
        ...site,
        surfaces: [
          { ...site.surfaces[0]!, html: `${site.surfaces[0]!.html}<!-- tampered -->` },
          ...site.surfaces.slice(1),
        ],
      }),
    ).toBe(false);
    expect(verifyP3SiteFixtureDigests({ ...site, bundleDigest: 'f'.repeat(64) })).toBe(false);
  });

  it('materializes the canonical JSON site bundle read-only (0o444) and rejects symlink directories', () => {
    withTempDir((dir) => {
      const { filePath, site } = materializeReadOnlyP3SiteFixture(dir);
      try {
        expect(statSync(filePath).mode & 0o777).toBe(0o444);
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        expect(verifyP3SiteFixtureDigests(parsed)).toBe(true);
        expect(parsed).toEqual(site);
      } finally {
        chmodSync(filePath, 0o600);
      }

      const linkDir = join(dir, 'dir-link');
      symlinkSync(dir, linkDir);
      expect(() => materializeReadOnlyP3SiteFixture(linkDir)).toThrow();
    });
  });
});

describe('P3 cold-load evidence evaluation', () => {
  it('evaluateP3ColdLoadEvidence captures every requested surface, cold-load sample, and baseline identity without invented budgets, and fails closed when any sample or surface is missing', () => {
    const baseline = makeBaseline();
    const expectedSurfaceDigests = makeExpectedSurfaceDigests();

    // Valid slow timings (15_000+ ms) MUST still pass with no invented latency budgets.
    const report = evaluateP3ColdLoadEvidence({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline: baseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 3,
      observation: {
        trusted: true,
        baseline,
        samples: makeSamples(3, {
          dclMs: (_surfaceId, idx) => [14_000, 15_000, 16_000][idx] ?? 15_000,
          loadMs: (_surfaceId, idx) => [15_000, 15_500, 17_000][idx] ?? 15_500,
          fcpMs: (_surfaceId, idx) => (idx === 1 ? null : 12_000 + idx * 100),
        }),
      },
    });

    expect(report.classification.outcome).toBe('pass');
    expect(report.classification.reason).toBe('verified_pass');
    expect(report.classification.isTrustedPass).toBe(true);
    expect(report.classification.isRetainedProductFailure).toBe(false);
    expect(report.classification.isFailClosed).toBe(false);
    expect(report.baseline).toEqual(baseline);
    expect(report.requestedSurfaces).toEqual(REQUESTED_SURFACES);
    expect(report.requestedSamplesPerSurface).toBe(3);
    expect(report.surfaces).toHaveLength(3);
    for (const summary of report.surfaces) {
      expect(summary.sampleCount).toBe(3);
      expect(summary.medianDomContentLoadedMs).toBe(15_000);
      expect(summary.medianLoadEventEndMs).toBe(15_500);
      expect(summary.minLoadEventEndMs).toBe(15_000);
      expect(summary.maxLoadEventEndMs).toBe(17_000);
      expect(summary.samples.map((s) => s.sampleIndex)).toEqual([0, 1, 2]);
    }
    expect(report.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);

    // Missing surface fails closed.
    const missingSurfaceReport = evaluateP3ColdLoadEvidence({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline: baseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 3,
      observation: {
        trusted: true,
        baseline,
        samples: makeSamples(3).filter((s) => s['surfaceId'] !== 'surface-detail'),
      },
    });
    expect(missingSurfaceReport.classification.outcome).toBe('unknown');
    expect(missingSurfaceReport.classification.reason).toBe('missing_evidence');
    expect(missingSurfaceReport.classification.isTrustedPass).toBe(false);
    expect(missingSurfaceReport.classification.isFailClosed).toBe(true);
    expect(missingSurfaceReport.surfaces).toEqual([]);

    // Missing sample index fails closed.
    const missingSampleReport = evaluateP3ColdLoadEvidence({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline: baseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 3,
      observation: {
        trusted: true,
        baseline,
        samples: makeSamples(3).filter(
          (s) => !(s['surfaceId'] === 'surface-list' && s['sampleIndex'] === 1),
        ),
      },
    });
    expect(missingSampleReport.classification.outcome).toBe('unknown');
    expect(missingSampleReport.classification.reason).toBe('missing_evidence');
    expect(missingSampleReport.classification.isTrustedPass).toBe(false);
    expect(missingSampleReport.surfaces).toEqual([]);
  });

  it('computes even-count medians accurately and produces deterministic evidence digests independent of sample order', () => {
    const baseline = makeBaseline();
    const expectedSurfaceDigests = makeExpectedSurfaceDigests();
    const samples = makeSamples(2, {
      dclMs: (_surfaceId, idx) => (idx === 0 ? 100 : 200),
      loadMs: (_surfaceId, idx) => (idx === 0 ? 300 : 500),
    });

    const ordered = evaluateP3ColdLoadEvidence({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline: baseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 2,
      observation: { trusted: true, baseline, samples },
    });

    const reversed = evaluateP3ColdLoadEvidence({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline: baseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 2,
      observation: { trusted: true, baseline, samples: [...samples].reverse() },
    });

    expect(ordered.classification.outcome).toBe('pass');
    expect(ordered.surfaces[0]?.medianDomContentLoadedMs).toBe(150);
    expect(ordered.surfaces[0]?.medianLoadEventEndMs).toBe(400);
    expect(ordered.evidenceDigest).toBe(reversed.evidenceDigest);
  });

  it('fails closed as unknown on duplicate/extra samples, non-cold/cached loads, invalid timings, baseline mismatch, non-loopback network, and untrusted input', () => {
    const baseline = makeBaseline();
    const expectedSurfaceDigests = makeExpectedSurfaceDigests();

    const badCases: ReadonlyArray<{
      readonly label: string;
      readonly observation: unknown;
      readonly expectedReason?: string;
    }> = [
      {
        label: 'untrusted_observation',
        observation: { trusted: false, baseline, samples: makeSamples(2) },
        expectedReason: 'untrusted_observation',
      },
      {
        label: 'duplicate_sample_index',
        observation: {
          trusted: true,
          baseline,
          samples: [...makeSamples(2), makeSamples(1)[0]!],
        },
        expectedReason: 'contradictory_observation',
      },
      {
        label: 'unexpected_surface',
        observation: {
          trusted: true,
          baseline,
          samples: [...makeSamples(2), { ...makeSamples(1)[0]!, surfaceId: 'surface-extra' }],
        },
        expectedReason: 'contradictory_observation',
      },
      {
        label: 'warm_context',
        observation: {
          trusted: true,
          baseline,
          samples: makeSamples(2, {
            mutateSample: (s) =>
              s.surfaceId === 'surface-landing' && s.sampleIndex === 0
                ? { ...s, coldContextIsolated: false }
                : { ...s },
          }),
        },
        expectedReason: 'contradictory_observation',
      },
      {
        label: 'cache_enabled',
        observation: {
          trusted: true,
          baseline,
          samples: makeSamples(2, {
            mutateSample: (s) =>
              s.surfaceId === 'surface-list' && s.sampleIndex === 1
                ? { ...s, cacheDisabled: false }
                : { ...s },
          }),
        },
        expectedReason: 'contradictory_observation',
      },
      {
        label: 'nan_timing',
        observation: {
          trusted: true,
          baseline,
          samples: makeSamples(2, {
            mutateSample: (s) =>
              s.surfaceId === 'surface-detail' && s.sampleIndex === 0
                ? { ...s, domContentLoadedMs: Number.NaN }
                : { ...s },
          }),
        },
        expectedReason: 'contradictory_observation',
      },
      {
        label: 'negative_timing',
        observation: {
          trusted: true,
          baseline,
          samples: makeSamples(2, {
            mutateSample: (s) =>
              s.surfaceId === 'surface-detail' && s.sampleIndex === 0
                ? { ...s, navigationStartMs: -1 }
                : { ...s },
          }),
        },
        expectedReason: 'contradictory_observation',
      },
      {
        label: 'load_before_dcl',
        observation: {
          trusted: true,
          baseline,
          samples: makeSamples(2, {
            mutateSample: (s) =>
              s.surfaceId === 'surface-landing' && s.sampleIndex === 1
                ? { ...s, domContentLoadedMs: 250, loadEventEndMs: 200 }
                : { ...s },
          }),
        },
        expectedReason: 'contradictory_observation',
      },
      {
        label: 'zero_transfer_bytes',
        observation: {
          trusted: true,
          baseline,
          samples: makeSamples(2, {
            mutateSample: (s) =>
              s.surfaceId === 'surface-landing' && s.sampleIndex === 0
                ? { ...s, transferBytes: 0 }
                : { ...s },
          }),
        },
        expectedReason: 'contradictory_observation',
      },
      {
        label: 'baseline_revision_mismatch',
        observation: {
          trusted: true,
          baseline: { ...baseline, revisionSha: 'b'.repeat(40) },
          samples: makeSamples(2),
        },
        expectedReason: 'contradictory_observation',
      },
      {
        label: 'baseline_bundle_mismatch',
        observation: {
          trusted: true,
          baseline: { ...baseline, fixtureBundleDigest: 'f'.repeat(64) },
          samples: makeSamples(2),
        },
        expectedReason: 'contradictory_observation',
      },
      {
        label: 'non_loopback_network_none',
        observation: {
          trusted: true,
          baseline: { ...baseline, isolationNetworkMode: 'none' },
          samples: makeSamples(2),
        },
        expectedReason: 'contradictory_observation',
      },
      {
        label: 'non_loopback_network_host',
        observation: {
          trusted: true,
          baseline: { ...baseline, isolationNetworkMode: 'host' },
          samples: makeSamples(2),
        },
        expectedReason: 'contradictory_observation',
      },
      {
        label: 'unexpected_observation_key',
        observation: {
          trusted: true,
          baseline,
          samples: makeSamples(2),
          extra: true,
        },
        expectedReason: 'contradictory_observation',
      },
    ];

    for (const testCase of badCases) {
      const report = evaluateP3ColdLoadEvidence({
        checkId: CHECK_ID,
        profileVersion: PROFILE_VERSION,
        profileDigest: PROFILE_DIGEST,
        inputsDigest: INPUTS_DIGEST,
        expectedBaseline: baseline,
        expectedSurfaceDigests,
        requestedSurfaces: REQUESTED_SURFACES,
        requestedSamplesPerSurface: 2,
        observation: testCase.observation,
      });
      expect(report.classification.outcome, testCase.label).toBe('unknown');
      if (testCase.expectedReason) {
        expect(report.classification.reason, testCase.label).toBe(testCase.expectedReason);
      }
      expect(report.classification.isTrustedPass, testCase.label).toBe(false);
      expect(report.classification.isFailClosed, testCase.label).toBe(true);
      expect(report.surfaces, testCase.label).toEqual([]);
    }
  });

  it('classifies HTTP 500 or document digest mismatch on a healthy capture as assertion_failure', () => {
    const baseline = makeBaseline();
    const expectedSurfaceDigests = makeExpectedSurfaceDigests();

    const http500Report = evaluateP3ColdLoadEvidence({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline: baseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 2,
      observation: {
        trusted: true,
        baseline,
        samples: makeSamples(2, {
          mutateSample: (s) =>
            s.surfaceId === 'surface-list' && s.sampleIndex === 0
              ? { ...s, httpStatus: 500 }
              : { ...s },
        }),
      },
    });
    expect(http500Report.classification.outcome).toBe('assertion_failure');
    expect(http500Report.classification.reason).toBe('contract_or_output_mismatch');
    expect(http500Report.classification.isRetainedProductFailure).toBe(true);
    expect(http500Report.classification.isTrustedPass).toBe(false);
    expect(http500Report.surfaces).toHaveLength(3);

    const digestMismatchReport = evaluateP3ColdLoadEvidence({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline: baseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 2,
      observation: {
        trusted: true,
        baseline,
        samples: makeSamples(2, {
          mutateSample: (s) =>
            s.surfaceId === 'surface-detail' && s.sampleIndex === 1
              ? { ...s, documentDigest: 'e'.repeat(64) }
              : { ...s },
        }),
      },
    });
    expect(digestMismatchReport.classification.outcome).toBe('assertion_failure');
    expect(digestMismatchReport.classification.reason).toBe('contract_or_output_mismatch');
    expect(digestMismatchReport.classification.isRetainedProductFailure).toBe(true);
    expect(digestMismatchReport.classification.isTrustedPass).toBe(false);
    expect(digestMismatchReport.surfaces).toHaveLength(3);
  });

  it('classifies unavailable browser or unsupported isolated-loopback boundary strictly as unavailable with zero fabricated samples', () => {
    const baseline = makeBaseline();
    const report = classifyP3Unavailable({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline: baseline,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 3,
      reason: 'sandbox_denied',
    });

    expect(report.classification.outcome).toBe('unavailable');
    expect(report.classification.reason).toBe('sandbox_denied');
    expect(report.classification.isRetryableUnavailable).toBe(true);
    expect(report.classification.isRetainedProductFailure).toBe(false);
    expect(report.classification.isTrustedPass).toBe(false);
    expect(report.surfaces).toEqual([]);
    expect(report.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
  });
  it('snapshots immutable baseline identities across pass, unknown, and unavailable reports', () => {
    const expectedBaseline = makeBaseline();
    const observedBaseline = makeBaseline();
    const expectedSurfaceDigests = makeExpectedSurfaceDigests();
    const originalRevision = expectedBaseline.revisionSha;

    const passReport = evaluateP3ColdLoadEvidence({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 2,
      observation: {
        trusted: true,
        baseline: observedBaseline,
        samples: makeSamples(2),
      },
    });
    const unknownReport = evaluateP3ColdLoadEvidence({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 2,
      observation: { trusted: false, baseline: observedBaseline, samples: [] },
    });
    const unavailableReport = classifyP3Unavailable({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 2,
      reason: 'runtime_unavailable',
    });

    // Mutate caller-owned objects after evaluation (must not affect issued reports).
    const mutableObserved = observedBaseline as {
      revisionSha: string;
      isolationNetworkMode: string;
    };
    mutableObserved.revisionSha = 'f'.repeat(40);
    mutableObserved.isolationNetworkMode = 'host';
    const mutableExpected = expectedBaseline as {
      revisionSha: string;
      isolationNetworkMode: string;
    };
    mutableExpected.revisionSha = 'e'.repeat(40);
    mutableExpected.isolationNetworkMode = 'none';

    for (const report of [passReport, unknownReport, unavailableReport]) {
      expect(Object.isFrozen(report.baseline)).toBe(true);
      expect(report.baseline.revisionSha).toBe(originalRevision);
      expect(report.baseline.isolationNetworkMode).toBe('loopback_isolated');
    }
    expect(passReport.classification.isTrustedPass).toBe(true);
  });

  it('computes overflow-safe even-count medians for Number.MAX_VALUE and enforces navigationStartMs ordering', () => {
    const baseline = makeBaseline();
    const expectedSurfaceDigests = makeExpectedSurfaceDigests();

    const maxValueReport = evaluateP3ColdLoadEvidence({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline: baseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 2,
      observation: {
        trusted: true,
        baseline,
        samples: makeSamples(2, {
          dclMs: () => Number.MAX_VALUE,
          loadMs: () => Number.MAX_VALUE,
          fcpMs: () => Number.MAX_VALUE,
        }),
      },
    });

    expect(maxValueReport.classification.outcome).toBe('pass');
    expect(maxValueReport.surfaces[0]?.medianDomContentLoadedMs).toBe(Number.MAX_VALUE);
    expect(maxValueReport.surfaces[0]?.medianLoadEventEndMs).toBe(Number.MAX_VALUE);
    expect(Number.isFinite(maxValueReport.surfaces[0]?.medianLoadEventEndMs)).toBe(true);
    const serialized = JSON.parse(JSON.stringify(maxValueReport)) as {
      surfaces: Array<{ medianDomContentLoadedMs: number; medianLoadEventEndMs: number }>;
    };
    expect(serialized.surfaces[0]?.medianDomContentLoadedMs).toBe(Number.MAX_VALUE);
    expect(serialized.surfaces[0]?.medianLoadEventEndMs).toBe(Number.MAX_VALUE);

    const outOfOrderReport = evaluateP3ColdLoadEvidence({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedBaseline: baseline,
      expectedSurfaceDigests,
      requestedSurfaces: REQUESTED_SURFACES,
      requestedSamplesPerSurface: 2,
      observation: {
        trusted: true,
        baseline,
        samples: makeSamples(2, {
          mutateSample: (s) =>
            s.surfaceId === 'surface-landing' && s.sampleIndex === 0
              ? {
                  ...s,
                  navigationStartMs: 30_000,
                  domContentLoadedMs: 1_000,
                  loadEventEndMs: 20_000,
                }
              : { ...s },
        }),
      },
    });
    expect(outOfOrderReport.classification.outcome).toBe('unknown');
    expect(outOfOrderReport.classification.reason).toBe('contradictory_observation');
  });
});
