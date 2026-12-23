import { createHash, timingSafeEqual } from 'node:crypto';

import {
  classifyVerificationObservation,
  isUnavailableVerificationReason,
  type ClassifiedVerificationObservation,
  type UnavailableVerificationReason,
  type UnknownVerificationReason,
} from '../../src/domain/verification';

export interface P3BaselineIdentity {
  readonly baselineId: string;
  readonly revisionSha: string;
  readonly fixtureBundleDigest: string;
  readonly browserVersion: string;
  readonly browserRuntimeDigest: string;
  readonly isolationNetworkMode: 'loopback_isolated';
}

/**
 * Cold-load measurement sample. Timing fields (`navigationStartMs`,
 * `domContentLoadedMs`, `loadEventEndMs`, and `firstContentfulPaintMs`) share the
 * same monotonic time origin (typically relative to navigation start, so
 * `navigationStartMs === 0`) and must be ordered chronologically.
 */
export interface P3ColdLoadSample {
  readonly surfaceId: string;
  readonly sampleIndex: number;
  readonly coldContextIsolated: true;
  readonly cacheDisabled: true;
  readonly httpStatus: number;
  readonly navigationStartMs: number;
  readonly domContentLoadedMs: number;
  readonly loadEventEndMs: number;
  readonly firstContentfulPaintMs: number | null;
  readonly transferBytes: number;
  readonly documentDigest: string;
}

export interface P3SurfaceSummary {
  readonly surfaceId: string;
  readonly sampleCount: number;
  readonly medianDomContentLoadedMs: number;
  readonly medianLoadEventEndMs: number;
  readonly minLoadEventEndMs: number;
  readonly maxLoadEventEndMs: number;
  readonly samples: readonly P3ColdLoadSample[];
}

