import {
  VERIFICATION_STAGES,
  isValidCapabilityTag,
  type VerificationStage,
} from './placement-rules';
import {
  ASSERTION_FAILURE_REASONS,
  UNAVAILABLE_VERIFICATION_REASONS,
  UNKNOWN_VERIFICATION_REASONS,
  isAssertionFailureReason,
  isUnavailableVerificationReason,
  isUnknownVerificationReason,
  type VerificationOutcome,
  type VerificationReason,
} from './verification';
import { parseStrictIsoTimestampMs } from './verification-eligibility';

export const GENERIC_VERIFICATION_CAPABILITY = 'required verification capability';
export const MAX_WAIT_AGE_SECONDS = 31_536_000;
export const MAX_WAIT_REPLACEMENTS = 100;

export const VERIFICATION_WAIT_STATES = [
  'pending',
  'leased',
  'suspect',
  'passed',
  'assertion_failed',
  'waiting_unavailable',
  'escalated',
  'superseded',
] as const;

export type VerificationWaitState = (typeof VERIFICATION_WAIT_STATES)[number];

export const VERIFICATION_WAIT_ATTENTIONS = [
  'waiting',
  'timed_escalation',
  'exhausted',
  'suspect_ownership',
  'assertion_failed',
] as const;

export type VerificationWaitAttention = (typeof VERIFICATION_WAIT_ATTENTIONS)[number];

export const VERIFICATION_WAIT_ESCALATIONS = [
  'none',
  'timed_wait',
  'replacement_exhausted',
  'manual_triage',
] as const;

export type VerificationWaitEscalation = (typeof VERIFICATION_WAIT_ESCALATIONS)[number];

export const VERIFICATION_WAIT_NEXT_ACTIONS = [
  'wait_for_capable_runner',
  'inspect_timed_wait',
  'inspect_exhausted_verification',
  'inspect_suspect_ownership',
  'review_assertion_failure',
] as const;

export type VerificationWaitNextAction = (typeof VERIFICATION_WAIT_NEXT_ACTIONS)[number];

export const VERIFICATION_WAIT_EXTRA_REASONS = [
  'awaiting_verification',
  'suspect_lease',
  'replacement_exhausted',
] as const;

export const VERIFICATION_WAIT_REASONS = [
  ...ASSERTION_FAILURE_REASONS,
  ...UNAVAILABLE_VERIFICATION_REASONS,
  ...UNKNOWN_VERIFICATION_REASONS,
  ...VERIFICATION_WAIT_EXTRA_REASONS,
] as const;

export type VerificationWaitReason = (typeof VERIFICATION_WAIT_REASONS)[number];

export interface VerificationWaitDisplay {
  stage: VerificationStage;
  capability: string;
  ageSeconds?: number;
  replacementsUsed?: number;
  maxReplacements?: number;
  reason: VerificationWaitReason;
  attention: VerificationWaitAttention;
  needsTriage: boolean;
  escalation: VerificationWaitEscalation;
  nextAction: VerificationWaitNextAction;
}

export interface VerificationWaitDisplayInput {
  readonly stage: VerificationStage;
  readonly state: VerificationWaitState;
  readonly approvedCapability?: string | null;
  readonly waitingSince?: string | null;
  readonly now?: string | number | Date | null;
  readonly waitEscalatedAt?: string | null;
  readonly exhaustedEscalatedAt?: string | null;
  readonly replacementsUsed?: number | null;
  readonly maxReplacements?: number | null;
  readonly lastOutcome?: VerificationOutcome | string | null;
  readonly lastReason?: VerificationReason | string | null;
  readonly recovered?: boolean;
  readonly stale?: boolean;
}

export const VERIFICATION_WAIT_STAGE_LABELS: Readonly<Record<VerificationStage, string>> = {
  work: 'Work',
  review: 'Review',
  qa: 'QA',
};

export const VERIFICATION_WAIT_ATTENTION_LABELS: Readonly<
  Record<VerificationWaitAttention, string>
> = {
  waiting: 'Waiting',
  timed_escalation: 'Timed escalation',
  exhausted: 'Verification exhausted',
  suspect_ownership: 'Suspect ownership',
  assertion_failed: 'Assertion failed',
};

export const VERIFICATION_WAIT_ESCALATION_LABELS: Readonly<
  Record<VerificationWaitEscalation, string>
> = {
  none: 'None',
  timed_wait: 'Timed wait escalation',
  replacement_exhausted: 'Replacement budget exhausted',
  manual_triage: 'Manual triage required',
};

