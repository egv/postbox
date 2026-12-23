import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type {
  SharedEnvironmentRepairProof,
  SharedVerificationJobRecoveryState,
} from '../../src/domain/shared';
import {
  DEFAULT_VERIFICATION_MAX_REPLACEMENTS,
  VERIFICATION_WAIT_ESCALATION_MS,
  applyReportToRecoveryState,
  buildSanitizedVerificationEscalation,
  currentEnvironmentRepairEpoch,
  deriveVerificationEnvironmentId,
  evaluateWaitingUnavailableRecovery,
  isEnvironmentBlockedByFailure,
  latestEnvironmentRepairProof,
  recordFailedEnvironment,
  validateNextEnvironmentRepairProof,
} from '../../src/domain/verification-recovery';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const ENV_A = sha256('env-a');
const ENV_B = sha256('env-b');
const EVIDENCE_1 = sha256('evidence-1');
const EVIDENCE_2 = sha256('evidence-2');
const PROBE_1 = sha256('probe-1');
const PROBE_2 = sha256('probe-2');
const T0 = '2026-12-22T12:00:00.000Z';
const T0_MS = Date.parse(T0);

function baseRecovery(
  overrides: Partial<SharedVerificationJobRecoveryState> = {},
): SharedVerificationJobRecoveryState {
  return {
    replacementsUsed: 0,
    maxReplacements: DEFAULT_VERIFICATION_MAX_REPLACEMENTS,
    failedEnvironments: [],
    ...overrides,
  };
}

function makeProof(
  overrides: Partial<SharedEnvironmentRepairProof> = {},
): SharedEnvironmentRepairProof {
  return {
    environmentId: ENV_A,
    repairEpoch: 1,
    repairedAt: new Date(T0_MS + 60_000).toISOString(),
    repairedByOperatorId: 'op-user-1',
    reason: 'reinstalled runtime dependency',
    evidenceDigest: EVIDENCE_1,
    ...overrides,
  };
}

