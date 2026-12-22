import { createHash } from 'node:crypto';
import type { PostboxError } from './errors';
import { evaluateStageRequiredChecks, type EffectiveVerificationPolicy } from './placement-rules';
import type {
  SharedAssignmentRecord,
  SharedLegacyVerificationRecheckRecord,
  SharedOutcomeRecord,
  SharedRunRecord,
  SharedScopeRecord,
} from './shared';
import type { CrewRun, Review, Task } from './types';
import type { RunGitState, TaskAttemptGitRecord } from './wave1-types';

/**
 * Pure domain rules for Factory Operations D3 legacy verification-only recovery.
 * Zero I/O, zero store mutations, zero free-text prose approval heuristics.
 *
 * Owner decision `d3-owner-authorize-exact-legacy-once-v1` (implementation only):
 * combines hard objective machine checks with explicit human operator confirmation
 * (`confirmVerificationOnly: true` bound to exact `priorReviewId`) and allows at
 * most one unchanged-candidate verification recheck even when `task.attempt` has
 * reached `run.config.reviewIterationCap`, with no attempt/cap reset, no rework,
 * no repeat recheck, and mandatory fresh independent review + integrated QA.
 */

export const LEGACY_RECHECK_DENIAL_REASONS = [
  'unauthenticated',
  'forbidden_scope_or_role',
  'run_or_task_not_found',
  'execute_not_enabled',
  'scope_disabled',
  'repository_quarantined',
  'run_held_or_closed',
  'unresolved_question_or_request',
  'task_state_ineligible',
  'evidence_only_disabled',
  'policy_drift',
  'attempt_drift',
  'revision_drift',
  'prior_review_ineligible',
  'substantive_or_mixed_findings',
  'attestation_required',
  'active_ownership_or_quarantine',
  'producer_mismatch',
  'candidate_binding_mismatch',
  'trusted_source_unavailable',
  'non_portable_local_only_source',
  'no_required_review_checks',
  'idempotency_payload_conflict',
  'recheck_already_recorded',
  'secret_material_rejected',
] as const;

export type LegacyRecheckDenialReason = (typeof LEGACY_RECHECK_DENIAL_REASONS)[number];

/** Structural read-only view of future `coordination.legacyVerificationRechecks` entries (landed by d3-execute). */
export interface LegacyRecheckRecordRef {
  readonly taskId: string;
  readonly priorReviewId: string;
  readonly sourceAttempt: number;
}

export interface LegacyRecheckRequestBinding {
  readonly requestId: string;
  readonly dryRun: boolean;
  readonly confirmVerificationOnly: boolean;
  readonly scopeId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly expectedRevision: number;
  readonly expectedTaskAttempt: number;
  readonly sourceAttempt: number;
  readonly priorReviewId: string;
  readonly originalProducerMemberId: string;
  readonly originalProducerUserId: string;
  readonly baseSha: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly sourceDigest: string;
  readonly checksDigest: string;
  readonly policyDigest: string;
  readonly reason?: string;
}

export interface LegacyRecheckEligibilitySnapshot {
  readonly input: LegacyRecheckRequestBinding;
  readonly scope: SharedScopeRecord;
  readonly run: CrewRun;
  readonly metadata: SharedRunRecord;
  readonly task: Task;
  readonly revision: number;
  readonly reviews: readonly Review[];
  readonly hasPendingRequest: boolean;
  readonly runGitState?: RunGitState;
  readonly taskAttemptGit?: TaskAttemptGitRecord;
  readonly plannedPaths?: readonly string[];
  readonly issueLabels?: readonly string[];
}

export interface LegacyRecheckEligibleResult {
  readonly eligible: true;
  readonly producer: SharedAssignmentRecord;
  readonly outcome: SharedOutcomeRecord;
  readonly priorReview: Review;
  readonly policy: EffectiveVerificationPolicy;
  readonly requiredChecks: string[];
  readonly requiresIntegratedQa: boolean;
}

