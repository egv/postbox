export const VERIFICATION_OUTCOMES = [
  'pass',
  'assertion_failure',
  'unavailable',
  'unknown',
] as const;

export type VerificationOutcome = (typeof VERIFICATION_OUTCOMES)[number];

export const PASS_VERIFICATION_REASONS = ['verified_pass'] as const;

export const ASSERTION_FAILURE_REASONS = [
  'assertion_failed',
  'build_or_validation_failed',
  'contract_or_output_mismatch',
] as const;

export const UNAVAILABLE_VERIFICATION_REASONS = [
  'profile_unavailable',
  'dependency_unavailable',
  'runtime_unavailable',
  'sandbox_denied',
  'fixture_unavailable',
  'execution_interrupted',
  'execution_timed_out',
  'input_unavailable',
] as const;

export const UNKNOWN_VERIFICATION_REASONS = [
  'unknown_outcome',
  'unknown_reason',
  'untrusted_observation',
  'missing_evidence',
  'contradictory_observation',
  'mixed_observations',
] as const;

export const VERIFICATION_REASONS = [
  ...PASS_VERIFICATION_REASONS,
  ...ASSERTION_FAILURE_REASONS,
  ...UNAVAILABLE_VERIFICATION_REASONS,
  ...UNKNOWN_VERIFICATION_REASONS,
] as const;

export type PassVerificationReason = (typeof PASS_VERIFICATION_REASONS)[number];
export type AssertionFailureReason = (typeof ASSERTION_FAILURE_REASONS)[number];
export type UnavailableVerificationReason = (typeof UNAVAILABLE_VERIFICATION_REASONS)[number];
export type UnknownVerificationReason = (typeof UNKNOWN_VERIFICATION_REASONS)[number];
export type VerificationReason = (typeof VERIFICATION_REASONS)[number];

export interface VerificationObservation {
  readonly outcome: VerificationOutcome;
  readonly reason: VerificationReason;
  readonly trusted: boolean;
  readonly evidenceDigest?: string;
  readonly note?: unknown;
}

export interface ClassifiedVerificationObservation {
  readonly outcome: VerificationOutcome;
  readonly reason: VerificationReason;
  readonly isTrustedPass: boolean;
  readonly isRetainedProductFailure: boolean;
  readonly isRetryableUnavailable: boolean;
  readonly isFailClosed: boolean;
}

const OUTCOME_SET: ReadonlySet<string> = new Set(VERIFICATION_OUTCOMES);
const PASS_REASON_SET: ReadonlySet<string> = new Set(PASS_VERIFICATION_REASONS);
const ASSERTION_FAILURE_REASON_SET: ReadonlySet<string> = new Set(ASSERTION_FAILURE_REASONS);
const UNAVAILABLE_REASON_SET: ReadonlySet<string> = new Set(UNAVAILABLE_VERIFICATION_REASONS);
const UNKNOWN_REASON_SET: ReadonlySet<string> = new Set(UNKNOWN_VERIFICATION_REASONS);
const REASON_SET: ReadonlySet<string> = new Set(VERIFICATION_REASONS);

export function isVerificationOutcome(value: unknown): value is VerificationOutcome {
  return typeof value === 'string' && OUTCOME_SET.has(value);
}

export function isVerificationReason(value: unknown): value is VerificationReason {
  return typeof value === 'string' && REASON_SET.has(value);
}

export function isPassVerificationReason(value: unknown): value is PassVerificationReason {
  return typeof value === 'string' && PASS_REASON_SET.has(value);
}

export function isAssertionFailureReason(value: unknown): value is AssertionFailureReason {
  return typeof value === 'string' && ASSERTION_FAILURE_REASON_SET.has(value);
}

export function isUnavailableVerificationReason(
  value: unknown,
): value is UnavailableVerificationReason {
  return typeof value === 'string' && UNAVAILABLE_REASON_SET.has(value);
}

export function isUnknownVerificationReason(value: unknown): value is UnknownVerificationReason {
  return typeof value === 'string' && UNKNOWN_REASON_SET.has(value);
}