describe('verification-recovery domain', () => {
  describe('deriveVerificationEnvironmentId', () => {
    const baseInput = {
      hostId: 'host-a',
      poolId: 'pool-a',
      sandboxBoundaryId: 'sandbox-1',
      executorRef: 'executor:v1',
      profileDigest: sha256('profile-1'),
      inputsDigest: sha256('inputs-1'),
    };

    it('is stable across session, process, agent, probe, and timestamp churn', () => {
      const id1 = deriveVerificationEnvironmentId(baseInput);
      const id2 = deriveVerificationEnvironmentId({
        ...baseInput,
        // Extra fields that callers might hold alongside identity must not affect the digest
        ...({
          sessionId: 'sess-999',
          sessionGeneration: 42,
          processInstanceId: 'proc-999',
          agentId: 'agent-999',
          probedAt: '2026-12-22T15:00:00.000Z',
          expiresAt: '2026-12-22T15:02:00.000Z',
          probeDigest: PROBE_2,
        } as Record<string, unknown>),
      });
      expect(id1).toMatch(/^[a-f0-9]{64}$/);
      expect(id2).toBe(id1);
    });

    it('changes when any of the 6 authoritative identity fields changes', () => {
      const base = deriveVerificationEnvironmentId(baseInput);
      expect(deriveVerificationEnvironmentId({ ...baseInput, hostId: 'host-b' })).not.toBe(base);
      expect(deriveVerificationEnvironmentId({ ...baseInput, poolId: 'pool-b' })).not.toBe(base);
      expect(
        deriveVerificationEnvironmentId({ ...baseInput, sandboxBoundaryId: 'sandbox-2' }),
      ).not.toBe(base);
      expect(
        deriveVerificationEnvironmentId({ ...baseInput, executorRef: 'executor:v2' }),
      ).not.toBe(base);
      expect(
        deriveVerificationEnvironmentId({ ...baseInput, profileDigest: sha256('profile-2') }),
      ).not.toBe(base);
      expect(
        deriveVerificationEnvironmentId({ ...baseInput, inputsDigest: sha256('inputs-2') }),
      ).not.toBe(base);
    });
  });

  describe('repair proof helpers and validation', () => {
    it('tracks latest repair proof and current epoch per environmentId', () => {
      const repairs = [
        makeProof({ environmentId: ENV_A, repairEpoch: 1 }),
        makeProof({
          environmentId: ENV_A,
          repairEpoch: 3,
          evidenceDigest: EVIDENCE_2,
          repairedAt: new Date(T0_MS + 120_000).toISOString(),
        }),
        makeProof({ environmentId: ENV_A, repairEpoch: 2 }),
        makeProof({ environmentId: ENV_B, repairEpoch: 5 }),
        // Invalid entries must be ignored
        makeProof({ environmentId: ENV_A, repairEpoch: 0 }),
        makeProof({ environmentId: ENV_A, repairEpoch: 99, repairedAt: 'not-a-timestamp' }),
      ];

      expect(currentEnvironmentRepairEpoch(undefined, ENV_A)).toBe(0);
      expect(currentEnvironmentRepairEpoch(repairs, sha256('env-missing'))).toBe(0);
      expect(currentEnvironmentRepairEpoch(repairs, ENV_A)).toBe(3);
      expect(latestEnvironmentRepairProof(repairs, ENV_A)?.evidenceDigest).toBe(EVIDENCE_2);
      expect(currentEnvironmentRepairEpoch(repairs, ENV_B)).toBe(5);
    });

    it('accepts a valid strictly monotonic repair proof and trims reason', () => {
      const res = validateNextEnvironmentRepairProof({
        existingRepairs: [makeProof({ repairEpoch: 1 })],
        environmentId: ENV_A,
        repairEpoch: 2,
        repairedAt: new Date(T0_MS + 120_000).toISOString(),
        repairedByOperatorId: 'op-2',
        reason: '  replaced disk image  ',
        evidenceDigest: EVIDENCE_2,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.proof).toEqual({
          environmentId: ENV_A,
          repairEpoch: 2,
          repairedAt: new Date(T0_MS + 120_000).toISOString(),
          repairedByOperatorId: 'op-2',
          reason: 'replaced disk image',
          evidenceDigest: EVIDENCE_2,
        });
      }
    });

    it('rejects malformed digests, non-positive/non-integer/non-monotonic epochs, bad timestamps, empty operator, and unsafe reasons', () => {
      const valid = {
        existingRepairs: [makeProof({ repairEpoch: 2 })],
        environmentId: ENV_A,
        repairEpoch: 3,
        repairedAt: new Date(T0_MS + 120_000).toISOString(),
        repairedByOperatorId: 'op-1',
        reason: 'fixed container runtime',
        evidenceDigest: EVIDENCE_2,
      };

      expect(
        validateNextEnvironmentRepairProof({ ...valid, environmentId: 'NOT-HEX' }),
      ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
      expect(
        validateNextEnvironmentRepairProof({ ...valid, environmentId: ENV_A.toUpperCase() }),
      ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
      expect(
        validateNextEnvironmentRepairProof({ ...valid, evidenceDigest: 'short' }),
      ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
      expect(validateNextEnvironmentRepairProof({ ...valid, repairEpoch: 0 })).toMatchObject({
        ok: false,
        code: 'BAD_REQUEST',
      });
      expect(validateNextEnvironmentRepairProof({ ...valid, repairEpoch: 3.5 })).toMatchObject({
        ok: false,
        code: 'BAD_REQUEST',
      });
      expect(validateNextEnvironmentRepairProof({ ...valid, repairEpoch: 2 })).toMatchObject({
        ok: false,
        code: 'CONFLICT',
      });
      expect(validateNextEnvironmentRepairProof({ ...valid, repairEpoch: 1 })).toMatchObject({
        ok: false,
        code: 'CONFLICT',
      });
      expect(
        validateNextEnvironmentRepairProof({ ...valid, repairedAt: '2026-12-22 12:00:00' }),
      ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
      expect(
        validateNextEnvironmentRepairProof({ ...valid, repairedByOperatorId: '   ' }),
      ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
      expect(validateNextEnvironmentRepairProof({ ...valid, reason: '   ' })).toMatchObject({
        ok: false,
        code: 'BAD_REQUEST',
      });
      expect(validateNextEnvironmentRepairProof({ ...valid, reason: 'bad\nreason' })).toMatchObject(
        { ok: false, code: 'BAD_REQUEST' },
      );
      expect(
        validateNextEnvironmentRepairProof({ ...valid, reason: 'x'.repeat(257) }),
      ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    });
  });

  describe('isEnvironmentBlockedByFailure', () => {
    const fail0 = {
      environmentId: ENV_A,
      failedAt: T0,
      failedGeneration: 1,
      failureReason: 'runtime_unavailable' as const,
      failedProbeDigest: PROBE_1,
      failedAtRepairEpoch: 0,
    };
    const fail1 = {
      environmentId: ENV_A,
      failedAt: new Date(T0_MS + 180_000).toISOString(),
      failedGeneration: 2,
      failureReason: 'runtime_unavailable' as const,
      failedProbeDigest: PROBE_2,
      failedAtRepairEpoch: 1,
    };

    it('allows environments with no failure record', () => {
      expect(
        isEnvironmentBlockedByFailure({
          failedEnvironments: [fail0],
          environmentId: ENV_B,
          repairs: undefined,
          offerProbedAtMs: T0_MS,
        }),
      ).toEqual({ blocked: false });
    });

    it('blocks failed environment without repair proof, stale epoch, equal probe, or stale probe', () => {
      const repairedAt = T0_MS + 60_000;
      const proof1 = makeProof({ repairEpoch: 1, repairedAt: new Date(repairedAt).toISOString() });

      expect(
        isEnvironmentBlockedByFailure({
          failedEnvironments: [fail0],
          environmentId: ENV_A,
          repairs: undefined,
          offerProbedAtMs: repairedAt + 10_000,
        }),
      ).toMatchObject({ blocked: true, reason: 'failed_without_repair' });

      expect(
        isEnvironmentBlockedByFailure({
          failedEnvironments: [fail0, fail1],
          environmentId: ENV_A,
          repairs: [proof1],
          offerProbedAtMs: repairedAt + 10_000,
        }),
      ).toMatchObject({
        blocked: true,
        reason: 'repair_epoch_not_advanced',
        blockingFailure: fail1,
      });

      expect(
        isEnvironmentBlockedByFailure({
          failedEnvironments: [fail0],
          environmentId: ENV_A,
          repairs: [proof1],
          offerProbedAtMs: repairedAt,
        }),
      ).toMatchObject({ blocked: true, reason: 'missing_fresh_probe_after_repair' });

      expect(
        isEnvironmentBlockedByFailure({
          failedEnvironments: [fail0],
          environmentId: ENV_A,
          repairs: [proof1],
          offerProbedAtMs: repairedAt - 1,
        }),
      ).toMatchObject({ blocked: true, reason: 'missing_fresh_probe_after_repair' });

      expect(
        isEnvironmentBlockedByFailure({
          failedEnvironments: [fail0],
          environmentId: ENV_A,
          repairs: [proof1],
          offerProbedAtMs: null,
        }),
      ).toMatchObject({ blocked: true, reason: 'missing_fresh_probe_after_repair' });
    });

    it('unblocks only when repairEpoch advances past highest failure and probe is strictly newer', () => {
      const proof1 = makeProof({
        repairEpoch: 1,
        repairedAt: new Date(T0_MS + 60_000).toISOString(),
      });
      const proof2 = makeProof({
        repairEpoch: 2,
        repairedAt: new Date(T0_MS + 240_000).toISOString(),
        evidenceDigest: EVIDENCE_2,
      });

      const ok = isEnvironmentBlockedByFailure({
        failedEnvironments: [fail0, fail1],
        environmentId: ENV_A,
        repairs: [proof1, proof2],
        offerProbedAtMs: T0_MS + 240_001,
      });
      expect(ok).toEqual({ blocked: false, repairedByProof: proof2 });
    });
  });

  describe('recordFailedEnvironment and applyReportToRecoveryState', () => {
    it('deduplicates failed environments keyed by (environmentId, failedGeneration)', () => {
      const failure = {
        environmentId: ENV_A,
        failedAt: T0,
        failedGeneration: 1,
        failureReason: 'runtime_unavailable' as const,
        failedProbeDigest: PROBE_1,
        failedAtRepairEpoch: 0,
      };
      const once = recordFailedEnvironment(baseRecovery(), failure);
      const twice = recordFailedEnvironment(once, {
        ...failure,
        failedAt: '2026-12-22T12:01:00.000Z',
      });
      expect(twice.failedEnvironments).toHaveLength(1);
      expect(twice.failedEnvironments[0]?.failedAt).toBe(T0);

      const nextGen = recordFailedEnvironment(twice, { ...failure, failedGeneration: 2 });
      expect(nextGen.failedEnvironments).toHaveLength(2);
    });

    it('handles trusted retryable unavailable by recording failure and entering waiting_unavailable', () => {
      const res = applyReportToRecoveryState({
        classified: {
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          isTrustedPass: false,
          isRetainedProductFailure: false,
          isRetryableUnavailable: true,
          isFailClosed: false,
        },
        recovery: baseRecovery(),
        failedGeneration: 1,
        environmentId: ENV_A,
        failedProbeDigest: PROBE_1,
        repairEpoch: 1,
        nowIso: T0,
      });
      expect(res.nextJobState).toBe('waiting_unavailable');
      expect(res.ownerNeeded).toBe(false);
      expect(res.emitEscalation).toBe(false);
      expect(res.nextRecovery.waitingSince).toBe(T0);
      expect(res.nextRecovery.failedEnvironments).toEqual([
        {
          environmentId: ENV_A,
          failedAt: T0,
          failedGeneration: 1,
          failureReason: 'runtime_unavailable',
          failedProbeDigest: PROBE_1,
          failedAtRepairEpoch: 1,
        },
      ]);
    });

    it('handles assertion_failure with zero retry, zero escalation, and cleared waiting markers', () => {
      const res = applyReportToRecoveryState({
        classified: {
          outcome: 'assertion_failure',
          reason: 'assertion_failed',
          isTrustedPass: false,
          isRetainedProductFailure: true,
          isRetryableUnavailable: false,
          isFailClosed: false,
        },
        recovery: baseRecovery({ waitingSince: T0, waitEscalatedAt: T0 }),
        failedGeneration: 1,
        environmentId: ENV_A,
        failedProbeDigest: PROBE_1,
        repairEpoch: 0,
        nowIso: new Date(T0_MS + 1000).toISOString(),
      });
      expect(res.nextJobState).toBe('assertion_failed');
      expect(res.ownerNeeded).toBe(false);
      expect(res.emitEscalation).toBe(false);
      expect(res.nextRecovery.waitingSince).toBeUndefined();
      expect(res.nextRecovery.waitEscalatedAt).toBeUndefined();
      expect(res.nextRecovery.failedEnvironments).toHaveLength(0);
    });

    it('handles non-retryable unknown with one escalation, ownerNeeded, and zero failure entry', () => {
      const first = applyReportToRecoveryState({
        classified: {
          outcome: 'unknown',
          reason: 'contradictory_observation',
          isTrustedPass: false,
          isRetainedProductFailure: false,
          isRetryableUnavailable: false,
          isFailClosed: true,
        },
        recovery: baseRecovery({ waitingSince: T0, waitEscalatedAt: T0 }),
        failedGeneration: 1,
        environmentId: ENV_A,
        failedProbeDigest: PROBE_1,
        repairEpoch: 0,
        nowIso: T0,
      });
      expect(first.nextJobState).toBe('escalated');
      expect(first.ownerNeeded).toBe(true);
      expect(first.emitEscalation).toBe(true);
      expect(first.escalationKind).toBe('non_retryable_unknown');
      expect(first.nextRecovery.exhaustedEscalatedAt).toBe(T0);
      expect(first.nextRecovery.waitingSince).toBeUndefined();
      expect(first.nextRecovery.waitEscalatedAt).toBeUndefined();
      expect(first.nextRecovery.failedEnvironments).toHaveLength(0);

      const second = applyReportToRecoveryState({
        classified: {
          outcome: 'unknown',
          reason: 'untrusted_observation',
          isTrustedPass: false,
          isRetainedProductFailure: false,
          isRetryableUnavailable: false,
          isFailClosed: true,
        },
        recovery: first.nextRecovery,
        failedGeneration: 1,
        environmentId: ENV_A,
        failedProbeDigest: PROBE_1,
        repairEpoch: 0,
        nowIso: new Date(T0_MS + 5000).toISOString(),
      });
      expect(second.emitEscalation).toBe(false);
      expect(second.nextRecovery.exhaustedEscalatedAt).toBe(T0);
    });

    it('clears waiting markers on pass', () => {
      const res = applyReportToRecoveryState({
        classified: {
          outcome: 'pass',
          reason: 'verified_pass',
          isTrustedPass: true,
          isRetainedProductFailure: false,
          isRetryableUnavailable: false,
          isFailClosed: false,
        },
        recovery: baseRecovery({ waitingSince: T0, waitEscalatedAt: T0 }),
        failedGeneration: 2,
        environmentId: ENV_B,
        failedProbeDigest: PROBE_2,
        repairEpoch: 0,
        nowIso: new Date(T0_MS + 1000).toISOString(),
      });
      expect(res.nextJobState).toBe('passed');
      expect(res.ownerNeeded).toBe(false);
      expect(res.nextRecovery.waitingSince).toBeUndefined();
      expect(res.nextRecovery.waitEscalatedAt).toBeUndefined();
    });
  });

  describe('evaluateWaitingUnavailableRecovery', () => {
    it('ignores non-waiting_unavailable states including suspect', () => {
      for (const jobState of [
        'pending',
        'leased',
        'suspect',
        'passed',
        'assertion_failed',
        'escalated',
      ] as const) {
        expect(
          evaluateWaitingUnavailableRecovery({
            jobState,
            recovery: baseRecovery({ waitingSince: T0 }),
            hasEligibleReadyCandidate: true,
            nowMs: T0_MS + VERIFICATION_WAIT_ESCALATION_MS,
            nowIso: new Date(T0_MS + VERIFICATION_WAIT_ESCALATION_MS).toISOString(),
          }),
        ).toEqual({ action: 'none' });
      }
    });

    it('escalates exhausted budget once even if a ready candidate exists', () => {
      const first = evaluateWaitingUnavailableRecovery({
        jobState: 'waiting_unavailable',
        recovery: baseRecovery({
          replacementsUsed: 1,
          maxReplacements: 1,
          waitingSince: T0,
          waitEscalatedAt: T0,
        }),
        hasEligibleReadyCandidate: true,
        nowMs: T0_MS + 1000,
        nowIso: new Date(T0_MS + 1000).toISOString(),
      });
      expect(first).toMatchObject({
        action: 'escalate_exhausted',
        nextState: 'escalated',
        emitEscalation: true,
        escalationKind: 'budget_exhausted',
      });
      if (first.action === 'escalate_exhausted') {
        expect(first.nextRecovery.waitingSince).toBeUndefined();
        expect(first.nextRecovery.waitEscalatedAt).toBeUndefined();
        const second = evaluateWaitingUnavailableRecovery({
          jobState: 'waiting_unavailable',
          recovery: first.nextRecovery,
          hasEligibleReadyCandidate: true,
          nowMs: T0_MS + 2000,
          nowIso: new Date(T0_MS + 2000).toISOString(),
        });
        expect(second).toMatchObject({
          action: 'escalate_exhausted',
          emitEscalation: false,
          exhaustedEscalatedAt: first.exhaustedEscalatedAt,
        });
      }
    });

    it('requeues replacement once when candidate is ready and clears waiting markers', () => {
      const res = evaluateWaitingUnavailableRecovery({
        jobState: 'waiting_unavailable',
        recovery: baseRecovery({
          waitingSince: T0,
          waitEscalatedAt: new Date(T0_MS + VERIFICATION_WAIT_ESCALATION_MS).toISOString(),
        }),
        hasEligibleReadyCandidate: true,
        nowMs: T0_MS + VERIFICATION_WAIT_ESCALATION_MS + 1000,
        nowIso: new Date(T0_MS + VERIFICATION_WAIT_ESCALATION_MS + 1000).toISOString(),
      });
      expect(res.action).toBe('requeue_replacement');
      if (res.action === 'requeue_replacement') {
        expect(res.nextState).toBe('pending');
        expect(res.nextRecovery.replacementsUsed).toBe(1);
        expect(res.nextRecovery.waitingSince).toBeUndefined();
        expect(res.nextRecovery.waitEscalatedAt).toBeUndefined();
      }
    });

    it('waits below threshold, escalates once at exact 1,800,000 ms, then stays idempotent', () => {
      const before = evaluateWaitingUnavailableRecovery({
        jobState: 'waiting_unavailable',
        recovery: baseRecovery({ waitingSince: T0 }),
        hasEligibleReadyCandidate: false,
        nowMs: T0_MS + VERIFICATION_WAIT_ESCALATION_MS - 1,
        nowIso: new Date(T0_MS + VERIFICATION_WAIT_ESCALATION_MS - 1).toISOString(),
      });
      expect(before).toMatchObject({
        action: 'wait',
        nextState: 'waiting_unavailable',
        changed: false,
      });

      const at = new Date(T0_MS + VERIFICATION_WAIT_ESCALATION_MS).toISOString();
      const escalate = evaluateWaitingUnavailableRecovery({
        jobState: 'waiting_unavailable',
        recovery: baseRecovery({ waitingSince: T0 }),
        hasEligibleReadyCandidate: false,
        nowMs: T0_MS + VERIFICATION_WAIT_ESCALATION_MS,
        nowIso: at,
      });
      expect(escalate).toMatchObject({
        action: 'escalate_wait',
        nextState: 'waiting_unavailable',
        waitEscalatedAt: at,
        emitEscalation: true,
        escalationKind: 'wait_timeout',
        changed: true,
      });

      if (escalate.action === 'escalate_wait') {
        const after = evaluateWaitingUnavailableRecovery({
          jobState: 'waiting_unavailable',
          recovery: escalate.nextRecovery,
          hasEligibleReadyCandidate: false,
          nowMs: T0_MS + VERIFICATION_WAIT_ESCALATION_MS + 60_000,
          nowIso: new Date(T0_MS + VERIFICATION_WAIT_ESCALATION_MS + 60_000).toISOString(),
        });
        expect(after).toMatchObject({ action: 'wait', changed: false });
        expect(after.action !== 'none' && after.nextRecovery.waitEscalatedAt).toBe(at);
      }
    });
  });

  describe('buildSanitizedVerificationEscalation', () => {
    it('returns closed sanitized escalation fields with fixed nextSafeAction and no leakage', () => {
      const waitEsc = buildSanitizedVerificationEscalation({
        kind: 'wait_timeout',
        jobId: 'job-1',
        runId: 'run-1',
        scopeId: 'scope',
        stage: 'qa',
        checkId: 'synthetic.check',
        replacementsUsed: 0,
        maxReplacements: 1,
        at: T0,
      });
      expect(waitEsc.reason).toBe('runtime_unavailable');
      expect(Object.keys(waitEsc).sort()).toEqual([
        'at',
        'checkId',
        'jobId',
        'kind',
        'maxReplacements',
        'nextSafeAction',
        'reason',
        'replacementsUsed',
        'runId',
        'scopeId',
        'stage',
      ]);

      const unknownEsc = buildSanitizedVerificationEscalation({
        kind: 'non_retryable_unknown',
        jobId: 'job-2',
        runId: 'run-1',
        scopeId: 'scope',
        stage: 'qa',
        checkId: 'synthetic.check',
        replacementsUsed: 0,
        maxReplacements: 1,
        at: T0,
      });
      expect(unknownEsc.reason).toBe('unknown_outcome');
      expect(unknownEsc.nextSafeAction).toContain('do not auto-retry');
    });
  });
});