export interface LegacyRecheckDeniedResult {
  readonly eligible: false;
  readonly denialCode: PostboxError['code'];
  readonly denialReason: LegacyRecheckDenialReason;
  readonly nextAction: string;
}

export type LegacyRecheckEligibilityResult =
  LegacyRecheckEligibleResult | LegacyRecheckDeniedResult;

const QUOTA_HOLD_REASONS: ReadonlySet<string> = new Set([
  'provider_quota_hold',
  'quota_hibernating',
]);

const ACTIVE_ASSIGNMENT_STATES: ReadonlySet<string> = new Set([
  'active',
  'suspect',
  'waiting_verification',
]);

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableCanonicalJson(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableCanonicalJson(entry)}`).join(',')}}`;
}

/** Deterministic SHA-256 fingerprint for idempotency checks (excludes transport-only correlationId). */
export function canonicalLegacyRecheckFingerprint(input: LegacyRecheckRequestBinding): string {
  const canonical = {
    requestId: input.requestId,
    dryRun: input.dryRun,
    confirmVerificationOnly: input.confirmVerificationOnly,
    scopeId: input.scopeId,
    runId: input.runId,
    taskId: input.taskId,
    expectedRevision: input.expectedRevision,
    expectedTaskAttempt: input.expectedTaskAttempt,
    sourceAttempt: input.sourceAttempt,
    priorReviewId: input.priorReviewId,
    originalProducerMemberId: input.originalProducerMemberId,
    originalProducerUserId: input.originalProducerUserId,
    baseSha: input.baseSha,
    commitSha: input.commitSha,
    treeSha: input.treeSha,
    sourceDigest: input.sourceDigest,
    checksDigest: input.checksDigest,
    policyDigest: input.policyDigest,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  };
  return createHash('sha256').update(stableCanonicalJson(canonical)).digest('hex');
}

/** Mirror of `SharedService.reviewEvidenceShared` without duplicating persistence logic. */
export function reviewEvidenceSharedForTask(
  taskId: string,
  outcome: Pick<SharedOutcomeRecord, 'sourceDigest' | 'evidenceDigest' | 'checks' | 'artifacts'>,
): boolean {
  const shared = outcome.artifacts.filter((artifact) => artifact.shareWithTaskIds.includes(taskId));
  return (
    Boolean(outcome.sourceDigest) &&
    shared.some(
      (artifact) => artifact.kind === 'source' && artifact.digest === outcome.sourceDigest,
    ) &&
    [outcome.evidenceDigest, ...outcome.checks.map((check) => check.evidenceDigest)].every(
      (digest) =>
        shared.some((artifact) => artifact.kind === 'evidence' && artifact.digest === digest),
    )
  );
}

/** Detect non-portable `local_only` source artifacts/receipts; never satisfies coordinator verification. */
export function isNonPortableLocalOnlySource(
  outcome: Pick<SharedOutcomeRecord, 'sourceDigest' | 'artifacts'>,
  receipt?: { readonly durability?: string } | null,
): boolean {
  if (receipt?.durability === 'local_only') return true;
  return outcome.artifacts.some(
    (artifact) =>
      artifact.kind === 'source' &&
      typeof artifact.uri === 'string' &&
      artifact.uri.toLowerCase().startsWith('local_only:'),
  );
}

function readExistingRechecks(
  metadata: SharedRunRecord,
): readonly SharedLegacyVerificationRecheckRecord[] {
  return Array.isArray(metadata.coordination?.legacyVerificationRechecks)
    ? metadata.coordination.legacyVerificationRechecks
    : [];
}

/** Match an active (checking | review_ready) legacy recheck pinned to this exact task attempt and policy. */
export function activeRecheckForTask(
  metadata: SharedRunRecord,
  task: Pick<Task, 'id' | 'attempt'>,
): SharedLegacyVerificationRecheckRecord | undefined {
  const policyDigest = metadata.effectiveVerificationPolicy?.policyDigest;
  if (!policyDigest) return undefined;
  return readExistingRechecks(metadata).find(
    (entry) =>
      entry.scopeId === metadata.scopeId &&
      entry.runId === metadata.runId &&
      entry.taskId === task.id &&
      entry.currentTaskAttempt === task.attempt &&
      entry.policyDigest === policyDigest &&
      (entry.state === 'checking' || entry.state === 'review_ready'),
  );
}