function failClosed(
  reason: UnknownVerificationReason,
  isRetainedProductFailure = false,
): ClassifiedVerificationObservation {
  return {
    outcome: 'unknown',
    reason,
    isTrustedPass: false,
    isRetainedProductFailure,
    isRetryableUnavailable: false,
    isFailClosed: true,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasNonEmptyEvidenceDigest(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Classifies a single verification observation strictly from trusted structured fields.
 * Opaque free-text fields (such as note/message/stderr) are never inspected.
 */
export function classifyVerificationObservation(input: unknown): ClassifiedVerificationObservation {
  if (!isPlainRecord(input) || input['trusted'] !== true) {
    return failClosed('untrusted_observation');
  }

  const rawOutcome = input['outcome'];
  if (!isVerificationOutcome(rawOutcome)) {
    return failClosed('unknown_outcome');
  }

  const rawReason = input['reason'];
  if (!isVerificationReason(rawReason)) {
    return failClosed('unknown_reason');
  }

  if (rawOutcome === 'unknown') {
    return isUnknownVerificationReason(rawReason)
      ? failClosed(rawReason)
      : failClosed('contradictory_observation');
  }

  if (rawOutcome === 'pass') {
    if (!isPassVerificationReason(rawReason)) return failClosed('contradictory_observation');
    if (!hasNonEmptyEvidenceDigest(input['evidenceDigest'])) return failClosed('missing_evidence');
    return {
      outcome: 'pass',
      reason: rawReason,
      isTrustedPass: true,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: false,
    };
  }

  if (rawOutcome === 'assertion_failure') {
    if (!isAssertionFailureReason(rawReason)) return failClosed('contradictory_observation');
    if (!hasNonEmptyEvidenceDigest(input['evidenceDigest'])) return failClosed('missing_evidence');
    return {
      outcome: 'assertion_failure',
      reason: rawReason,
      isTrustedPass: false,
      isRetainedProductFailure: true,
      isRetryableUnavailable: false,
      isFailClosed: false,
    };
  }

  if (!isUnavailableVerificationReason(rawReason)) return failClosed('contradictory_observation');
  if (!hasNonEmptyEvidenceDigest(input['evidenceDigest'])) return failClosed('missing_evidence');
  return {
    outcome: 'unavailable',
    reason: rawReason,
    isTrustedPass: false,
    isRetainedProductFailure: false,
    isRetryableUnavailable: true,
    isFailClosed: false,
  };
}

/**
 * Aggregates multiple verification observations while failing closed on any mixed,
 * unknown, contradictory, empty, or untrusted combination.
 */
export function aggregateVerificationObservations(
  observations: readonly unknown[],
): ClassifiedVerificationObservation {
  if (!Array.isArray(observations)) {
    return failClosed('untrusted_observation');
  }

  if (observations.length === 0) {
    return failClosed('missing_evidence');
  }

  const classified = observations.map((observation) =>
    classifyVerificationObservation(observation),
  );
  if (classified.length === 1) {
    return classified[0] ?? failClosed('missing_evidence');
  }

  const outcomes = new Set(classified.map((entry) => entry.outcome));
  const hasAssertionFailure = classified.some((entry) => entry.isRetainedProductFailure);

  if (outcomes.size > 1) {
    return failClosed('mixed_observations', hasAssertionFailure);
  }

  const first = classified[0];
  if (!first) {
    return failClosed('missing_evidence');
  }

  const distinctReasons = [...new Set(classified.map((entry) => entry.reason))];

  if (first.outcome === 'pass') {
    return {
      outcome: 'pass',
      reason: 'verified_pass',
      isTrustedPass: true,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: false,
    };
  }

  if (first.outcome === 'assertion_failure') {
    return {
      outcome: 'assertion_failure',
      reason: distinctReasons.length === 1 ? first.reason : 'assertion_failed',
      isTrustedPass: false,
      isRetainedProductFailure: true,
      isRetryableUnavailable: false,
      isFailClosed: false,
    };
  }

  if (first.outcome === 'unavailable') {
    const sortedReasons = [...distinctReasons].sort();
    return {
      outcome: 'unavailable',
      reason: sortedReasons[0] ?? first.reason,
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: true,
      isFailClosed: false,
    };
  }

  return distinctReasons.length === 1 && isUnknownVerificationReason(first.reason)
    ? failClosed(first.reason)
    : failClosed('mixed_observations');
}
