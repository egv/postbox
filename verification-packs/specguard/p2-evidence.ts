import { createHash, timingSafeEqual } from 'node:crypto';

import {
  classifyVerificationObservation,
  type ClassifiedVerificationObservation,
  type UnavailableVerificationReason,
  type UnknownVerificationReason,
} from '../../src/domain/verification';
import { getP2SyntheticFixture, type P2FixtureName } from './p2-fixtures';

export interface P2GherkinDependencySpec {
  readonly name: string;
  readonly version: string;
  readonly digest: string;
}

export interface P2ScratchTempFileEvidence {
  readonly verified: true;
  readonly relativeFileName: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly outsideReadOnlyInput: true;
}

export interface P2ScenarioResult {
  readonly name: string;
  readonly status: 'passed' | 'failed';
  readonly assertionCount: number;
}

export interface P2ScenarioCounts {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface P2RawExecutionObservation {
  readonly trusted: boolean;
  readonly pythonVersion: string;
  readonly pythonRuntimeDigest: string;
  readonly gherkinDependencies: readonly P2GherkinDependencySpec[];
  readonly fixtureName: P2FixtureName;
  readonly fixtureDigest: string;
  readonly scratchTempFileCreated: P2ScratchTempFileEvidence;
  readonly inputDigestBefore: string;
  readonly inputDigestAfter: string;
  readonly inputUnchanged: true;
  readonly scenarioCounts: P2ScenarioCounts;
  readonly scenarios: readonly P2ScenarioResult[];
  readonly note?: unknown;
}

export interface P2EvidenceReport {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly fixtureName: P2FixtureName;
  readonly fixtureDigest: string;
  readonly pythonVersion: string;
  readonly pythonRuntimeDigest: string;
  readonly gherkinDependencies: readonly P2GherkinDependencySpec[];
  readonly scratchTempFileCreated: P2ScratchTempFileEvidence | null;
  readonly inputUnchanged: boolean | null;
  readonly scenarioCounts: P2ScenarioCounts | null;
  readonly scenarios: readonly P2ScenarioResult[];
  readonly evidenceDigest: string;
  readonly classification: ClassifiedVerificationObservation;
}

export interface P2ExpectedIdentityParams {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly expectedFixtureDigest: string;
  readonly expectedPythonVersion: string;
  readonly expectedPythonRuntimeDigest: string;
  readonly expectedGherkinDependencies: readonly P2GherkinDependencySpec[];
}

export const MAX_SCRATCH_TEMP_FILE_BYTES = 1024 * 1024;

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SAFE_RELATIVE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const ALLOWED_OBSERVATION_KEYS = new Set([
  'trusted',
  'pythonVersion',
  'pythonRuntimeDigest',
  'gherkinDependencies',
  'fixtureName',
  'fixtureDigest',
  'scratchTempFileCreated',
  'inputDigestBefore',
  'inputDigestAfter',
  'inputUnchanged',
  'scenarioCounts',
  'scenarios',
  // Opaque free-text field explicitly ignored per verification contract.
  'note',
]);

const ALLOWED_DEPENDENCY_KEYS = new Set(['name', 'version', 'digest']);
const ALLOWED_SCRATCH_KEYS = new Set([
  'verified',
  'relativeFileName',
  'byteLength',
  'sha256',
  'outsideReadOnlyInput',
]);
const ALLOWED_SCENARIO_COUNT_KEYS = new Set(['total', 'passed', 'failed', 'skipped']);
const ALLOWED_SCENARIO_KEYS = new Set(['name', 'status', 'assertionCount']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasUnexpectedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(record).some((key) => !allowed.has(key));
}

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHARS.test(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value);
}

function isFixtureName(value: unknown): value is P2FixtureName {
  return value === 'passing' || value === 'failing';
}

function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0
  );
}

function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}

