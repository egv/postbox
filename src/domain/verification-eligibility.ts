import type {
  ApprovedVerificationCheckPin,
  EffectiveVerificationPolicy,
  VerificationStage,
} from './placement-rules';
import { CAPABILITY_TAG_PATTERN, MAX_CAPABILITY_TAG_LENGTH } from './placement-rules';
import type { SharedSessionRecord, SharedVerificationReadinessOffer } from './shared';

export const MAX_READINESS_CLOCK_SKEW_MS = 5_000;
export const MAX_READINESS_TTL_MS = 5 * 60_000;
export const MAX_READINESS_VERSION_LENGTH = 128;

const STRICT_ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

export type EligibilityStage = 'planning' | VerificationStage;

export type VerificationReadinessEligibilityStatus =
  | 'eligible'
  | 'waiting_unavailable'
  | 'unconfigured_mandatory_check'
  | 'waiting_split_host_deferred';

export interface StageCheckAvailability {
  checkId: string;
  status: Exclude<VerificationReadinessEligibilityStatus, 'waiting_split_host_deferred'>;
  eligibleCandidateCount: number;
}

export type ReadinessSessionSlice = Pick<
  SharedSessionRecord,
  | 'sessionId'
  | 'scopeId'
  | 'generation'
  | 'status'
  | 'expiresAt'
  | 'activity'
  | 'capabilities'
  | 'readiness'
  | 'readinessBinding'
>;

export interface VerificationReadinessCandidate {
  session: ReadinessSessionSlice;
  grantCapabilities?: readonly string[];
  credentialCapabilities?: readonly string[];
}

export interface VerificationReadinessEligibilityInput {
  scopeId: string;
  stage: EligibilityStage;
  policy: EffectiveVerificationPolicy | undefined;
  requiredChecks: readonly string[];
  session: ReadinessSessionSlice;
  grantCapabilities?: readonly string[];
  credentialCapabilities?: readonly string[];
  nowMs: number;
  requireNotDraining?: boolean;
  requireAuthorityLists?: boolean;
}

export interface VerificationReadinessEligibilityResult {
  eligible: boolean;
  status: VerificationReadinessEligibilityStatus;
  requiredChecks: string[];
  missingChecks: string[];
  unconfiguredChecks: string[];
}

export interface StageReadinessWaitInput {
  scopeId: string;
  stage: EligibilityStage;
  policy: EffectiveVerificationPolicy | undefined;
  requiredChecks: readonly string[];
  candidates: readonly VerificationReadinessCandidate[];
  nowMs: number;
}

export interface StageReadinessWaitResult {
  status: VerificationReadinessEligibilityStatus;
  requiredChecks: string[];
  coveredChecks: string[];
  missingChecks: string[];
  unconfiguredChecks: string[];
  singleHostEligible: boolean;
  perCheck: StageCheckAvailability[];
  onlineHostsChecked: number;
}

export interface VerificationReadinessWaitNotice {
  label: string;
  stage: EligibilityStage;
  taskId?: string;
  status: Exclude<VerificationReadinessEligibilityStatus, 'eligible'>;
  requiredChecks: string[];
  coveredChecks: string[];
  missingChecks: string[];
  unconfiguredChecks: string[];
  singleHostEligible: boolean;
  perCheck: StageCheckAvailability[];
  onlineHostsChecked: number;
  detail: string;
}

export function parseStrictIsoTimestampMs(value: string): number | null {
  const match = STRICT_ISO_DATE_TIME.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (match[7] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMinute = Number(match[9]);
    if (tzHour > 23 || tzMinute > 59) return null;
  }
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function sortedUniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isSubset(values: readonly string[], ceiling: readonly string[]): boolean {
  return values.every((value) => ceiling.includes(value));
}

function normalizeRequiredChecks(checks: readonly string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const checkId of checks) {
    if (!seen.has(checkId)) {
      seen.add(checkId);
      normalized.push(checkId);
    }
  }
  return normalized;
}