export interface P3MeasurementReport {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly baseline: P3BaselineIdentity;
  readonly requestedSurfaces: readonly string[];
  readonly requestedSamplesPerSurface: number;
  readonly surfaces: readonly P3SurfaceSummary[];
  readonly evidenceDigest: string;
  readonly classification: ClassifiedVerificationObservation;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const REVISION_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const ALLOWED_OBSERVATION_KEYS = new Set([
  'trusted',
  'baseline',
  'samples',
  // Opaque free-text field explicitly ignored per verification contract.
  'note',
]);

const ALLOWED_BASELINE_KEYS = new Set([
  'baselineId',
  'revisionSha',
  'fixtureBundleDigest',
  'browserVersion',
  'browserRuntimeDigest',
  'isolationNetworkMode',
]);

const ALLOWED_SAMPLE_KEYS = new Set([
  'surfaceId',
  'sampleIndex',
  'coldContextIsolated',
  'cacheDisabled',
  'httpStatus',
  'navigationStartMs',
  'domContentLoadedMs',
  'loadEventEndMs',
  'firstContentfulPaintMs',
  'transferBytes',
  'documentDigest',
]);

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

function isRevisionSha(value: unknown): value is string {
  return typeof value === 'string' && REVISION_SHA_PATTERN.test(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value > 0
  );
}

function digestsEqual(a: string, b: string): boolean {
  if (!isSha256Hex(a) || !isSha256Hex(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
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

function computeMedian(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  const low = sorted[mid - 1] ?? 0;
  const high = sorted[mid] ?? 0;
  return low + (high - low) / 2;
}

function isValidBaseline(value: unknown): value is P3BaselineIdentity {
  if (!isPlainRecord(value) || hasUnexpectedKeys(value, ALLOWED_BASELINE_KEYS)) {
    return false;
  }
  return (
    isNonEmptySafeString(value['baselineId']) &&
    isRevisionSha(value['revisionSha']) &&
    isSha256Hex(value['fixtureBundleDigest']) &&
    isNonEmptySafeString(value['browserVersion']) &&
    isSha256Hex(value['browserRuntimeDigest']) &&
    value['isolationNetworkMode'] === 'loopback_isolated'
  );
}

function snapshotBaseline(value: P3BaselineIdentity): P3BaselineIdentity {
  if (!isPlainRecord(value)) {
    return value;
  }
  return Object.freeze({
    baselineId: value.baselineId,
    revisionSha: value.revisionSha,
    fixtureBundleDigest: value.fixtureBundleDigest,
    browserVersion: value.browserVersion,
    browserRuntimeDigest: value.browserRuntimeDigest,
    isolationNetworkMode: value.isolationNetworkMode,
  });
}

function baselinesMatch(actual: P3BaselineIdentity, expected: P3BaselineIdentity): boolean {
  return (
    actual.baselineId === expected.baselineId &&
    actual.revisionSha === expected.revisionSha &&
    digestsEqual(actual.fixtureBundleDigest, expected.fixtureBundleDigest) &&
    actual.browserVersion === expected.browserVersion &&
    digestsEqual(actual.browserRuntimeDigest, expected.browserRuntimeDigest) &&
    actual.isolationNetworkMode === 'loopback_isolated' &&
    expected.isolationNetworkMode === 'loopback_isolated'
  );
}

function buildFailClosedReport(params: {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly baseline: P3BaselineIdentity;
  readonly requestedSurfaces: readonly string[];
  readonly requestedSamplesPerSurface: number;
  readonly reason: UnknownVerificationReason;
  readonly trusted: boolean;
}): P3MeasurementReport {
  const requestedSurfaces = [...params.requestedSurfaces];
  const baseline = snapshotBaseline(params.baseline);
  const evidenceDigest = sha256Hex(
    canonicalJson({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      baseline,
      requestedSurfaces,
      requestedSamplesPerSurface: params.requestedSamplesPerSurface,
      surfaces: [],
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
    baseline,
    requestedSurfaces,
    requestedSamplesPerSurface: params.requestedSamplesPerSurface,
    surfaces: [],
    evidenceDigest,
    classification,
  };
}

function parseColdLoadSample(
  raw: unknown,
  requestedSurfaceSet: ReadonlySet<string>,
  requestedSamplesPerSurface: number,
): P3ColdLoadSample | null {
  if (!isPlainRecord(raw) || hasUnexpectedKeys(raw, ALLOWED_SAMPLE_KEYS)) {
    return null;
  }
  const {
    surfaceId,
    sampleIndex,
    coldContextIsolated,
    cacheDisabled,
    httpStatus,
    navigationStartMs,
    domContentLoadedMs,
    loadEventEndMs,
    firstContentfulPaintMs,
    transferBytes,
    documentDigest,
  } = raw;

  if (
    !isNonEmptySafeString(surfaceId) ||
    !requestedSurfaceSet.has(surfaceId) ||
    typeof sampleIndex !== 'number' ||
    !Number.isFinite(sampleIndex) ||
    !Number.isInteger(sampleIndex) ||
    sampleIndex < 0 ||
    sampleIndex >= requestedSamplesPerSurface ||
    coldContextIsolated !== true ||
    cacheDisabled !== true ||
    typeof httpStatus !== 'number' ||
    !Number.isFinite(httpStatus) ||
    !Number.isInteger(httpStatus) ||
    httpStatus < 100 ||
    httpStatus > 599 ||
    !isFiniteNonNegative(navigationStartMs) ||
    !isFiniteNonNegative(domContentLoadedMs) ||
    !isFiniteNonNegative(loadEventEndMs) ||
    domContentLoadedMs < navigationStartMs ||
    loadEventEndMs < domContentLoadedMs ||
    !(firstContentfulPaintMs === null || isFiniteNonNegative(firstContentfulPaintMs)) ||
    !isPositiveInteger(transferBytes) ||
    !isSha256Hex(documentDigest)
  ) {
    return null;
  }

  return {
    surfaceId,
    sampleIndex,
    coldContextIsolated: true,
    cacheDisabled: true,
    httpStatus,
    navigationStartMs,
    domContentLoadedMs,
    loadEventEndMs,
    firstContentfulPaintMs,
    transferBytes,
    documentDigest,
  };
}

export function evaluateP3ColdLoadEvidence(params: {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly expectedBaseline: P3BaselineIdentity;
  readonly expectedSurfaceDigests: Readonly<Record<string, string>>;
  readonly requestedSurfaces: readonly string[];
  readonly requestedSamplesPerSurface: number;
  readonly observation: unknown;
}): P3MeasurementReport {
  const expectedBaseline = snapshotBaseline(params.expectedBaseline);
  const baseMeta = {
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    profileDigest: params.profileDigest,
    inputsDigest: params.inputsDigest,
    baseline: expectedBaseline,
    requestedSurfaces: Array.isArray(params.requestedSurfaces) ? params.requestedSurfaces : [],
    requestedSamplesPerSurface: params.requestedSamplesPerSurface,
  };

  if (
    !isNonEmptySafeString(params.checkId) ||
    !isNonEmptySafeString(params.profileVersion) ||
    !isSha256Hex(params.profileDigest) ||
    !isSha256Hex(params.inputsDigest) ||
    !isValidBaseline(params.expectedBaseline) ||
    !isPlainRecord(params.expectedSurfaceDigests) ||
    !Array.isArray(params.requestedSurfaces) ||
    params.requestedSurfaces.length === 0 ||
    !isPositiveInteger(params.requestedSamplesPerSurface)
  ) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const requestedSurfaceSet = new Set<string>();
  for (const surfaceId of params.requestedSurfaces) {
    if (
      !isNonEmptySafeString(surfaceId) ||
      requestedSurfaceSet.has(surfaceId) ||
      !Object.prototype.hasOwnProperty.call(params.expectedSurfaceDigests, surfaceId) ||
      !isSha256Hex(params.expectedSurfaceDigests[surfaceId])
    ) {
      return buildFailClosedReport({
        ...baseMeta,
        reason: 'contradictory_observation',
        trusted: true,
      });
    }
    requestedSurfaceSet.add(surfaceId);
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

  const rawBaseline = obs['baseline'];
  if (!isValidBaseline(rawBaseline) || !baselinesMatch(rawBaseline, expectedBaseline)) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }
  const verifiedBaseline = snapshotBaseline(rawBaseline);

  const rawSamples = obs['samples'];
  if (!Array.isArray(rawSamples) || rawSamples.length === 0) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'missing_evidence',
      trusted: true,
    });
  }

  const bySurface = new Map<string, Map<number, P3ColdLoadSample>>();
  for (const surfaceId of params.requestedSurfaces) {
    bySurface.set(surfaceId, new Map<number, P3ColdLoadSample>());
  }

  for (const entry of rawSamples) {
    const sample = parseColdLoadSample(
      entry,
      requestedSurfaceSet,
      params.requestedSamplesPerSurface,
    );
    if (!sample) {
      return buildFailClosedReport({
        ...baseMeta,
        reason: 'contradictory_observation',
        trusted: true,
      });
    }
    const surfaceSamples = bySurface.get(sample.surfaceId);
    if (!surfaceSamples || surfaceSamples.has(sample.sampleIndex)) {
      return buildFailClosedReport({
        ...baseMeta,
        reason: 'contradictory_observation',
        trusted: true,
      });
    }
    surfaceSamples.set(sample.sampleIndex, sample);
  }

  const summaries: P3SurfaceSummary[] = [];
  let hasAssertionFailure = false;

  for (const surfaceId of params.requestedSurfaces) {
    const surfaceSamples = bySurface.get(surfaceId);
    const expectedDigest = params.expectedSurfaceDigests[surfaceId];
    if (
      !surfaceSamples ||
      !expectedDigest ||
      surfaceSamples.size !== params.requestedSamplesPerSurface
    ) {
      return buildFailClosedReport({
        ...baseMeta,
        reason: 'missing_evidence',
        trusted: true,
      });
    }

    const orderedSamples: P3ColdLoadSample[] = [];
    for (let sampleIndex = 0; sampleIndex < params.requestedSamplesPerSurface; sampleIndex += 1) {
      const sample = surfaceSamples.get(sampleIndex);
      if (!sample) {
        return buildFailClosedReport({
          ...baseMeta,
          reason: 'missing_evidence',
          trusted: true,
        });
      }
      if (sample.httpStatus !== 200 || !digestsEqual(sample.documentDigest, expectedDigest)) {
        hasAssertionFailure = true;
      }
      orderedSamples.push(sample);
    }

    const dclValues = orderedSamples.map((s) => s.domContentLoadedMs);
    const loadValues = orderedSamples.map((s) => s.loadEventEndMs);
    summaries.push({
      surfaceId,
      sampleCount: orderedSamples.length,
      medianDomContentLoadedMs: computeMedian(dclValues),
      medianLoadEventEndMs: computeMedian(loadValues),
      minLoadEventEndMs: Math.min(...loadValues),
      maxLoadEventEndMs: Math.max(...loadValues),
      samples: orderedSamples,
    });
  }

  const requestedSurfaces = [...params.requestedSurfaces];
  const evidenceDigest = sha256Hex(
    canonicalJson({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      baseline: verifiedBaseline,
      requestedSurfaces,
      requestedSamplesPerSurface: params.requestedSamplesPerSurface,
      surfaces: summaries,
    }),
  );

  // No invented performance budgets: healthy HTTP 200 + matching documentDigest always passes
  // regardless of load latency.
  const classification = classifyVerificationObservation(
    hasAssertionFailure
      ? {
          outcome: 'assertion_failure',
          reason: 'contract_or_output_mismatch',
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
    baseline: verifiedBaseline,
    requestedSurfaces,
    requestedSamplesPerSurface: params.requestedSamplesPerSurface,
    surfaces: summaries,
    evidenceDigest,
    classification,
  };
}

export function classifyP3Unavailable(params: {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly expectedBaseline: P3BaselineIdentity;
  readonly requestedSurfaces: readonly string[];
  readonly requestedSamplesPerSurface: number;
  readonly reason: UnavailableVerificationReason;
}): P3MeasurementReport {
  const requestedSurfaces = [...params.requestedSurfaces];
  const expectedBaseline = snapshotBaseline(params.expectedBaseline);
  if (!isUnavailableVerificationReason(params.reason)) {
    return buildFailClosedReport({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      baseline: expectedBaseline,
      requestedSurfaces,
      requestedSamplesPerSurface: params.requestedSamplesPerSurface,
      reason: 'unknown_reason',
      trusted: true,
    });
  }

  const evidenceDigest = sha256Hex(
    canonicalJson({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      baseline: expectedBaseline,
      requestedSurfaces,
      requestedSamplesPerSurface: params.requestedSamplesPerSurface,
      surfaces: [],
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
    baseline: expectedBaseline,
    requestedSurfaces,
    requestedSamplesPerSurface: params.requestedSamplesPerSurface,
    surfaces: [],
    evidenceDigest,
    classification,
  };
}