function isSafeRelativeScratchFileName(value: unknown): value is string {
  if (!isNonEmptySafeString(value)) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\') || value.includes(':')) {
    return false;
  }
  const segments = value.split('/');
  return (
    segments.length > 0 &&
    segments.every(
      (segment) =>
        segment.length > 0 &&
        segment !== '.' &&
        segment !== '..' &&
        SAFE_RELATIVE_SEGMENT.test(segment),
    )
  );
}

function digestsEqual(a: string, b: string): boolean {
  if (!isSha256Hex(a) || !isSha256Hex(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function resolveCanonicalFixtureNameByDigest(digest: string): P2FixtureName | null {
  if (!isSha256Hex(digest)) return null;
  if (digestsEqual(digest, getP2SyntheticFixture('passing').contentDigest)) {
    return 'passing';
  }
  if (digestsEqual(digest, getP2SyntheticFixture('failing').contentDigest)) {
    return 'failing';
  }
  return null;
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (isPlainRecord(item)) {
      return Object.fromEntries(
        Object.entries(item)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [key, normalize(entry)]),
      );
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseDependencySpecs(raw: unknown): readonly P2GherkinDependencySpec[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const seen = new Set<string>();
  const deps: P2GherkinDependencySpec[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || hasUnexpectedKeys(item, ALLOWED_DEPENDENCY_KEYS)) {
      return null;
    }
    const { name, version, digest } = item;
    if (
      !isNonEmptySafeString(name) ||
      !isNonEmptySafeString(version) ||
      !isSha256Hex(digest) ||
      seen.has(name)
    ) {
      return null;
    }
    seen.add(name);
    deps.push(Object.freeze({ name, version, digest }));
  }
  deps.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return Object.freeze(deps);
}

function dependenciesMatch(
  actual: readonly P2GherkinDependencySpec[],
  expected: readonly P2GherkinDependencySpec[],
): boolean {
  if (actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    const a = actual[i];
    const e = expected[i];
    if (!a || !e) return false;
    if (a.name !== e.name || a.version !== e.version || !digestsEqual(a.digest, e.digest)) {
      return false;
    }
  }
  return true;
}

type ValidatedExpectedIdentity =
  | {
      readonly ok: true;
      readonly canonicalFixtureName: P2FixtureName;
      readonly expectedDeps: readonly P2GherkinDependencySpec[];
    }
  | {
      readonly ok: false;
      readonly canonicalFixtureName: P2FixtureName | null;
      readonly expectedDeps: readonly P2GherkinDependencySpec[] | null;
    };

function validateExpectedIdentity(params: P2ExpectedIdentityParams): ValidatedExpectedIdentity {
  const canonicalFixtureName = resolveCanonicalFixtureNameByDigest(params.expectedFixtureDigest);
  const expectedDeps = parseDependencySpecs(params.expectedGherkinDependencies);
  const valid =
    isNonEmptySafeString(params.checkId) &&
    isNonEmptySafeString(params.profileVersion) &&
    isSha256Hex(params.profileDigest) &&
    isSha256Hex(params.inputsDigest) &&
    canonicalFixtureName !== null &&
    isNonEmptySafeString(params.expectedPythonVersion) &&
    isSha256Hex(params.expectedPythonRuntimeDigest) &&
    expectedDeps !== null;

  if (!valid || canonicalFixtureName === null || expectedDeps === null) {
    return { ok: false, canonicalFixtureName, expectedDeps };
  }
  return { ok: true, canonicalFixtureName, expectedDeps };
}

type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: 'missing_evidence' | 'contradictory_observation' };

function parseScratchEvidence(raw: unknown): ParseResult<P2ScratchTempFileEvidence> {
  if (raw === undefined || raw === null) {
    return { ok: false, reason: 'missing_evidence' };
  }
  if (!isPlainRecord(raw) || hasUnexpectedKeys(raw, ALLOWED_SCRATCH_KEYS)) {
    return { ok: false, reason: 'contradictory_observation' };
  }
  const { verified, relativeFileName, byteLength, sha256, outsideReadOnlyInput } = raw;
  if (
    verified !== true ||
    outsideReadOnlyInput !== true ||
    !isSafeRelativeScratchFileName(relativeFileName) ||
    !isPositiveInteger(byteLength) ||
    byteLength > MAX_SCRATCH_TEMP_FILE_BYTES ||
    !isSha256Hex(sha256)
  ) {
    return { ok: false, reason: 'contradictory_observation' };
  }
  return {
    ok: true,
    value: Object.freeze({
      verified: true,
      relativeFileName,
      byteLength,
      sha256,
      outsideReadOnlyInput: true,
    }),
  };
}

function parseScenarioCounts(raw: unknown): ParseResult<P2ScenarioCounts> {
  if (raw === undefined || raw === null) {
    return { ok: false, reason: 'missing_evidence' };
  }
  if (!isPlainRecord(raw) || hasUnexpectedKeys(raw, ALLOWED_SCENARIO_COUNT_KEYS)) {
    return { ok: false, reason: 'contradictory_observation' };
  }
  const { total, passed, failed, skipped } = raw;
  if (
    !isPositiveInteger(total) ||
    !isNonNegativeInteger(passed) ||
    !isNonNegativeInteger(failed) ||
    !isNonNegativeInteger(skipped) ||
    passed + failed + skipped !== total
  ) {
    return { ok: false, reason: 'contradictory_observation' };
  }
  return {
    ok: true,
    value: Object.freeze({ total, passed, failed, skipped }),
  };
}

function parseScenarios(raw: unknown): ParseResult<readonly P2ScenarioResult[]> {
  if (raw === undefined || raw === null) {
    return { ok: false, reason: 'missing_evidence' };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'contradictory_observation' };
  }
  if (raw.length === 0) {
    return { ok: false, reason: 'missing_evidence' };
  }
  const seen = new Set<string>();
  const results: P2ScenarioResult[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || hasUnexpectedKeys(item, ALLOWED_SCENARIO_KEYS)) {
      return { ok: false, reason: 'contradictory_observation' };
    }
    const { name, status, assertionCount } = item;
    if (
      !isNonEmptySafeString(name) ||
      seen.has(name) ||
      (status !== 'passed' && status !== 'failed') ||
      !isPositiveInteger(assertionCount)
    ) {
      return { ok: false, reason: 'contradictory_observation' };
    }
    seen.add(name);
    results.push(Object.freeze({ name, status, assertionCount }));
  }
  return { ok: true, value: Object.freeze(results) };
}