function isOfferStructurallyFreshAndAuthorized(
  scopeId: string,
  offer: SharedVerificationReadinessOffer,
  sessionCapabilities: readonly string[],
  grantCapabilities: readonly string[] | undefined,
  credentialCapabilities: readonly string[] | undefined,
  nowMs: number,
): boolean {
  if (offer.scopeId !== scopeId) return false;
  if (!Array.isArray(offer.requiredCapabilities)) return false;
  for (const tag of offer.requiredCapabilities) {
    if (
      typeof tag !== 'string' ||
      tag.length < 1 ||
      tag.length > MAX_CAPABILITY_TAG_LENGTH ||
      !CAPABILITY_TAG_PATTERN.test(tag) ||
      tag.toLowerCase() === 'qa'
    ) {
      return false;
    }
  }
  if (!isSubset(offer.requiredCapabilities, sessionCapabilities)) return false;
  if (grantCapabilities !== undefined && !isSubset(offer.requiredCapabilities, grantCapabilities)) {
    return false;
  }
  if (
    credentialCapabilities !== undefined &&
    !isSubset(offer.requiredCapabilities, credentialCapabilities)
  ) {
    return false;
  }
  const probedAtMs = parseStrictIsoTimestampMs(offer.probedAt);
  const expiresAtMs = parseStrictIsoTimestampMs(offer.expiresAt);
  if (probedAtMs === null || expiresAtMs === null) return false;
  if (probedAtMs > nowMs + MAX_READINESS_CLOCK_SKEW_MS) return false;
  if (expiresAtMs <= probedAtMs) return false;
  if (expiresAtMs - probedAtMs > MAX_READINESS_TTL_MS) return false;
  return expiresAtMs > nowMs;
}

function offerMatchesApprovedPin(
  scopeId: string,
  checkId: string,
  pin: ApprovedVerificationCheckPin,
  offer: SharedVerificationReadinessOffer,
  sessionCapabilities: readonly string[],
  grantCapabilities: readonly string[] | undefined,
  credentialCapabilities: readonly string[] | undefined,
  nowMs: number,
): boolean {
  if (offer.checkId !== checkId) return false;
  if (offer.profileVersion !== pin.profileVersion) return false;
  if (offer.profileDigest !== pin.profileDigest) return false;
  if (pin.inputsDigest !== undefined && offer.inputsDigest !== pin.inputsDigest) return false;
  if (
    !isOfferStructurallyFreshAndAuthorized(
      scopeId,
      offer,
      sessionCapabilities,
      grantCapabilities,
      credentialCapabilities,
      nowMs,
    )
  ) {
    return false;
  }
  if (pin.requiredCapabilities !== undefined) {
    return sameStringArray(
      sortedUniqueStrings(pin.requiredCapabilities),
      sortedUniqueStrings(offer.requiredCapabilities),
    );
  }
  return true;
}

function isSessionReadyCandidate(
  scopeId: string,
  session: ReadinessSessionSlice,
  nowMs: number,
  requireNotDraining: boolean,
): boolean {
  if (session.status !== 'active') return false;
  if (session.scopeId !== scopeId) return false;
  if (Date.parse(session.expiresAt) <= nowMs) return false;
  if (requireNotDraining && session.activity === 'draining') return false;
  if (
    !session.readinessBinding ||
    session.readinessBinding.sessionId !== session.sessionId ||
    session.readinessBinding.generation !== session.generation
  ) {
    return false;
  }
  return Array.isArray(session.readiness);
}

/** True when a stage is governed by an effective verification policy with mandatory checks. */
export function isVerificationReadinessRequired(
  policy: EffectiveVerificationPolicy | undefined,
  requiredChecks: readonly string[],
): boolean {
  return Boolean(policy && requiredChecks.length > 0);
}

/**
 * Single common readiness-aware eligibility evaluator shared across placement/wait
 * diagnostics, `inbox`, `claim`, `recover`, `selectedMemberId` validation, and
 * wake-up checks. Pure and policy-driven: zero hardcoded tool/host/language logic.
 */
