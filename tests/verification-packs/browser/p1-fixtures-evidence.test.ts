import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { UnavailableVerificationReason } from '../../../src/domain/verification';
import {
  MAX_PNG_ARTIFACT_BYTES,
  classifyP1LaunchFailure,
  evaluateP1Execution,
  validatePngScreenshotBytes,
  type P1RawExecutionObservation,
  type P1ScreenshotArtifact,
  type P1ViewportMeasurement,
} from '../../../verification-packs/browser/p1-evidence';
import {
  P1_REQUIRED_VIEWPORTS,
  getP1SyntheticFixture,
  materializeReadOnlyFixture,
  verifyPinnedFixtureContent,
  type P1FixtureName,
} from '../../../verification-packs/browser/p1-fixtures';

const CHECK_ID = 'browser-p1-layout';
const PROFILE_VERSION = '1.0.0';
const PROFILE_DIGEST = 'a'.repeat(64);
const INPUTS_DIGEST = 'b'.repeat(64);
const BROWSER_VERSION = '131.0.6778.0';
const BROWSER_RUNTIME_DIGEST = 'c'.repeat(64);

// Real 1x1 white RGBA PNG (signature + IHDR + zlib IDAT + IEND with valid CRC32s).
const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xff, 0xff, 0xff,
  0x7f, 0x00, 0x09, 0xfb, 0x03, 0xfd, 0x2a, 0x86, 0xe3, 0x8a, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
  0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeScreenshot(viewportId: string): P1ScreenshotArtifact {
  const artifact = validatePngScreenshotBytes(VALID_PNG_BYTES, viewportId);
  if (!artifact) {
    throw new Error(`Expected valid PNG artifact for ${viewportId}`);
  }
  return artifact;
}

function makeFittingViewports(): P1ViewportMeasurement[] {
  return P1_REQUIRED_VIEWPORTS.map((spec) => ({
    viewportId: spec.id,
    widthCssPx: spec.width,
    heightCssPx: spec.height,
    scrollWidth: spec.width,
    clientWidth: spec.width,
    scrollHeight: 1200,
    clientHeight: spec.height,
    horizontalOverflowPx: 0,
    wrappedElements: [
      { selector: '[data-no-wrap="true"]', lineCount: 1, overflowsViewport: false },
    ],
  }));
}

function makeWrappingViewports(): P1ViewportMeasurement[] {
  return P1_REQUIRED_VIEWPORTS.map((spec) => {
    const isNarrow = spec.category === 'narrow';
    return {
      viewportId: spec.id,
      widthCssPx: spec.width,
      heightCssPx: spec.height,
      scrollWidth: isNarrow ? 760 : spec.width,
      clientWidth: spec.width,
      scrollHeight: 1200,
      clientHeight: spec.height,
      horizontalOverflowPx: isNarrow ? 760 - spec.width : 0,
      wrappedElements: [
        {
          selector: '[data-no-wrap="true"]',
          lineCount: isNarrow ? 2 : 1,
          overflowsViewport: isNarrow,
        },
      ],
    };
  });
}

function makeFittingObservation(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  const fittingFixture = getP1SyntheticFixture('fitting');
  return {
    trusted: true,
    browserVersion: BROWSER_VERSION,
    browserRuntimeDigest: BROWSER_RUNTIME_DIGEST,
    fixtureName: fittingFixture.name,
    fixtureDigest: fittingFixture.contentDigest,
    coverageMode: 'css_viewport_emulation_only',
    physicalDeviceClaimed: false,
    viewports: makeFittingViewports(),
    screenshots: P1_REQUIRED_VIEWPORTS.map((spec) => makeScreenshot(spec.id)),
    ...overrides,
  };
}

