import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  classifyP4Unavailable,
  evaluateP4Execution,
  type P4ExpectedPins,
  type P4FixtureAssertionResult,
  type P4PinnedLibrary,
  type P4RawExecutionObservation,
} from '../../../verification-packs/android/p4-evidence';
import {
  getP4SyntheticFixture,
  materializeReadOnlyP4Fixture,
  resolveP4FixtureNameByDigest,
  verifyPinnedP4FixtureContent,
  type P4FixtureName,
} from '../../../verification-packs/android/p4-fixtures';

const CHECK_ID = 'android.p4.specialist-smoke';
const PROFILE_VERSION = '1.0.0';
const PROFILE_DIGEST = '1'.repeat(64);
const INPUTS_DIGEST = '2'.repeat(64);
const EMULATOR_VERSION = '35.2.10';
const EMULATOR_DIGEST = '3'.repeat(64);
const AVD_IMAGE_DIGEST = '4'.repeat(64);

const REQUIRED_LIBRARIES: readonly P4PinnedLibrary[] = Object.freeze([
  Object.freeze({ name: 'libc++.so', version: '27.0.1', digest: '5'.repeat(64) }),
  Object.freeze({ name: 'libvulkan.so', version: '1.3.290', digest: '6'.repeat(64) }),
]);

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function withTempDir(fn: (dir: string) => void): void {
  const canonicalParent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(canonicalParent, 'postbox-p4-fixtures-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeExpectedPins(fixtureName: P4FixtureName = 'known_ready'): P4ExpectedPins {
  const fixture = getP4SyntheticFixture(fixtureName);
  return {
    emulatorVersion: EMULATOR_VERSION,
    emulatorDigest: EMULATOR_DIGEST,
    avdImageDigest: AVD_IMAGE_DIGEST,
    requiredLibraries: REQUIRED_LIBRARIES.map((lib) => ({ ...lib })),
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
  };
}

function makeAssertionsFromFixture(fixtureName: P4FixtureName): P4FixtureAssertionResult[] {
  const fixture = getP4SyntheticFixture(fixtureName);
  return fixture.payload.assertions.map((item) => ({
    assertionId: item.assertionId,
    expected: item.expected,
    actual: item.fixtureValue,
    passed: item.fixtureValue === item.expected,
  }));
}

function makeObservation(
  fixtureName: P4FixtureName = 'known_ready',
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const fixture = getP4SyntheticFixture(fixtureName);
  const base: P4RawExecutionObservation = {
    trusted: true,
    emulatorVersion: EMULATOR_VERSION,
    emulatorDigest: EMULATOR_DIGEST,
    avdImageDigest: AVD_IMAGE_DIGEST,
    requiredLibraries: REQUIRED_LIBRARIES.map((lib) => ({ ...lib })),
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
    emulatorBooted: true,
    bootElapsedMs: 4250,
    scopedPrivateAdb: true,
    hostAdbAccessed: false,
    physicalOrSharedDeviceAttached: false,
    observedDeviceSerial: 'emulator-5554',
    observedDeviceCount: 1,
    fixtureReady: true,
    assertions: makeAssertionsFromFixture(fixtureName),
  };
  return { ...base, ...overrides };
}

describe('P4 synthetic Android specialist fixtures', () => {
  it('exposes immutable synthetic known_ready and assertion_failing fixtures with verified SHA-256 digests and zero private/host/URL content', () => {
    const ready = getP4SyntheticFixture('known_ready');
    const failing = getP4SyntheticFixture('assertion_failing');

    expect(ready.name).toBe('known_ready');
    expect(failing.name).toBe('assertion_failing');
    expect(ready.contentDigest).toBe(sha256Hex(ready.serializedJson));
    expect(failing.contentDigest).toBe(sha256Hex(failing.serializedJson));
    expect(ready.contentDigest).not.toBe(failing.contentDigest);

    expect(Object.isFrozen(ready)).toBe(true);
    expect(Object.isFrozen(ready.payload)).toBe(true);
    expect(Object.isFrozen(ready.payload.assertions)).toBe(true);
    expect(Object.isFrozen(failing)).toBe(true);
    expect(Object.isFrozen(failing.payload)).toBe(true);
    expect(Object.isFrozen(failing.payload.assertions)).toBe(true);

    expect(ready.payload.assertions.every((a) => a.fixtureValue === a.expected)).toBe(true);
    expect(failing.payload.assertions.some((a) => a.fixtureValue !== a.expected)).toBe(true);

    expect(resolveP4FixtureNameByDigest(ready.contentDigest)).toBe('known_ready');
    expect(resolveP4FixtureNameByDigest(failing.contentDigest)).toBe('assertion_failing');
    expect(resolveP4FixtureNameByDigest('0'.repeat(64))).toBeNull();

    for (const fixture of [ready, failing]) {
      expect(verifyPinnedP4FixtureContent(fixture, fixture.serializedJson)).toBe(true);
      expect(verifyPinnedP4FixtureContent(fixture, `${fixture.serializedJson} `)).toBe(false);
      expect(verifyPinnedP4FixtureContent(fixture, '')).toBe(false);
      expect(fixture.serializedJson).not.toMatch(/https?:\/\//i);
      expect(fixture.serializedJson).not.toMatch(/\/home\/|\/Users\/|[A-Z]:\\/);
      expect(fixture.serializedJson).not.toMatch(/emulator-\d+/);
    }
  });

  it('materializes read-only 0o444 fixture JSON and rejects symlinks, trailing separators, intermediate links, existing files, and invalid paths', () => {
    withTempDir((dir) => {
      const targetRoot = join(dir, 'target-root');
      const nestedChild = join(targetRoot, 'child');
      mkdirSync(nestedChild, { recursive: true });

      const result = materializeReadOnlyP4Fixture(dir, 'known_ready');
      try {
        expect(readFileSync(result.filePath, 'utf8')).toBe(result.fixture.serializedJson);
        expect(statSync(result.filePath).mode & 0o777).toBe(0o444);
        expect(() => materializeReadOnlyP4Fixture(dir, 'known_ready')).toThrow();
      } finally {
        chmodSync(result.filePath, 0o644);
      }

      const symlinkDir = join(dir, 'symdir');
      symlinkSync(targetRoot, symlinkDir);
      expect(() => materializeReadOnlyP4Fixture(symlinkDir, 'assertion_failing')).toThrow();
      expect(() => materializeReadOnlyP4Fixture(`${symlinkDir}/`, 'assertion_failing')).toThrow();
      expect(() =>
        materializeReadOnlyP4Fixture(join(symlinkDir, 'child'), 'assertion_failing'),
      ).toThrow();
      expect(existsSync(join(targetRoot, 'p4-assertion-failing.json'))).toBe(false);
      expect(existsSync(join(nestedChild, 'p4-assertion-failing.json'))).toBe(false);

      // Noncanonical real directory paths (trailing separator / dot segment) are rejected.
      expect(() => materializeReadOnlyP4Fixture(`${targetRoot}/`, 'assertion_failing')).toThrow();
      expect(() =>
        materializeReadOnlyP4Fixture(
          `${targetRoot}/../${basename(targetRoot)}`,
          'assertion_failing',
        ),
      ).toThrow();
      expect(existsSync(join(targetRoot, 'p4-assertion-failing.json'))).toBe(false);

      const targetFile = join(dir, 'p4-assertion-failing.json');
      const outside = join(dir, 'outside.json');
      writeFileSync(outside, '{}', 'utf8');
      symlinkSync(outside, targetFile);
      expect(() => materializeReadOnlyP4Fixture(dir, 'assertion_failing')).toThrow();

      expect(() => materializeReadOnlyP4Fixture('relative/path', 'known_ready')).toThrow();
      expect(() => materializeReadOnlyP4Fixture(`${dir}\n`, 'known_ready')).toThrow();
      expect(() =>
        materializeReadOnlyP4Fixture(dir, 'unknown_fixture' as unknown as P4FixtureName),
      ).toThrow();
    });
  });

  it('rejects tampered fixture content digests in constant-time verification', () => {
    const ready = getP4SyntheticFixture('known_ready');
    expect(
      verifyPinnedP4FixtureContent(
        { ...ready, contentDigest: 'not-a-sha256' },
        ready.serializedJson,
      ),
    ).toBe(false);
    expect(
      verifyPinnedP4FixtureContent(
        { ...ready, contentDigest: 'a'.repeat(64) },
        ready.serializedJson,
      ),
    ).toBe(false);
    expect(verifyPinnedP4FixtureContent(ready, 123 as unknown as string)).toBe(false);
  });
});

describe('P4 Android specialist evidence evaluator', () => {
  it('classifies a healthy isolated emulator run with pinned synthetic fixture as verified_pass', () => {
    const expectedPins = makeExpectedPins('known_ready');
    const first = evaluateP4Execution({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins,
      observation: makeObservation('known_ready'),
    });
    const reordered = evaluateP4Execution({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins: {
        ...expectedPins,
        requiredLibraries: [...REQUIRED_LIBRARIES].reverse(),
      },
      observation: makeObservation('known_ready', {
        requiredLibraries: [...REQUIRED_LIBRARIES].reverse(),
        assertions: makeAssertionsFromFixture('known_ready').reverse(),
        note: 'FAIL: synthetic free-text note must be ignored',
      }),
    });

    expect(first.classification).toEqual({
      outcome: 'pass',
      reason: 'verified_pass',
      isTrustedPass: true,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: false,
    });
    expect(first.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(reordered.classification).toEqual(first.classification);
    expect(reordered.evidenceDigest).toBe(first.evidenceDigest);
    expect(first.observedDeviceSerial).toBe('emulator-5554');
    expect(first.observedDeviceCount).toBe(1);
    expect(first.bootElapsedMs).toBe(4250);
  });

  it('retains a real assertion_failure on a healthy isolated emulator and scoped ADB without fabricating actuals', () => {
    const failingPins = makeExpectedPins('assertion_failing');
    const report = evaluateP4Execution({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins: failingPins,
      observation: makeObservation('assertion_failing', {
        note: 'PASS: synthetic free-text note must not override assertion failure',
      }),
    });

    expect(report.classification).toEqual({
      outcome: 'assertion_failure',
      reason: 'assertion_failed',
      isTrustedPass: false,
      isRetainedProductFailure: true,
      isRetryableUnavailable: false,
      isFailClosed: false,
    });
    expect(report.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(report.assertions.some((a) => !a.passed)).toBe(true);

    // Distinct allowlisted observed failing state ('missing') is preserved rather than fabricated.
    const observedMissing = evaluateP4Execution({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins: failingPins,
      observation: makeObservation('assertion_failing', {
        assertions: makeAssertionsFromFixture('assertion_failing').map((a) =>
          a.assertionId === 'status_badge' ? { ...a, actual: 'missing', passed: false } : a,
        ),
      }),
    });
    expect(observedMissing.classification.outcome).toBe('assertion_failure');
    expect(observedMissing.classification.isRetainedProductFailure).toBe(true);
    expect(observedMissing.assertions.find((a) => a.assertionId === 'status_badge')?.actual).toBe(
      'missing',
    );

    // Real allowlisted failure observed against known_ready is retained as assertion_failure.
    const readyPins = makeExpectedPins('known_ready');
    const readyFailure = evaluateP4Execution({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins: readyPins,
      observation: makeObservation('known_ready', {
        assertions: makeAssertionsFromFixture('known_ready').map((a) =>
          a.assertionId === 'status_badge' ? { ...a, actual: 'degraded', passed: false } : a,
        ),
      }),
    });
    expect(readyFailure.classification.outcome).toBe('assertion_failure');
    expect(readyFailure.classification.isRetainedProductFailure).toBe(true);
    expect(readyFailure.assertions.find((a) => a.assertionId === 'status_badge')?.actual).toBe(
      'degraded',
    );
  });

  it('rejects cross-fixture green assertions on assertion_failing and excludes arbitrary diagnostic actual text', () => {
    const failingPins = makeExpectedPins('assertion_failing');
    const copiedGreen = evaluateP4Execution({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins: failingPins,
      observation: makeObservation('assertion_failing', {
        assertions: makeAssertionsFromFixture('known_ready'),
      }),
    });
    expect(copiedGreen.classification).toEqual({
      outcome: 'unknown',
      reason: 'contradictory_observation',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });
    expect(copiedGreen.assertions).toEqual([]);

    // Flipping a single known-negative assertion to its expected value also fails closed.
    const partiallyGreen = evaluateP4Execution({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins: failingPins,
      observation: makeObservation('assertion_failing', {
        assertions: makeAssertionsFromFixture('assertion_failing').map((a) =>
          a.assertionId === 'status_badge' ? { ...a, actual: 'ready', passed: true } : a,
        ),
      }),
    });
    expect(partiallyGreen.classification.outcome).toBe('unknown');
    expect(partiallyGreen.classification.reason).toBe('contradictory_observation');
    expect(partiallyGreen.classification.isTrustedPass).toBe(false);
    expect(partiallyGreen.classification.isFailClosed).toBe(true);

    // Arbitrary diagnostic/path text in actual must fail closed and never leak into the report.
    const leakedToken = '/synthetic/private/diagnostic/trace-id-999';
    const readyPins = makeExpectedPins('known_ready');
    const diagnosticActual = evaluateP4Execution({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins: readyPins,
      observation: makeObservation('known_ready', {
        assertions: makeAssertionsFromFixture('known_ready').map((a) =>
          a.assertionId === 'status_badge' ? { ...a, actual: leakedToken, passed: false } : a,
        ),
      }),
    });
    expect(diagnosticActual.classification.outcome).toBe('unknown');
    expect(diagnosticActual.classification.reason).toBe('contradictory_observation');
    expect(diagnosticActual.classification.isFailClosed).toBe(true);
    expect(diagnosticActual.assertions).toEqual([]);
    expect(JSON.stringify(diagnosticActual)).not.toContain(leakedToken);
  });

  it('classifies typed unavailable reasons via #79 and rejects swapped or unknown fixture pins as nonretryable unknown', () => {
    const expectedPins = makeExpectedPins('known_ready');
    const failingFixture = getP4SyntheticFixture('assertion_failing');
    const reasons = [
      'dependency_unavailable',
      'sandbox_denied',
      'runtime_unavailable',
      'fixture_unavailable',
    ] as const;

    for (const reason of reasons) {
      const report = classifyP4Unavailable({
        checkId: CHECK_ID,
        profileVersion: PROFILE_VERSION,
        profileDigest: PROFILE_DIGEST,
        inputsDigest: INPUTS_DIGEST,
        expectedPins,
        reason,
        note: 'PASS: ignored free-text note',
      });

      expect(report.classification).toEqual({
        outcome: 'unavailable',
        reason,
        isTrustedPass: false,
        isRetainedProductFailure: false,
        isRetryableUnavailable: true,
        isFailClosed: false,
      });
      expect(report.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    }

    const withoutNote = classifyP4Unavailable({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins,
      reason: 'sandbox_denied',
    });
    const withNote = classifyP4Unavailable({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins,
      reason: 'sandbox_denied',
      note: 'denied host socket access',
    });
    expect(withNote.evidenceDigest).toBe(withoutNote.evidenceDigest);

    const swappedPin = classifyP4Unavailable({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins: { ...expectedPins, fixtureDigest: failingFixture.contentDigest },
      reason: 'sandbox_denied',
    });
    expect(swappedPin.classification).toEqual({
      outcome: 'unknown',
      reason: 'contradictory_observation',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });

    const unknownPin = classifyP4Unavailable({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins: { ...expectedPins, fixtureDigest: 'a'.repeat(64) },
      reason: 'sandbox_denied',
    });
    expect(unknownPin.classification).toEqual({
      outcome: 'unknown',
      reason: 'contradictory_observation',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });

    const invalidReason = classifyP4Unavailable({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedPins,
      reason: 'verified_pass' as unknown as 'runtime_unavailable',
    });
    expect(invalidReason.classification).toEqual({
      outcome: 'unknown',
      reason: 'unknown_reason',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });
  });

  it('fails closed as unknown for host ADB, physical/shared devices, pin mismatches, untrusted observations, extra fields, and contradictory flags', () => {
    const expectedPins = makeExpectedPins('known_ready');
    const failingCases: Array<{
      readonly name: string;
      readonly expectedPins?: P4ExpectedPins;
      readonly observation: unknown;
      readonly expectedReason:
        'untrusted_observation' | 'contradictory_observation' | 'missing_evidence';
    }> = [
      {
        name: 'untrusted observation',
        observation: makeObservation('known_ready', { trusted: false }),
        expectedReason: 'untrusted_observation',
      },
      {
        name: 'non-object observation',
        observation: 'PASS',
        expectedReason: 'untrusted_observation',
      },
      {
        name: 'host ADB accessed',
        observation: makeObservation('known_ready', { hostAdbAccessed: true }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'physical or shared device attached',
        observation: makeObservation('known_ready', { physicalOrSharedDeviceAttached: true }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'unscoped device serial (real-like hardware ID)',
        observation: makeObservation('known_ready', { observedDeviceSerial: 'DEVICE123456' }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'TCP loopback host device serial rejected',
        observation: makeObservation('known_ready', { observedDeviceSerial: '127.0.0.1:5555' }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'multiple devices attached',
        observation: makeObservation('known_ready', { observedDeviceCount: 2 }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'zero devices attached',
        observation: makeObservation('known_ready', { observedDeviceCount: 0 }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'emulator not booted',
        observation: makeObservation('known_ready', { emulatorBooted: false }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'negative bootElapsedMs',
        observation: makeObservation('known_ready', { bootElapsedMs: -5 }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'NaN bootElapsedMs',
        observation: makeObservation('known_ready', { bootElapsedMs: Number.NaN }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'scopedPrivateAdb false',
        observation: makeObservation('known_ready', { scopedPrivateAdb: false }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'fixtureReady false',
        observation: makeObservation('known_ready', { fixtureReady: false }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'mismatched emulatorVersion',
        observation: makeObservation('known_ready', { emulatorVersion: '35.2.99' }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'mismatched emulatorDigest',
        observation: makeObservation('known_ready', { emulatorDigest: 'f'.repeat(64) }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'mismatched avdImageDigest',
        observation: makeObservation('known_ready', { avdImageDigest: 'e'.repeat(64) }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'mismatched library digest',
        observation: makeObservation('known_ready', {
          requiredLibraries: [
            { ...REQUIRED_LIBRARIES[0]!, digest: 'd'.repeat(64) },
            { ...REQUIRED_LIBRARIES[1]! },
          ],
        }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'missing required library',
        observation: makeObservation('known_ready', {
          requiredLibraries: [{ ...REQUIRED_LIBRARIES[0]! }],
        }),
        expectedReason: 'missing_evidence',
      },
      {
        name: 'extra unapproved library',
        observation: makeObservation('known_ready', {
          requiredLibraries: [
            ...REQUIRED_LIBRARIES.map((lib) => ({ ...lib })),
            { name: 'libextra.so', version: '1.0.0', digest: 'c'.repeat(64) },
          ],
        }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'mismatched fixtureDigest',
        observation: makeObservation('known_ready', { fixtureDigest: 'b'.repeat(64) }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'unapproved expected fixtureDigest pin',
        expectedPins: { ...expectedPins, fixtureDigest: 'a'.repeat(64) },
        observation: makeObservation('known_ready'),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'extra unknown top-level field',
        observation: makeObservation('known_ready', { callerClaim: 'trust_me' }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'extra unknown field inside assertion',
        observation: makeObservation('known_ready', {
          assertions: makeAssertionsFromFixture('known_ready').map((a, idx) =>
            idx === 0 ? { ...a, extra: true } : a,
          ),
        }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'missing assertions evidence',
        observation: makeObservation('known_ready', { assertions: [] }),
        expectedReason: 'missing_evidence',
      },
      {
        name: 'contradictory assertion passed=true when actual !== expected',
        observation: makeObservation('known_ready', {
          assertions: makeAssertionsFromFixture('known_ready').map((a, idx) =>
            idx === 0 ? { ...a, actual: 'hidden', passed: true } : a,
          ),
        }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'contradictory assertion passed=false when actual === expected',
        observation: makeObservation('known_ready', {
          assertions: makeAssertionsFromFixture('known_ready').map((a, idx) =>
            idx === 0 ? { ...a, passed: false } : a,
          ),
        }),
        expectedReason: 'contradictory_observation',
      },
      {
        name: 'partial assertions missing one pinned assertion',
        observation: makeObservation('known_ready', {
          assertions: makeAssertionsFromFixture('known_ready').slice(0, -1),
        }),
        expectedReason: 'missing_evidence',
      },
      {
        name: 'unknown extra assertionId',
        observation: makeObservation('known_ready', {
          assertions: [
            ...makeAssertionsFromFixture('known_ready'),
            {
              assertionId: 'unpinned-check',
              expected: 'ok',
              actual: 'ok',
              passed: true,
            },
          ],
        }),
        expectedReason: 'contradictory_observation',
      },
    ];

    for (const testCase of failingCases) {
      const report = evaluateP4Execution({
        checkId: CHECK_ID,
        profileVersion: PROFILE_VERSION,
        profileDigest: PROFILE_DIGEST,
        inputsDigest: INPUTS_DIGEST,
        expectedPins: testCase.expectedPins ?? expectedPins,
        observation: testCase.observation,
      });

      expect(report.classification.outcome, testCase.name).toBe('unknown');
      expect(report.classification.reason, testCase.name).toBe(testCase.expectedReason);
      expect(report.classification.isTrustedPass, testCase.name).toBe(false);
      expect(report.classification.isFailClosed, testCase.name).toBe(true);
      expect(report.classification.isRetainedProductFailure, testCase.name).toBe(false);
      expect(report.evidenceDigest, testCase.name).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