/** Match an active or freshly cleared legacy recheck pinned to this exact task attempt and policy. */
export function activeOrClearedRecheckForTask(
  metadata: SharedRunRecord,
  task: Pick<Task, 'id' | 'attempt'>,
): SharedLegacyVerificationRecheckRecord | undefined {
  const policyDigest = metadata.effectiveVerificationPolicy?.policyDigest;
  if (!policyDigest) return undefined;
  return readExistingRechecks(metadata).find(
    (entry) =>
      entry.scopeId === metadata.scopeId &&
      entry.runId === metadata.runId &&
      entry.taskId === task.id &&
      entry.currentTaskAttempt === task.attempt &&
      entry.policyDigest === policyDigest &&
      (entry.state === 'checking' || entry.state === 'review_ready' || entry.state === 'cleared'),
  );
}

function deny(
  denialCode: PostboxError['code'],
  denialReason: LegacyRecheckDenialReason,
  nextAction: string,
): LegacyRecheckDeniedResult {
  return { eligible: false, denialCode, denialReason, nextAction };
}

export function formatLegacyRecheckNextAction(
  eligible: boolean,
  denialReason: LegacyRecheckDenialReason | null,
  mode: 'dry_run' | 'execute' = 'dry_run',
  replayed = false,
): string {
  if (eligible) {
    if (mode === 'execute') {
      return replayed
        ? 'Replayed prior verification recheck; await verification checks, fresh independent review, and integrated QA.'
        : 'Verification recheck scheduled; await verification checks, fresh independent review, and integrated QA.';
    }
    return 'Eligible for one dry-run preview; execute with dryRun=false and confirmVerificationOnly=true.';
  }
  switch (denialReason) {
    case 'attestation_required':
      return 'Confirm priorReviewId is verification-only with zero substantive findings before retrying.';
    case 'scope_disabled':
      return 'Re-enable the repository scope before scheduling a verification recheck.';
    case 'repository_quarantined':
      return 'Clear repository reconciliation block before requesting recovery.';
    case 'run_held_or_closed':
      return 'Resume or clear manual/quota holds before requesting verification recovery.';
    case 'unresolved_question_or_request':
      return 'Resolve open questions and pending requests before requesting recovery.';
    case 'evidence_only_disabled':
      return 'Legacy source verification recheck does not apply to evidence_only tasks.';
    case 'task_state_ineligible':
      return 'Recovery applies only to blocked or needs_human tasks with a prior attempt.';
    case 'revision_drift':
      return 'Refresh run revision and re-submit with the current expectedRevision.';
    case 'attempt_drift':
      return 'Refresh task attempt state; sourceAttempt must equal task.attempt - 1 with no newer outcome.';
    case 'policy_drift':
      return 'Re-read pinned effectiveVerificationPolicy and submit matching policyDigest.';
    case 'recheck_already_recorded':
      return 'Only one verification recheck is allowed per (taskId, priorReviewId) or (taskId, sourceAttempt).';
    case 'prior_review_ineligible':
      return 'Prior bound review must exist at sourceAttempt and have decision NEEDS_WORK.';
    case 'substantive_or_mixed_findings':
      return 'Substantive or assertion failures require rework, not a verification-only recheck.';
    case 'active_ownership_or_quarantine':
      return 'Wait for or resolve active assignments, claimed rework, waiting candidates, or quarantines.';
    case 'producer_mismatch':
      return 'Submitted producer identity does not match the fenced original producer assignment.';
    case 'candidate_binding_mismatch':
      return 'Submitted candidate coordinates or digests do not match the pinned immutable record.';
    case 'non_portable_local_only_source':
      return 'Local-only worker receipts are non-portable; provide a coordinator-verified Git source.';
    case 'trusted_source_unavailable':
      return 'Configure coordinator repository path and ensure pinned Git objects are available.';
    case 'no_required_review_checks':
      return 'Effective policy resolved no pinned review-stage checks for this candidate.';
    default:
      return 'Review the denial reason and correct the request before retrying.';
  }
}