function buildFailClosedReport(params: {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly fixtureName: P2FixtureName;
  readonly fixtureDigest: string;
  readonly pythonVersion: string;
  readonly pythonRuntimeDigest: string;
  readonly gherkinDependencies: readonly P2GherkinDependencySpec[];
  readonly reason: UnknownVerificationReason;
  readonly trusted: boolean;
}): P2EvidenceReport {
  const evidenceDigest = sha256Hex(
    canonicalJson({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      fixtureName: params.fixtureName,
      fixtureDigest: params.fixtureDigest,
      pythonVersion: params.pythonVersion,
      pythonRuntimeDigest: params.pythonRuntimeDigest,
      gherkinDependencies: params.gherkinDependencies,
      scratchTempFileCreated: null,
      inputUnchanged: null,
      scenarioCounts: null,
      scenarios: [],
      reason: params.reason,
    }),
  );
  const classification = classifyVerificationObservation({
    outcome: 'unknown',
    reason: params.reason,
    trusted: params.trusted,
    evidenceDigest,
  });
  return {
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    profileDigest: params.profileDigest,
    inputsDigest: params.inputsDigest,
    fixtureName: params.fixtureName,
    fixtureDigest: params.fixtureDigest,
    pythonVersion: params.pythonVersion,
    pythonRuntimeDigest: params.pythonRuntimeDigest,
    gherkinDependencies: params.gherkinDependencies,
    scratchTempFileCreated: null,
    inputUnchanged: null,
    scenarioCounts: null,
    scenarios: [],
    evidenceDigest,
    classification,
  };
}

