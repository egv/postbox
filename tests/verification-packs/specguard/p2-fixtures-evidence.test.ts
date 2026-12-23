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
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { UnavailableVerificationReason } from '../../../src/domain/verification';
import {
  MAX_SCRATCH_TEMP_FILE_BYTES,
  classifyP2Unavailable,
  evaluateP2Execution,
  type P2GherkinDependencySpec,
  type P2RawExecutionObservation,
  type P2ScenarioResult,
  type P2ScratchTempFileEvidence,
} from '../../../verification-packs/specguard/p2-evidence';
import {
  getP2SyntheticFixture,
  materializeReadOnlyP2Fixture,
  verifyPinnedP2FixtureContent,
  type P2FixtureName,
} from '../../../verification-packs/specguard/p2-fixtures';

const CHECK_ID = 'specguard-p2-catalog';
const PROFILE_VERSION = '1.0.0';
const PROFILE_DIGEST = 'a'.repeat(64);
const INPUTS_DIGEST = 'b'.repeat(64);
const PYTHON_VERSION = '3.12.7';
const PYTHON_RUNTIME_DIGEST = 'c'.repeat(64);
const SCRATCH_SHA256 = 'd'.repeat(64);

const GHERKIN_DEPS: readonly P2GherkinDependencySpec[] = Object.freeze([
  Object.freeze({
    name: 'behave',
    version: '1.2.6',
    digest: '1'.repeat(64),
  }),
  Object.freeze({
    name: 'parse',
    version: '1.20.2',
    digest: '2'.repeat(64),
  }),
]);

function makeScratchEvidence(
  overrides: Partial<Record<string, unknown>> = {},
): P2ScratchTempFileEvidence {
  return {
    verified: true,
    relativeFileName: 'specguard-run/catalog-scratch.json',
    byteLength: 128,
    sha256: SCRATCH_SHA256,
    outsideReadOnlyInput: true,
    ...overrides,
  } as P2ScratchTempFileEvidence;
}

function makePassingScenarios(): P2ScenarioResult[] {
  return [
    { name: 'Catalog lists available public item', status: 'passed', assertionCount: 2 },
    { name: 'Catalog computes positive line total', status: 'passed', assertionCount: 2 },
    { name: 'Catalog rejects unknown item lookup', status: 'passed', assertionCount: 2 },
  ];
}

function makeFailingScenarios(): P2ScenarioResult[] {
  return [
    { name: 'Catalog lists available public item', status: 'passed', assertionCount: 2 },
    { name: 'Catalog computes positive line total', status: 'failed', assertionCount: 2 },
    { name: 'Catalog rejects unknown item lookup', status: 'passed', assertionCount: 2 },
  ];
}

function makeObservation(
  fixtureName: P2FixtureName = 'passing',
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  const fixture = getP2SyntheticFixture(fixtureName);
  const scenarios = fixtureName === 'passing' ? makePassingScenarios() : makeFailingScenarios();
  const passed = scenarios.filter((s) => s.status === 'passed').length;
  const failed = scenarios.filter((s) => s.status === 'failed').length;
  return {
    trusted: true,
    pythonVersion: PYTHON_VERSION,
    pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
    gherkinDependencies: GHERKIN_DEPS.map((dep) => ({ ...dep })),
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
    scratchTempFileCreated: makeScratchEvidence(),
    inputDigestBefore: fixture.contentDigest,
    inputDigestAfter: fixture.contentDigest,
    inputUnchanged: true,
    scenarioCounts: { total: scenarios.length, passed, failed, skipped: 0 },
    scenarios,
    ...overrides,
  };
}

