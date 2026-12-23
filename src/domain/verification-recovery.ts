import { createHash } from 'node:crypto';
import { canonicalCrewPayload } from '../store/store';
import type { VerificationStage } from './placement-rules';
import {
  isUnavailableVerificationReason,
  type ClassifiedVerificationObservation,
  type UnavailableVerificationReason,
  type VerificationOutcome,
  type VerificationReason,
} from './verification';
import { parseStrictIsoTimestampMs } from './verification-eligibility';
import type {
  FailedVerificationEnvironment,
  SharedEnvironmentRepairProof,
  SharedVerificationJobRecoveryState,
  VerificationJobState,
} from './shared';

/** Approved C6 policy default: 1 automatic replacement per logical job/input. */
export const DEFAULT_VERIFICATION_MAX_REPLACEMENTS = 1;

/** Approved C6 policy default: emit one waiting escalation at 30 minutes (1,800,000 ms). */
export const VERIFICATION_WAIT_ESCALATION_MS = 1_800_000;

const SHA256_HEX = /^[a-f0-9]{64}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const MAX_REPAIR_REASON_LENGTH = 256;

export interface VerificationEnvironmentIdentityInput {
  hostId: string;
  poolId: string;
  sandboxBoundaryId: string;
  executorRef: string;
  profileDigest: string;
  inputsDigest: string;
}

export type VerificationEscalationKind =
  'wait_timeout' | 'budget_exhausted' | 'non_retryable_unknown';

export interface SanitizedVerificationEscalation {
  kind: VerificationEscalationKind;
  jobId: string;
  runId: string;
  scopeId: string;
  stage: VerificationStage;
  checkId: string;
  reason: VerificationReason;
  replacementsUsed: number;
  maxReplacements: number;
  at: string;
  nextSafeAction: string;
}

export type EnvironmentFailureBlockResult =
  | { blocked: false; repairedByProof?: SharedEnvironmentRepairProof }
  | {
      blocked: true;
      reason:
        'failed_without_repair' | 'repair_epoch_not_advanced' | 'missing_fresh_probe_after_repair';
      blockingFailure: FailedVerificationEnvironment;
    };

export type VerificationRecoveryReportTransition = {
  nextJobState: VerificationJobState;
  nextRecovery: SharedVerificationJobRecoveryState;
  ownerNeeded: boolean;
  emitEscalation: boolean;
  escalationKind?: 'non_retryable_unknown';
};

export type VerificationRecoverySweepDecision =
  | { action: 'none' }
  | {
      action: 'wait';
      nextState: 'waiting_unavailable';
      nextRecovery: SharedVerificationJobRecoveryState;
      changed: boolean;
    }
  | {
      action: 'escalate_wait';
      nextState: 'waiting_unavailable';
      nextRecovery: SharedVerificationJobRecoveryState;
      waitEscalatedAt: string;
      emitEscalation: true;
      escalationKind: 'wait_timeout';
      changed: true;
    }
  | {
      action: 'requeue_replacement';
      nextState: 'pending';
      nextRecovery: SharedVerificationJobRecoveryState;
      changed: true;
    }
  | {
      action: 'escalate_exhausted';
      nextState: 'escalated';
      nextRecovery: SharedVerificationJobRecoveryState;
      exhaustedEscalatedAt: string;
      emitEscalation: boolean;
      escalationKind: 'budget_exhausted';
      changed: boolean;
    };

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Stable session-independent §3.8 environment identity.
 * Deliberately excludes sessionId, sessionGeneration, processInstanceId,
 * agentId, probedAt, expiresAt, and probeDigest.
 */
export function deriveVerificationEnvironmentId(
  params: VerificationEnvironmentIdentityInput,
): string {
  return sha256Hex(
    canonicalCrewPayload({
      hostId: params.hostId,
      poolId: params.poolId,
      sandboxBoundaryId: params.sandboxBoundaryId,
      executorRef: params.executorRef,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
    }),
  );
}

/** Returns the highest valid monotonic repair proof for an exact stable environmentId. */
export function latestEnvironmentRepairProof(
  repairs: readonly SharedEnvironmentRepairProof[] | undefined,
  environmentId: string,
): SharedEnvironmentRepairProof | undefined {
  if (!repairs || repairs.length === 0) return undefined;
  let best: SharedEnvironmentRepairProof | undefined;
  for (const proof of repairs) {
    if (proof.environmentId !== environmentId) continue;
    if (!Number.isSafeInteger(proof.repairEpoch) || proof.repairEpoch < 1) continue;
    if (parseStrictIsoTimestampMs(proof.repairedAt) === null) continue;
    if (!best || proof.repairEpoch > best.repairEpoch) {
      best = proof;
    }
  }
  return best;
}

