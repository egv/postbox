import { describe, expect, it } from 'vitest';
import {
  ASSERTION_FAILURE_REASONS,
  PASS_VERIFICATION_REASONS,
  UNAVAILABLE_VERIFICATION_REASONS,
  UNKNOWN_VERIFICATION_REASONS,
  VERIFICATION_OUTCOMES,
  VERIFICATION_REASONS,
  aggregateVerificationObservations,
  classifyVerificationObservation,
  isAssertionFailureReason,
  isPassVerificationReason,
  isUnavailableVerificationReason,
  isUnknownVerificationReason,
  isVerificationOutcome,
  isVerificationReason,
} from '../../src/domain/verification';

describe('verification outcome classification (A1)', () => {
  it('identical free text cannot override trusted assertion failure and unknown stays unknown', () => {
    const identicalNote =
      'environment unavailable: missing dependency, runtime unavailable, timed out, sandbox denied';

    const assertion = classifyVerificationObservation({
      outcome: 'assertion_failure',
      reason: 'assertion_failed',
      trusted: true,
      evidenceDigest: 'sha256:assertion-evidence',
      note: identicalNote,
    });

    expect(assertion).toEqual({
      outcome: 'assertion_failure',
      reason: 'assertion_failed',
      isTrustedPass: false,
      isRetainedProductFailure: true,
      isRetryableUnavailable: false,
      isFailClosed: false,
    });

    const unknownFromFreeText = classifyVerificationObservation({
      note: identicalNote,
    });

    expect(unknownFromFreeText).toEqual({
      outcome: 'unknown',
      reason: 'untrusted_observation',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });

    const unknownOutcome = classifyVerificationObservation({
      outcome: 'skipped',
      reason: 'dependency_unavailable',
      trusted: true,
      evidenceDigest: 'sha256:unknown-outcome',
      note: identicalNote,
    });

    expect(unknownOutcome).toEqual({
      outcome: 'unknown',
      reason: 'unknown_outcome',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });
  });

  it('exposes closed outcome and reason sets with strict type guards', () => {
    expect(VERIFICATION_OUTCOMES).toEqual(['pass', 'assertion_failure', 'unavailable', 'unknown']);
    expect(VERIFICATION_REASONS).toEqual([
      ...PASS_VERIFICATION_REASONS,
      ...ASSERTION_FAILURE_REASONS,
      ...UNAVAILABLE_VERIFICATION_REASONS,
      ...UNKNOWN_VERIFICATION_REASONS,
    ]);

    for (const outcome of VERIFICATION_OUTCOMES) {
      expect(isVerificationOutcome(outcome)).toBe(true);
    }
    expect(isVerificationOutcome('passed')).toBe(false);
    expect(isVerificationOutcome(null)).toBe(false);

    for (const reason of VERIFICATION_REASONS) {
      expect(isVerificationReason(reason)).toBe(true);
    }
    expect(isVerificationReason('go_test_failed')).toBe(false);
    expect(isVerificationReason(undefined)).toBe(false);

    expect(isPassVerificationReason('verified_pass')).toBe(true);
    expect(isPassVerificationReason('assertion_failed')).toBe(false);
    expect(isAssertionFailureReason('build_or_validation_failed')).toBe(true);
    expect(isAssertionFailureReason('dependency_unavailable')).toBe(false);
    expect(isUnavailableVerificationReason('sandbox_denied')).toBe(true);
    expect(isUnavailableVerificationReason('contract_or_output_mismatch')).toBe(false);
    expect(isUnknownVerificationReason('mixed_observations')).toBe(true);
    expect(isUnknownVerificationReason('verified_pass')).toBe(false);
  });

  it('accepts trusted pass only with verified_pass and non-empty evidence', () => {
    expect(
      classifyVerificationObservation({
        outcome: 'pass',
        reason: 'verified_pass',
        trusted: true,
        evidenceDigest: 'sha256:pass-evidence',
        note: 'assertion failed in stderr text',
      }),
    ).toEqual({
      outcome: 'pass',
      reason: 'verified_pass',
      isTrustedPass: true,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: false,
    });

    expect(
      classifyVerificationObservation({
        outcome: 'pass',
        reason: 'verified_pass',
        trusted: true,
        evidenceDigest: '   ',
      }),
    ).toEqual({
      outcome: 'unknown',
      reason: 'missing_evidence',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });
  });

  it('classifies all verified unavailability reasons as retryable unavailable', () => {
    for (const reason of UNAVAILABLE_VERIFICATION_REASONS) {
      expect(
        classifyVerificationObservation({
          outcome: 'unavailable',
          reason,
          trusted: true,
          evidenceDigest: `sha256:${reason}`,
          note: 'product assertion failed',
        }),
      ).toEqual({
        outcome: 'unavailable',
        reason,
        isTrustedPass: false,
        isRetainedProductFailure: false,
        isRetryableUnavailable: true,
        isFailClosed: false,
      });
    }
  });

  it('classifies all trusted assertion failure reasons as retained product failures', () => {
    for (const reason of ASSERTION_FAILURE_REASONS) {
      expect(
        classifyVerificationObservation({
          outcome: 'assertion_failure',
          reason,
          trusted: true,
          evidenceDigest: `sha256:${reason}`,
          note: 'dependency unavailable',
        }),
      ).toEqual({
        outcome: 'assertion_failure',
        reason,
        isTrustedPass: false,
        isRetainedProductFailure: true,
        isRetryableUnavailable: false,
        isFailClosed: false,
      });
    }
  });

  it('fails closed for non-objects, untrusted inputs, missing/unknown reasons, and missing evidence', () => {
    for (const input of [null, undefined, 'pass', 42, [], true]) {
      expect(classifyVerificationObservation(input)).toEqual({
        outcome: 'unknown',
        reason: 'untrusted_observation',
        isTrustedPass: false,
        isRetainedProductFailure: false,
        isRetryableUnavailable: false,
        isFailClosed: true,
      });
    }

    expect(
      classifyVerificationObservation({
        outcome: 'pass',
        reason: 'verified_pass',
        trusted: false,
        evidenceDigest: 'sha256:untrusted',
      }),
    ).toEqual({
      outcome: 'unknown',
      reason: 'untrusted_observation',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });

    expect(
      classifyVerificationObservation({
        outcome: 'unavailable',
        reason: 'custom_unrecognized_reason',
        trusted: true,
        evidenceDigest: 'sha256:bad-reason',
      }),
    ).toEqual({
      outcome: 'unknown',
      reason: 'unknown_reason',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });

    expect(
      classifyVerificationObservation({
        outcome: 'unavailable',
        trusted: true,
        evidenceDigest: 'sha256:missing-reason',
      }),
    ).toEqual({
      outcome: 'unknown',
      reason: 'unknown_reason',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });

    expect(
      classifyVerificationObservation({
        outcome: 'unavailable',
        reason: 'dependency_unavailable',
        trusted: true,
      }),
    ).toEqual({
      outcome: 'unknown',
      reason: 'missing_evidence',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });
  });

  it('fails closed as contradictory_observation for incompatible outcome and reason pairs', () => {
    const contradictoryPairs = [
      { outcome: 'pass', reason: 'assertion_failed' },
      { outcome: 'pass', reason: 'dependency_unavailable' },
      { outcome: 'pass', reason: 'unknown_outcome' },
      { outcome: 'unavailable', reason: 'assertion_failed' },
      { outcome: 'unavailable', reason: 'verified_pass' },
      { outcome: 'unavailable', reason: 'missing_evidence' },
      { outcome: 'assertion_failure', reason: 'verified_pass' },
      { outcome: 'assertion_failure', reason: 'runtime_unavailable' },
      { outcome: 'assertion_failure', reason: 'unknown_reason' },
      { outcome: 'unknown', reason: 'verified_pass' },
      { outcome: 'unknown', reason: 'assertion_failed' },
      { outcome: 'unknown', reason: 'profile_unavailable' },
    ];

    for (const pair of contradictoryPairs) {
      expect(
        classifyVerificationObservation({
          ...pair,
          trusted: true,
          evidenceDigest: 'sha256:contradictory',
        }),
      ).toEqual({
        outcome: 'unknown',
        reason: 'contradictory_observation',
        isTrustedPass: false,
        isRetainedProductFailure: false,
        isRetryableUnavailable: false,
        isFailClosed: true,
      });
    }
  });

  it('preserves explicit unknown reason when trusted unknown observation uses an unknown reason', () => {
    expect(
      classifyVerificationObservation({
        outcome: 'unknown',
        reason: 'missing_evidence',
        trusted: true,
        evidenceDigest: 'sha256:explicit-unknown',
      }),
    ).toEqual({
      outcome: 'unknown',
      reason: 'missing_evidence',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });
  });

  it('fails closed on mixed multi-observation sets and retains product failure signal', () => {
    const pass = {
      outcome: 'pass',
      reason: 'verified_pass',
      trusted: true,
      evidenceDigest: 'sha256:pass',
    };
    const assertionFailure = {
      outcome: 'assertion_failure',
      reason: 'assertion_failed',
      trusted: true,
      evidenceDigest: 'sha256:fail',
    };
    const unavailable = {
      outcome: 'unavailable',
      reason: 'dependency_unavailable',
      trusted: true,
      evidenceDigest: 'sha256:unavail',
    };
    const unknown = {
      outcome: 'unknown',
      reason: 'unknown_outcome',
      trusted: true,
      evidenceDigest: 'sha256:unknown',
    };

    expect(aggregateVerificationObservations([assertionFailure, unavailable])).toEqual({
      outcome: 'unknown',
      reason: 'mixed_observations',
      isTrustedPass: false,
      isRetainedProductFailure: true,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });

    expect(aggregateVerificationObservations([assertionFailure, pass])).toEqual({
      outcome: 'unknown',
      reason: 'mixed_observations',
      isTrustedPass: false,
      isRetainedProductFailure: true,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });

    expect(aggregateVerificationObservations([pass, unavailable])).toEqual({
      outcome: 'unknown',
      reason: 'mixed_observations',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });

    expect(aggregateVerificationObservations([pass, unknown])).toEqual({
      outcome: 'unknown',
      reason: 'mixed_observations',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });

    expect(aggregateVerificationObservations([unavailable, unknown])).toEqual({
      outcome: 'unknown',
      reason: 'mixed_observations',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });
  });

  it('aggregates empty and uniform multi-observation sets deterministically', () => {
    expect(aggregateVerificationObservations([])).toEqual({
      outcome: 'unknown',
      reason: 'missing_evidence',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });

    expect(
      aggregateVerificationObservations([
        { outcome: 'pass', reason: 'verified_pass', trusted: true, evidenceDigest: 'sha256:p1' },
        { outcome: 'pass', reason: 'verified_pass', trusted: true, evidenceDigest: 'sha256:p2' },
      ]),
    ).toEqual({
      outcome: 'pass',
      reason: 'verified_pass',
      isTrustedPass: true,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: false,
    });

    expect(
      aggregateVerificationObservations([
        {
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          trusted: true,
          evidenceDigest: 'sha256:u1',
        },
        {
          outcome: 'unavailable',
          reason: 'dependency_unavailable',
          trusted: true,
          evidenceDigest: 'sha256:u2',
        },
      ]),
    ).toEqual({
      outcome: 'unavailable',
      reason: 'dependency_unavailable',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: true,
      isFailClosed: false,
    });

    expect(
      aggregateVerificationObservations([
        {
          outcome: 'assertion_failure',
          reason: 'build_or_validation_failed',
          trusted: true,
          evidenceDigest: 'sha256:f1',
        },
        {
          outcome: 'assertion_failure',
          reason: 'contract_or_output_mismatch',
          trusted: true,
          evidenceDigest: 'sha256:f2',
        },
      ]),
    ).toEqual({
      outcome: 'assertion_failure',
      reason: 'assertion_failed',
      isTrustedPass: false,
      isRetainedProductFailure: true,
      isRetryableUnavailable: false,
      isFailClosed: false,
    });

    expect(
      aggregateVerificationObservations([
        {
          outcome: 'unknown',
          reason: 'missing_evidence',
          trusted: true,
          evidenceDigest: 'sha256:x1',
        },
        {
          outcome: 'pass',
          reason: 'assertion_failed',
          trusted: true,
          evidenceDigest: 'sha256:x2',
        },
      ]),
    ).toEqual({
      outcome: 'unknown',
      reason: 'mixed_observations',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });
  });

  it('rejects non-array input to aggregateVerificationObservations at runtime', () => {
    expect(
      aggregateVerificationObservations('not-an-array' as unknown as readonly unknown[]),
    ).toEqual({
      outcome: 'unknown',
      reason: 'untrusted_observation',
      isTrustedPass: false,
      isRetainedProductFailure: false,
      isRetryableUnavailable: false,
      isFailClosed: true,
    });
  });
});