export function evaluateVerificationReadinessEligibility(
  input: VerificationReadinessEligibilityInput,
): VerificationReadinessEligibilityResult {
  const requiredChecks = normalizeRequiredChecks(input.requiredChecks);
  if (!input.policy || requiredChecks.length === 0) {
    return {
      eligible: true,
      status: 'eligible',
      requiredChecks: [],
      missingChecks: [],
      unconfiguredChecks: [],
    };
  }
  const unconfiguredChecks: string[] = [];
  const configuredChecks: string[] = [];
  for (const checkId of requiredChecks) {
    if (Object.hasOwn(input.policy.checks, checkId)) {
      configuredChecks.push(checkId);
    } else {
      unconfiguredChecks.push(checkId);
    }
  }
  const requireAuthorityLists = input.requireAuthorityLists ?? true;
  const hasAuthority =
    !requireAuthorityLists ||
    (input.grantCapabilities !== undefined && input.credentialCapabilities !== undefined);
  const sessionReady =
    hasAuthority &&
    isSessionReadyCandidate(
      input.scopeId,
      input.session,
      input.nowMs,
      input.requireNotDraining ?? true,
    );
  const offers = sessionReady ? (input.session.readiness ?? []) : [];
  const missingChecks: string[] = [];
  for (const checkId of configuredChecks) {
    if (!sessionReady) {
      missingChecks.push(checkId);
      continue;
    }
    const pin = input.policy.checks[checkId]!;
    const matchingOffers = offers.filter((offer) => offer.checkId === checkId);
    if (
      matchingOffers.length !== 1 ||
      !offerMatchesApprovedPin(
        input.scopeId,
        checkId,
        pin,
        matchingOffers[0]!,
        input.session.capabilities,
        input.grantCapabilities,
        input.credentialCapabilities,
        input.nowMs,
      )
    ) {
      missingChecks.push(checkId);
    }
  }
  if (unconfiguredChecks.length > 0) {
    return {
      eligible: false,
      status: 'unconfigured_mandatory_check',
      requiredChecks,
      missingChecks,
      unconfiguredChecks,
    };
  }
  if (missingChecks.length > 0) {
    return {
      eligible: false,
      status: 'waiting_unavailable',
      requiredChecks,
      missingChecks,
      unconfiguredChecks: [],
    };
  }
  return {
    eligible: true,
    status: 'eligible',
    requiredChecks,
    missingChecks: [],
    unconfiguredChecks: [],
  };
}

/**
 * Evaluate a single stage's required checks per distinct check across all
 * eligible candidate sessions, preserving per-host authority and pins without
 * unioning checks across stages or falsely reporting individually offered checks
 * as missing. Aggregate multi-host coverage never authorizes an incapable single
 * claimant; split-host check-only dispatch remains explicitly gated (Phase C).
 */
export function evaluateStageReadinessWait(
  input: StageReadinessWaitInput,
): StageReadinessWaitResult {
  const requiredChecks = normalizeRequiredChecks(input.requiredChecks);
  if (!input.policy || requiredChecks.length === 0) {
    return {
      status: 'eligible',
      requiredChecks: [],
      coveredChecks: [],
      missingChecks: [],
      unconfiguredChecks: [],
      singleHostEligible: true,
      perCheck: [],
      onlineHostsChecked: input.candidates.length,
    };
  }

  const perCheck: StageCheckAvailability[] = [];
  const coveredChecks: string[] = [];
  const missingChecks: string[] = [];
  const unconfiguredChecks: string[] = [];

  for (const checkId of requiredChecks) {
    if (!Object.hasOwn(input.policy.checks, checkId)) {
      unconfiguredChecks.push(checkId);
      perCheck.push({
        checkId,
        status: 'unconfigured_mandatory_check',
        eligibleCandidateCount: 0,
      });
      continue;
    }
    let eligibleCandidateCount = 0;
    for (const candidate of input.candidates) {
      const checkResult = evaluateVerificationReadinessEligibility({
        scopeId: input.scopeId,
        stage: input.stage,
        policy: input.policy,
        requiredChecks: [checkId],
        session: candidate.session,
        grantCapabilities: candidate.grantCapabilities,
        credentialCapabilities: candidate.credentialCapabilities,
        nowMs: input.nowMs,
        requireNotDraining: true,
        requireAuthorityLists: true,
      });
      if (checkResult.eligible) {
        eligibleCandidateCount += 1;
      }
    }
    if (eligibleCandidateCount > 0) {
      coveredChecks.push(checkId);
      perCheck.push({ checkId, status: 'eligible', eligibleCandidateCount });
    } else {
      missingChecks.push(checkId);
      perCheck.push({ checkId, status: 'waiting_unavailable', eligibleCandidateCount: 0 });
    }
  }

  if (unconfiguredChecks.length > 0) {
    return {
      status: 'unconfigured_mandatory_check',
      requiredChecks,
      coveredChecks,
      missingChecks: [...unconfiguredChecks, ...missingChecks],
      unconfiguredChecks,
      singleHostEligible: false,
      perCheck,
      onlineHostsChecked: input.candidates.length,
    };
  }

  const singleHostEligible =
    missingChecks.length === 0 &&
    input.candidates.some(
      (candidate) =>
        evaluateVerificationReadinessEligibility({
          scopeId: input.scopeId,
          stage: input.stage,
          policy: input.policy,
          requiredChecks,
          session: candidate.session,
          grantCapabilities: candidate.grantCapabilities,
          credentialCapabilities: candidate.credentialCapabilities,
          nowMs: input.nowMs,
          requireNotDraining: true,
          requireAuthorityLists: true,
        }).eligible,
    );

  if (singleHostEligible) {
    return {
      status: 'eligible',
      requiredChecks,
      coveredChecks,
      missingChecks: [],
      unconfiguredChecks: [],
      singleHostEligible: true,
      perCheck,
      onlineHostsChecked: input.candidates.length,
    };
  }

  if (missingChecks.length > 0) {
    return {
      status: 'waiting_unavailable',
      requiredChecks,
      coveredChecks,
      missingChecks,
      unconfiguredChecks: [],
      singleHostEligible: false,
      perCheck,
      onlineHostsChecked: input.candidates.length,
    };
  }

  return {
    status: 'waiting_split_host_deferred',
    requiredChecks,
    coveredChecks,
    missingChecks: [],
    unconfiguredChecks: [],
    singleHostEligible: false,
    perCheck,
    onlineHostsChecked: input.candidates.length,
  };
}