/** Returns the current monotonic repair epoch for an exact environmentId (0 when unrepaired). */
export function currentEnvironmentRepairEpoch(
  repairs: readonly SharedEnvironmentRepairProof[] | undefined,
  environmentId: string,
): number {
  return latestEnvironmentRepairProof(repairs, environmentId)?.repairEpoch ?? 0;
}

/** Validates a new operator-authenticated monotonic environment repair proof. */
export function validateNextEnvironmentRepairProof(params: {
  existingRepairs: readonly SharedEnvironmentRepairProof[] | undefined;
  environmentId: unknown;
  repairEpoch: unknown;
  repairedAt: string;
  repairedByOperatorId: string;
  reason: unknown;
  evidenceDigest: unknown;
}):
  | { ok: true; proof: SharedEnvironmentRepairProof }
  | { ok: false; code: 'BAD_REQUEST' | 'CONFLICT'; reason: string } {
  if (typeof params.environmentId !== 'string' || !SHA256_HEX.test(params.environmentId)) {
    return {
      ok: false,
      code: 'BAD_REQUEST',
      reason: 'environmentId must be a 64-character lowercase hex SHA-256 digest',
    };
  }
  if (typeof params.evidenceDigest !== 'string' || !SHA256_HEX.test(params.evidenceDigest)) {
    return {
      ok: false,
      code: 'BAD_REQUEST',
      reason: 'evidenceDigest must be a 64-character lowercase hex SHA-256 digest',
    };
  }
  if (
    typeof params.repairEpoch !== 'number' ||
    !Number.isSafeInteger(params.repairEpoch) ||
    params.repairEpoch < 1
  ) {
    return {
      ok: false,
      code: 'BAD_REQUEST',
      reason: 'repairEpoch must be a positive safe integer',
    };
  }
  const currentEpoch = currentEnvironmentRepairEpoch(params.existingRepairs, params.environmentId);
  if (params.repairEpoch <= currentEpoch) {
    return {
      ok: false,
      code: 'CONFLICT',
      reason: `repairEpoch must strictly exceed current epoch (${currentEpoch})`,
    };
  }
  if (parseStrictIsoTimestampMs(params.repairedAt) === null) {
    return {
      ok: false,
      code: 'BAD_REQUEST',
      reason: 'repairedAt must be a strict ISO-8601 timestamp',
    };
  }
  if (
    typeof params.repairedByOperatorId !== 'string' ||
    params.repairedByOperatorId.trim().length === 0
  ) {
    return {
      ok: false,
      code: 'BAD_REQUEST',
      reason: 'repairedByOperatorId is required',
    };
  }
  if (
    typeof params.reason !== 'string' ||
    params.reason.trim().length === 0 ||
    params.reason.length > MAX_REPAIR_REASON_LENGTH ||
    CONTROL_CHARS.test(params.reason)
  ) {
    return {
      ok: false,
      code: 'BAD_REQUEST',
      reason: 'reason must be a non-empty sanitized string up to 256 characters',
    };
  }
  return {
    ok: true,
    proof: {
      environmentId: params.environmentId,
      repairEpoch: params.repairEpoch,
      repairedAt: params.repairedAt,
      repairedByOperatorId: params.repairedByOperatorId,
      reason: params.reason.trim(),
      evidenceDigest: params.evidenceDigest,
    },
  };
}

/**
 * Checks whether a stable environmentId is blocked by a prior confirmed infrastructure failure.
 * Mere timestamp, probeDigest, or session churn never unblocks a failed environment.
 * Unblocking the same environmentId requires BOTH:
 *   1. An operator-authenticated repair proof with repairEpoch > failedAtRepairEpoch, AND
 *   2. A subsequent fresh healthy probe with offerProbedAtMs strictly greater than proof.repairedAt.
 */
export function isEnvironmentBlockedByFailure(params: {
  failedEnvironments: readonly FailedVerificationEnvironment[];
  environmentId: string;
  repairs: readonly SharedEnvironmentRepairProof[] | undefined;
  offerProbedAtMs: number | null;
}): EnvironmentFailureBlockResult {
  let blockingFailure: FailedVerificationEnvironment | undefined;
  for (const entry of params.failedEnvironments) {
    if (entry.environmentId !== params.environmentId) continue;
    if (
      !blockingFailure ||
      entry.failedAtRepairEpoch > blockingFailure.failedAtRepairEpoch ||
      (entry.failedAtRepairEpoch === blockingFailure.failedAtRepairEpoch &&
        entry.failedGeneration > blockingFailure.failedGeneration)
    ) {
      blockingFailure = entry;
    }
  }
  if (!blockingFailure) return { blocked: false };

  const latestProof = latestEnvironmentRepairProof(params.repairs, params.environmentId);
  if (!latestProof) {
    return {
      blocked: true,
      reason: 'failed_without_repair',
      blockingFailure,
    };
  }
  if (latestProof.repairEpoch <= blockingFailure.failedAtRepairEpoch) {
    return {
      blocked: true,
      reason: 'repair_epoch_not_advanced',
      blockingFailure,
    };
  }
  const repairedAtMs = parseStrictIsoTimestampMs(latestProof.repairedAt);
  if (
    repairedAtMs === null ||
    params.offerProbedAtMs === null ||
    !Number.isFinite(params.offerProbedAtMs) ||
    params.offerProbedAtMs <= repairedAtMs
  ) {
    return {
      blocked: true,
      reason: 'missing_fresh_probe_after_repair',
      blockingFailure,
    };
  }
  return { blocked: false, repairedByProof: latestProof };
}