export function evaluateP2Execution(
  params: P2ExpectedIdentityParams & { readonly observation: unknown },
): P2EvidenceReport {
  const identity = validateExpectedIdentity(params);
  const obsFixtureCandidate =
    isPlainRecord(params.observation) && isFixtureName(params.observation['fixtureName'])
      ? params.observation['fixtureName']
      : 'passing';

  const baseMeta = {
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    profileDigest: params.profileDigest,
    inputsDigest: params.inputsDigest,
    fixtureName: identity.canonicalFixtureName ?? obsFixtureCandidate,
    fixtureDigest: params.expectedFixtureDigest,
    pythonVersion: params.expectedPythonVersion,
    pythonRuntimeDigest: params.expectedPythonRuntimeDigest,
    gherkinDependencies: identity.expectedDeps ?? Object.freeze([]),
  };

  if (!identity.ok) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const { canonicalFixtureName, expectedDeps } = identity;

  if (!isPlainRecord(params.observation) || params.observation['trusted'] !== true) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'untrusted_observation',
      trusted: false,
    });
  }

  const obs = params.observation;
  if (hasUnexpectedKeys(obs, ALLOWED_OBSERVATION_KEYS)) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const fixtureName = isFixtureName(obs['fixtureName']) ? obs['fixtureName'] : null;
  if (fixtureName === null || fixtureName !== canonicalFixtureName) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const rawPythonVersion = obs['pythonVersion'];
  const rawPythonRuntimeDigest = obs['pythonRuntimeDigest'];
  const rawFixtureDigest = obs['fixtureDigest'];
  const observedDeps = parseDependencySpecs(obs['gherkinDependencies']);
  if (
    !isNonEmptySafeString(rawPythonVersion) ||
    rawPythonVersion !== params.expectedPythonVersion ||
    !isSha256Hex(rawPythonRuntimeDigest) ||
    !digestsEqual(rawPythonRuntimeDigest, params.expectedPythonRuntimeDigest) ||
    !isSha256Hex(rawFixtureDigest) ||
    !digestsEqual(rawFixtureDigest, params.expectedFixtureDigest) ||
    observedDeps === null ||
    !dependenciesMatch(observedDeps, expectedDeps)
  ) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const rawInputBefore = obs['inputDigestBefore'];
  const rawInputAfter = obs['inputDigestAfter'];
  const rawInputUnchanged = obs['inputUnchanged'];
  if (
    rawInputBefore === undefined ||
    rawInputBefore === null ||
    rawInputAfter === undefined ||
    rawInputAfter === null ||
    rawInputUnchanged === undefined ||
    rawInputUnchanged === null
  ) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'missing_evidence',
      trusted: true,
    });
  }
  if (
    rawInputUnchanged !== true ||
    !isSha256Hex(rawInputBefore) ||
    !isSha256Hex(rawInputAfter) ||
    !digestsEqual(rawInputBefore, params.expectedFixtureDigest) ||
    !digestsEqual(rawInputAfter, rawInputBefore)
  ) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const scratchResult = parseScratchEvidence(obs['scratchTempFileCreated']);
  if (!scratchResult.ok) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: scratchResult.reason,
      trusted: true,
    });
  }

  const countsResult = parseScenarioCounts(obs['scenarioCounts']);
  if (!countsResult.ok) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: countsResult.reason,
      trusted: true,
    });
  }
  const counts = countsResult.value;
  if (counts.skipped > 0) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'missing_evidence',
      trusted: true,
    });
  }

  const expectedFixture = getP2SyntheticFixture(canonicalFixtureName);
  if (counts.total !== expectedFixture.expectedScenarioCount) {
    return buildFailClosedReport({
      ...baseMeta,
      reason:
        counts.total < expectedFixture.expectedScenarioCount
          ? 'missing_evidence'
          : 'contradictory_observation',
      trusted: true,
    });
  }

  const scenariosResult = parseScenarios(obs['scenarios']);
  if (!scenariosResult.ok) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: scenariosResult.reason,
      trusted: true,
    });
  }
  const scenarios = scenariosResult.value;
  const observedPassed = scenarios.filter((scenario) => scenario.status === 'passed').length;
  const observedFailed = scenarios.filter((scenario) => scenario.status === 'failed').length;
  const expectedScenarioSet = new Set(expectedFixture.scenarioNames);
  const matchesPinnedInventory =
    scenarios.length === expectedScenarioSet.size &&
    scenarios.every((scenario) => expectedScenarioSet.has(scenario.name));

  if (
    scenarios.length !== counts.total ||
    observedPassed !== counts.passed ||
    observedFailed !== counts.failed ||
    !matchesPinnedInventory
  ) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  // Known negative-control fixture contains an intentional assertion mismatch; an all-green
  // observation contradicts the pinned fixture and must fail closed as unknown.
  if (canonicalFixtureName === 'failing' && observedFailed === 0) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const evidenceDigest = sha256Hex(
    canonicalJson({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      fixtureName,
      fixtureDigest: rawFixtureDigest,
      pythonVersion: rawPythonVersion,
      pythonRuntimeDigest: rawPythonRuntimeDigest,
      gherkinDependencies: observedDeps,
      scratchTempFileCreated: scratchResult.value,
      inputDigestBefore: rawInputBefore,
      inputDigestAfter: rawInputAfter,
      inputUnchanged: true,
      scenarioCounts: counts,
      scenarios,
    }),
  );

  const classification = classifyVerificationObservation(
    observedFailed > 0
      ? {
          outcome: 'assertion_failure',
          reason: 'assertion_failed',
          trusted: true,
          evidenceDigest,
        }
      : {
          outcome: 'pass',
          reason: 'verified_pass',
          trusted: true,
          evidenceDigest,
        },
  );

  return {
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    profileDigest: params.profileDigest,
    inputsDigest: params.inputsDigest,
    fixtureName,
    fixtureDigest: rawFixtureDigest,
    pythonVersion: rawPythonVersion,
    pythonRuntimeDigest: rawPythonRuntimeDigest,
    gherkinDependencies: observedDeps,
    scratchTempFileCreated: scratchResult.value,
    inputUnchanged: true,
    scenarioCounts: counts,
    scenarios,
    evidenceDigest,
    classification,
  };
}