export const VERIFICATION_WAIT_REASON_LABELS: Readonly<Record<VerificationWaitReason, string>> = {
  assertion_failed: 'Assertion failed',
  build_or_validation_failed: 'Build or validation failed',
  contract_or_output_mismatch: 'Contract or output mismatch',
  profile_unavailable: 'Verification profile unavailable',
  dependency_unavailable: 'Verification dependency unavailable',
  runtime_unavailable: 'Verification runtime unavailable',
  sandbox_denied: 'Verification sandbox denied',
  fixture_unavailable: 'Verification fixture unavailable',
  execution_interrupted: 'Verification execution interrupted',
  execution_timed_out: 'Verification execution timed out',
  input_unavailable: 'Verification input unavailable',
  unknown_outcome: 'Unknown verification outcome',
  unknown_reason: 'Unknown verification reason',
  untrusted_observation: 'Untrusted verification observation',
  missing_evidence: 'Missing verification evidence',
  contradictory_observation: 'Contradictory verification observation',
  mixed_observations: 'Mixed verification observations',
  awaiting_verification: 'Awaiting verification',
  suspect_lease: 'Suspect verification lease',
  replacement_exhausted: 'Verification replacement budget exhausted',
};

export const VERIFICATION_WAIT_NEXT_ACTION_LABELS: Readonly<
  Record<VerificationWaitNextAction, string>
> = {
  wait_for_capable_runner: 'Wait for a capable verification runner',
  inspect_timed_wait: 'Inspect timed verification wait',
  inspect_exhausted_verification: 'Inspect exhausted verification',
  inspect_suspect_ownership: 'Inspect suspect lease ownership',
  review_assertion_failure: 'Review verification assertion failure',
};

const STAGE_SET: ReadonlySet<string> = new Set(VERIFICATION_STAGES);
const WAIT_STATE_SET: ReadonlySet<string> = new Set(VERIFICATION_WAIT_STATES);

// No /g flag so `.test()` stays stateless.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/;
const SENSITIVE_CAPABILITY_PATTERN =
  /(?:bearer|password|secret|credential|tok_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|akia)/i;
const SK_SECRET_PREFIX_PATTERN = /(?:^|[:._-])sk-/i;
const OPAQUE_TOKEN_SEGMENT = /[A-Za-z0-9_-]{24,}/;

function isVerificationStage(value: unknown): value is VerificationStage {
  return typeof value === 'string' && STAGE_SET.has(value);
}

function isVerificationWaitState(value: unknown): value is VerificationWaitState {
  return typeof value === 'string' && WAIT_STATE_SET.has(value);
}

function isValidStrictIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && parseStrictIsoTimestampMs(value) !== null;
}

