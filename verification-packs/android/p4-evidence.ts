import { createHash, timingSafeEqual } from 'node:crypto';

import {
  classifyVerificationObservation,
  isUnavailableVerificationReason,
  type ClassifiedVerificationObservation,
  type UnavailableVerificationReason,
  type UnknownVerificationReason,
} from '../../src/domain/verification';
import {
  getP4SyntheticFixture,
  isAllowedP4AssertionValue,
  resolveP4FixtureNameByDigest,
  type P4FixtureName,
} from './p4-fixtures';

export interface P4PinnedLibrary {
  readonly name: string;
  readonly version: string;
  readonly digest: string;
}

export interface P4FixtureAssertionResult {
  readonly assertionId: string;
  readonly passed: boolean;
  readonly expected: string;
  readonly actual: string;
}

export interface P4ExpectedPins {
  readonly emulatorVersion: string;
  readonly emulatorDigest: string;
  readonly avdImageDigest: string;
  readonly requiredLibraries: readonly P4PinnedLibrary[];
  readonly fixtureName: P4FixtureName;
  readonly fixtureDigest: string;
}

export interface P4RawExecutionObservation {
  readonly trusted: boolean;
  readonly emulatorVersion: string;
  readonly emulatorDigest: string;
  readonly avdImageDigest: string;
  readonly requiredLibraries: readonly P4PinnedLibrary[];
  readonly fixtureName: P4FixtureName;
  readonly fixtureDigest: string;
  readonly emulatorBooted: boolean;
  readonly bootElapsedMs: number;
  readonly scopedPrivateAdb: boolean;
  readonly hostAdbAccessed: false;
  readonly physicalOrSharedDeviceAttached: false;
  readonly observedDeviceSerial: string;
  readonly observedDeviceCount: 1;
  readonly fixtureReady: boolean;
  readonly assertions: readonly P4FixtureAssertionResult[];
  readonly note?: unknown;
}