/** Appends a confirmed failed environment record idempotently keyed by (environmentId, failedGeneration). */
export function recordFailedEnvironment(
  recovery: SharedVerificationJobRecoveryState,
  failure: FailedVerificationEnvironment,
): SharedVerificationJobRecoveryState {
  const alreadyRecorded = recovery.failedEnvironments.some(
    (entry) =>
      entry.environmentId === failure.environmentId &&
      entry.failedGeneration === failure.failedGeneration,
  );
  if (alreadyRecorded) {
    return {
      ...recovery,
      failedEnvironments: recovery.failedEnvironments.map((entry) => ({ ...entry })),
    };
  }
  return {
    ...recovery,
    failedEnvironments: [
      ...recovery.failedEnvironments.map((entry) => ({ ...entry })),
      { ...failure },
    ],
  };
}

/**
 * Pure C6 state transition for an accepted verification report.
 * - Trusted confirmed infra failure (`unavailable` + `isRetryableUnavailable`):
 *   records failed environment with current repairEpoch, enters `waiting_unavailable`, sets `waitingSince`.
 * - `assertion_failure`: terminal product failure, zero retry, zero escalation.
 * - `unknown` (incl. pin divergence / untrusted / contradictory):
 *   transitions to `escalated`, sets `exhaustedEscalatedAt` once, zero retry, zero failedEnvironments append.
 * - `pass`: transitions to `passed`, clears waiting markers.
 */
export function applyReportToRecoveryState(params: {
  classified: ClassifiedVerificationObservation;
  recovery: SharedVerificationJobRecoveryState;
  failedGeneration: number;
  environmentId: string;
  failedProbeDigest: string;
  repairEpoch: number;
  nowIso: string;
}): VerificationRecoveryReportTransition {
  const base: SharedVerificationJobRecoveryState = {
    ...params.recovery,
    failedEnvironments: params.recovery.failedEnvironments.map((entry) => ({ ...entry })),
    lastOutcome: params.classified.outcome,
    lastReason: params.classified.reason,
  };

  if (params.classified.outcome === 'pass') {
    delete base.waitingSince;
    delete base.waitEscalatedAt;
    return {
      nextJobState: 'passed',
      nextRecovery: base,
      ownerNeeded: false,
      emitEscalation: false,
    };
  }

  if (params.classified.outcome === 'assertion_failure') {
    delete base.waitingSince;
    delete base.waitEscalatedAt;
    return {
      nextJobState: 'assertion_failed',
      nextRecovery: base,
      ownerNeeded: false,
      emitEscalation: false,
    };
  }

  if (
    params.classified.outcome === 'unavailable' &&
    params.classified.isRetryableUnavailable &&
    isUnavailableVerificationReason(params.classified.reason)
  ) {
    const withFailure = recordFailedEnvironment(base, {
      environmentId: params.environmentId,
      failedAt: params.nowIso,
      failedGeneration: params.failedGeneration,
      failureReason: params.classified.reason,
      failedProbeDigest: params.failedProbeDigest,
      failedAtRepairEpoch: params.repairEpoch,
    });
    withFailure.waitingSince ??= params.nowIso;
    return {
      nextJobState: 'waiting_unavailable',
      nextRecovery: withFailure,
      ownerNeeded: false,
      emitEscalation: false,
    };
  }

  // Non-retryable unknown (including pin divergence, untrusted_observation, contradictory_observation)
  const hadEscalation = base.exhaustedEscalatedAt !== undefined;
  base.exhaustedEscalatedAt ??= params.nowIso;
  delete base.waitingSince;
  delete base.waitEscalatedAt;
  return {
    nextJobState: 'escalated',
    nextRecovery: base,
    ownerNeeded: true,
    emitEscalation: !hadEscalation,
    escalationKind: 'non_retryable_unknown',
  };
}

