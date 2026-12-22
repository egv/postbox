import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import {
  GENERIC_VERIFICATION_CAPABILITY,
  MAX_VERIFICATION_REPLACEMENTS,
  MAX_VERIFICATION_WAIT_AGE_SECONDS,
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
  VERIFICATION_WAIT_ATTENTION,
  VERIFICATION_WAIT_ESCALATIONS,
  VERIFICATION_WAIT_NEXT_ACTIONS,
  VERIFICATION_WAIT_REASONS,
  VerificationWaitDiagnosticSchema,
  isSafeVerificationCapabilityDisplay,
  isValidVerificationWaitDiagnostic,
  type VerificationWaitDiagnostic,
} from '../src/contracts/mission-control';
import { VERIFICATION_STAGES } from '../src/domain/placement-rules';
import {
  ASSERTION_FAILURE_REASONS,
  UNAVAILABLE_VERIFICATION_REASONS,
  UNKNOWN_VERIFICATION_REASONS,
} from '../src/domain/verification';

function validWaiting(
  overrides: Partial<VerificationWaitDiagnostic> = {},
): VerificationWaitDiagnostic {
  return {
    stage: 'qa',
    capability: GENERIC_VERIFICATION_CAPABILITY,
    reason: 'awaiting_verification',
    attention: 'waiting',
    needsTriage: false,
    escalation: 'none',
    nextAction: 'wait_for_capable_runner',
    ...overrides,
  };
}

function makeLegacyBoard(waitDiagnostic?: Record<string, unknown>) {
  return {
    runId: 'run-1',
    sourceKind: 'local_crew' as const,
    title: 'Sample run',
    brief: 'Synthetic brief',
    state: 'executing' as const,
    bucket: 'active' as const,
    stage: 'in_qa' as const,
    ownerNeeded: false,
    waitReason: 'waiting_on_qa_slot' as const,
    ...(waitDiagnostic ? { waitDiagnostic } : {}),
    currentWave: 1,
    totalWaves: 1,
    horizon: {
      calibrating: false,
      estimatedRemainingSeconds: 60,
      stageTelemetry: [],
    },
    counts: {
      totalTasks: 1,
      shippedTasks: 0,
      activeTasks: 1,
      blockedTasks: 0,
      needsAuthorTasks: 0,
      needsTriageTasks: 0,
    },
    github: null,
    tasks: [
      {
        taskId: 'task-1',
        title: 'Task one',
        description: 'Synthetic task',
        stage: 'in_qa' as const,
        state: 'pending',
        waveIndex: 1,
        dependsOn: [],
        role: 'qa',
        attempt: 1,
        maxAttempts: 2,
        ownerNeeded: false,
        waitReason: 'waiting_on_qa_slot' as const,
        ...(waitDiagnostic ? { waitDiagnostic } : {}),
        assignee: null,
        findingsSummary: { p1: 0, p2: 0, p3: 0 },
        decisionsCount: 0,
        reviewedSha: null,
        integratedSha: null,
        updatedAt: '2026-12-22T10:00:00.000Z',
      },
    ],
    activeMembersCount: 0,
    historicalMembersCount: 0,
    charterSha256: null,
    createdAt: '2026-12-22T09:55:00.000Z',
    updatedAt: '2026-12-22T10:00:00.000Z',
  };
}

function makeLegacySnapshot(waitDiagnostic?: Record<string, unknown>) {
  return {
    generatedAt: '2026-12-22T10:00:00.000Z',
    attentionCounts: {
      needsAuthor: 0,
      needsTriage: 0,
      silentSlots: 0,
      hibernatingSlots: 0,
    },
    buckets: {
      needsAttention: [],
      active: [makeLegacyBoard(waitDiagnostic)],
      recentCompleted: [],
      historyCount: 0,
    },
    contributorPool: [],
  };
}