export function classifyP2Unavailable(
  params: P2ExpectedIdentityParams & { readonly reason: UnavailableVerificationReason },
): P2EvidenceReport {
  const identity = validateExpectedIdentity(params);
  if (!identity.ok) {
    return buildFailClosedReport({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      fixtureName: identity.canonicalFixtureName ?? 'passing',
      fixtureDigest: params.expectedFixtureDigest,
      pythonVersion: params.expectedPythonVersion,
      pythonRuntimeDigest: params.expectedPythonRuntimeDigest,
      gherkinDependencies: identity.expectedDeps ?? Object.freeze([]),
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const { canonicalFixtureName, expectedDeps } = identity;

  const evidenceDigest = sha256Hex(
    canonicalJson({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      fixtureName: canonicalFixtureName,
      fixtureDigest: params.expectedFixtureDigest,
      pythonVersion: params.expectedPythonVersion,
      pythonRuntimeDigest: params.expectedPythonRuntimeDigest,
      gherkinDependencies: expectedDeps,
      scratchTempFileCreated: null,
      inputUnchanged: null,
      scenarioCounts: null,
      scenarios: [],
      reason: params.reason,
    }),
  );

  const classification = classifyVerificationObservation({
    outcome: 'unavailable',
    reason: params.reason,
    trusted: true,
    evidenceDigest,
  });

  return {
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    profileDigest: params.profileDigest,
    inputsDigest: params.inputsDigest,
    fixtureName: canonicalFixtureName,
    fixtureDigest: params.expectedFixtureDigest,
    pythonVersion: params.expectedPythonVersion,
    pythonRuntimeDigest: params.expectedPythonRuntimeDigest,
    gherkinDependencies: expectedDeps,
    scratchTempFileCreated: null,
    inputUnchanged: null,
    scenarioCounts: null,
    scenarios: [],
    evidenceDigest,
    classification,
  };
}