/**
 * Pure deterministic C6 sweep evaluation for one verification job.
 * Never takes over `suspect` jobs, never burns budget on busy/offline waits,
 * emits `waitEscalatedAt` once at 1,800,000 ms while remaining in `waiting_unavailable`,
 * clears waiting markers on recovery, and emits `exhaustedEscalatedAt` once on budget exhaustion.
 */
export function evaluateWaitingUnavailableRecovery(params: {
  jobState: VerificationJobState;
  recovery: SharedVerificationJobRecoveryState;
  hasEligibleReadyCandidate: boolean;
  nowMs: number;
  nowIso: string;
}): VerificationRecoverySweepDecision {
  if (params.jobState !== 'waiting_unavailable') {
    return { action: 'none' };
  }

  const cloneRecovery = (): SharedVerificationJobRecoveryState => ({
    ...params.recovery,
    failedEnvironments: params.recovery.failedEnvironments.map((entry) => ({ ...entry })),
  });

  if (params.recovery.replacementsUsed >= params.recovery.maxReplacements) {
    const nextRecovery = cloneRecovery();
    const emitEscalation = nextRecovery.exhaustedEscalatedAt === undefined;
    nextRecovery.exhaustedEscalatedAt ??= params.nowIso;
    delete nextRecovery.waitingSince;
    delete nextRecovery.waitEscalatedAt;
    return {
      action: 'escalate_exhausted',
      nextState: 'escalated',
      nextRecovery,
      exhaustedEscalatedAt: nextRecovery.exhaustedEscalatedAt,
      emitEscalation,
      escalationKind: 'budget_exhausted',
      changed: true,
    };
  }

  if (params.hasEligibleReadyCandidate) {
    const nextRecovery = cloneRecovery();
    nextRecovery.replacementsUsed += 1;
    delete nextRecovery.waitingSince;
    delete nextRecovery.waitEscalatedAt;
    return {
      action: 'requeue_replacement',
      nextState: 'pending',
      nextRecovery,
      changed: true,
    };
  }

  const nextRecovery = cloneRecovery();
  let changed = false;
  if (!nextRecovery.waitingSince) {
    nextRecovery.waitingSince = params.nowIso;
    changed = true;
  }
  const waitingSinceMs = parseStrictIsoTimestampMs(nextRecovery.waitingSince);
  if (
    waitingSinceMs !== null &&
    params.nowMs - waitingSinceMs >= VERIFICATION_WAIT_ESCALATION_MS &&
    nextRecovery.waitEscalatedAt === undefined
  ) {
    nextRecovery.waitEscalatedAt = params.nowIso;
    return {
      action: 'escalate_wait',
      nextState: 'waiting_unavailable',
      nextRecovery,
      waitEscalatedAt: params.nowIso,
      emitEscalation: true,
      escalationKind: 'wait_timeout',
      changed: true,
    };
  }

  return {
    action: 'wait',
    nextState: 'waiting_unavailable',
    nextRecovery,
    changed,
  };
}

const NEXT_SAFE_ACTIONS: Record<VerificationEscalationKind, string> = {
  wait_timeout:
    'Bring an eligible alternate verifier host online with fresh readiness, or record an authenticated environment repair proof followed by a fresh ready probe.',
  budget_exhausted:
    'Inspect confirmed infrastructure failure diagnostics, resolve the underlying verifier environment issue, and trigger explicit operator triage.',
  non_retryable_unknown:
    'Audit verifier attestation, profile/input pins, and probe integrity; do not auto-retry until the untrusted or contradictory observation is resolved.',
};

/** Builds a strictly sanitized owner escalation record with zero paths, secrets, or raw output. */
export function buildSanitizedVerificationEscalation(params: {
  kind: VerificationEscalationKind;
  jobId: string;
  runId: string;
  scopeId: string;
  stage: VerificationStage;
  checkId: string;
  reason?: VerificationReason;
  lastOutcome?: VerificationOutcome;
  replacementsUsed: number;
  maxReplacements: number;
  at: string;
}): SanitizedVerificationEscalation {
  const safeReason: VerificationReason =
    params.reason ??
    (params.kind === 'non_retryable_unknown'
      ? 'unknown_outcome'
      : params.lastOutcome === 'unknown'
        ? 'unknown_outcome'
        : 'runtime_unavailable');
  return {
    kind: params.kind,
    jobId: params.jobId,
    runId: params.runId,
    scopeId: params.scopeId,
    stage: params.stage,
    checkId: params.checkId,
    reason: safeReason,
    replacementsUsed: params.replacementsUsed,
    maxReplacements: params.maxReplacements,
    at: params.at,
    nextSafeAction: NEXT_SAFE_ACTIONS[params.kind],
  };
}

export type { UnavailableVerificationReason };