export interface P4EvidenceReport {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly emulatorVersion: string;
  readonly emulatorDigest: string;
  readonly avdImageDigest: string;
  readonly requiredLibraries: readonly P4PinnedLibrary[];
  readonly fixtureName: P4FixtureName;
  readonly fixtureDigest: string;
  readonly observedDeviceSerial: string | null;
  readonly observedDeviceCount: number | null;
  readonly bootElapsedMs: number | null;
  readonly assertions: readonly P4FixtureAssertionResult[];
  readonly evidenceDigest: string;
  readonly classification: ClassifiedVerificationObservation;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SCOPED_EMULATOR_SERIAL_PATTERN = /^emulator-\d+$/;

const ALLOWED_OBSERVATION_KEYS = new Set([
  'trusted',
  'emulatorVersion',
  'emulatorDigest',
  'avdImageDigest',
  'requiredLibraries',
  'fixtureName',
  'fixtureDigest',
  'emulatorBooted',
  'bootElapsedMs',
  'scopedPrivateAdb',
  'hostAdbAccessed',
  'physicalOrSharedDeviceAttached',
  'observedDeviceSerial',
  'observedDeviceCount',
  'fixtureReady',
  'assertions',
  // Opaque free-text field explicitly ignored per verification contract.
  'note',
]);

const ALLOWED_EXPECTED_PIN_KEYS = new Set([
  'emulatorVersion',
  'emulatorDigest',
  'avdImageDigest',
  'requiredLibraries',
  'fixtureName',
  'fixtureDigest',
]);

const ALLOWED_LIBRARY_KEYS = new Set(['name', 'version', 'digest']);
const ALLOWED_ASSERTION_KEYS = new Set(['assertionId', 'passed', 'expected', 'actual']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

function isFixtureName(value: unknown): value is P4FixtureName {
  return value === 'known_ready' || value === 'assertion_failing';
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function digestsEqual(a: string, b: string): boolean {
  if (!isSha256Hex(a) || !isSha256Hex(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (isPlainRecord(item)) {
      return Object.fromEntries(
        Object.entries(item)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => compareStrings(a, b))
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

function hasValidExpectedFixturePin(pins: P4ExpectedPins): boolean {
  return resolveP4FixtureNameByDigest(pins.fixtureDigest) === pins.fixtureName;
}

function parseLibraries(raw: unknown): readonly P4PinnedLibrary[] | null {
  if (!Array.isArray(raw) || raw.length === 0) {
    return null;
  }
  const seen = new Set<string>();
  const libs: P4PinnedLibrary[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry) || hasUnexpectedKeys(entry, ALLOWED_LIBRARY_KEYS)) {
      return null;
    }
    const { name, version, digest } = entry;
    if (
      !isNonEmptySafeString(name) ||
      !isNonEmptySafeString(version) ||
      !isSha256Hex(digest) ||
      seen.has(name)
    ) {
      return null;
    }
    seen.add(name);
    libs.push(Object.freeze({ name, version, digest }));
  }
  libs.sort((a, b) => compareStrings(a.name, b.name));
  return Object.freeze(libs);
}

function parseExpectedPins(raw: unknown): P4ExpectedPins | null {
  if (!isPlainRecord(raw) || hasUnexpectedKeys(raw, ALLOWED_EXPECTED_PIN_KEYS)) {
    return null;
  }
  const emulatorVersion = raw['emulatorVersion'];
  const emulatorDigest = raw['emulatorDigest'];
  const avdImageDigest = raw['avdImageDigest'];
  const fixtureName = raw['fixtureName'];
  const fixtureDigest = raw['fixtureDigest'];
  const requiredLibraries = parseLibraries(raw['requiredLibraries']);
  if (
    !isNonEmptySafeString(emulatorVersion) ||
    !isSha256Hex(emulatorDigest) ||
    !isSha256Hex(avdImageDigest) ||
    !isFixtureName(fixtureName) ||
    !isSha256Hex(fixtureDigest) ||
    !requiredLibraries
  ) {
    return null;
  }
  return Object.freeze({
    emulatorVersion,
    emulatorDigest,
    avdImageDigest,
    requiredLibraries,
    fixtureName,
    fixtureDigest,
  });
}

function snapshotFallbackPins(raw: unknown): P4ExpectedPins {
  if (!isPlainRecord(raw)) {
    return Object.freeze({
      emulatorVersion: '',
      emulatorDigest: '',
      avdImageDigest: '',
      requiredLibraries: Object.freeze([]),
      fixtureName: 'known_ready',
      fixtureDigest: '',
    });
  }
  const libs = Array.isArray(raw['requiredLibraries'])
    ? Object.freeze(
        raw['requiredLibraries']
          .filter(
            (entry): entry is Record<string, unknown> =>
              isPlainRecord(entry) &&
              typeof entry['name'] === 'string' &&
              typeof entry['version'] === 'string' &&
              typeof entry['digest'] === 'string',
          )
          .map((entry) =>
            Object.freeze({
              name: entry['name'] as string,
              version: entry['version'] as string,
              digest: entry['digest'] as string,
            }),
          )
          .sort((a, b) => compareStrings(a.name, b.name)),
      )
    : Object.freeze([]);
  return Object.freeze({
    emulatorVersion: typeof raw['emulatorVersion'] === 'string' ? raw['emulatorVersion'] : '',
    emulatorDigest: typeof raw['emulatorDigest'] === 'string' ? raw['emulatorDigest'] : '',
    avdImageDigest: typeof raw['avdImageDigest'] === 'string' ? raw['avdImageDigest'] : '',
    requiredLibraries: libs,
    fixtureName: isFixtureName(raw['fixtureName']) ? raw['fixtureName'] : 'known_ready',
    fixtureDigest: typeof raw['fixtureDigest'] === 'string' ? raw['fixtureDigest'] : '',
  });
}

function buildFailClosedReport(params: {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly pins: P4ExpectedPins;
  readonly reason: UnknownVerificationReason;
  readonly trusted: boolean;
}): P4EvidenceReport {
  const evidenceDigest = sha256Hex(
    canonicalJson({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      emulatorVersion: params.pins.emulatorVersion,
      emulatorDigest: params.pins.emulatorDigest,
      avdImageDigest: params.pins.avdImageDigest,
      requiredLibraries: params.pins.requiredLibraries,
      fixtureName: params.pins.fixtureName,
      fixtureDigest: params.pins.fixtureDigest,
      observedDeviceSerial: null,
      observedDeviceCount: null,
      bootElapsedMs: null,
      assertions: [],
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
    emulatorVersion: params.pins.emulatorVersion,
    emulatorDigest: params.pins.emulatorDigest,
    avdImageDigest: params.pins.avdImageDigest,
    requiredLibraries: params.pins.requiredLibraries,
    fixtureName: params.pins.fixtureName,
    fixtureDigest: params.pins.fixtureDigest,
    observedDeviceSerial: null,
    observedDeviceCount: null,
    bootElapsedMs: null,
    assertions: [],
    evidenceDigest,
    classification,
  };
}

type LibrariesMatchResult =
  | { readonly ok: true; readonly libraries: readonly P4PinnedLibrary[] }
  | { readonly ok: false; readonly reason: 'missing_evidence' | 'contradictory_observation' };

function matchObservedLibraries(
  rawObserved: unknown,
  expected: readonly P4PinnedLibrary[],
): LibrariesMatchResult {
  if (!Array.isArray(rawObserved)) {
    return { ok: false, reason: 'missing_evidence' };
  }
  const parsed = parseLibraries(rawObserved);
  if (!parsed) {
    return {
      ok: false,
      reason: rawObserved.length === 0 ? 'missing_evidence' : 'contradictory_observation',
    };
  }
  const expectedByName = new Map(expected.map((lib) => [lib.name, lib]));
  for (const observed of parsed) {
    const pinned = expectedByName.get(observed.name);
    if (!pinned) {
      return { ok: false, reason: 'contradictory_observation' };
    }
    if (observed.version !== pinned.version || !digestsEqual(observed.digest, pinned.digest)) {
      return { ok: false, reason: 'contradictory_observation' };
    }
  }
  if (parsed.length < expected.length) {
    return { ok: false, reason: 'missing_evidence' };
  }
  return { ok: true, libraries: parsed };
}

type AssertionsParseResult =
  | { readonly ok: true; readonly assertions: readonly P4FixtureAssertionResult[] }
  | { readonly ok: false; readonly reason: 'missing_evidence' | 'contradictory_observation' };

function parseAndMatchAssertions(
  rawAssertions: unknown,
  fixtureName: P4FixtureName,
): AssertionsParseResult {
  if (!Array.isArray(rawAssertions)) {
    return { ok: false, reason: 'missing_evidence' };
  }
  if (rawAssertions.length === 0) {
    return { ok: false, reason: 'missing_evidence' };
  }
  const canonicalFixture = getP4SyntheticFixture(fixtureName);
  const pinnedById = new Map(
    canonicalFixture.payload.assertions.map((entry) => [entry.assertionId, entry]),
  );
  const seen = new Set<string>();
  const results: P4FixtureAssertionResult[] = [];

  for (const entry of rawAssertions) {
    if (!isPlainRecord(entry) || hasUnexpectedKeys(entry, ALLOWED_ASSERTION_KEYS)) {
      return { ok: false, reason: 'contradictory_observation' };
    }
    const { assertionId, passed, expected, actual } = entry;
    if (
      !isNonEmptySafeString(assertionId) ||
      typeof passed !== 'boolean' ||
      !isNonEmptySafeString(expected) ||
      !isAllowedP4AssertionValue(assertionId, actual) ||
      seen.has(assertionId)
    ) {
      return { ok: false, reason: 'contradictory_observation' };
    }
    const pinned = pinnedById.get(assertionId);
    if (!pinned || expected !== pinned.expected || passed !== (actual === expected)) {
      return { ok: false, reason: 'contradictory_observation' };
    }
    // Known-negative fixture assertions must never be claimed as passing.
    if (pinned.fixtureValue !== pinned.expected && actual === pinned.expected) {
      return { ok: false, reason: 'contradictory_observation' };
    }
    seen.add(assertionId);
    results.push(Object.freeze({ assertionId, passed, expected, actual }));
  }

  if (results.length < pinnedById.size) {
    return { ok: false, reason: 'missing_evidence' };
  }
  results.sort((a, b) => compareStrings(a.assertionId, b.assertionId));
  return { ok: true, assertions: Object.freeze(results) };
}

export function evaluateP4Execution(params: {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly expectedPins: P4ExpectedPins;
  readonly observation: unknown;
}): P4EvidenceReport {
  const parsedPins = parseExpectedPins(params.expectedPins);
  const fallbackPins = parsedPins ?? snapshotFallbackPins(params.expectedPins);
  const baseMeta = {
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    profileDigest: params.profileDigest,
    inputsDigest: params.inputsDigest,
    pins: fallbackPins,
  };

  if (
    !isNonEmptySafeString(params.checkId) ||
    !isNonEmptySafeString(params.profileVersion) ||
    !isSha256Hex(params.profileDigest) ||
    !isSha256Hex(params.inputsDigest) ||
    !parsedPins ||
    !hasValidExpectedFixturePin(parsedPins)
  ) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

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

  if (obs['hostAdbAccessed'] !== false || obs['physicalOrSharedDeviceAttached'] !== false) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  if (
    obs['emulatorBooted'] !== true ||
    !isFiniteNonNegative(obs['bootElapsedMs']) ||
    obs['scopedPrivateAdb'] !== true ||
    obs['fixtureReady'] !== true
  ) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const observedDeviceSerial = obs['observedDeviceSerial'];
  const observedDeviceCount = obs['observedDeviceCount'];
  if (
    typeof observedDeviceSerial !== 'string' ||
    !SCOPED_EMULATOR_SERIAL_PATTERN.test(observedDeviceSerial) ||
    observedDeviceCount !== 1
  ) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  if (
    obs['emulatorVersion'] !== parsedPins.emulatorVersion ||
    !isSha256Hex(obs['emulatorDigest']) ||
    !digestsEqual(obs['emulatorDigest'], parsedPins.emulatorDigest) ||
    !isSha256Hex(obs['avdImageDigest']) ||
    !digestsEqual(obs['avdImageDigest'], parsedPins.avdImageDigest) ||
    obs['fixtureName'] !== parsedPins.fixtureName ||
    !isSha256Hex(obs['fixtureDigest']) ||
    !digestsEqual(obs['fixtureDigest'], parsedPins.fixtureDigest)
  ) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const librariesResult = matchObservedLibraries(
    obs['requiredLibraries'],
    parsedPins.requiredLibraries,
  );
  if (!librariesResult.ok) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: librariesResult.reason,
      trusted: true,
    });
  }

  const assertionsResult = parseAndMatchAssertions(obs['assertions'], parsedPins.fixtureName);
  if (!assertionsResult.ok) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: assertionsResult.reason,
      trusted: true,
    });
  }

  const bootElapsedMs = obs['bootElapsedMs'];
  const evidenceDigest = sha256Hex(
    canonicalJson({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      emulatorVersion: parsedPins.emulatorVersion,
      emulatorDigest: parsedPins.emulatorDigest,
      avdImageDigest: parsedPins.avdImageDigest,
      requiredLibraries: librariesResult.libraries,
      fixtureName: parsedPins.fixtureName,
      fixtureDigest: parsedPins.fixtureDigest,
      observedDeviceSerial,
      observedDeviceCount: 1,
      bootElapsedMs,
      assertions: assertionsResult.assertions,
    }),
  );

  const anyAssertionFailed = assertionsResult.assertions.some((entry) => !entry.passed);
  const classification = classifyVerificationObservation(
    anyAssertionFailed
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
    emulatorVersion: parsedPins.emulatorVersion,
    emulatorDigest: parsedPins.emulatorDigest,
    avdImageDigest: parsedPins.avdImageDigest,
    requiredLibraries: librariesResult.libraries,
    fixtureName: parsedPins.fixtureName,
    fixtureDigest: parsedPins.fixtureDigest,
    observedDeviceSerial,
    observedDeviceCount: 1,
    bootElapsedMs,
    assertions: assertionsResult.assertions,
    evidenceDigest,
    classification,
  };
}

export function classifyP4Unavailable(params: {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly expectedPins: P4ExpectedPins;
  readonly reason: UnavailableVerificationReason;
  readonly note?: unknown;
}): P4EvidenceReport {
  const parsedPins = parseExpectedPins(params.expectedPins);
  const pins = parsedPins ?? snapshotFallbackPins(params.expectedPins);
  if (!isUnavailableVerificationReason(params.reason)) {
    return buildFailClosedReport({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      pins,
      reason: 'unknown_reason',
      trusted: true,
    });
  }
  if (
    !isNonEmptySafeString(params.checkId) ||
    !isNonEmptySafeString(params.profileVersion) ||
    !isSha256Hex(params.profileDigest) ||
    !isSha256Hex(params.inputsDigest) ||
    !parsedPins ||
    !hasValidExpectedFixturePin(parsedPins)
  ) {
    return buildFailClosedReport({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      pins,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  // Opaque free-text params.note is intentionally ignored and excluded from the digest.
  const evidenceDigest = sha256Hex(
    canonicalJson({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      emulatorVersion: parsedPins.emulatorVersion,
      emulatorDigest: parsedPins.emulatorDigest,
      avdImageDigest: parsedPins.avdImageDigest,
      requiredLibraries: parsedPins.requiredLibraries,
      fixtureName: parsedPins.fixtureName,
      fixtureDigest: parsedPins.fixtureDigest,
      observedDeviceSerial: null,
      observedDeviceCount: null,
      bootElapsedMs: null,
      assertions: [],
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
    emulatorVersion: parsedPins.emulatorVersion,
    emulatorDigest: parsedPins.emulatorDigest,
    avdImageDigest: parsedPins.avdImageDigest,
    requiredLibraries: parsedPins.requiredLibraries,
    fixtureName: parsedPins.fixtureName,
    fixtureDigest: parsedPins.fixtureDigest,
    observedDeviceSerial: null,
    observedDeviceCount: null,
    bootElapsedMs: null,
    assertions: [],
    evidenceDigest,
    classification,
  };
}