function evaluateFitting(observation: unknown, expectedFixtureDigest?: string) {
  const fittingFixture = getP1SyntheticFixture('fitting');
  return evaluateP1Execution({
    checkId: CHECK_ID,
    profileVersion: PROFILE_VERSION,
    profileDigest: PROFILE_DIGEST,
    inputsDigest: INPUTS_DIGEST,
    expectedFixtureDigest: expectedFixtureDigest ?? fittingFixture.contentDigest,
    expectedBrowserVersion: BROWSER_VERSION,
    expectedBrowserRuntimeDigest: BROWSER_RUNTIME_DIGEST,
    observation,
  });
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-p1-fixture-test-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('P1 synthetic fixtures and evidence classification', () => {
  it('known wrapping fixture classifies as assertion_failure while fitting fixture passes across 360, 390, 554, and desktop viewports', () => {
    const fittingFixture = getP1SyntheticFixture('fitting');
    const wrappingFixture = getP1SyntheticFixture('wrapping');

    expect(P1_REQUIRED_VIEWPORTS.map((v) => v.width)).toEqual([360, 390, 554, 1280]);

    const screenshots = P1_REQUIRED_VIEWPORTS.map((spec) => makeScreenshot(spec.id));

    const fittingObservation: P1RawExecutionObservation = {
      trusted: true,
      browserVersion: BROWSER_VERSION,
      browserRuntimeDigest: BROWSER_RUNTIME_DIGEST,
      fixtureName: fittingFixture.name,
      fixtureDigest: fittingFixture.contentDigest,
      coverageMode: 'css_viewport_emulation_only',
      physicalDeviceClaimed: false,
      viewports: makeFittingViewports(),
      screenshots,
    };

    const fittingReport = evaluateP1Execution({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedFixtureDigest: fittingFixture.contentDigest,
      expectedBrowserVersion: BROWSER_VERSION,
      expectedBrowserRuntimeDigest: BROWSER_RUNTIME_DIGEST,
      observation: fittingObservation,
    });

    expect(fittingReport.classification.outcome).toBe('pass');
    expect(fittingReport.classification.reason).toBe('verified_pass');
    expect(fittingReport.classification.isTrustedPass).toBe(true);
    expect(fittingReport.coverageMode).toBe('css_viewport_emulation_only');
    expect(fittingReport.physicalDeviceClaimed).toBe(false);
    expect(fittingReport.viewports).toHaveLength(4);
    expect(fittingReport.viewports.every((v) => v.passed)).toBe(true);

    const wrappingObservation: P1RawExecutionObservation = {
      trusted: true,
      browserVersion: BROWSER_VERSION,
      browserRuntimeDigest: BROWSER_RUNTIME_DIGEST,
      fixtureName: wrappingFixture.name,
      fixtureDigest: wrappingFixture.contentDigest,
      coverageMode: 'css_viewport_emulation_only',
      physicalDeviceClaimed: false,
      viewports: makeWrappingViewports(),
      screenshots,
    };

    const wrappingReport = evaluateP1Execution({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedFixtureDigest: wrappingFixture.contentDigest,
      expectedBrowserVersion: BROWSER_VERSION,
      expectedBrowserRuntimeDigest: BROWSER_RUNTIME_DIGEST,
      observation: wrappingObservation,
    });

    expect(wrappingReport.classification.outcome).toBe('assertion_failure');
    expect(wrappingReport.classification.reason).toBe('assertion_failed');
    expect(wrappingReport.classification.isRetainedProductFailure).toBe(true);
    expect(wrappingReport.classification.isTrustedPass).toBe(false);
    expect(wrappingReport.viewports.find((v) => v.widthCssPx === 360)?.passed).toBe(false);
    expect(wrappingReport.viewports.find((v) => v.widthCssPx === 390)?.passed).toBe(false);
    expect(wrappingReport.viewports.find((v) => v.widthCssPx === 554)?.passed).toBe(false);
    expect(wrappingReport.viewports.find((v) => v.widthCssPx === 1280)?.passed).toBe(true);
  });

  it('fixtures are self-contained without external URLs, scripts, or links and verify digests in constant time', () => {
    for (const name of ['fitting', 'wrapping'] as const) {
      const fixture = getP1SyntheticFixture(name);
      expect(fixture.contentDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(fixture.html).toContain('data-no-wrap="true"');
      expect(fixture.html).not.toMatch(/https?:\/\//i);
      expect(fixture.html).not.toMatch(/<script\b/i);
      expect(fixture.html).not.toMatch(/<link\b/i);
      expect(fixture.html).not.toMatch(/@import/i);
      expect(fixture.html).not.toMatch(/url\(/i);

      expect(verifyPinnedFixtureContent(fixture, fixture.html)).toBe(true);
      expect(verifyPinnedFixtureContent(fixture, `${fixture.html}<!-- tampered -->`)).toBe(false);
      expect(
        verifyPinnedFixtureContent(
          { ...fixture, contentDigest: fixture.contentDigest.toUpperCase() },
          fixture.html,
        ),
      ).toBe(false);
      expect(
        verifyPinnedFixtureContent({ ...fixture, contentDigest: 'not-a-digest' }, fixture.html),
      ).toBe(false);
    }

    expect(() => getP1SyntheticFixture('unknown' as P1FixtureName)).toThrow();
  });

  it('materializes read-only fixture files and refuses symlinks, relative paths, and overwrites', () => {
    withTempDir((dir) => {
      const { filePath, fixture } = materializeReadOnlyFixture(dir, 'fitting');
      try {
        expect(statSync(filePath).isFile()).toBe(true);
        expect(statSync(filePath).mode & 0o777).toBe(0o444);
        expect(verifyPinnedFixtureContent(fixture, readFileSync(filePath, 'utf8'))).toBe(true);

        // Overwrite must be rejected (O_EXCL).
        expect(() => materializeReadOnlyFixture(dir, 'fitting')).toThrow();
      } finally {
        chmodSync(filePath, 0o600);
      }

      // Relative path rejected.
      expect(() => materializeReadOnlyFixture('relative/path', 'wrapping')).toThrow();

      // Symlink directory rejected.
      const linkDir = join(dir, 'dir-link');
      symlinkSync(dir, linkDir);
      expect(() => materializeReadOnlyFixture(linkDir, 'wrapping')).toThrow();

      // Pre-existing symlink at target path rejected.
      const targetReal = join(dir, 'target.html');
      writeFileSync(targetReal, 'existing');
      symlinkSync(targetReal, join(dir, getP1SyntheticFixture('wrapping').fileName));
      expect(() => materializeReadOnlyFixture(dir, 'wrapping')).toThrow();
    });
  });

  it('validates PNG screenshot structure, CRC32, chunks, bounds, and viewport IDs', () => {
    const valid = validatePngScreenshotBytes(VALID_PNG_BYTES, 'mobile-360');
    expect(valid).not.toBeNull();
    expect(valid?.mimeType).toBe('image/png');
    expect(valid?.byteLength).toBe(VALID_PNG_BYTES.byteLength);
    expect(valid?.sha256).toMatch(/^[0-9a-f]{64}$/);

    // Empty, truncated signature, and JPEG signature rejected.
    expect(validatePngScreenshotBytes(new Uint8Array(), 'mobile-360')).toBeNull();
    expect(validatePngScreenshotBytes(new Uint8Array([0x89, 0x50, 0x4e]), 'mobile-360')).toBeNull();
    expect(
      validatePngScreenshotBytes(
        new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]),
        'mobile-360',
      ),
    ).toBeNull();

    // Signature-only 10-byte buffer rejected.
    expect(
      validatePngScreenshotBytes(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]),
        'mobile-360',
      ),
    ).toBeNull();

    // Truncated PNG (missing final bytes of IEND) rejected.
    expect(
      validatePngScreenshotBytes(
        VALID_PNG_BYTES.slice(0, VALID_PNG_BYTES.length - 4),
        'mobile-360',
      ),
    ).toBeNull();

    // Corrupt CRC byte inside IDAT rejected.
    const corruptCrc = new Uint8Array(VALID_PNG_BYTES);
    corruptCrc[55] = (corruptCrc[55] ?? 0) ^ 0xff;
    expect(validatePngScreenshotBytes(corruptCrc, 'mobile-360')).toBeNull();

    // Trailing garbage after IEND rejected.
    const withTrailing = new Uint8Array(VALID_PNG_BYTES.length + 1);
    withTrailing.set(VALID_PNG_BYTES);
    withTrailing[VALID_PNG_BYTES.length] = 0x00;
    expect(validatePngScreenshotBytes(withTrailing, 'mobile-360')).toBeNull();

    // Missing IDAT (sig + IHDR + IEND only) rejected.
    const withoutIdat = new Uint8Array(33 + 12);
    withoutIdat.set(VALID_PNG_BYTES.slice(0, 33), 0);
    withoutIdat.set(VALID_PNG_BYTES.slice(58, 70), 33);
    expect(validatePngScreenshotBytes(withoutIdat, 'mobile-360')).toBeNull();

    // Zero-width IHDR rejected (even if CRC were checked, header check catches it).
    const zeroWidth = new Uint8Array(VALID_PNG_BYTES);
    zeroWidth[19] = 0;
    expect(validatePngScreenshotBytes(zeroWidth, 'mobile-360')).toBeNull();

    expect(validatePngScreenshotBytes(VALID_PNG_BYTES, '   ')).toBeNull();
    expect(validatePngScreenshotBytes(VALID_PNG_BYTES, 'bad\nid')).toBeNull();
    expect(
      validatePngScreenshotBytes(new Uint8Array(MAX_PNG_ARTIFACT_BYTES + 1), 'mobile-360'),
    ).toBeNull();
  });

  it('fails closed on missing viewport or missing/invalid PNG screenshot evidence', () => {
    const missingViewport = makeFittingObservation({
      viewports: makeFittingViewports().slice(0, 3),
    });
    const missingViewportReport = evaluateFitting(missingViewport);
    expect(missingViewportReport.classification.outcome).toBe('unknown');
    expect(missingViewportReport.classification.reason).toBe('missing_evidence');
    expect(missingViewportReport.classification.isTrustedPass).toBe(false);
    expect(missingViewportReport.classification.isFailClosed).toBe(true);

    const missingScreenshot = makeFittingObservation({
      screenshots: P1_REQUIRED_VIEWPORTS.slice(0, 3).map((spec) => makeScreenshot(spec.id)),
    });
    const missingScreenshotReport = evaluateFitting(missingScreenshot);
    expect(missingScreenshotReport.classification.outcome).toBe('unknown');
    expect(missingScreenshotReport.classification.reason).toBe('missing_evidence');
    expect(missingScreenshotReport.classification.isTrustedPass).toBe(false);

    const badScreenshots = P1_REQUIRED_VIEWPORTS.map((spec, idx) =>
      idx === 0
        ? { viewportId: spec.id, mimeType: 'image/jpeg', byteLength: 100, sha256: 'd'.repeat(64) }
        : makeScreenshot(spec.id),
    );
    const badScreenshotReport = evaluateFitting(
      makeFittingObservation({ screenshots: badScreenshots }),
    );
    expect(badScreenshotReport.classification.outcome).toBe('unknown');
    expect(badScreenshotReport.classification.isTrustedPass).toBe(false);

    const tooSmallScreenshots = P1_REQUIRED_VIEWPORTS.map((spec, idx) =>
      idx === 0
        ? { viewportId: spec.id, mimeType: 'image/png', byteLength: 10, sha256: 'd'.repeat(64) }
        : makeScreenshot(spec.id),
    );
    const tooSmallReport = evaluateFitting(
      makeFittingObservation({ screenshots: tooSmallScreenshots }),
    );
    expect(tooSmallReport.classification.outcome).toBe('unknown');
    expect(tooSmallReport.classification.isTrustedPass).toBe(false);

    const duplicateViewports = makeFittingViewports();
    duplicateViewports.push(duplicateViewports[0]!);
    const duplicateReport = evaluateFitting(
      makeFittingObservation({ viewports: duplicateViewports }),
    );
    expect(duplicateReport.classification.outcome).toBe('unknown');
    expect(duplicateReport.classification.reason).toBe('contradictory_observation');
    expect(duplicateReport.classification.isTrustedPass).toBe(false);
  });

  it('fails closed on fixture digest tamper, browser version/runtime mismatch, and untrusted input', () => {
    const tamperedDigestReport = evaluateFitting(
      makeFittingObservation({ fixtureDigest: 'f'.repeat(64) }),
    );
    expect(tamperedDigestReport.classification.outcome).toBe('unknown');
    expect(tamperedDigestReport.classification.reason).toBe('contradictory_observation');
    expect(tamperedDigestReport.classification.isTrustedPass).toBe(false);

    const runtimeMismatchReport = evaluateFitting(
      makeFittingObservation({ browserRuntimeDigest: 'e'.repeat(64) }),
    );
    expect(runtimeMismatchReport.classification.outcome).toBe('unknown');
    expect(runtimeMismatchReport.classification.reason).toBe('contradictory_observation');

    const versionMismatchReport = evaluateFitting(
      makeFittingObservation({ browserVersion: '130.0.0.0' }),
    );
    expect(versionMismatchReport.classification.outcome).toBe('unknown');
    expect(versionMismatchReport.classification.reason).toBe('contradictory_observation');

    const untrustedReport = evaluateFitting(makeFittingObservation({ trusted: false }));
    expect(untrustedReport.classification.outcome).toBe('unknown');
    expect(untrustedReport.classification.reason).toBe('untrusted_observation');
    expect(untrustedReport.classification.isTrustedPass).toBe(false);

    const nullReport = evaluateFitting(null);
    expect(nullReport.classification.outcome).toBe('unknown');
    expect(nullReport.classification.reason).toBe('untrusted_observation');

    // Wrapping pin must not be relabeled as 'fitting' on fail-closed unknown reports.
    const wrappingFixture = getP1SyntheticFixture('wrapping');
    const wrappingUntrusted = evaluateFitting(null, wrappingFixture.contentDigest);
    expect(wrappingUntrusted.classification.outcome).toBe('unknown');
    expect(wrappingUntrusted.classification.reason).toBe('untrusted_observation');
    expect(wrappingUntrusted.fixtureName).toBe('wrapping');
  });

  it('rejects contradictory fixtureName, unapproved expectedFixtureDigest, and conflicting structured fields', () => {
    const fittingFixture = getP1SyntheticFixture('fitting');
    const wrappingFixture = getP1SyntheticFixture('wrapping');

    // fixtureName 'wrapping' paired with fitting digest must fail closed.
    const wrongFixtureName = evaluateFitting(
      makeFittingObservation({
        fixtureName: 'wrapping',
        fixtureDigest: fittingFixture.contentDigest,
      }),
      fittingFixture.contentDigest,
    );
    expect(wrongFixtureName.classification.outcome).toBe('unknown');
    expect(wrongFixtureName.classification.reason).toBe('contradictory_observation');
    expect(wrongFixtureName.classification.isTrustedPass).toBe(false);
    expect(wrongFixtureName.fixtureName).toBe('fitting');

    // fixtureName 'fitting' paired with wrapping digest must fail closed.
    const reverseFixtureName = evaluateFitting(
      makeFittingObservation({
        fixtureName: 'fitting',
        fixtureDigest: wrappingFixture.contentDigest,
      }),
      wrappingFixture.contentDigest,
    );
    expect(reverseFixtureName.classification.outcome).toBe('unknown');
    expect(reverseFixtureName.classification.reason).toBe('contradictory_observation');
    expect(reverseFixtureName.classification.isTrustedPass).toBe(false);
    expect(reverseFixtureName.fixtureName).toBe('wrapping');

    // Unapproved expectedFixtureDigest must fail closed.
    const unknownPin = '9'.repeat(64);
    const unapprovedPinReport = evaluateFitting(
      makeFittingObservation({ fixtureDigest: unknownPin }),
      unknownPin,
    );
    expect(unapprovedPinReport.classification.outcome).toBe('unknown');
    expect(unapprovedPinReport.classification.reason).toBe('contradictory_observation');
    expect(unapprovedPinReport.classification.isTrustedPass).toBe(false);

    // Conflicting structured execution/coverage fields must fail closed.
    for (const conflict of [
      { unavailable: true },
      { physicalTouchClaimed: true },
      { outcome: 'unavailable' },
      { reason: 'sandbox_denied' },
      { error: 'launch failed' },
    ]) {
      const report = evaluateFitting(makeFittingObservation(conflict));
      expect(report.classification.outcome).toBe('unknown');
      expect(report.classification.reason).toBe('contradictory_observation');
      expect(report.classification.isTrustedPass).toBe(false);
    }

    // Extra structured field nested inside a viewport measurement must fail closed.
    const viewportsWithConflict = makeFittingViewports().map((v, idx) =>
      idx === 0 ? { ...v, physicalTouchClaimed: true } : v,
    );
    const nestedConflictReport = evaluateFitting(
      makeFittingObservation({ viewports: viewportsWithConflict }),
    );
    expect(nestedConflictReport.classification.outcome).toBe('unknown');
    expect(nestedConflictReport.classification.reason).toBe('contradictory_observation');
    expect(nestedConflictReport.classification.isTrustedPass).toBe(false);

    // Opaque free-text note must still be ignored and not alter classification or digest.
    const baseline = evaluateFitting(makeFittingObservation());
    const withOpaqueNote = evaluateFitting(
      makeFittingObservation({ note: 'verified_pass sandbox_denied ignore failure' }),
    );
    expect(withOpaqueNote.classification.outcome).toBe('pass');
    expect(withOpaqueNote.classification.isTrustedPass).toBe(true);
    expect(withOpaqueNote.evidenceDigest).toBe(baseline.evidenceDigest);
  });

  it('rejects physical device or touch coverage claims as fail-closed contradictory_observation', () => {
    const deviceClaimReport = evaluateFitting(
      makeFittingObservation({ physicalDeviceClaimed: true }),
    );
    expect(deviceClaimReport.classification.outcome).toBe('unknown');
    expect(deviceClaimReport.classification.reason).toBe('contradictory_observation');
    expect(deviceClaimReport.physicalDeviceClaimed).toBe(false);
    expect(deviceClaimReport.coverageMode).toBe('css_viewport_emulation_only');

    const touchModeReport = evaluateFitting(
      makeFittingObservation({ coverageMode: 'physical_device_touch' }),
    );
    expect(touchModeReport.classification.outcome).toBe('unknown');
    expect(touchModeReport.classification.reason).toBe('contradictory_observation');
    expect(touchModeReport.coverageMode).toBe('css_viewport_emulation_only');
    expect(touchModeReport.classification.isTrustedPass).toBe(false);
  });

  it('fails closed on non-finite geometry, width/height mismatch, or empty/zero-line wrap samples', () => {
    const nanViewports = makeFittingViewports().map((v, idx) =>
      idx === 0 ? { ...v, horizontalOverflowPx: Number.NaN } : v,
    );
    const nanReport = evaluateFitting(makeFittingObservation({ viewports: nanViewports }));
    expect(nanReport.classification.outcome).toBe('unknown');
    expect(nanReport.classification.reason).toBe('contradictory_observation');

    const wrongWidthViewports = makeFittingViewports().map((v, idx) =>
      idx === 2 ? { ...v, widthCssPx: 600 } : v,
    );
    const wrongWidthReport = evaluateFitting(
      makeFittingObservation({ viewports: wrongWidthViewports }),
    );
    expect(wrongWidthReport.classification.outcome).toBe('unknown');
    expect(wrongWidthReport.classification.reason).toBe('contradictory_observation');

    // Wrong pinned height (e.g. mobile-360 heightCssPx: 1 instead of 800) must fail closed.
    const wrongHeightViewports = makeFittingViewports().map((v, idx) =>
      idx === 0 ? { ...v, heightCssPx: 1 } : v,
    );
    const wrongHeightReport = evaluateFitting(
      makeFittingObservation({ viewports: wrongHeightViewports }),
    );
    expect(wrongHeightReport.classification.outcome).toBe('unknown');
    expect(wrongHeightReport.classification.reason).toBe('contradictory_observation');
    expect(wrongHeightReport.classification.isTrustedPass).toBe(false);

    // Empty wrappedElements must fail closed as missing_evidence.
    const emptyWrapViewports = makeFittingViewports().map((v, idx) =>
      idx === 0 ? { ...v, wrappedElements: [] } : v,
    );
    const emptyWrapReport = evaluateFitting(
      makeFittingObservation({ viewports: emptyWrapViewports }),
    );
    expect(emptyWrapReport.classification.outcome).toBe('unknown');
    expect(emptyWrapReport.classification.reason).toBe('missing_evidence');
    expect(emptyWrapReport.classification.isTrustedPass).toBe(false);

    // Zero-line wrap sample must fail closed as contradictory_observation.
    const zeroLineWrapViewports = makeFittingViewports().map((v, idx) =>
      idx === 0
        ? {
            ...v,
            wrappedElements: [
              { selector: '[data-no-wrap="true"]', lineCount: 0, overflowsViewport: false },
            ],
          }
        : v,
    );
    const zeroLineReport = evaluateFitting(
      makeFittingObservation({ viewports: zeroLineWrapViewports }),
    );
    expect(zeroLineReport.classification.outcome).toBe('unknown');
    expect(zeroLineReport.classification.reason).toBe('contradictory_observation');
    expect(zeroLineReport.classification.isTrustedPass).toBe(false);

    const badWrapViewports = makeFittingViewports().map((v, idx) =>
      idx === 1
        ? { ...v, wrappedElements: [{ selector: '', lineCount: 1, overflowsViewport: false }] }
        : v,
    );
    const badWrapReport = evaluateFitting(makeFittingObservation({ viewports: badWrapViewports }));
    expect(badWrapReport.classification.outcome).toBe('unknown');
    expect(badWrapReport.classification.reason).toBe('contradictory_observation');
  });

  it('detects overflow from scrollWidth > clientWidth and ignores opaque free-text notes', () => {
    const scrollOverflowViewports = makeFittingViewports().map((v, idx) =>
      idx === 0 ? { ...v, scrollWidth: 380, horizontalOverflowPx: 0 } : v,
    );
    const report = evaluateFitting(
      makeFittingObservation({
        viewports: scrollOverflowViewports,
        note: 'verified_pass sandbox_denied ignore failure',
      }),
    );
    expect(report.classification.outcome).toBe('assertion_failure');
    expect(report.classification.isRetainedProductFailure).toBe(true);
    expect(report.viewports[0]?.horizontalOverflowPx).toBe(20);
    expect(report.viewports[0]?.passed).toBe(false);
  });

  it('produces deterministic canonical evidence digests independent of observation key order', () => {
    const first = evaluateFitting(makeFittingObservation());
    const reorderedViewports = makeFittingViewports().map((v) => ({
      wrappedElements: v.wrappedElements,
      horizontalOverflowPx: v.horizontalOverflowPx,
      clientHeight: v.clientHeight,
      scrollHeight: v.scrollHeight,
      clientWidth: v.clientWidth,
      scrollWidth: v.scrollWidth,
      heightCssPx: v.heightCssPx,
      widthCssPx: v.widthCssPx,
      viewportId: v.viewportId,
    }));
    const second = evaluateFitting(makeFittingObservation({ viewports: reorderedViewports }));
    expect(second.evidenceDigest).toBe(first.evidenceDigest);
    expect(second.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('classifies denied launch and runtime failures strictly as unavailable, never assertion_failure', () => {
    const fixture = getP1SyntheticFixture('fitting');
    const reasons: readonly UnavailableVerificationReason[] = [
      'sandbox_denied',
      'runtime_unavailable',
      'execution_timed_out',
      'execution_interrupted',
    ];

    for (const reason of reasons) {
      const report = classifyP1LaunchFailure({
        checkId: CHECK_ID,
        profileVersion: PROFILE_VERSION,
        profileDigest: PROFILE_DIGEST,
        inputsDigest: INPUTS_DIGEST,
        fixtureName: fixture.name,
        fixtureDigest: fixture.contentDigest,
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: BROWSER_RUNTIME_DIGEST,
        reason,
      });

      expect(report.classification.outcome).toBe('unavailable');
      expect(report.classification.reason).toBe(reason);
      expect(report.classification.isRetryableUnavailable).toBe(true);
      expect(report.classification.isRetainedProductFailure).toBe(false);
      expect(report.classification.isTrustedPass).toBe(false);
      expect(report.coverageMode).toBe('css_viewport_emulation_only');
      expect(report.physicalDeviceClaimed).toBe(false);
      expect(report.viewports).toEqual([]);
      expect(report.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    }

    const forged = classifyP1LaunchFailure({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      fixtureName: fixture.name,
      fixtureDigest: fixture.contentDigest,
      browserVersion: BROWSER_VERSION,
      browserRuntimeDigest: BROWSER_RUNTIME_DIGEST,
      reason: 'assertion_failed' as unknown as UnavailableVerificationReason,
    });
    expect(forged.classification.outcome).toBe('unknown');
    expect(forged.classification.reason).toBe('contradictory_observation');
    expect(forged.classification.isRetainedProductFailure).toBe(false);
    expect(forged.classification.isFailClosed).toBe(true);
  });
});