export function evaluateLegacyVerificationRecheckEligibility(
  snapshot: LegacyRecheckEligibilitySnapshot,
): LegacyRecheckEligibilityResult {
  const { input, scope, run, metadata, task, revision, reviews, hasPendingRequest } = snapshot;

  // 1. Explicit human operator confirmation is required even on dry-run (P3-7).
  if (input.confirmVerificationOnly !== true) {
    return deny(
      'BAD_REQUEST',
      'attestation_required',
      formatLegacyRecheckNextAction(false, 'attestation_required'),
    );
  }

  // 2. Scope enabled check (dry-run reports cleanly; execute throws CONFLICT).
  if (!scope.enabled) {
    return deny(
      'CONFLICT',
      'scope_disabled',
      formatLegacyRecheckNextAction(false, 'scope_disabled'),
    );
  }

  // 3. Repository quarantine / reconciliation block.
  if (metadata.reconciliation?.blocked) {
    return deny(
      'CONFLICT',
      'repository_quarantined',
      formatLegacyRecheckNextAction(false, 'repository_quarantined'),
    );
  }

  // 4. Run lifecycle state, manual pause, and quota holds.
  const runReason = String(run.summary?.reason ?? '');
  if (
    (run.state !== 'executing' && run.state !== 'paused') ||
    run.summary?.manualPause === true ||
    QUOTA_HOLD_REASONS.has(runReason)
  ) {
    return deny(
      'CONFLICT',
      'run_held_or_closed',
      formatLegacyRecheckNextAction(false, 'run_held_or_closed'),
    );
  }

  // 5. Open questions or pending coordination requests.
  const hasOpenQuestion = (metadata.questions ?? []).some((q) => q.status === 'open');
  if (hasOpenQuestion || hasPendingRequest) {
    return deny(
      'CONFLICT',
      'unresolved_question_or_request',
      formatLegacyRecheckNextAction(false, 'unresolved_question_or_request'),
    );
  }

  // 6. Task deliveryMode & state eligibility (at-reviewIterationCap needs_human is allowed once).
  if (metadata.taskLabels[task.id]?.deliveryMode === 'evidence_only') {
    return deny(
      'FORBIDDEN',
      'evidence_only_disabled',
      formatLegacyRecheckNextAction(false, 'evidence_only_disabled'),
    );
  }
  if ((task.state !== 'blocked' && task.state !== 'needs_human') || task.attempt < 1) {
    return deny(
      'CONFLICT',
      'task_state_ineligible',
      formatLegacyRecheckNextAction(false, 'task_state_ineligible'),
    );
  }

  // 7. Revision pin.
  if (input.expectedRevision !== revision) {
    return deny(
      'STALE_REVISION',
      'revision_drift',
      formatLegacyRecheckNextAction(false, 'revision_drift'),
    );
  }

  const coordination = metadata.coordination;
  if (!coordination) {
    return deny(
      'CONFLICT',
      'candidate_binding_mismatch',
      formatLegacyRecheckNextAction(false, 'candidate_binding_mismatch'),
    );
  }

  // 8. Attempt pin & no newer outcome at task.attempt (N + 1).
  if (
    input.expectedTaskAttempt !== task.attempt ||
    input.sourceAttempt !== task.attempt - 1 ||
    coordination.outcomes.some(
      (entry) => entry.taskId === task.id && entry.attempt === task.attempt,
    )
  ) {
    return deny(
      'STALE_REVISION',
      'attempt_drift',
      formatLegacyRecheckNextAction(false, 'attempt_drift'),
    );
  }

  // 9. Pinned policy check.
  const policy = metadata.effectiveVerificationPolicy;
  if (!policy || policy.policyDigest !== input.policyDigest) {
    return deny('CONFLICT', 'policy_drift', formatLegacyRecheckNextAction(false, 'policy_drift'));
  }

  // 10. Repeat recheck prohibition (no second recheck on same priorReviewId or sourceAttempt).
  const existingRechecks = readExistingRechecks(metadata);
  if (
    existingRechecks.some(
      (entry) =>
        entry.taskId === task.id &&
        (entry.priorReviewId === input.priorReviewId ||
          entry.sourceAttempt === input.sourceAttempt),
    )
  ) {
    return deny(
      'CONFLICT',
      'recheck_already_recorded',
      formatLegacyRecheckNextAction(false, 'recheck_already_recorded'),
    );
  }

  // 11. Active ownership, claimed N+1 rework invitation, waitingCandidates, and quarantines.
  const hasActiveAssignment = coordination.assignments.some(
    (entry) =>
      entry.taskId === task.id &&
      (entry.attempt === task.attempt || entry.attempt === input.sourceAttempt) &&
      ACTIVE_ASSIGNMENT_STATES.has(entry.state),
  );
  const hasClaimedReworkInvite = coordination.invitations.some(
    (entry) =>
      entry.kind === 'work' &&
      entry.taskId === task.id &&
      entry.attempt === task.attempt &&
      entry.state === 'claimed',
  );
  const hasActiveWaitingCandidate = (coordination.waitingCandidates ?? []).some(
    (entry) => entry.taskId === task.id && !(entry as { completedAt?: string }).completedAt,
  );
  if (hasActiveAssignment || hasClaimedReworkInvite || hasActiveWaitingCandidate) {
    return deny(
      'CONFLICT',
      'active_ownership_or_quarantine',
      formatLegacyRecheckNextAction(false, 'active_ownership_or_quarantine'),
    );
  }

  // 12. Exactly one completed outcome at sourceAttempt.
  const completedOutcomes = coordination.outcomes.filter(
    (entry) =>
      entry.taskId === task.id &&
      entry.attempt === input.sourceAttempt &&
      entry.outcome === 'completed',
  );
  if (completedOutcomes.length !== 1) {
    return deny(
      'CONFLICT',
      'candidate_binding_mismatch',
      formatLegacyRecheckNextAction(false, 'candidate_binding_mismatch'),
    );
  }
  const outcome = completedOutcomes[0]!;
  if (!outcome.sourceDigest || !outcome.checksDigest) {
    return deny(
      'CONFLICT',
      'candidate_binding_mismatch',
      formatLegacyRecheckNextAction(false, 'candidate_binding_mismatch'),
    );
  }

  // 13. Non-portable local_only source receipt guard (before shared-evidence/repo lookup).
  if (isNonPortableLocalOnlySource(outcome)) {
    return deny(
      'FORBIDDEN',
      'non_portable_local_only_source',
      formatLegacyRecheckNextAction(false, 'non_portable_local_only_source'),
    );
  }

  // 14. Producer assignment must be fenced work assignment at sourceAttempt and match caller assertion.
  const producer = coordination.assignments.find(
    (entry) => entry.assignmentId === outcome.assignmentId,
  );
  const taskAssignmentIds = new Set(
    coordination.assignments
      .filter((entry) => entry.taskId === task.id)
      .map((entry) => entry.assignmentId),
  );
  const hasQuarantine = coordination.quarantines.some(
    (entry) =>
      entry.assignmentId === outcome.assignmentId || taskAssignmentIds.has(entry.assignmentId),
  );
  if (
    !producer ||
    producer.kind !== 'work' ||
    producer.taskId !== task.id ||
    producer.attempt !== input.sourceAttempt ||
    producer.state !== 'fenced' ||
    hasQuarantine
  ) {
    return deny(
      'CONFLICT',
      'active_ownership_or_quarantine',
      formatLegacyRecheckNextAction(false, 'active_ownership_or_quarantine'),
    );
  }
  if (
    producer.memberId !== input.originalProducerMemberId ||
    producer.userId !== input.originalProducerUserId
  ) {
    return deny(
      'CONFLICT',
      'producer_mismatch',
      formatLegacyRecheckNextAction(false, 'producer_mismatch'),
    );
  }

  // 15. Prior bound review at sourceAttempt must be NEEDS_WORK with zero structured findings / assertion failures.
  const boundReviews = coordination.reviewBindings.filter(
    (entry) => entry.taskId === task.id && entry.attempt === input.sourceAttempt,
  );
  const latestBinding = boundReviews[boundReviews.length - 1];
  const priorReview = latestBinding
    ? reviews.find(
        (entry) =>
          entry.id === latestBinding.reviewId &&
          entry.taskId === task.id &&
          entry.attempt === input.sourceAttempt,
      )
    : undefined;
  if (
    !latestBinding ||
    !priorReview ||
    latestBinding.reviewId !== input.priorReviewId ||
    priorReview.id !== input.priorReviewId ||
    priorReview.decision !== 'NEEDS_WORK'
  ) {
    return deny(
      'CONFLICT',
      'prior_review_ineligible',
      formatLegacyRecheckNextAction(false, 'prior_review_ineligible'),
    );
  }

  const hasStructuredFindings =
    Array.isArray(priorReview.findings) && priorReview.findings.length > 0;
  const hasAssertionFailure = outcome.checks.some(
    (check) => check.verification?.outcome === 'assertion_failure',
  );
  if (hasStructuredFindings || hasAssertionFailure) {
    return deny(
      'CONFLICT',
      'substantive_or_mixed_findings',
      formatLegacyRecheckNextAction(false, 'substantive_or_mixed_findings'),
    );
  }

  // 16. Outcome digests & shared review evidence verification.
  if (
    outcome.sourceDigest !== input.sourceDigest ||
    outcome.checksDigest !== input.checksDigest ||
    !reviewEvidenceSharedForTask(task.id, outcome)
  ) {
    return deny(
      'CONFLICT',
      'candidate_binding_mismatch',
      formatLegacyRecheckNextAction(false, 'candidate_binding_mismatch'),
    );
  }

  // 17. Pinned Git coordinates must exist and match caller assertions.
  if (!snapshot.runGitState || !snapshot.taskAttemptGit) {
    return deny(
      'DEPENDENCY_BLOCKED',
      'trusted_source_unavailable',
      formatLegacyRecheckNextAction(false, 'trusted_source_unavailable'),
    );
  }
  if (snapshot.runGitState.tenantId !== run.tenantId || snapshot.runGitState.crewRunId !== run.id) {
    return deny(
      'CONFLICT',
      'candidate_binding_mismatch',
      formatLegacyRecheckNextAction(false, 'candidate_binding_mismatch'),
    );
  }
  if (
    snapshot.taskAttemptGit.baseSha !== input.baseSha ||
    snapshot.taskAttemptGit.reviewedSha !== input.commitSha
  ) {
    return deny(
      'CONFLICT',
      'candidate_binding_mismatch',
      formatLegacyRecheckNextAction(false, 'candidate_binding_mismatch'),
    );
  }

  // 18. Required review-stage checks resolved from effectiveVerificationPolicy.
  const requiredChecks = evaluateStageRequiredChecks(policy, {
    stage: 'review',
    issueLabels: snapshot.issueLabels ? [...snapshot.issueLabels] : [],
    plannedPaths: snapshot.plannedPaths ? [...snapshot.plannedPaths] : [],
    actualPaths: [],
  });
  if (requiredChecks.length === 0 || requiredChecks.some((checkId) => !policy.checks[checkId])) {
    return deny(
      'CONFLICT',
      'no_required_review_checks',
      formatLegacyRecheckNextAction(false, 'no_required_review_checks'),
    );
  }

  const requiresIntegratedQa = (metadata.qaStage ?? scope.qaStage ?? 'required') !== 'off';
  return {
    eligible: true,
    producer,
    outcome,
    priorReview,
    policy,
    requiredChecks,
    requiresIntegratedQa,
  };
}
