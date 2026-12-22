import { describe, expect, it } from 'vitest';
import {
  ASSERTION_FAILURE_REASONS,
  UNAVAILABLE_VERIFICATION_REASONS,
  UNKNOWN_VERIFICATION_REASONS,
} from '../../src/domain/verification';
import {
  VERIFICATION_WAIT_ATTENTION_LABELS,
  VERIFICATION_WAIT_ESCALATION_LABELS,
  VERIFICATION_WAIT_NEXT_ACTION_LABELS,
  VERIFICATION_WAIT_REASON_LABELS,
  VERIFICATION_WAIT_STAGE_LABELS,
  buildVerificationWaitDisplay,
  computeClampedWaitAgeSeconds,
  formatVerificationWaitAge,
  formatVerificationWaitSummary,
  resolveSafeVerificationCapability,
  type VerificationWaitDisplayInput,
} from '../../src/domain/verification-wait';

const NOW = '2026-12-22T12:00:00Z';

describe('verification wait display semantics (D1b)', () => {
  it('treats ordinary pending, leased, and unavailable waits as non-triage waiting even after 30 minutes', () => {
    const pending = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'pending',
      approvedCapability: 'macos-arm64',
      waitingSince: '2026-12-22T11:00:00Z',
      now: NOW,
    });

    expect(pending).toEqual({
      stage: 'qa',
      capability: 'macos-arm64',
      ageSeconds: 3600,
      reason: 'awaiting_verification',
      attention: 'waiting',
      needsTriage: false,
      escalation: 'none',
      nextAction: 'wait_for_capable_runner',
    });

    const leased = buildVerificationWaitDisplay({
      stage: 'review',
      state: 'leased',
      waitingSince: '2026-12-22T11:20:00Z',
      now: NOW,
    });

    expect(leased).toEqual({
      stage: 'review',
      capability: 'required verification capability',
      ageSeconds: 2400,
      reason: 'awaiting_verification',
      attention: 'waiting',
      needsTriage: false,
      escalation: 'none',
      nextAction: 'wait_for_capable_runner',
    });

    const unavailable = buildVerificationWaitDisplay({
      stage: 'work',
      state: 'waiting_unavailable',
      approvedCapability: 'linux:x64',
      waitingSince: '2026-12-22T10:00:00Z',
      now: NOW,
      lastReason: 'runtime_unavailable',
    });

    expect(unavailable).toEqual({
      stage: 'work',
      capability: 'linux:x64',
      ageSeconds: 7200,
      reason: 'runtime_unavailable',
      attention: 'waiting',
      needsTriage: false,
      escalation: 'none',
      nextAction: 'wait_for_capable_runner',
    });

    const unallowlistedReason = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'waiting_unavailable',
      lastReason: 'raw provider timeout at /tmp/secret.log',
    });

    expect(unallowlistedReason?.reason).toBe('unknown_reason');
    expect(unallowlistedReason?.needsTriage).toBe(false);

    const passReasonIgnored = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'pending',
      lastReason: 'verified_pass',
    });

    expect(passReasonIgnored?.reason).toBe('awaiting_verification');
  });

  it('distinguishes explicit timed escalation from ordinary waits and requires valid ISO timestamps', () => {
    const escalated = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'waiting_unavailable',
      approvedCapability: 'gpu-runner',
      waitingSince: '2026-12-22T11:30:00Z',
      now: NOW,
      waitEscalatedAt: '2026-12-22T12:00:00Z',
      lastReason: 'dependency_unavailable',
    });

    expect(escalated).toEqual({
      stage: 'qa',
      capability: 'gpu-runner',
      ageSeconds: 1800,
      reason: 'dependency_unavailable',
      attention: 'timed_escalation',
      needsTriage: true,
      escalation: 'timed_wait',
      nextAction: 'inspect_timed_wait',
    });

    const escalatedStateWithValidWait = buildVerificationWaitDisplay({
      stage: 'review',
      state: 'escalated',
      waitEscalatedAt: '2026-12-22T11:55:00Z',
    });

    expect(escalatedStateWithValidWait).toEqual({
      stage: 'review',
      capability: 'required verification capability',
      reason: 'awaiting_verification',
      attention: 'timed_escalation',
      needsTriage: true,
      escalation: 'timed_wait',
      nextAction: 'inspect_timed_wait',
    });

    const invalidWaitTimestamp = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'waiting_unavailable',
      waitingSince: '2026-12-22T11:00:00Z',
      now: NOW,
      waitEscalatedAt: '2026-02-30T00:00:00Z',
    });

    expect(invalidWaitTimestamp?.attention).toBe('waiting');
    expect(invalidWaitTimestamp?.needsTriage).toBe(false);
    expect(invalidWaitTimestamp?.escalation).toBe('none');

    const unallowlistedTimedReason = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'waiting_unavailable',
      waitEscalatedAt: '2026-12-22T11:59:00Z',
      lastReason: 'vendor-specific-message',
    });

    expect(unallowlistedTimedReason?.reason).toBe('unknown_reason');
  });

  it('reports replacement exhaustion and fails closed on contradictory or unknown states', () => {
    const exhaustedWithCounters = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'escalated',
      exhaustedEscalatedAt: '2026-12-22T11:59:00Z',
      replacementsUsed: 1,
      maxReplacements: 1,
    });

    expect(exhaustedWithCounters).toEqual({
      stage: 'qa',
      capability: 'required verification capability',
      replacementsUsed: 1,
      maxReplacements: 1,
      reason: 'replacement_exhausted',
      attention: 'exhausted',
      needsTriage: true,
      escalation: 'replacement_exhausted',
      nextAction: 'inspect_exhausted_verification',
    });

    const exhaustedWithoutCounters = buildVerificationWaitDisplay({
      stage: 'work',
      state: 'waiting_unavailable',
      exhaustedEscalatedAt: '2026-12-22T11:59:00Z',
      lastReason: 'sandbox_denied',
    });

    expect(exhaustedWithoutCounters).toEqual({
      stage: 'work',
      capability: 'required verification capability',
      reason: 'sandbox_denied',
      attention: 'exhausted',
      needsTriage: true,
      escalation: 'replacement_exhausted',
      nextAction: 'inspect_exhausted_verification',
    });

    const contradictoryExhausted = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'escalated',
      exhaustedEscalatedAt: '2026-12-22T11:59:00Z',
      replacementsUsed: 0,
      maxReplacements: 1,
    });

    expect(contradictoryExhausted).toEqual({
      stage: 'qa',
      capability: 'required verification capability',
      replacementsUsed: 0,
      maxReplacements: 1,
      reason: 'contradictory_observation',
      attention: 'exhausted',
      needsTriage: true,
      escalation: 'manual_triage',
      nextAction: 'inspect_exhausted_verification',
    });

    const escalatedWithoutTimestamp = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'escalated',
      waitEscalatedAt: 'not-a-timestamp',
    });

    expect(escalatedWithoutTimestamp).toEqual({
      stage: 'qa',
      capability: 'required verification capability',
      reason: 'unknown_outcome',
      attention: 'exhausted',
      needsTriage: true,
      escalation: 'manual_triage',
      nextAction: 'inspect_exhausted_verification',
    });

    const unknownOutcome = buildVerificationWaitDisplay({
      stage: 'review',
      state: 'pending',
      lastOutcome: 'unknown',
      lastReason: 'missing_evidence',
    });

    expect(unknownOutcome).toEqual({
      stage: 'review',
      capability: 'required verification capability',
      reason: 'missing_evidence',
      attention: 'exhausted',
      needsTriage: true,
      escalation: 'manual_triage',
      nextAction: 'inspect_exhausted_verification',
    });
  });

  it('classifies suspect ownership and genuine assertion failures accurately with precedence', () => {
    const suspect = buildVerificationWaitDisplay({
      stage: 'work',
      state: 'suspect',
      approvedCapability: 'linux-x64',
    });

    expect(suspect).toEqual({
      stage: 'work',
      capability: 'linux-x64',
      reason: 'suspect_lease',
      attention: 'suspect_ownership',
      needsTriage: true,
      escalation: 'none',
      nextAction: 'inspect_suspect_ownership',
    });

    const suspectWithReason = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'suspect',
      lastReason: 'execution_interrupted',
    });

    expect(suspectWithReason?.reason).toBe('execution_interrupted');

    const assertionByState = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'assertion_failed',
      exhaustedEscalatedAt: '2026-12-22T11:59:00Z',
      waitEscalatedAt: '2026-12-22T11:58:00Z',
      lastReason: 'contract_or_output_mismatch',
    });

    expect(assertionByState).toEqual({
      stage: 'qa',
      capability: 'required verification capability',
      reason: 'contract_or_output_mismatch',
      attention: 'assertion_failed',
      needsTriage: true,
      escalation: 'none',
      nextAction: 'review_assertion_failure',
    });

    const assertionByOutcome = buildVerificationWaitDisplay({
      stage: 'review',
      state: 'suspect',
      lastOutcome: 'assertion_failure',
      lastReason: 'runtime_unavailable',
    });

    expect(assertionByOutcome).toEqual({
      stage: 'review',
      capability: 'required verification capability',
      reason: 'assertion_failed',
      attention: 'assertion_failed',
      needsTriage: true,
      escalation: 'none',
      nextAction: 'review_assertion_failure',
    });
  });

  it('suppresses passed, superseded, stale, recovered, and invalid stage or state records', () => {
    const base: VerificationWaitDisplayInput = {
      stage: 'qa',
      state: 'escalated',
      waitEscalatedAt: '2026-12-22T11:50:00Z',
      exhaustedEscalatedAt: '2026-12-22T11:55:00Z',
      waitingSince: '2026-12-22T11:00:00Z',
      now: NOW,
    };

    expect(buildVerificationWaitDisplay({ ...base, state: 'passed' })).toBeNull();
    expect(buildVerificationWaitDisplay({ ...base, state: 'superseded' })).toBeNull();
    expect(buildVerificationWaitDisplay({ ...base, stale: true })).toBeNull();
    expect(buildVerificationWaitDisplay({ ...base, recovered: true })).toBeNull();
    expect(
      buildVerificationWaitDisplay({
        ...base,
        stage: 'deploy' as VerificationWaitDisplayInput['stage'],
      }),
    ).toBeNull();
    expect(
      buildVerificationWaitDisplay({
        ...base,
        state: 'running' as VerificationWaitDisplayInput['state'],
      }),
    ).toBeNull();
  });

  it('sanitizes capability tags to the generic fallback for paths, URLs, whitespace, secrets, and opaque tokens', () => {
    expect(resolveSafeVerificationCapability('  macos-arm64  ')).toBe('macos-arm64');
    expect(resolveSafeVerificationCapability('linux:x64')).toBe('linux:x64');
    expect(resolveSafeVerificationCapability('macos_arm64')).toBe('macos_arm64');
    expect(resolveSafeVerificationCapability('task-runner')).toBe('task-runner');

    const unsafe = [
      undefined,
      null,
      '',
      '   ',
      'qa',
      'QA',
      'ios/xcode',
      'ios..xcode',
      'https://internal.example.test/runner',
      'has space',
      'has\nnewline',
      'tok_123456',
      'sk-123456',
      'ghp_123456',
      'gho_123456',
      'ghu_123456',
      'ghs_123456',
      'ghr_123456',
      'github_pat_123456',
      'AKIA1234567890',
      'runner-bearer',
      'db-password',
      'api-secret',
      'host-credential',
      'a'.repeat(24),
      'opaque_' + 'b'.repeat(20),
      'x'.repeat(65),
    ];

    for (const candidate of unsafe) {
      expect(resolveSafeVerificationCapability(candidate), String(candidate)).toBe(
        'required verification capability',
      );
    }
  });

  it('rejects embedded secret markers anywhere while keeping sk- boundary safe for ordinary tags', () => {
    expect(resolveSafeVerificationCapability('  task-runner  ')).toBe('task-runner');
    expect(resolveSafeVerificationCapability('  disk-io  ')).toBe('disk-io');

    for (const embedded of ['1btok_', 'protok_x', 'xghp_abc', 'myakia1', 'QAgithub_pat_']) {
      expect(resolveSafeVerificationCapability(embedded), embedded).toBe(
        'required verification capability',
      );
    }
  });

  it('clamps future or oversized wait ages and omits invalid or contradictory replacement counters', () => {
    expect(computeClampedWaitAgeSeconds(undefined, NOW)).toBeUndefined();
    expect(computeClampedWaitAgeSeconds('invalid', NOW)).toBeUndefined();
    expect(computeClampedWaitAgeSeconds('2026-12-22T12:00:00Z', undefined)).toBeUndefined();
    expect(computeClampedWaitAgeSeconds('2026-12-22T12:00:00Z', 'bad-now')).toBeUndefined();
    expect(computeClampedWaitAgeSeconds('2026-12-22T12:05:00Z', NOW)).toBe(0);
    expect(computeClampedWaitAgeSeconds('2020-01-01T00:00:00Z', NOW)).toBe(31_536_000);
    expect(
      computeClampedWaitAgeSeconds('2026-12-22T11:59:30Z', new Date('2026-12-22T12:00:00Z')),
    ).toBe(30);
    expect(
      computeClampedWaitAgeSeconds('2026-12-22T11:59:00Z', Date.parse('2026-12-22T12:00:00Z')),
    ).toBe(60);

    const invalidCounters = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'pending',
      replacementsUsed: 2,
      maxReplacements: 1,
    });
    expect(invalidCounters).not.toHaveProperty('replacementsUsed');
    expect(invalidCounters).not.toHaveProperty('maxReplacements');

    const negativeCounter = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'pending',
      replacementsUsed: -1,
      maxReplacements: 101,
    });
    expect(negativeCounter).not.toHaveProperty('replacementsUsed');
    expect(negativeCounter).not.toHaveProperty('maxReplacements');

    const missingFields = buildVerificationWaitDisplay({
      stage: 'work',
      state: 'pending',
    });
    expect(missingFields).not.toHaveProperty('ageSeconds');
    expect(missingFields).not.toHaveProperty('replacementsUsed');
    expect(missingFields).not.toHaveProperty('maxReplacements');
  });

  it('never leaks raw providers, prose, paths, URLs, credentials, IDs, checkIds, or evidence', () => {
    const toxicInput = {
      stage: 'qa',
      state: 'waiting_unavailable',
      approvedCapability: 'https://secret.example.test/tok_abcdef',
      waitingSince: '2026-12-22T11:50:00Z',
      now: NOW,
      lastReason: 'Bearer sk-secret-value from /home/user/private.key',
      provider: 'internal-provider-name',
      prose: 'sensitive failure details',
      path: '/var/secret/file.txt',
      url: 'https://private.example.test/trace',
      credentials: 'password=super-secret',
      hostId: 'host-private-01',
      personId: 'person-private-99',
      checkId: 'check-internal-xyz',
      evidence: 'raw stdout dump',
    } as VerificationWaitDisplayInput;

    const display = buildVerificationWaitDisplay(toxicInput);
    expect(display).not.toBeNull();
    const serialized = `${JSON.stringify(display)} ${formatVerificationWaitSummary(display!)}`;

    for (const forbidden of [
      'internal-provider-name',
      'sensitive failure details',
      '/var/secret/file.txt',
      '/home/user/private.key',
      'private.example.test',
      'secret.example.test',
      'super-secret',
      'sk-secret-value',
      'tok_abcdef',
      'host-private-01',
      'person-private-99',
      'check-internal-xyz',
      'raw stdout dump',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('exports complete fixed label maps and pure bounded formatters', () => {
    expect(Object.keys(VERIFICATION_WAIT_STAGE_LABELS).sort()).toEqual(['qa', 'review', 'work']);
    expect(Object.keys(VERIFICATION_WAIT_ATTENTION_LABELS).sort()).toEqual([
      'assertion_failed',
      'exhausted',
      'suspect_ownership',
      'timed_escalation',
      'waiting',
    ]);
    expect(Object.keys(VERIFICATION_WAIT_ESCALATION_LABELS).sort()).toEqual([
      'manual_triage',
      'none',
      'replacement_exhausted',
      'timed_wait',
    ]);
    expect(Object.keys(VERIFICATION_WAIT_NEXT_ACTION_LABELS).sort()).toEqual([
      'inspect_exhausted_verification',
      'inspect_suspect_ownership',
      'inspect_timed_wait',
      'review_assertion_failure',
      'wait_for_capable_runner',
    ]);
    const expectedReasons = [
      ...ASSERTION_FAILURE_REASONS,
      ...UNAVAILABLE_VERIFICATION_REASONS,
      ...UNKNOWN_VERIFICATION_REASONS,
      'awaiting_verification',
      'suspect_lease',
      'replacement_exhausted',
    ].sort();
    expect(Object.keys(VERIFICATION_WAIT_REASON_LABELS).sort()).toEqual(expectedReasons);

    expect(formatVerificationWaitAge(0)).toBe('0s');
    expect(formatVerificationWaitAge(-5)).toBe('0s');
    expect(formatVerificationWaitAge(Number.NaN)).toBe('0s');
    expect(formatVerificationWaitAge(45)).toBe('45s');
    expect(formatVerificationWaitAge(120)).toBe('2m');
    expect(formatVerificationWaitAge(125)).toBe('2m 5s');
    expect(formatVerificationWaitAge(3600)).toBe('1h');
    expect(formatVerificationWaitAge(3660)).toBe('1h 1m');
    expect(formatVerificationWaitAge(86_400)).toBe('1d');
    expect(formatVerificationWaitAge(90_000)).toBe('1d 1h');
    expect(formatVerificationWaitAge(99_999_999)).toBe('365d');

    const display = buildVerificationWaitDisplay({
      stage: 'qa',
      state: 'escalated',
      approvedCapability: 'macos-arm64',
      waitingSince: '2026-12-22T11:30:00Z',
      now: NOW,
      exhaustedEscalatedAt: NOW,
      replacementsUsed: 1,
      maxReplacements: 1,
    });
    expect(display).not.toBeNull();
    const summary = formatVerificationWaitSummary(display!);
    expect(summary).toContain('QA');
    expect(summary).toContain('Verification exhausted');
    expect(summary).toContain('macos-arm64');
    expect(summary).toContain('30m');
    expect(summary).toContain('1/1');
    expect(summary).toContain('Inspect exhausted verification');
  });
});