export function formatReadinessWaitDetail(
  wait: Pick<
    StageReadinessWaitResult,
    'status' | 'coveredChecks' | 'missingChecks' | 'unconfiguredChecks'
  >,
): string {
  if (wait.status === 'unconfigured_mandatory_check') {
    return `Waiting on approved verification check configuration (unconfigured: ${wait.unconfiguredChecks.join(', ')})`;
  }
  if (wait.status === 'waiting_split_host_deferred') {
    return `All required checks are individually offered (${wait.coveredChecks.join(', ')}), but no single eligible host covers every check; split-host check-only dispatch is deferred to Phase C`;
  }
  return `Waiting on verification-ready host (missing checks: ${wait.missingChecks.join(', ')})`;
}

function activeFreshOfferKeys(
  session: ReadinessSessionSlice | undefined,
  scopeId: string,
  nowMs: number,
): Set<string> {
  const keys = new Set<string>();
  if (!session || !isSessionReadyCandidate(scopeId, session, nowMs, true)) return keys;
  const offers = session.readiness ?? [];
  const counts = new Map<string, number>();
  for (const offer of offers) {
    counts.set(offer.checkId, (counts.get(offer.checkId) ?? 0) + 1);
  }
  for (const offer of offers) {
    if (counts.get(offer.checkId) !== 1) continue;
    if (
      !isOfferStructurallyFreshAndAuthorized(
        scopeId,
        offer,
        session.capabilities,
        undefined,
        undefined,
        nowMs,
      )
    ) {
      continue;
    }
    keys.add(
      [
        offer.checkId,
        offer.profileVersion,
        offer.profileDigest,
        offer.inputsDigest,
        sortedUniqueStrings(offer.requiredCapabilities).join(','),
      ].join('\0'),
    );
  }
  return keys;
}

/**
 * True when registering or heartbeating transitions a session into offering at
 * least one fresh, valid, non-draining readiness check that it was not already
 * actively offering. Used to emit `notify(scopeId)` wakeup signals.
 */
export function hasReadinessTransitionToReady(
  previous: ReadinessSessionSlice | undefined,
  next: ReadinessSessionSlice,
  scopeId: string,
  nowMs: number,
): boolean {
  const nextKeys = activeFreshOfferKeys(next, scopeId, nowMs);
  if (nextKeys.size === 0) return false;
  const prevKeys = activeFreshOfferKeys(previous, scopeId, nowMs);
  for (const key of nextKeys) {
    if (!prevKeys.has(key)) return true;
  }
  return false;
}
