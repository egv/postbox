import { describe, expect, it } from 'vitest';
import {
  GENERIC_VERIFICATION_CAPABILITY,
  type VerificationWaitDiagnostic,
} from '../../src/contracts/mission-control';
import {
  renderCapabilityStarvationNotice,
  renderVerificationWaitNotices,
  verificationWaitNoticeKey,
  type VerificationWaitNoticeInput,
} from '../../src/services/shared-github';

function waitingDiagnostic(
  overrides: Partial<VerificationWaitDiagnostic> = {},
): VerificationWaitDiagnostic {
  return {
    stage: 'qa',
    capability: 'ios-arm64',
    reason: 'runtime_unavailable',
    attention: 'waiting',
    needsTriage: false,
    escalation: 'none',
    nextAction: 'wait_for_capable_runner',
    ...overrides,
  };
}

describe('verification wait notice formatting', () => {
  it('returns an empty list for empty input or when every diagnostic is invalid or contradictory', () => {
    expect(renderVerificationWaitNotices([])).toEqual([]);

    const invalidInputs: VerificationWaitNoticeInput[] = [
      {
        label: 'Bad waiting',
        diagnostic: waitingDiagnostic({ needsTriage: true }),
      },
      {
        label: 'Bad reason',
        diagnostic: {
          ...waitingDiagnostic(),
          reason: 'verified_pass' as VerificationWaitDiagnostic['reason'],
        },
      },
      {
        label: 'Bad counters',
        diagnostic: waitingDiagnostic({ replacementsUsed: 2, maxReplacements: 1 }),
      },
      {
        label: 'Bad injected field',
        diagnostic: {
          ...waitingDiagnostic(),
          hostId: 'HOST_CANARY',
        } as VerificationWaitDiagnostic,
      },
    ];
    for (const input of invalidInputs) {
      expect(verificationWaitNoticeKey(input)).toBeNull();
    }
    expect(renderVerificationWaitNotices(invalidInputs)).toEqual([]);
  });

  it('renders distinct safe status lines for all five attention and escalation states', () => {
    const notices: VerificationWaitNoticeInput[] = [
      {
        label: 'Ordinary wait',
        diagnostic: waitingDiagnostic({ ageSeconds: 120, replacementsUsed: 0, maxReplacements: 1 }),
      },
      {
        label: 'Timed alert',
        diagnostic: {
          stage: 'qa',
          capability: 'macos:xcode-16',
          ageSeconds: 1800,
          replacementsUsed: 0,
          maxReplacements: 1,
          reason: 'dependency_unavailable',
          attention: 'timed_escalation',
          needsTriage: true,
          escalation: 'timed_wait',
          nextAction: 'inspect_timed_wait',
        },
      },
      {
        label: 'Budget exhausted',
        diagnostic: {
          stage: 'qa',
          capability: GENERIC_VERIFICATION_CAPABILITY,
          ageSeconds: 3600,
          replacementsUsed: 1,
          maxReplacements: 1,
          reason: 'replacement_exhausted',
          attention: 'exhausted',
          needsTriage: true,
          escalation: 'replacement_exhausted',
          nextAction: 'inspect_exhausted_verification',
        },
      },
      {
        label: 'Manual exhausted',
        diagnostic: {
          stage: 'work',
          capability: GENERIC_VERIFICATION_CAPABILITY,
          reason: 'unknown_outcome',
          attention: 'exhausted',
          needsTriage: true,
          escalation: 'manual_triage',
          nextAction: 'inspect_exhausted_verification',
        },
      },
      {
        label: 'Suspect lease',
        diagnostic: {
          stage: 'review',
          capability: GENERIC_VERIFICATION_CAPABILITY,
          reason: 'suspect_lease',
          attention: 'suspect_ownership',
          needsTriage: true,
          escalation: 'none',
          nextAction: 'inspect_suspect_ownership',
        },
      },
      {
        label: 'Product failure',
        diagnostic: {
          stage: 'qa',
          capability: 'linux.amd64',
          reason: 'contract_or_output_mismatch',
          attention: 'assertion_failed',
          needsTriage: true,
          escalation: 'none',
          nextAction: 'review_assertion_failure',
        },
      },
    ];

    const lines = renderVerificationWaitNotices(notices);
    expect(lines).toHaveLength(6);

    // Ordinary waiting is non-triage and never rendered as an escalation alert.
    expect(lines[0]).toContain('QA');
    expect(lines[0]).toContain('Waiting');
    expect(lines[0]).toContain('Verification runtime unavailable');
    expect(lines[0]).toContain('age: 2m');
    expect(lines[0]).toContain('replacements: 0/1');
    expect(lines[0]).toContain('Wait for a capable verification runner');
    expect(lines[0]).not.toMatch(/escalation|alert/i);

    expect(lines[1]).toContain('Timed escalation');
    expect(lines[1]).toContain('Verification dependency unavailable');
    expect(lines[1]).toContain('Timed wait escalation');
    expect(lines[1]).toContain('age: 30m');
    expect(lines[1]).toContain('Inspect timed verification wait');

    expect(lines[2]).toContain('Verification exhausted');
    expect(lines[2]).toContain('Replacement budget exhausted');
    expect(lines[2]).toContain('replacements: 1/1');
    expect(lines[2]).toContain('Inspect exhausted verification');

    expect(lines[3]).toContain('Verification exhausted');
    expect(lines[3]).toContain('Unknown verification outcome');
    expect(lines[3]).toContain('Manual triage required');

    expect(lines[4]).toContain('Suspect ownership');
    expect(lines[4]).toContain('Suspect verification lease');
    expect(lines[4]).toContain('Inspect suspect lease ownership');
    expect(lines[4]).not.toContain('escalation:');

    expect(lines[5]).toContain('Assertion failed');
    expect(lines[5]).toContain('Contract or output mismatch');
    expect(lines[5]).toContain('Review verification assertion failure');
    expect(lines[5]).not.toContain('escalation:');
  });

  it('deduplicates repeated alerts within the same event regardless of ageSeconds while keeping distinct events separate', () => {
    const first: VerificationWaitNoticeInput = {
      label: 'QA gate',
      eventKey: 'evt-1',
      diagnostic: waitingDiagnostic({ ageSeconds: 30 }),
    };
    const duplicateNewerAge: VerificationWaitNoticeInput = {
      label: 'QA gate',
      eventKey: 'evt-1',
      diagnostic: waitingDiagnostic({ ageSeconds: 95 }),
    };
    const distinctEventKey: VerificationWaitNoticeInput = {
      label: 'QA gate',
      eventKey: 'evt-2',
      diagnostic: waitingDiagnostic({ ageSeconds: 30 }),
    };
    const distinctStage: VerificationWaitNoticeInput = {
      label: 'QA gate',
      eventKey: 'evt-1',
      diagnostic: waitingDiagnostic({ stage: 'review', ageSeconds: 30 }),
    };
    const distinctReason: VerificationWaitNoticeInput = {
      label: 'QA gate',
      eventKey: 'evt-1',
      diagnostic: waitingDiagnostic({ reason: 'sandbox_denied', ageSeconds: 30 }),
    };
    const distinctEscalation: VerificationWaitNoticeInput = {
      label: 'QA gate',
      eventKey: 'evt-1',
      diagnostic: {
        ...waitingDiagnostic({ ageSeconds: 1800 }),
        attention: 'timed_escalation',
        needsTriage: true,
        escalation: 'timed_wait',
        nextAction: 'inspect_timed_wait',
      },
    };

    expect(verificationWaitNoticeKey(first)).toBe(verificationWaitNoticeKey(duplicateNewerAge));
    expect(verificationWaitNoticeKey(first)).not.toBe(verificationWaitNoticeKey(distinctEventKey));
    expect(verificationWaitNoticeKey(first)).not.toBe(verificationWaitNoticeKey(distinctStage));
    expect(verificationWaitNoticeKey(first)).not.toBe(verificationWaitNoticeKey(distinctReason));
    expect(verificationWaitNoticeKey(first)).not.toBe(
      verificationWaitNoticeKey(distinctEscalation),
    );

    const lines = renderVerificationWaitNotices([
      first,
      duplicateNewerAge,
      distinctEventKey,
      distinctStage,
      distinctReason,
      distinctEscalation,
    ]);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toContain('age: 30s');
    for (const line of lines) {
      expect(line).not.toContain('evt-1');
      expect(line).not.toContain('evt-2');
    }
  });

  it('omits absent optional age and replacement counters cleanly', () => {
    const [minimal] = renderVerificationWaitNotices([
      {
        diagnostic: waitingDiagnostic(),
      },
    ]);
    expect(minimal).toBeDefined();
    expect(minimal).not.toContain('age:');
    expect(minimal).not.toContain('replacements');

    const [usedOnly] = renderVerificationWaitNotices([
      { diagnostic: waitingDiagnostic({ replacementsUsed: 1 }) },
    ]);
    expect(usedOnly).toContain('replacements used: 1');
    expect(usedOnly).not.toContain('max replacements:');

    const [maxOnly] = renderVerificationWaitNotices([
      { diagnostic: waitingDiagnostic({ maxReplacements: 2 }) },
    ]);
    expect(maxOnly).toContain('max replacements: 2');
    expect(maxOnly).not.toContain('replacements used:');
  });

  it('escapes markdown and withholds unsafe labels, paths, URLs, credentials, and eventKey', () => {
    const unsafeLabels = [
      'Check /etc/passwd',
      '~/private/file',
      '../escape',
      'https://internal.example/hook',
      'tok_secretvalue',
      'sk-secretvalue',
      'ghp_secretvalue',
      'github_pat_secretvalue',
      'AKIAIOSFODNN7',
      'Bearer secretvalue',
      'db password leak',
      'client secret value',
      'aws credential info',
      'line1\nline2',
      'a'.repeat(121),
      '0123456789abcdef01234567',
    ];
    for (const label of unsafeLabels) {
      const [line] = renderVerificationWaitNotices([
        {
          label,
          eventKey: 'PRIVATE_EVENT_KEY_CANARY',
          diagnostic: waitingDiagnostic(),
        },
      ]);
      expect(line, label).toBeDefined();
      expect(line, label).toMatch(/^- QA \| Waiting/);
      expect(line, label).not.toContain('PRIVATE_EVENT_KEY_CANARY');
      expect(line, label).not.toContain('/etc/passwd');
      expect(line, label).not.toContain('internal.example');
      expect(line, label).not.toContain('secretvalue');
      expect(line, label).not.toContain('AKIA');
    }

    const [markdownEscaped] = renderVerificationWaitNotices([
      {
        label: 'Task *one* [x] <script>',
        diagnostic: waitingDiagnostic({ capability: 'macos:xcode_16' }),
      },
    ]);
    expect(markdownEscaped).toContain('Task \\*one\\* \\[x\\] \\<script\\>');
    expect(markdownEscaped).toContain('capability: macos:xcode\\_16');
  });

  it('leaves existing renderCapabilityStarvationNotice behavior untouched', () => {
    const lines = renderCapabilityStarvationNotice([
      {
        label: 'QA',
        diagnostic: { required: ['ios-arm64'], missing: ['ios-arm64'], onlineHostsChecked: 2 },
      },
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('QA');
    expect(lines[0]).toContain('ios-arm64');
  });
});