function parseNowMs(now: unknown): number | null {
  if (typeof now === 'string') return parseStrictIsoTimestampMs(now);
  if (typeof now === 'number') return Number.isFinite(now) ? now : null;
  if (now instanceof Date) {
    const ms = now.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function parseReplacementCounter(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  if (value < 0 || value > MAX_WAIT_REPLACEMENTS) return undefined;
  return value;
}

function resolveWaitingReason(lastReason: unknown): VerificationWaitReason {
  if (isUnavailableVerificationReason(lastReason)) return lastReason;
  if (
    typeof lastReason === 'string' &&
    lastReason.trim().length > 0 &&
    lastReason !== 'verified_pass'
  ) {
    return 'unknown_reason';
  }
  return 'awaiting_verification';
}

/**
 * Returns a trimmed capability tag only when it passes `isValidCapabilityTag`
 * and contains no path, URL, whitespace/control, credential, or opaque-token
 * markers; otherwise returns the generic capability fallback.
 */
export function resolveSafeVerificationCapability(approvedCapability?: unknown): string {
  if (typeof approvedCapability !== 'string') return GENERIC_VERIFICATION_CAPABILITY;
  if (CONTROL_CHARS.test(approvedCapability)) return GENERIC_VERIFICATION_CAPABILITY;
  const trimmed = approvedCapability.trim();
  if (trimmed.length === 0 || !isValidCapabilityTag(trimmed)) {
    return GENERIC_VERIFICATION_CAPABILITY;
  }
  if (trimmed.includes('/') || trimmed.includes('..') || trimmed.includes('://')) {
    return GENERIC_VERIFICATION_CAPABILITY;
  }
  if (WHITESPACE_OR_CONTROL.test(trimmed)) return GENERIC_VERIFICATION_CAPABILITY;
  if (SENSITIVE_CAPABILITY_PATTERN.test(trimmed) || SK_SECRET_PREFIX_PATTERN.test(trimmed)) {
    return GENERIC_VERIFICATION_CAPABILITY;
  }
  if (OPAQUE_TOKEN_SEGMENT.test(trimmed)) return GENERIC_VERIFICATION_CAPABILITY;
  return trimmed;
}

/**
 * Computes a bounded non-negative wait age in whole seconds from strict ISO
 * `waitingSince` and `now`. Returns `undefined` when either timestamp is
 * missing or invalid, clamps future `waitingSince` to `0`, and caps at one year.
 */
export function computeClampedWaitAgeSeconds(
  waitingSince: unknown,
  now: unknown,
): number | undefined {
  if (typeof waitingSince !== 'string') return undefined;
  const waitingSinceMs = parseStrictIsoTimestampMs(waitingSince);
  const nowMs = parseNowMs(now);
  if (waitingSinceMs === null || nowMs === null) return undefined;
  const diffMs = nowMs - waitingSinceMs;
  if (!Number.isFinite(diffMs)) return undefined;
  if (diffMs <= 0) return 0;
  return Math.min(MAX_WAIT_AGE_SECONDS, Math.floor(diffMs / 1000));
}

/**
 * Builds a pure, read-only verification wait display object from minimal
 * trusted scalar fields without inferring permission, readiness, budget, or
 * escalation from timestamps. Returns `null` for suppressed or invalid records.
 */
export function buildVerificationWaitDisplay(
  input: VerificationWaitDisplayInput,
): VerificationWaitDisplay | null {
  if (input.stale === true || input.recovered === true) return null;
  if (!isVerificationStage(input.stage) || !isVerificationWaitState(input.state)) return null;
  if (input.state === 'passed' || input.state === 'superseded') return null;

  const capability = resolveSafeVerificationCapability(input.approvedCapability);
  const ageSeconds = computeClampedWaitAgeSeconds(input.waitingSince, input.now);

  let replacementsUsed = parseReplacementCounter(input.replacementsUsed);
  let maxReplacements = parseReplacementCounter(input.maxReplacements);
  if (
    replacementsUsed !== undefined &&
    maxReplacements !== undefined &&
    replacementsUsed > maxReplacements
  ) {
    replacementsUsed = undefined;
    maxReplacements = undefined;
  }

  const hasValidWaitEscalatedAt = isValidStrictIsoTimestamp(input.waitEscalatedAt);
  const hasValidExhaustedEscalatedAt = isValidStrictIsoTimestamp(input.exhaustedEscalatedAt);
  const { lastOutcome, lastReason } = input;

  let reason: VerificationWaitReason;
  let attention: VerificationWaitAttention;
  let needsTriage: boolean;
  let escalation: VerificationWaitEscalation;
  let nextAction: VerificationWaitNextAction;

  if (input.state === 'assertion_failed' || lastOutcome === 'assertion_failure') {
    attention = 'assertion_failed';
    needsTriage = true;
    escalation = 'none';
    reason = isAssertionFailureReason(lastReason) ? lastReason : 'assertion_failed';
    nextAction = 'review_assertion_failure';
  } else if (input.state === 'suspect') {
    attention = 'suspect_ownership';
    needsTriage = true;
    escalation = 'none';
    reason =
      isUnavailableVerificationReason(lastReason) || isUnknownVerificationReason(lastReason)
        ? lastReason
        : 'suspect_lease';
    nextAction = 'inspect_suspect_ownership';
  } else if (
    hasValidExhaustedEscalatedAt ||
    (input.state === 'escalated' && !hasValidWaitEscalatedAt) ||
    lastOutcome === 'unknown' ||
    isUnknownVerificationReason(lastReason)
  ) {
    attention = 'exhausted';
    needsTriage = true;
    nextAction = 'inspect_exhausted_verification';
    if (hasValidExhaustedEscalatedAt) {
      if (
        replacementsUsed !== undefined &&
        maxReplacements !== undefined &&
        replacementsUsed < maxReplacements
      ) {
        escalation = 'manual_triage';
        reason = 'contradictory_observation';
      } else {
        escalation = 'replacement_exhausted';
        reason =
          isUnknownVerificationReason(lastReason) || isUnavailableVerificationReason(lastReason)
            ? lastReason
            : 'replacement_exhausted';
      }
    } else {
      escalation = 'manual_triage';
      reason =
        isUnknownVerificationReason(lastReason) || isUnavailableVerificationReason(lastReason)
          ? lastReason
          : 'unknown_outcome';
    }
  } else if (hasValidWaitEscalatedAt) {
    attention = 'timed_escalation';
    needsTriage = true;
    escalation = 'timed_wait';
    reason = resolveWaitingReason(lastReason);
    nextAction = 'inspect_timed_wait';
  } else {
    attention = 'waiting';
    needsTriage = false;
    escalation = 'none';
    reason = resolveWaitingReason(lastReason);
    nextAction = 'wait_for_capable_runner';
  }

  const display: VerificationWaitDisplay = {
    stage: input.stage,
    capability,
    reason,
    attention,
    needsTriage,
    escalation,
    nextAction,
  };
  if (ageSeconds !== undefined) {
    display.ageSeconds = ageSeconds;
  }
  if (replacementsUsed !== undefined) {
    display.replacementsUsed = replacementsUsed;
  }
  if (maxReplacements !== undefined) {
    display.maxReplacements = maxReplacements;
  }
  return display;
}

/** Formats a bounded wait age in whole seconds into a concise fixed-unit string. */
export function formatVerificationWaitAge(ageSeconds: number): string {
  const clamped = Number.isFinite(ageSeconds)
    ? Math.min(MAX_WAIT_AGE_SECONDS, Math.max(0, Math.floor(ageSeconds)))
    : 0;
  if (clamped < 60) return `${clamped}s`;
  if (clamped < 3600) {
    const minutes = Math.floor(clamped / 60);
    const seconds = clamped % 60;
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  }
  if (clamped < 86_400) {
    const hours = Math.floor(clamped / 3600);
    const minutes = Math.floor((clamped % 3600) / 60);
    return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
  }
  const days = Math.floor(clamped / 86_400);
  const hours = Math.floor((clamped % 86_400) / 3600);
  return hours === 0 ? `${days}d` : `${days}d ${hours}h`;
}

/** Formats a single-line safe summary using only fixed labels and bounded scalars. */
export function formatVerificationWaitSummary(display: VerificationWaitDisplay): string {
  const stageLabel = Object.hasOwn(VERIFICATION_WAIT_STAGE_LABELS, display.stage)
    ? VERIFICATION_WAIT_STAGE_LABELS[display.stage]
    : 'Verification';
  const attentionLabel = Object.hasOwn(VERIFICATION_WAIT_ATTENTION_LABELS, display.attention)
    ? VERIFICATION_WAIT_ATTENTION_LABELS[display.attention]
    : VERIFICATION_WAIT_ATTENTION_LABELS.waiting;
  const reasonLabel = Object.hasOwn(VERIFICATION_WAIT_REASON_LABELS, display.reason)
    ? VERIFICATION_WAIT_REASON_LABELS[display.reason]
    : VERIFICATION_WAIT_REASON_LABELS.unknown_reason;
  const nextActionLabel = Object.hasOwn(VERIFICATION_WAIT_NEXT_ACTION_LABELS, display.nextAction)
    ? VERIFICATION_WAIT_NEXT_ACTION_LABELS[display.nextAction]
    : VERIFICATION_WAIT_NEXT_ACTION_LABELS.wait_for_capable_runner;
  const safeCapability = resolveSafeVerificationCapability(display.capability);

  const parts = [stageLabel, attentionLabel, reasonLabel, `capability: ${safeCapability}`];

  if (display.ageSeconds !== undefined && Number.isFinite(display.ageSeconds)) {
    parts.push(`age: ${formatVerificationWaitAge(display.ageSeconds)}`);
  }

  const used = parseReplacementCounter(display.replacementsUsed);
  const max = parseReplacementCounter(display.maxReplacements);
  if (used !== undefined && max !== undefined && used <= max) {
    parts.push(`replacements: ${used}/${max}`);
  } else if (used !== undefined && max === undefined) {
    parts.push(`replacements used: ${used}`);
  } else if (used === undefined && max !== undefined) {
    parts.push(`max replacements: ${max}`);
  }

  if (
    display.escalation !== 'none' &&
    Object.hasOwn(VERIFICATION_WAIT_ESCALATION_LABELS, display.escalation)
  ) {
    parts.push(`escalation: ${VERIFICATION_WAIT_ESCALATION_LABELS[display.escalation]}`);
  }

  parts.push(`next: ${nextActionLabel}`);
  return parts.join(' | ');
}