describe('verification wait diagnostic contract', () => {
  it('exports the bounded common display vocabulary reusing domain stages and reasons', () => {
    expect(GENERIC_VERIFICATION_CAPABILITY).toBe('required verification capability');
    expect(MAX_VERIFICATION_WAIT_AGE_SECONDS).toBe(31_536_000);
    expect(MAX_VERIFICATION_REPLACEMENTS).toBe(100);
    expect(VERIFICATION_WAIT_REASONS).toEqual([
      ...ASSERTION_FAILURE_REASONS,
      ...UNAVAILABLE_VERIFICATION_REASONS,
      ...UNKNOWN_VERIFICATION_REASONS,
      'awaiting_verification',
      'suspect_lease',
      'replacement_exhausted',
    ]);
    expect(VERIFICATION_WAIT_REASONS).not.toContain('verified_pass');
    expect(VERIFICATION_WAIT_ATTENTION).toEqual([
      'waiting',
      'timed_escalation',
      'exhausted',
      'suspect_ownership',
      'assertion_failed',
    ]);
    expect(VERIFICATION_WAIT_ESCALATIONS).toEqual([
      'none',
      'timed_wait',
      'replacement_exhausted',
      'manual_triage',
    ]);
    expect(VERIFICATION_WAIT_NEXT_ACTIONS).toEqual([
      'wait_for_capable_runner',
      'inspect_timed_wait',
      'inspect_exhausted_verification',
      'inspect_suspect_ownership',
      'review_assertion_failure',
    ]);
    expect(VERIFICATION_STAGES).toEqual(['work', 'review', 'qa']);
  });

  it('validates safe capability display strings and rejects unsafe or secret-like values', () => {
    for (const safe of [
      GENERIC_VERIFICATION_CAPABILITY,
      'ios-arm64',
      'macos:xcode-16',
      'linux.amd64',
      'task-runner',
      'disk-io',
      'gpu_h100',
    ]) {
      expect(isSafeVerificationCapabilityDisplay(safe), safe).toBe(true);
    }

    for (const unsafe of [
      '',
      ' ',
      'a'.repeat(65),
      'qa',
      'QA',
      'ios/arm64',
      'ios..arm64',
      'https://example.com',
      'linux arm64',
      'linux\narm64',
      'tok_12345',
      'sk-12345',
      'cap:sk-12345',
      'ghp_12345',
      'gho_12345',
      'ghu_12345',
      'ghs_12345',
      'ghr_12345',
      'github_pat_12345',
      'AKIAIOSFODNN7',
      'bearer-auth',
      'db-password',
      'client-secret',
      'aws-credential',
      '0123456789abcdef01234567',
      'abcdefghijklmnopqrstuvwx',
      'cap:0123456789abcdef01234567',
      null,
      undefined,
      42,
    ]) {
      expect(isSafeVerificationCapabilityDisplay(unsafe), String(unsafe)).toBe(false);
    }
  });

  it('accepts valid diagnostics across all stages and attention states with absent optional fields', () => {
    const samples: VerificationWaitDiagnostic[] = [
      validWaiting({ stage: 'work', capability: 'linux.amd64' }),
      validWaiting({
        stage: 'review',
        reason: 'runtime_unavailable',
        ageSeconds: 0,
        replacementsUsed: 0,
        maxReplacements: 1,
      }),
      {
        stage: 'qa',
        capability: 'ios-arm64',
        ageSeconds: 1800,
        replacementsUsed: 0,
        maxReplacements: 1,
        reason: 'dependency_unavailable',
        attention: 'timed_escalation',
        needsTriage: true,
        escalation: 'timed_wait',
        nextAction: 'inspect_timed_wait',
      },
      {
        stage: 'qa',
        capability: GENERIC_VERIFICATION_CAPABILITY,
        ageSeconds: MAX_VERIFICATION_WAIT_AGE_SECONDS,
        replacementsUsed: 1,
        maxReplacements: 1,
        reason: 'replacement_exhausted',
        attention: 'exhausted',
        needsTriage: true,
        escalation: 'replacement_exhausted',
        nextAction: 'inspect_exhausted_verification',
      },
      {
        stage: 'work',
        capability: GENERIC_VERIFICATION_CAPABILITY,
        reason: 'unknown_outcome',
        attention: 'exhausted',
        needsTriage: true,
        escalation: 'manual_triage',
        nextAction: 'inspect_exhausted_verification',
      },
      {
        stage: 'qa',
        capability: GENERIC_VERIFICATION_CAPABILITY,
        reason: 'suspect_lease',
        attention: 'suspect_ownership',
        needsTriage: true,
        escalation: 'none',
        nextAction: 'inspect_suspect_ownership',
      },
      {
        stage: 'qa',
        capability: 'macos:xcode-16',
        reason: 'assertion_failed',
        attention: 'assertion_failed',
        needsTriage: true,
        escalation: 'none',
        nextAction: 'review_assertion_failure',
      },
      {
        stage: 'qa',
        capability: 'macos:xcode-16',
        reason: 'build_or_validation_failed',
        attention: 'assertion_failed',
        needsTriage: true,
        escalation: 'none',
        nextAction: 'review_assertion_failure',
      },
      {
        stage: 'review',
        capability: GENERIC_VERIFICATION_CAPABILITY,
        reason: 'contract_or_output_mismatch',
        attention: 'assertion_failed',
        needsTriage: true,
        escalation: 'none',
        nextAction: 'review_assertion_failure',
      },
    ];

    for (const sample of samples) {
      expect(Value.Check(VerificationWaitDiagnosticSchema, sample)).toBe(true);
      expect(isValidVerificationWaitDiagnostic(sample)).toBe(true);
    }
  });

  it('rejects unexpected sensitive fields, invalid reasons, and unsafe capabilities', () => {
    const sensitiveFields = [
      'provider',
      'hostId',
      'actorId',
      'userId',
      'path',
      'url',
      'token',
      'secret',
      'checkId',
      'evidence',
      'note',
      'stderr',
      'rawReason',
    ];
    for (const field of sensitiveFields) {
      const bad = { ...validWaiting(), [field]: 'redacted-canary' };
      expect(Value.Check(VerificationWaitDiagnosticSchema, bad), field).toBe(false);
      expect(isValidVerificationWaitDiagnostic(bad), field).toBe(false);
    }

    expect(
      isValidVerificationWaitDiagnostic({
        ...validWaiting(),
        reason: 'verified_pass',
      }),
    ).toBe(false);
    expect(
      isValidVerificationWaitDiagnostic({
        ...validWaiting(),
        reason: 'arbitrary free-text failure',
      }),
    ).toBe(false);
    expect(
      isValidVerificationWaitDiagnostic({
        ...validWaiting(),
        capability: 'https://internal.example/runner',
      }),
    ).toBe(false);
    expect(
      isValidVerificationWaitDiagnostic({
        ...validWaiting(),
        capability: 'ghp_sensitivevalue',
      }),
    ).toBe(false);
  });

  it('rejects invalid ages, counters, and replacement usage exceeding budget', () => {
    const invalidRecords: unknown[] = [
      validWaiting({ ageSeconds: -1 }),
      validWaiting({ ageSeconds: 1.5 }),
      validWaiting({ ageSeconds: Number.NaN }),
      validWaiting({ ageSeconds: Number.POSITIVE_INFINITY }),
      validWaiting({ ageSeconds: MAX_VERIFICATION_WAIT_AGE_SECONDS + 1 }),
      validWaiting({ replacementsUsed: -1 }),
      validWaiting({ replacementsUsed: 1.2 }),
      validWaiting({ replacementsUsed: MAX_VERIFICATION_REPLACEMENTS + 1 }),
      validWaiting({ maxReplacements: -1 }),
      validWaiting({ maxReplacements: MAX_VERIFICATION_REPLACEMENTS + 1 }),
      validWaiting({ replacementsUsed: 2, maxReplacements: 1 }),
      null,
      [],
      'waiting',
    ];

    for (const invalid of invalidRecords) {
      expect(isValidVerificationWaitDiagnostic(invalid)).toBe(false);
    }
  });

  it('rejects contradictory attention, triage, escalation, nextAction, and reason matrices', () => {
    const contradictory: VerificationWaitDiagnostic[] = [
      // waiting contradictions
      validWaiting({ needsTriage: true }),
      validWaiting({ escalation: 'timed_wait' }),
      validWaiting({ nextAction: 'inspect_timed_wait' }),
      validWaiting({ reason: 'assertion_failed' }),
      validWaiting({ reason: 'suspect_lease' }),
      validWaiting({ reason: 'replacement_exhausted' }),
      // timed_escalation contradictions
      {
        ...validWaiting(),
        attention: 'timed_escalation',
        needsTriage: false,
        escalation: 'timed_wait',
        nextAction: 'inspect_timed_wait',
      },
      {
        ...validWaiting(),
        attention: 'timed_escalation',
        needsTriage: true,
        escalation: 'none',
        nextAction: 'inspect_timed_wait',
      },
      {
        ...validWaiting(),
        attention: 'timed_escalation',
        needsTriage: true,
        escalation: 'timed_wait',
        nextAction: 'wait_for_capable_runner',
      },
      {
        ...validWaiting(),
        attention: 'timed_escalation',
        needsTriage: true,
        escalation: 'timed_wait',
        nextAction: 'inspect_timed_wait',
        reason: 'assertion_failed',
      },
      {
        ...validWaiting(),
        attention: 'timed_escalation',
        needsTriage: true,
        escalation: 'timed_wait',
        nextAction: 'inspect_timed_wait',
        reason: 'suspect_lease',
      },
      // exhausted contradictions
      {
        ...validWaiting(),
        attention: 'exhausted',
        needsTriage: false,
        escalation: 'manual_triage',
        nextAction: 'inspect_exhausted_verification',
      },
      {
        ...validWaiting(),
        attention: 'exhausted',
        needsTriage: true,
        escalation: 'timed_wait',
        nextAction: 'inspect_exhausted_verification',
      },
      {
        ...validWaiting(),
        attention: 'exhausted',
        needsTriage: true,
        escalation: 'replacement_exhausted',
        nextAction: 'inspect_timed_wait',
      },
      {
        ...validWaiting(),
        attention: 'exhausted',
        needsTriage: true,
        escalation: 'replacement_exhausted',
        nextAction: 'inspect_exhausted_verification',
        reason: 'assertion_failed',
      },
      {
        ...validWaiting(),
        attention: 'exhausted',
        needsTriage: true,
        escalation: 'replacement_exhausted',
        nextAction: 'inspect_exhausted_verification',
        reason: 'suspect_lease',
      },
      {
        ...validWaiting(),
        attention: 'exhausted',
        needsTriage: true,
        escalation: 'replacement_exhausted',
        nextAction: 'inspect_exhausted_verification',
        reason: 'replacement_exhausted',
        replacementsUsed: 0,
        maxReplacements: 1,
      },
      // suspect_ownership contradictions
      {
        ...validWaiting(),
        reason: 'suspect_lease',
        attention: 'suspect_ownership',
        needsTriage: false,
        escalation: 'none',
        nextAction: 'inspect_suspect_ownership',
      },
      {
        ...validWaiting(),
        reason: 'suspect_lease',
        attention: 'suspect_ownership',
        needsTriage: true,
        escalation: 'manual_triage',
        nextAction: 'inspect_suspect_ownership',
      },
      {
        ...validWaiting(),
        reason: 'suspect_lease',
        attention: 'suspect_ownership',
        needsTriage: true,
        escalation: 'none',
        nextAction: 'inspect_timed_wait',
      },
      {
        ...validWaiting(),
        reason: 'assertion_failed',
        attention: 'suspect_ownership',
        needsTriage: true,
        escalation: 'none',
        nextAction: 'inspect_suspect_ownership',
      },
      {
        ...validWaiting(),
        reason: 'replacement_exhausted',
        attention: 'suspect_ownership',
        needsTriage: true,
        escalation: 'none',
        nextAction: 'inspect_suspect_ownership',
      },
      // assertion_failed contradictions
      {
        ...validWaiting(),
        reason: 'assertion_failed',
        attention: 'assertion_failed',
        needsTriage: false,
        escalation: 'none',
        nextAction: 'review_assertion_failure',
      },
      {
        ...validWaiting(),
        reason: 'assertion_failed',
        attention: 'assertion_failed',
        needsTriage: true,
        escalation: 'replacement_exhausted',
        nextAction: 'review_assertion_failure',
      },
      {
        ...validWaiting(),
        reason: 'assertion_failed',
        attention: 'assertion_failed',
        needsTriage: true,
        escalation: 'none',
        nextAction: 'wait_for_capable_runner',
      },
      {
        ...validWaiting(),
        reason: 'runtime_unavailable',
        attention: 'assertion_failed',
        needsTriage: true,
        escalation: 'none',
        nextAction: 'review_assertion_failure',
      },
    ];

    for (const bad of contradictory) {
      expect(isValidVerificationWaitDiagnostic(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('attaches optional verificationWait to waitDiagnostic while preserving legacy snapshots and boards', () => {
    const legacyBoard = makeLegacyBoard({ code: 'waiting_on_qa_slot', detail: 'Waiting for QA' });
    const legacySnapshot = makeLegacySnapshot({
      code: 'waiting_on_qa_slot',
      detail: 'Waiting for QA',
    });
    expect(Value.Check(RunBoardProjectionSchema, legacyBoard)).toBe(true);
    expect(Value.Check(MissionControlSnapshotSchema, legacySnapshot)).toBe(true);
    expect(Value.Check(RunBoardProjectionSchema, makeLegacyBoard())).toBe(true);

    const withWait = {
      code: 'waiting_on_qa_slot',
      detail: 'Waiting for QA capability',
      verificationWait: validWaiting(),
    };
    expect(Value.Check(RunBoardProjectionSchema, makeLegacyBoard(withWait))).toBe(true);
    expect(Value.Check(MissionControlSnapshotSchema, makeLegacySnapshot(withWait))).toBe(true);

    const withSensitive = {
      code: 'waiting_on_qa_slot',
      detail: 'Waiting for QA capability',
      verificationWait: { ...validWaiting(), hostId: 'secret-host' },
    };
    expect(Value.Check(RunBoardProjectionSchema, makeLegacyBoard(withSensitive))).toBe(false);
    expect(Value.Check(MissionControlSnapshotSchema, makeLegacySnapshot(withSensitive))).toBe(
      false,
    );
  });
});