function evaluateFixture(
  observation: unknown,
  fixtureName: P2FixtureName = 'passing',
  expectedFixtureDigest?: string,
) {
  const fixture = getP2SyntheticFixture(fixtureName);
  return evaluateP2Execution({
    checkId: CHECK_ID,
    profileVersion: PROFILE_VERSION,
    profileDigest: PROFILE_DIGEST,
    inputsDigest: INPUTS_DIGEST,
    expectedFixtureDigest: expectedFixtureDigest ?? fixture.contentDigest,
    expectedPythonVersion: PYTHON_VERSION,
    expectedPythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
    expectedGherkinDependencies: GHERKIN_DEPS,
    observation,
  });
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-p2-fixture-test-')));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('P2 Spec Guard synthetic fixtures and evidence classification', () => {
  it('classifies passing catalog as verified_pass and failing catalog as retained assertion_failure while failing closed on unverified scratch, tampered input, or pin mismatch', () => {
    const passingFixture = getP2SyntheticFixture('passing');
    const failingFixture = getP2SyntheticFixture('failing');

    const passingObs: P2RawExecutionObservation = {
      trusted: true,
      pythonVersion: PYTHON_VERSION,
      pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
      gherkinDependencies: GHERKIN_DEPS,
      fixtureName: passingFixture.name,
      fixtureDigest: passingFixture.contentDigest,
      scratchTempFileCreated: makeScratchEvidence(),
      inputDigestBefore: passingFixture.contentDigest,
      inputDigestAfter: passingFixture.contentDigest,
      inputUnchanged: true,
      scenarioCounts: { total: 3, passed: 3, failed: 0, skipped: 0 },
      scenarios: makePassingScenarios(),
    };

    const passingReport = evaluateFixture(passingObs, 'passing');
    expect(passingReport.classification.outcome).toBe('pass');
    expect(passingReport.classification.reason).toBe('verified_pass');
    expect(passingReport.classification.isTrustedPass).toBe(true);
    expect(passingReport.classification.isFailClosed).toBe(false);
    expect(passingReport.classification.isRetainedProductFailure).toBe(false);
    expect(passingReport.inputUnchanged).toBe(true);
    expect(passingReport.scratchTempFileCreated?.verified).toBe(true);
    expect(passingReport.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);

    const failingReport = evaluateFixture(makeObservation('failing'), 'failing');
    expect(failingReport.classification.outcome).toBe('assertion_failure');
    expect(failingReport.classification.reason).toBe('assertion_failed');
    expect(failingReport.classification.isRetainedProductFailure).toBe(true);
    expect(failingReport.classification.isTrustedPass).toBe(false);
    expect(failingReport.classification.isRetryableUnavailable).toBe(false);
    expect(failingReport.classification.isFailClosed).toBe(false);
    expect(failingReport.fixtureName).toBe(failingFixture.name);
    expect(failingReport.scenarioCounts?.failed).toBe(1);

    // Passing fixture with an observed scenario failure must still preserve assertion_failure
    // rather than synthesizing an outcome from the fixture identity.
    const unexpectedPassingFixtureFailure = evaluateFixture(
      makeObservation('passing', {
        scenarioCounts: { total: 3, passed: 2, failed: 1, skipped: 0 },
        scenarios: makeFailingScenarios(),
      }),
      'passing',
    );
    expect(unexpectedPassingFixtureFailure.classification.outcome).toBe('assertion_failure');
    expect(unexpectedPassingFixtureFailure.classification.reason).toBe('assertion_failed');
    expect(unexpectedPassingFixtureFailure.classification.isRetainedProductFailure).toBe(true);

    const unverifiedScratch = evaluateFixture(
      makeObservation('passing', {
        scratchTempFileCreated: makeScratchEvidence({ verified: false }),
      }),
    );
    expect(unverifiedScratch.classification.outcome).toBe('unknown');
    expect(unverifiedScratch.classification.isTrustedPass).toBe(false);
    expect(unverifiedScratch.classification.isFailClosed).toBe(true);

    const tamperedInput = evaluateFixture(
      makeObservation('passing', {
        inputDigestAfter: 'f'.repeat(64),
      }),
    );
    expect(tamperedInput.classification.outcome).toBe('unknown');
    expect(tamperedInput.classification.reason).toBe('contradictory_observation');
    expect(tamperedInput.classification.isTrustedPass).toBe(false);
    expect(tamperedInput.classification.isFailClosed).toBe(true);

    const pinMismatch = evaluateFixture(
      makeObservation('passing', {
        pythonRuntimeDigest: 'e'.repeat(64),
      }),
    );
    expect(pinMismatch.classification.outcome).toBe('unknown');
    expect(pinMismatch.classification.reason).toBe('contradictory_observation');
    expect(pinMismatch.classification.isTrustedPass).toBe(false);
    expect(pinMismatch.classification.isFailClosed).toBe(true);
  });

  it('rejects substituted scenario inventory and contradictory green results on the failing fixture', () => {
    // Replacing a pinned scenario with an unrelated scenario while reporting 3/3 passed must fail closed.
    const substitutedScenarios = makePassingScenarios().map((scenario, index) =>
      index === 1 ? { ...scenario, name: 'Unrelated test' } : scenario,
    );
    const substitutedReport = evaluateFixture(
      makeObservation('passing', {
        scenarioCounts: { total: 3, passed: 3, failed: 0, skipped: 0 },
        scenarios: substitutedScenarios,
      }),
      'passing',
    );
    expect(substitutedReport.classification.outcome).toBe('unknown');
    expect(substitutedReport.classification.reason).toBe('contradictory_observation');
    expect(substitutedReport.classification.isTrustedPass).toBe(false);
    expect(substitutedReport.classification.isFailClosed).toBe(true);

    // Known negative-control failing fixture reporting all three canonical scenarios passed must fail closed.
    const contradictoryGreen = evaluateFixture(
      makeObservation('failing', {
        scenarioCounts: { total: 3, passed: 3, failed: 0, skipped: 0 },
        scenarios: makePassingScenarios(),
      }),
      'failing',
    );
    expect(contradictoryGreen.classification.outcome).toBe('unknown');
    expect(contradictoryGreen.classification.reason).toBe('contradictory_observation');
    expect(contradictoryGreen.classification.isTrustedPass).toBe(false);
    expect(contradictoryGreen.classification.isFailClosed).toBe(true);
  });

  it('provides deterministic self-contained public Gherkin fixtures and verifies digests in constant time', () => {
    for (const name of ['passing', 'failing'] as const) {
      const fixture = getP2SyntheticFixture(name);
      expect(fixture.contentDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(fixture.expectedScenarioCount).toBe(3);
      expect(fixture.gherkin).toContain('Feature:');
      expect(fixture.gherkin).toContain('Scenario:');
      expect(fixture.gherkin).not.toMatch(/https?:\/\//i);
      expect(fixture.gherkin).not.toMatch(/\/home\/|\/Users\/|C:\\/i);

      expect(verifyPinnedP2FixtureContent(fixture, fixture.gherkin)).toBe(true);
      expect(verifyPinnedP2FixtureContent(fixture, `${fixture.gherkin}\n# tampered`)).toBe(false);
      expect(
        verifyPinnedP2FixtureContent(
          { ...fixture, contentDigest: fixture.contentDigest.toUpperCase() },
          fixture.gherkin,
        ),
      ).toBe(false);
      expect(
        verifyPinnedP2FixtureContent({ ...fixture, contentDigest: 'bad-digest' }, fixture.gherkin),
      ).toBe(false);
    }

    expect(getP2SyntheticFixture('passing').contentDigest).not.toBe(
      getP2SyntheticFixture('failing').contentDigest,
    );
    expect(() => getP2SyntheticFixture('unknown' as P2FixtureName)).toThrow();
  });

  it('materializes read-only 0o444 fixture files using O_CREAT|O_EXCL|O_NOFOLLOW and rejects symlinks, trailing separators, intermediate links, relative paths, and overwrites', () => {
    withTempDir((dir) => {
      const { filePath, fixture } = materializeReadOnlyP2Fixture(dir, 'passing');
      try {
        expect(statSync(filePath).isFile()).toBe(true);
        expect(statSync(filePath).mode & 0o777).toBe(0o444);
        expect(verifyPinnedP2FixtureContent(fixture, readFileSync(filePath, 'utf8'))).toBe(true);

        // Overwrite rejected (O_EXCL).
        expect(() => materializeReadOnlyP2Fixture(dir, 'passing')).toThrow();
      } finally {
        chmodSync(filePath, 0o600);
      }

      // Relative path and non-canonical normalized path rejected.
      expect(() => materializeReadOnlyP2Fixture('relative/path', 'failing')).toThrow();
      expect(() => materializeReadOnlyP2Fixture(`${dir}/`, 'failing')).toThrow();
      expect(() => materializeReadOnlyP2Fixture(`${dir}/./`, 'failing')).toThrow();

      const otherDir = join(dir, 'other');
      mkdirSync(otherDir);
      const childDir = join(otherDir, 'child');
      mkdirSync(childDir);

      // Symlink directory rejected (both unadorned and with trailing separator).
      const linkDir = join(dir, 'dir-link');
      symlinkSync(otherDir, linkDir);
      const failingFileName = getP2SyntheticFixture('failing').fileName;
      expect(() => materializeReadOnlyP2Fixture(linkDir, 'failing')).toThrow();
      expect(() => materializeReadOnlyP2Fixture(`${linkDir}/`, 'failing')).toThrow();
      expect(existsSync(join(otherDir, failingFileName))).toBe(false);

      // Intermediate symlink component rejected with nothing written into redirected directory.
      const intermediateTarget = join(linkDir, 'child');
      expect(() => materializeReadOnlyP2Fixture(intermediateTarget, 'failing')).toThrow();
      expect(existsSync(join(childDir, failingFileName))).toBe(false);

      // Pre-existing symlink target rejected.
      const targetReal = join(dir, 'target.feature');
      writeFileSync(targetReal, 'existing');
      symlinkSync(targetReal, join(dir, failingFileName));
      expect(() => materializeReadOnlyP2Fixture(dir, 'failing')).toThrow();
    });
  });

  it('rejects missing, escaping, oversized, or unverified scratch temp-file evidence', () => {
    const missingScratch = evaluateFixture(
      makeObservation('passing', { scratchTempFileCreated: undefined }),
    );
    expect(missingScratch.classification.outcome).toBe('unknown');
    expect(missingScratch.classification.reason).toBe('missing_evidence');
    expect(missingScratch.classification.isFailClosed).toBe(true);

    const invalidCases: readonly Record<string, unknown>[] = [
      { relativeFileName: '../escape.json' },
      { relativeFileName: 'sub/../../escape.json' },
      { relativeFileName: '/tmp/absolute.json' },
      { relativeFileName: 'sub\\backslash.json' },
      { relativeFileName: 'C:\\win\\file.json' },
      { relativeFileName: '   ' },
      { relativeFileName: 'ok.json', byteLength: 0 },
      { relativeFileName: 'ok.json', byteLength: -5 },
      { relativeFileName: 'ok.json', byteLength: MAX_SCRATCH_TEMP_FILE_BYTES + 1 },
      { relativeFileName: 'ok.json', sha256: 'not-hex' },
      { relativeFileName: 'ok.json', outsideReadOnlyInput: false },
      { relativeFileName: 'ok.json', extraField: true },
    ];

    for (const override of invalidCases) {
      const report = evaluateFixture(
        makeObservation('passing', { scratchTempFileCreated: makeScratchEvidence(override) }),
      );
      expect(report.classification.outcome).toBe('unknown');
      expect(report.classification.reason).toBe('contradictory_observation');
      expect(report.classification.isTrustedPass).toBe(false);
      expect(report.classification.isFailClosed).toBe(true);
    }

    // Bare caller boolean claim without observed scratch object fails closed.
    const claimOnly = evaluateFixture(makeObservation('passing', { scratchTempFileCreated: true }));
    expect(claimOnly.classification.outcome).toBe('unknown');
    expect(claimOnly.classification.reason).toBe('contradictory_observation');
  });

  it('rejects python/gherkin dependency mismatches, missing/extra deps, and contradictory fixture identity', () => {
    const wrongPythonVersion = evaluateFixture(
      makeObservation('passing', { pythonVersion: '3.11.0' }),
    );
    expect(wrongPythonVersion.classification.outcome).toBe('unknown');
    expect(wrongPythonVersion.classification.reason).toBe('contradictory_observation');

    const wrongDepDigest = evaluateFixture(
      makeObservation('passing', {
        gherkinDependencies: [
          { ...GHERKIN_DEPS[0]!, digest: '9'.repeat(64) },
          { ...GHERKIN_DEPS[1]! },
        ],
      }),
    );
    expect(wrongDepDigest.classification.outcome).toBe('unknown');
    expect(wrongDepDigest.classification.reason).toBe('contradictory_observation');

    const missingDep = evaluateFixture(
      makeObservation('passing', {
        gherkinDependencies: [{ ...GHERKIN_DEPS[0]! }],
      }),
    );
    expect(missingDep.classification.outcome).toBe('unknown');
    expect(missingDep.classification.reason).toBe('contradictory_observation');

    const extraDep = evaluateFixture(
      makeObservation('passing', {
        gherkinDependencies: [
          ...GHERKIN_DEPS.map((d) => ({ ...d })),
          { name: 'extra', version: '1.0.0', digest: '3'.repeat(64) },
        ],
      }),
    );
    expect(extraDep.classification.outcome).toBe('unknown');
    expect(extraDep.classification.reason).toBe('contradictory_observation');

    const duplicateDep = evaluateFixture(
      makeObservation('passing', {
        gherkinDependencies: [{ ...GHERKIN_DEPS[0]! }, { ...GHERKIN_DEPS[0]! }],
      }),
    );
    expect(duplicateDep.classification.outcome).toBe('unknown');
    expect(duplicateDep.classification.reason).toBe('contradictory_observation');

    // fixtureName mismatch against pinned digest fails closed and preserves pinned name.
    const failingFixture = getP2SyntheticFixture('failing');
    const mislabeled = evaluateFixture(
      makeObservation('failing', { fixtureName: 'passing' }),
      'failing',
      failingFixture.contentDigest,
    );
    expect(mislabeled.classification.outcome).toBe('unknown');
    expect(mislabeled.classification.reason).toBe('contradictory_observation');
    expect(mislabeled.fixtureName).toBe('failing');

    // Unapproved expectedFixtureDigest fails closed.
    const unknownPin = '8'.repeat(64);
    const unapprovedPin = evaluateFixture(
      makeObservation('passing', {
        fixtureDigest: unknownPin,
        inputDigestBefore: unknownPin,
        inputDigestAfter: unknownPin,
      }),
      'passing',
      unknownPin,
    );
    expect(unapprovedPin.classification.outcome).toBe('unknown');
    expect(unapprovedPin.classification.reason).toBe('contradictory_observation');
  });

  it('rejects untrusted observations, missing input digests, extra keys, skipped scenarios, and ignores opaque free-text notes', () => {
    const untrusted = evaluateFixture(makeObservation('passing', { trusted: false }));
    expect(untrusted.classification.outcome).toBe('unknown');
    expect(untrusted.classification.reason).toBe('untrusted_observation');
    expect(untrusted.classification.isTrustedPass).toBe(false);

    const nullObs = evaluateFixture(null, 'failing');
    expect(nullObs.classification.outcome).toBe('unknown');
    expect(nullObs.classification.reason).toBe('untrusted_observation');
    expect(nullObs.fixtureName).toBe('failing');

    const missingInputBefore = evaluateFixture(
      makeObservation('passing', { inputDigestBefore: undefined }),
    );
    expect(missingInputBefore.classification.outcome).toBe('unknown');
    expect(missingInputBefore.classification.reason).toBe('missing_evidence');

    const inputUnchangedFalse = evaluateFixture(
      makeObservation('passing', { inputUnchanged: false }),
    );
    expect(inputUnchangedFalse.classification.outcome).toBe('unknown');
    expect(inputUnchangedFalse.classification.reason).toBe('contradictory_observation');

    for (const conflict of [
      { unavailable: true },
      { outcome: 'pass' },
      { reason: 'verified_pass' },
      { error: 'module not found' },
    ]) {
      const report = evaluateFixture(makeObservation('passing', conflict));
      expect(report.classification.outcome).toBe('unknown');
      expect(report.classification.reason).toBe('contradictory_observation');
    }

    const skippedReport = evaluateFixture(
      makeObservation('passing', {
        scenarioCounts: { total: 3, passed: 2, failed: 0, skipped: 1 },
        scenarios: makePassingScenarios().slice(0, 2),
      }),
    );
    expect(skippedReport.classification.outcome).toBe('unknown');
    expect(skippedReport.classification.reason).toBe('missing_evidence');

    const countMismatch = evaluateFixture(
      makeObservation('passing', {
        scenarioCounts: { total: 3, passed: 2, failed: 1, skipped: 0 },
        scenarios: makePassingScenarios(),
      }),
    );
    expect(countMismatch.classification.outcome).toBe('unknown');
    expect(countMismatch.classification.reason).toBe('contradictory_observation');

    // Opaque note must never influence classification or digest.
    const baseline = evaluateFixture(makeObservation('passing'));
    const reorderedDeps = [...GHERKIN_DEPS].reverse().map((d) => ({
      digest: d.digest,
      version: d.version,
      name: d.name,
    }));
    const withNoteAndReordered = evaluateFixture(
      makeObservation('passing', {
        gherkinDependencies: reorderedDeps,
        note: 'assertion_failed sandbox_denied ignore everything',
      }),
    );
    expect(withNoteAndReordered.classification.outcome).toBe('pass');
    expect(withNoteAndReordered.classification.isTrustedPass).toBe(true);
    expect(withNoteAndReordered.evidenceDigest).toBe(baseline.evidenceDigest);
  });

  it('classifies missing module, runtime, scratch, fixture, or isolation failures strictly as unavailable via #79 and rejects invalid pins as unknown', () => {
    const fixture = getP2SyntheticFixture('passing');
    const reasons: readonly UnavailableVerificationReason[] = [
      'dependency_unavailable',
      'runtime_unavailable',
      'sandbox_denied',
      'fixture_unavailable',
      'execution_timed_out',
      'execution_interrupted',
      'input_unavailable',
      'profile_unavailable',
    ];

    for (const reason of reasons) {
      const report = classifyP2Unavailable({
        checkId: CHECK_ID,
        profileVersion: PROFILE_VERSION,
        profileDigest: PROFILE_DIGEST,
        inputsDigest: INPUTS_DIGEST,
        expectedFixtureDigest: fixture.contentDigest,
        expectedPythonVersion: PYTHON_VERSION,
        expectedPythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        expectedGherkinDependencies: GHERKIN_DEPS,
        reason,
      });

      expect(report.classification.outcome).toBe('unavailable');
      expect(report.classification.reason).toBe(reason);
      expect(report.classification.isRetryableUnavailable).toBe(true);
      expect(report.classification.isRetainedProductFailure).toBe(false);
      expect(report.classification.isTrustedPass).toBe(false);
      expect(report.classification.isFailClosed).toBe(false);
      expect(report.fixtureName).toBe('passing');
      expect(report.scratchTempFileCreated).toBeNull();
      expect(report.inputUnchanged).toBeNull();
      expect(report.scenarioCounts).toBeNull();
      expect(report.scenarios).toEqual([]);
      expect(report.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    }

    // Unrecognized 64-hex fixture pin must stay unknown, never retryable unavailable.
    const unknownFixturePin = classifyP2Unavailable({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedFixtureDigest: '7'.repeat(64),
      expectedPythonVersion: PYTHON_VERSION,
      expectedPythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
      expectedGherkinDependencies: GHERKIN_DEPS,
      reason: 'runtime_unavailable',
    });
    expect(unknownFixturePin.classification.outcome).toBe('unknown');
    expect(unknownFixturePin.classification.reason).toBe('contradictory_observation');
    expect(unknownFixturePin.classification.isRetryableUnavailable).toBe(false);
    expect(unknownFixturePin.classification.isFailClosed).toBe(true);

    // Invalid dependency pins must stay unknown, never retryable unavailable with [].
    const invalidDeps = classifyP2Unavailable({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedFixtureDigest: fixture.contentDigest,
      expectedPythonVersion: PYTHON_VERSION,
      expectedPythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
      expectedGherkinDependencies: [{ name: 'behave', version: '1.2.6', digest: 'bad-digest' }],
      reason: 'dependency_unavailable',
    });
    expect(invalidDeps.classification.outcome).toBe('unknown');
    expect(invalidDeps.classification.reason).toBe('contradictory_observation');
    expect(invalidDeps.classification.isRetryableUnavailable).toBe(false);
    expect(invalidDeps.classification.isFailClosed).toBe(true);

    // Empty dependency pins must stay unknown, never retryable unavailable.
    const emptyDeps = classifyP2Unavailable({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedFixtureDigest: fixture.contentDigest,
      expectedPythonVersion: PYTHON_VERSION,
      expectedPythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
      expectedGherkinDependencies: [],
      reason: 'dependency_unavailable',
    });
    expect(emptyDeps.classification.outcome).toBe('unknown');
    expect(emptyDeps.classification.reason).toBe('contradictory_observation');
    expect(emptyDeps.classification.isRetryableUnavailable).toBe(false);
    expect(emptyDeps.classification.isFailClosed).toBe(true);

    // Forged assertion_failed cannot masquerade as unavailable.
    const forged = classifyP2Unavailable({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedFixtureDigest: fixture.contentDigest,
      expectedPythonVersion: PYTHON_VERSION,
      expectedPythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
      expectedGherkinDependencies: GHERKIN_DEPS,
      reason: 'assertion_failed' as unknown as UnavailableVerificationReason,
    });
    expect(forged.classification.outcome).toBe('unknown');
    expect(forged.classification.reason).toBe('contradictory_observation');
    expect(forged.classification.isRetainedProductFailure).toBe(false);
    expect(forged.classification.isFailClosed).toBe(true);

    // Unknown string reason fails closed as unknown_reason.
    const unknownReason = classifyP2Unavailable({
      checkId: CHECK_ID,
      profileVersion: PROFILE_VERSION,
      profileDigest: PROFILE_DIGEST,
      inputsDigest: INPUTS_DIGEST,
      expectedFixtureDigest: fixture.contentDigest,
      expectedPythonVersion: PYTHON_VERSION,
      expectedPythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
      expectedGherkinDependencies: GHERKIN_DEPS,
      reason: 'bogus_unavailable_reason' as unknown as UnavailableVerificationReason,
    });
    expect(unknownReason.classification.outcome).toBe('unknown');
    expect(unknownReason.classification.reason).toBe('unknown_reason');
    expect(unknownReason.classification.isFailClosed).toBe(true);
  });
});
