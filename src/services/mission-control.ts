import { isPublicCrossCrewText, isPublicCrossCrewPath } from '../domain/cross-crew-display';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import type { Config } from '../config/config';
import {
  CROSS_CREW_SUMMARY_LIMITS,
  ISSUE_METADATA_LIMITS,
  CrossCrewPeerDisplaySchema,
  CrossCrewSummarySchema,
  IssueMetadataSchema,
  pipelineStages,
  SanitizedStepEventSchema,
  TurnTokenUsageSchema,
  type CrewBoardResponse,
  type CrewHistoryQuery,
  type CrewHistoryResponse,
  type CrewStatsQuery,
  type CrewStatsResponse,
  type CrossCrewDependencyGroup,
  type CrossCrewSummary,
  type CrossCrewPeerDisplay,
  type IssueMetadataPreview,
  type HistoryRunSummary,
  type MissionControlQuery,
  type MissionControlResponse,
  type WaitDiagnostic,
} from '../contracts/mission-control';
import { sharedDefinition } from '../contracts/shared';
import type { Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import { activeRecheckForTask } from '../domain/factory-legacy-recovery';
import {
  evaluateCapabilityStarvation,
  formatCapabilityStarvationDetail,
  mergeRequiredChecks,
  type CapabilityStarvationDiagnostic,
  type EffectiveVerificationPolicy,
  type PlacementHostCandidate,
  type PlacementRole,
  type PlacementRunMetadata,
  type VerificationStage,
} from '../domain/placement-rules';
import {
  normalizeSharedRole,
  type SharedAssignmentKind,
  type SharedAssignmentRecord,
  type SharedRunRecord,
  type SharedScopeRecord,
  type SharedSessionRecord,
  type SharedVerificationJobRecord,
  type VerificationCandidateIdentity,
  type VerificationQaIdentity,
  type VerificationRequiredCheck,
} from '../domain/shared';
import { sameTargetIdentity } from '../domain/verification-diff';
import {
  buildVerificationWaitDisplay,
  formatVerificationWaitSummary,
  type VerificationWaitAttention,
  type VerificationWaitDisplay,
} from '../domain/verification-wait';
import { MAX_RECENT_STEPS, sumTokenUsage } from '../domain/step-telemetry';
import { isCurrentAttemptShipped } from '../domain/taskgraph';
import type {
  CrewActivityEvent,
  CrewChangeRecord,
  CrewMember,
  CrewRun,
  Review,
  Task,
} from '../domain/types';
import type {
  BoardAttention,
  BoardTaskCardView,
  BoardWaitReason,
  ContributorPoolNodeView,
  PipelineStage,
  ProviderDriverId,
  QuotaWindowState,
  RunLifecycleBucket,
  SlotProgressPulse,
  StageDurationTelemetry,
  TurnTokenUsage,
} from '../domain/wave1-types';
import { projectAttention } from './mission-attention';
import { canonicalCrewPayload, type Store } from '../store/store';
import { deriveRunTitle } from './crew';
import type { PresenceService } from './presence';
import { assertLegacyAccess, isSharedTenant } from './shared-access';
import type { SharedService } from './shared';
import { workerFailure } from '../domain/worker-failure';
import { requiresLeaseRecovery } from '../domain/shared';

type Card = CrewBoardResponse['tasks'][number];
type RunState = CrewBoardResponse['state'];
type Slot = ContributorPoolNodeView['activeAssignments'][number];
type SlotTelemetry = Pick<
  SlotProgressPulse,
  'recentSteps' | 'stepCount' | 'activeSubagents' | 'tokenUsage'
>;
/**
 * A wait diagnostic extended (056 FR-004) with the exact capability tags no
 * online, non-draining runner advertises. Structurally a `WaitDiagnostic`, so it
 * passes the contract schema, which permits additional properties here.
 */
type MissionControlWaitDiagnostic = WaitDiagnostic & {
  missingCapabilities?: string[];
  capabilityStarvation?: CapabilityStarvationDiagnostic;
};
/** A task card / run board / snapshot whose wait diagnostics may carry starvation. */
type MissionControlCard = Omit<Card, 'waitDiagnostic'> & {
  waitDiagnostic?: MissionControlWaitDiagnostic;
};
type MissionControlBoard = Omit<CrewBoardResponse, 'tasks' | 'waitDiagnostic'> & {
  waitDiagnostic?: MissionControlWaitDiagnostic;
  tasks: MissionControlCard[];
};
type MissionControlSnapshot = Omit<MissionControlResponse, 'buckets'> & {
  buckets: Omit<
    MissionControlResponse['buckets'],
    'needsAttention' | 'active' | 'recentCompleted'
  > & {
    needsAttention: MissionControlBoard[];
    active: MissionControlBoard[];
    recentCompleted: MissionControlBoard[];
  };
};
type Wait = { waitReason: BoardWaitReason; waitDiagnostic?: MissionControlWaitDiagnostic };
type Entry = { run: CrewRun; shared?: SharedRunRecord; scope?: SharedScopeRecord; project: string };
type SessionLookup = (
  tenantId: string,
  scopeId: string,
  selection: 'active' | 'all',
) => readonly SharedSessionRecord[];
/** A shared run carrying the rule-derived capabilities the 056 FR-003 wiring records on it. */
type SharedRunWithPlacement = SharedRunRecord & PlacementRunMetadata;
/**
 * What the shared scheduler would hand out right now, mirroring
 * `capabilityStarvation()` in `shared.ts`. Starvation is only reported for ready
 * items, so claimed work clears the notice even once its host drains, and a
 * terminal or quarantined run, a question- or change-held task, an integration
 * task whose siblings are not accepted, or a leased review or QA stage never
 * reports starvation however few hosts are online.
 */
type Readiness = {
  planning: boolean;
  qa: boolean;
  work: (task: Task) => boolean;
  review: (task: Task) => boolean;
};
/** Online, non-draining hosts permitted for a role, resolved once per projection. */
type EligibleHosts = (role: PlacementRole) => PlacementHostCandidate[];
type RunData = {
  tasks: Task[];
  reviews: Map<string, Review[]>;
  shipped: Set<string>;
  events: CrewActivityEvent[];
};

const HOUR_MS = 3_600_000;
const SAMPLE_WINDOW_MS = 30 * 24 * HOUR_MS;
const noWait: Wait = { waitReason: 'none' };
const isWorking = (task: Task) => task.state === 'claimed' || task.state === 'in_progress';
const isLive = (member: CrewMember) => member.state === 'active' || member.state === 'spawning';
const activeAssignment = (assignment: SharedAssignmentRecord) =>
  assignment.state === 'active' || assignment.state === 'suspect';
const roleFor = (run: CrewRun, role: string) => run.config.roles?.find(({ key }) => key === role);

/** Capability tags from an untyped persisted field: strings only, trimmed, first-seen order. */
function capabilityList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const tags: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const tag = entry.trim();
    if (tag !== '' && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

/**
 * The sessions that can take `role` right now (056 FR-004): active, unexpired,
 * not draining, and role-granted. Role grants follow `shared.ts`: `pm`/`planner`
 * plan, `dev`/`worker` work, and `qa` is also granted through the `qa` capability.
 */
export function onlineEligibleHostsForRole(
  sessions: readonly SharedSessionRecord[],
  role: PlacementRole,
  nowMs: number,
): PlacementHostCandidate[] {
  const canonicalRole = normalizeSharedRole(role);
  return sessions.flatMap((session) =>
    session.status === 'active' &&
    Date.parse(session.expiresAt) > nowMs &&
    session.activity !== 'draining' &&
    (session.roles.map(normalizeSharedRole).includes(canonicalRole) ||
      (role === 'qa' && session.capabilities.includes('qa')))
      ? [{ capabilities: session.capabilities }]
      : [],
  );
}

/** Fold every waiting item's starvation into one run-level summary (tags in first-seen order). */
function mergeStarvation(
  items: readonly (CapabilityStarvationDiagnostic | null)[],
): CapabilityStarvationDiagnostic | null {
  const present = items.filter((item): item is CapabilityStarvationDiagnostic => item !== null);
  if (!present.length) return null;
  return {
    required: [...new Set(present.flatMap(({ required }) => required))],
    missing: [...new Set(present.flatMap(({ missing }) => missing))],
    onlineHostsChecked: Math.max(...present.map(({ onlineHostsChecked }) => onlineHostsChecked)),
  };
}

/** A wait whose diagnostic names the missing capabilities instead of a generic slot wait. */
function starvationWait(
  waitReason: BoardWaitReason,
  starvation: CapabilityStarvationDiagnostic,
): Wait {
  return {
    waitReason,
    waitDiagnostic: {
      code: waitReason,
      detail: formatCapabilityStarvationDetail(starvation),
      missingCapabilities: starvation.missing,
      capabilityStarvation: starvation,
    },
  };
}

/** Keep a more urgent wait's own detail while still surfacing what no host advertises. */
function withStarvation(wait: Wait, starvation: CapabilityStarvationDiagnostic): Wait {
  return wait.waitDiagnostic
    ? {
        ...wait,
        waitDiagnostic: {
          ...wait.waitDiagnostic,
          missingCapabilities: starvation.missing,
          capabilityStarvation: starvation,
        },
      }
    : wait;
}

/** One starved waiting item: why it waits and what no online host advertises for it. */
type StarvedItem = { waitReason: BoardWaitReason; diagnostic: CapabilityStarvationDiagnostic };

/** The stage-specific reason when every starved item waits for the same stage, else the generic worker-slot wait. */
function commonWaitReason(reasons: readonly BoardWaitReason[]): BoardWaitReason {
  const distinct = new Set(reasons);
  const only = distinct.size === 1 ? [...distinct][0] : undefined;
  return only === 'waiting_on_qa_slot' || only === 'waiting_on_reviewer_slot'
    ? only
    : 'waiting_on_worker_slot';
}

/**
 * The capability tags a waiting task requires: its shared task label (056
 * FR-003 merges rule capabilities there) and its own untyped record.
 */
function taskRequirements(task: Task, entry: Entry, kind: 'work' | 'review'): string[] {
  const placement: Task & { requiredCapabilities?: unknown; reviewCapabilities?: unknown } = task;
  const label = entry.shared?.taskLabels[task.id];
  return kind === 'review'
    ? [
        ...capabilityList(label?.reviewCapabilities),
        ...capabilityList(placement.reviewCapabilities),
      ]
    : [...capabilityList(label?.capabilities), ...capabilityList(placement.requiredCapabilities)];
}

/** Mirrors `leaseExpired()` in `shared.ts`: any lease deadline reached. */
const leaseExpired = (assignment: SharedAssignmentRecord, now: number) =>
  [
    assignment.leaseExpiresAt,
    assignment.noProgressDeadlineAt,
    assignment.continuousDeadlineAt,
  ].some((time) => now >= Date.parse(time));

/** Mirrors `held()` + `!leaseExpired()` in `shared.ts`: the assignment still owns its lease. */
const ownsLease = (assignment: SharedAssignmentRecord, now: number) =>
  activeAssignment(assignment) && !leaseExpired(assignment, now);

/** Mirrors `questionBlocks()` in `shared.ts`: an open question parks the run or the task. */
const questionBlocks = (metadata: SharedRunRecord, taskId?: string) =>
  (metadata.questions ?? []).some(
    (question) => question.status === 'open' && (!question.taskId || question.taskId === taskId),
  );

/** Mirrors `outcomeFor()` in `shared.ts`: the current attempt's completed outcome. */
const completedOutcome = (metadata: SharedRunRecord, task: Task) =>
  metadata.coordination?.outcomes.find(
    (outcome) =>
      outcome.taskId === task.id &&
      outcome.attempt === task.attempt &&
      outcome.outcome === 'completed',
  );

const VERIFICATION_WAIT_PRIORITY: Readonly<Record<VerificationWaitAttention, number>> = {
  assertion_failed: 0,
  suspect_ownership: 1,
  exhausted: 2,
  timed_escalation: 3,
  waiting: 4,
};

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

function compareVerificationWait(
  a: { jobId: string; display: VerificationWaitDisplay },
  b: { jobId: string; display: VerificationWaitDisplay },
): number {
  return (
    VERIFICATION_WAIT_PRIORITY[a.display.attention] -
      VERIFICATION_WAIT_PRIORITY[b.display.attention] ||
    Number(b.display.needsTriage) - Number(a.display.needsTriage) ||
    (b.display.ageSeconds ?? -1) - (a.display.ageSeconds ?? -1) ||
    a.jobId.localeCompare(b.jobId)
  );
}

function pickHigherPriorityWait(
  candidates: readonly { jobId: string; display: VerificationWaitDisplay }[],
): VerificationWaitDisplay | null {
  if (!candidates.length) return null;
  return [...candidates].sort(compareVerificationWait)[0]!.display;
}

function hasPathBasedCheckRules(policy: EffectiveVerificationPolicy, role: PlacementRole): boolean {
  return policy.rules.some(
    (rule) =>
      Boolean(rule.requireChecks?.length) &&
      Boolean(rule.match.paths?.length) &&
      (!rule.match.roles?.length || rule.match.roles.includes(role)),
  );
}

function computePinnedRequiredChecksDigest(
  shared: SharedRunRecord,
  policy: EffectiveVerificationPolicy,
  stage: VerificationStage,
  taskId?: string,
): string | null {
  const taskLabel = taskId ? shared.taskLabels[taskId] : undefined;
  const stageChecks =
    stage === 'work'
      ? taskLabel?.workChecks
      : stage === 'review'
        ? taskLabel?.reviewChecks
        : shared.qaChecks;
  const checkIds = mergeRequiredChecks(stageChecks ?? [], policy.stageChecks[stage]).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (!checkIds.length) return null;
  const entries: VerificationRequiredCheck[] = [];
  for (const checkId of checkIds) {
    const pin = Object.hasOwn(policy.checks, checkId) ? policy.checks[checkId] : undefined;
    if (!pin) return null;
    entries.push({
      checkId,
      stage,
      profileVersion: pin.profileVersion,
      profileDigest: pin.profileDigest,
    });
  }
  return sha256Hex(canonicalCrewPayload(entries));
}

function isGenerationCurrentForJob(job: SharedVerificationJobRecord, now: number): boolean {
  if (!Array.isArray(job.generations)) return false;
  if (
    typeof job.latestGeneration !== 'number' ||
    !Number.isInteger(job.latestGeneration) ||
    job.latestGeneration < 0
  ) {
    return false;
  }
  if (job.generations.some((g) => g.generation > job.latestGeneration)) return false;
  if (job.state === 'leased') {
    if (job.latestGeneration <= 0) return false;
    const latestGen = job.generations.find((g) => g.generation === job.latestGeneration);
    if (!latestGen || latestGen.state !== 'active') return false;
    // Conservatively hide a leased job whose latest lease/deadline has already
    // expired (pre-suspect limbo until observeLeases sweeps it to suspect).
    const expired = [
      latestGen.leaseExpiresAt,
      latestGen.noProgressDeadlineAt,
      latestGen.continuousDeadlineAt,
    ].some((time) => now >= Date.parse(time));
    if (expired) return false;
  }
  return true;
}

function isJobBoundToPolicy(
  job: SharedVerificationJobRecord,
  policy: EffectiveVerificationPolicy,
): boolean {
  if (job.policyDigest !== policy.policyDigest) return false;
  const pin = Object.hasOwn(policy.checks, job.checkId) ? policy.checks[job.checkId] : undefined;
  if (!pin) return false;
  if (pin.profileVersion !== job.profileVersion || pin.profileDigest !== job.profileDigest) {
    return false;
  }
  if (pin.inputsDigest !== undefined && pin.inputsDigest !== job.inputsDigest) {
    return false;
  }
  return true;
}

function isBundleCompatible(
  shared: SharedRunRecord,
  scopeId: string,
  runId: string,
  job: SharedVerificationJobRecord,
): boolean {
  if (!job.transferKey) return true;
  const bundles = shared.coordination?.verificationBundles;
  if (!bundles?.length) return true;
  const bundle = bundles.find((entry) => entry.transferKey === job.transferKey);
  if (!bundle) return true;
  return (
    bundle.scopeId === scopeId &&
    bundle.runId === runId &&
    bundle.stage === job.stage &&
    sameTargetIdentity(bundle.target, job.target)
  );
}

function matchesStageRequiredChecksDigest(
  shared: SharedRunRecord,
  policy: EffectiveVerificationPolicy,
  stage: 'review' | 'qa',
  job: SharedVerificationJobRecord,
  taskId?: string,
): boolean {
  const activeInv = shared.coordination?.invitations.find(
    (inv) =>
      (inv.state === 'active' || inv.state === 'claimed') &&
      inv.kind === stage &&
      inv.requiredChecksDigest !== undefined &&
      (stage === 'qa'
        ? inv.attempt === (job.target as VerificationQaIdentity).qaAttempt &&
          inv.reviewedIntegrationSha === (job.target as VerificationQaIdentity).integratedCommitSha
        : inv.taskId === taskId &&
          inv.attempt === (job.target as VerificationCandidateIdentity).workAttempt &&
          inv.sourceDigest === (job.target as VerificationCandidateIdentity).sourceDigest),
  );
  if (activeInv) {
    return job.requiredChecksDigest === activeInv.requiredChecksDigest;
  }
  const role: PlacementRole = stage === 'review' ? 'reviewer' : 'qa';
  if (!hasPathBasedCheckRules(policy, role)) {
    const expected = computePinnedRequiredChecksDigest(shared, policy, stage, taskId);
    if (expected !== null && job.requiredChecksDigest !== expected) {
      return false;
    }
  }
  return true;
}

function projectJobDisplay(
  job: SharedVerificationJobRecord,
  policy: EffectiveVerificationPolicy,
  fallbackCapabilities: readonly string[],
  now: number,
): { jobId: string; display: VerificationWaitDisplay } | null {
  if (!job.recovery || typeof job.recovery !== 'object') return null;
  if (job.state === 'passed' || job.state === 'superseded') return null;
  if (!isGenerationCurrentForJob(job, now)) return null;
  if (!isJobBoundToPolicy(job, policy)) return null;
  const pin = Object.hasOwn(policy.checks, job.checkId) ? policy.checks[job.checkId] : undefined;
  const approvedCapability = pin?.requiredCapabilities?.length
    ? pin.requiredCapabilities[0]
    : fallbackCapabilities[0];
  const display = buildVerificationWaitDisplay({
    stage: job.stage,
    state: job.state,
    approvedCapability,
    waitingSince: job.recovery.waitingSince,
    now,
    waitEscalatedAt: job.recovery.waitEscalatedAt,
    exhaustedEscalatedAt: job.recovery.exhaustedEscalatedAt,
    replacementsUsed: job.recovery.replacementsUsed,
    maxReplacements: job.recovery.maxReplacements,
    lastOutcome: job.recovery.lastOutcome,
    lastReason: job.recovery.lastReason,
  });
  return display ? { jobId: job.jobId, display } : null;
}

function verificationWaitReasonForStage(stage: VerificationStage): BoardWaitReason {
  return stage === 'qa'
    ? 'waiting_on_qa_slot'
    : stage === 'review'
      ? 'waiting_on_reviewer_slot'
      : 'waiting_on_worker_slot';
}

function verificationWaitResult(display: VerificationWaitDisplay): Wait {
  const reason = display.needsTriage
    ? 'waiting_on_operator_triage'
    : verificationWaitReasonForStage(display.stage);
  return {
    waitReason: reason,
    waitDiagnostic: {
      code: reason,
      detail: formatVerificationWaitSummary(display),
      verificationWait: display,
    },
  };
}

function withVerificationWait(wait: Wait, display: VerificationWaitDisplay): Wait {
  if (wait.waitDiagnostic) {
    return {
      ...wait,
      waitDiagnostic: {
        ...wait.waitDiagnostic,
        verificationWait: display,
      },
    };
  }
  return verificationWaitResult(display);
}

function combineVerificationWaitWithStarvation(
  starved: Wait | undefined,
  display: VerificationWaitDisplay,
): Wait {
  if (starved) {
    const starvation = starved.waitDiagnostic?.capabilityStarvation;
    return display.needsTriage && starvation
      ? withStarvation(verificationWaitResult(display), starvation)
      : withVerificationWait(starved, display);
  }
  return verificationWaitResult(display);
}

function activeVerificationContext(entry: Entry) {
  const { run, shared, scope } = entry;
  if (!shared || !scope) return null;
  if (['done', 'stopped', 'failed'].includes(run.state) || shared.reconciliation?.blocked) {
    return null;
  }
  const policy = shared.effectiveVerificationPolicy;
  const jobs = shared.coordination?.verificationJobs;
  if (!policy || !jobs?.length) return null;
  return { run, shared, scope, policy, jobs };
}

function workVerificationWaitForTask(
  entry: Entry,
  task: Task,
  now: number,
): VerificationWaitDisplay | null {
  const ctx = activeVerificationContext(entry);
  if (!ctx) return null;
  const { run, shared, scope, policy, jobs } = ctx;
  const wc = shared.coordination?.waitingCandidates?.find(
    (candidate) =>
      candidate.taskId === task.id &&
      candidate.workAttempt === task.attempt &&
      !candidate.completedAt,
  );
  if (!wc || wc.policyDigest !== policy.policyDigest || wc.resumeState === 'checks_passed') {
    return null;
  }
  const expectedTarget: VerificationCandidateIdentity = {
    kind: 'candidate',
    scopeId: scope.scopeId,
    runId: run.id,
    taskId: wc.taskId,
    workAttempt: wc.workAttempt,
    originalProducerMemberId: wc.originalProducerMemberId,
    originalProducerUserId: wc.originalProducerUserId,
    baseSha: wc.baseSha,
    commitSha: wc.commitSha,
    treeSha: wc.treeSha,
    sourceDigest: wc.sourceDigest,
  };
  const fallback = taskRequirements(task, entry, 'work');
  const candidates: { jobId: string; display: VerificationWaitDisplay }[] = [];
  for (const job of jobs) {
    if (
      job.scopeId !== scope.scopeId ||
      job.runId !== run.id ||
      job.stage !== 'work' ||
      !wc.verificationJobIds.includes(job.jobId) ||
      job.requiredChecksDigest !== wc.requiredChecksDigest ||
      !job.target ||
      job.target.kind !== 'candidate' ||
      !sameTargetIdentity(job.target, expectedTarget) ||
      !isBundleCompatible(shared, scope.scopeId, run.id, job)
    ) {
      continue;
    }
    const projected = projectJobDisplay(job, policy, fallback, now);
    if (projected) candidates.push(projected);
  }
  return pickHigherPriorityWait(candidates);
}

function reviewVerificationWaitForTask(
  entry: Entry,
  task: Task,
  now: number,
): VerificationWaitDisplay | null {
  const ctx = activeVerificationContext(entry);
  if (!ctx) return null;
  const { run, shared, scope, policy, jobs } = ctx;
  const activeRecheck = activeRecheckForTask(shared, task);
  if (activeRecheck) {
    if (task.state !== 'blocked' && task.state !== 'needs_human') return null;
  } else if (task.state !== 'completed') {
    return null;
  }
  const outcome = activeRecheck
    ? shared.coordination?.outcomes.find(
        (candidate) =>
          candidate.taskId === task.id &&
          candidate.attempt === activeRecheck.sourceAttempt &&
          candidate.outcome === 'completed' &&
          candidate.sourceDigest === activeRecheck.sourceDigest &&
          candidate.checksDigest === activeRecheck.checksDigest,
      )
    : completedOutcome(shared, task);
  if (!outcome?.sourceDigest) return null;
  const expectedWorkAttempt = activeRecheck ? activeRecheck.sourceAttempt : task.attempt;
  const workAssignment = activeRecheck
    ? shared.coordination?.assignments.find(
        (assignment) =>
          assignment.assignmentId === activeRecheck.priorProducerAssignmentId &&
          assignment.kind === 'work' &&
          assignment.state === 'fenced' &&
          assignment.taskId === task.id &&
          assignment.attempt === activeRecheck.sourceAttempt,
      )
    : shared.coordination?.assignments.find(
        (assignment) =>
          assignment.kind === 'work' &&
          assignment.state === 'completed' &&
          assignment.taskId === task.id &&
          assignment.attempt === task.attempt,
      );
  if (activeRecheck && !workAssignment) return null;
  const fallback = taskRequirements(task, entry, 'review');
  const candidates: { jobId: string; display: VerificationWaitDisplay }[] = [];
  for (const job of jobs) {
    if (
      job.scopeId !== scope.scopeId ||
      job.runId !== run.id ||
      job.stage !== 'review' ||
      !job.target ||
      job.target.kind !== 'candidate' ||
      job.target.scopeId !== scope.scopeId ||
      job.target.runId !== run.id ||
      job.target.taskId !== task.id ||
      job.target.workAttempt !== expectedWorkAttempt ||
      job.target.sourceDigest !== outcome.sourceDigest ||
      (activeRecheck &&
        (!activeRecheck.verificationJobIds.includes(job.jobId) ||
          job.requiredChecksDigest !== activeRecheck.requiredChecksDigest)) ||
      (workAssignment &&
        (job.target.originalProducerMemberId !== workAssignment.memberId ||
          job.target.originalProducerUserId !== workAssignment.userId)) ||
      !isBundleCompatible(shared, scope.scopeId, run.id, job) ||
      (!activeRecheck && !matchesStageRequiredChecksDigest(shared, policy, 'review', job, task.id))
    ) {
      continue;
    }
    const projected = projectJobDisplay(job, policy, fallback, now);
    if (projected) candidates.push(projected);
  }
  return pickHigherPriorityWait(candidates);
}

function qaVerificationWaitForRun(entry: Entry, now: number): VerificationWaitDisplay | null {
  const ctx = activeVerificationContext(entry);
  if (!ctx) return null;
  const { run, shared, scope, policy, jobs } = ctx;
  if (
    shared.qaState !== 'in_qa' ||
    typeof shared.qaAttempt !== 'number' ||
    typeof shared.reviewedIntegrationSha !== 'string' ||
    typeof shared.reviewedIntegrationTreeSha !== 'string'
  ) {
    return null;
  }
  const expectedTarget: VerificationQaIdentity = {
    kind: 'integrated_qa',
    scopeId: scope.scopeId,
    runId: run.id,
    qaAttempt: shared.qaAttempt,
    integratedCommitSha: shared.reviewedIntegrationSha,
    integratedTreeSha: shared.reviewedIntegrationTreeSha,
  };
  const fallback = stageRequirements(entry, 'qaCapabilities');
  const candidates: { jobId: string; display: VerificationWaitDisplay }[] = [];
  for (const job of jobs) {
    if (
      job.scopeId !== scope.scopeId ||
      job.runId !== run.id ||
      job.stage !== 'qa' ||
      !job.target ||
      job.target.kind !== 'integrated_qa' ||
      !sameTargetIdentity(job.target, expectedTarget) ||
      !isBundleCompatible(shared, scope.scopeId, run.id, job) ||
      !matchesStageRequiredChecksDigest(shared, policy, 'qa', job)
    ) {
      continue;
    }
    const projected = projectJobDisplay(job, policy, fallback, now);
    if (projected) candidates.push(projected);
  }
  return pickHigherPriorityWait(candidates);
}

/** The task ids a shared change request parks, when its blocker is well-formed. */
function affectedTaskIds(value: unknown): string[] {
  if (!value || typeof value !== 'object' || !('affectedTaskIds' in value)) return [];
  const ids = value.affectedTaskIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

/**
 * Task ids parked by a shared change request that is neither applied nor
 * declined, mirroring `changes()` in `shared.ts`.
 */
function changeHeldTaskIds(records: readonly CrewChangeRecord[]): Set<string> {
  const held = new Set<string>();
  for (const request of records) {
    if (request.kind !== 'request' || request.payload.shared !== true) continue;
    const linked = ({ kind, payload }: CrewChangeRecord) =>
      kind !== 'request' && payload.changeRequestId === request.key;
    const decision = records
      .filter((record) => linked(record) && record.kind === 'decision')
      .at(-1);
    const state = records.some((record) => linked(record) && record.kind === 'amendment')
      ? 'applied'
      : decision
        ? decision.payload.decision === 'approved'
          ? 'approved'
          : 'declined'
        : 'pending';
    if (state === 'applied' || state === 'declined') continue;
    for (const id of affectedTaskIds(request.payload.blocker)) held.add(id);
  }
  return held;
}

const nothingReady: Readiness = {
  planning: false,
  qa: false,
  work: () => false,
  review: () => false,
};
/** Local crews have no shared leases or holds, so their wait logic is unchanged. */
const localCrewReadiness: Readiness = {
  planning: true,
  qa: true,
  work: () => true,
  review: () => true,
};

/** Rule-derived capabilities recorded for a run stage, from the shared record or the run summary. */
function stageRequirements(
  entry: Entry,
  field: 'planningCapabilities' | 'qaCapabilities',
): string[] {
  const runPlacement: Partial<SharedRunWithPlacement> = entry.shared ?? {};
  return [...capabilityList(runPlacement[field]), ...capabilityList(entry.run.summary?.[field])];
}

function displayText(value: string, maxLength: number): string {
  return value
    .replace(/\b(?:Bearer|Basic)[ \t]+[^\s,;'"`]+/gi, '[redacted credential]')
    .replace(/\b([A-Z][A-Z0-9_]{2,})\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/g, '$1=[redacted]')
    .replace(
      /\b([a-z][\w-]*(?:token|secret|api[_-]?key|password|credential)[\w-]*)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1=[redacted]',
    )
    .replace(
      /\b(?:token|secret|password|credential)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '[redacted credential]',
    )
    .replace(
      /\b(?:gh[pousr]_|github_pat_|sk-(?:proj-|ant-)?|xox[baprs]-)[a-z\d_-]+/gi,
      '[redacted credential]',
    )
    .replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s<>"'`]+/gi, '[redacted URL]')
    .replace(/(^|[\s("'=`])(?:[a-z]:[\\/]|~\/|\/|\.\.[\\/])[^\s<>"'`]+/gim, '$1[redacted path]')
    .slice(0, maxLength);
}

const diagnostic = (
  waitReason: BoardWaitReason,
  detail: string,
  code: WaitDiagnostic['code'] = waitReason,
): Wait => ({ waitReason, waitDiagnostic: { code, detail } });

function inputWait(item: BoardAttention): Wait {
  switch (item.kind) {
    case 'needsAuthor':
      return diagnostic(
        'waiting_on_github_author',
        'Waiting for author input',
        'awaiting_owner_input',
      );
    case 'needsSupervisor':
      return diagnostic('waiting_on_supervisor', 'Waiting for technical coordination');
    case 'deferred':
      return diagnostic('input_deferred', 'Reminder deferred by supervisor');
    case 'overdue':
      return diagnostic('input_overdue', 'Reminder attempts exhausted');
  }
}
function countAttention(items: { attention?: BoardAttention[] }[], kind: BoardAttention['kind']) {
  return items.filter((item) => item.attention?.some((a) => a.kind === kind)).length;
}

function lifecycle(run: CrewRun, state: RunState, cutoff: number): RunLifecycleBucket {
  if (state === 'paused') return 'needs_attention';
  if (state === 'failed')
    return run.summary?.acknowledged === true || typeof run.summary?.acknowledgedAt === 'string'
      ? 'history'
      : 'needs_attention';
  if (state === 'done' || state === 'stopped')
    return Date.parse(run.updatedAt) >= cutoff ? 'recent_completed' : 'history';
  return 'active';
}

/**
 * A display-only overlay: an explicit non-cancellation reason wins over old activity.
 * Legacy stopped records have no dedicated stop timestamp. Use the latest valid
 * cancellation activity when applicable, otherwise updatedAt is the documented
 * last-known-time fallback (it may include later bookkeeping).
 */
function terminalDisplay(
  run: CrewRun,
  events: readonly CrewActivityEvent[],
): CrewBoardResponse['terminal'] {
  if (run.state !== 'stopped') return undefined;
  const reason = typeof run.summary?.reason === 'string' ? run.summary.reason.trim() : '';
  const cancellations = events.filter(({ kind }) => kind === 'run_cancelled');
  const kind =
    reason === 'cancelled' || (!reason && cancellations.length) ? 'cancelled' : 'stopped';
  const at =
    kind === 'cancelled'
      ? cancellations
          .flatMap(({ createdAt }) => {
            const timestamp = isoTimestamp(createdAt);
            return timestamp ? [timestamp] : [];
          })
          .sort()
          .at(-1)
      : undefined;
  return {
    kind,
    reason: reason ? displayText(reason, 240) : kind === 'cancelled' ? 'cancelled' : null,
    at: at ?? run.updatedAt,
    timestampSource: at ? 'cancellation_activity' : 'run_updated_at',
  };
}

export function topologicalWaves(tasks: readonly Task[]): Map<string, number> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const waves = new Map<string, number>();
  const visiting = new Set<string>();
  const waveFor = (id: string): number => {
    const known = waves.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id) || !byId.has(id)) return 0;
    visiting.add(id);
    const wave = 1 + Math.max(0, ...byId.get(id)!.dependsOn.map(waveFor));
    visiting.delete(id);
    waves.set(id, wave);
    return wave;
  };
  for (const task of tasks) waveFor(task.id);
  return waves;
}

function findings(reviews: readonly Review[]): BoardTaskCardView['findingsSummary'] {
  const counts = { p1: 0, p2: 0, p3: 0 };
  const latest = reviews.at(-1);
  const text = latest?.feedback ?? '';
  const add = (severity: unknown) => {
    if (severity === 'P1') counts.p1++;
    else if (severity === 'P2') counts.p2++;
    else if (severity === 'P3') counts.p3++;
  };
  if (Array.isArray(latest?.findings)) {
    for (const finding of latest.findings) add(finding.severity);
    return counts;
  }
  if (text.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as { findings?: unknown } | null;
      if (Array.isArray(parsed?.findings)) {
        for (const finding of parsed.findings as unknown[])
          if (finding && typeof finding === 'object' && 'severity' in finding)
            add(finding.severity);
        return counts;
      }
    } catch {
      // Review feedback also accepts Markdown and ordinary free text.
    }
  }
  for (const match of text.matchAll(
    /^[ \t]*(?:[-*+]\s+|\d+\.\s+)?\[?\*{0,2}P([123])(?=[: \t\]–*-]|$)/gm,
  ))
    add(`P${match[1]}`);
  return counts;
}

function progressCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readTokenUsage(value: unknown): TurnTokenUsage | undefined {
  if (!Value.Check(TurnTokenUsageSchema, value)) return undefined;
  const { inputTokens, cachedInputTokens, outputTokens, totalTokens, estimatedCostUsd } = value;
  return { inputTokens, cachedInputTokens, outputTokens, totalTokens, estimatedCostUsd };
}

function pulseTelemetry(report: unknown): SlotTelemetry {
  if (!report || typeof report !== 'object') return {};
  const telemetry: SlotTelemetry = {};
  if ('recentSteps' in report && Array.isArray(report.recentSteps)) {
    telemetry.recentSteps = report.recentSteps.slice(-MAX_RECENT_STEPS).flatMap((step: unknown) => {
      if (!Value.Check(SanitizedStepEventSchema, step)) return [];
      const { index, category, label, durationMs } = step;
      const startedAt = isoTimestamp(step.startedAt);
      return startedAt
        ? [{ index, category, label: displayText(label, 120), startedAt, durationMs }]
        : [];
    });
  }
  if ('stepCount' in report && progressCount(report.stepCount))
    telemetry.stepCount = report.stepCount;
  if ('activeSubagents' in report && progressCount(report.activeSubagents))
    telemetry.activeSubagents = report.activeSubagents;
  if ('tokenUsage' in report) {
    const usage = report.tokenUsage === null ? null : readTokenUsage(report.tokenUsage);
    if (usage !== undefined) telemetry.tokenUsage = usage;
  }
  return telemetry;
}

function pulseAt(
  phase: SlotProgressPulse['phase'],
  summary: string | null,
  lastProgressAt: string | null,
  now: number,
  report: unknown,
): SlotProgressPulse {
  const progress = lastProgressAt ? Date.parse(lastProgressAt) : NaN;
  const silentSeconds = Number.isFinite(progress)
    ? Math.max(0, Math.floor((now - progress) / 1000))
    : 0;
  const isSilent = silentSeconds >= 300;
  return {
    phase,
    summary: summary ? displayText(summary, 120) : null,
    lastProgressAt,
    silentSeconds,
    isSilent,
    waitReason: isSilent ? 'silent_member' : 'none',
    ...pulseTelemetry(report),
  };
}

function providerId(value: string | undefined): ProviderDriverId[] {
  return value === 'codex' ||
    value === 'claude-code' ||
    value === 'bb' ||
    value === 'claudexor' ||
    value === 'glm' ||
    value === 'kimi'
    ? [value]
    : [];
}

function gitSha(value: string | null | undefined): string | null {
  return value && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value) ? value : null;
}

function quotaPaused(quotas: readonly QuotaWindowState[], provider: string): boolean {
  return quotas.some((quota) => quota.provider === provider && quota.state === 'paused_limit');
}

function isoTimestamp(value: string | null): string | null {
  const timestamp = value === null ? NaN : Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

/** Persisted warnings remain untrusted input at the projection boundary. */
const crossCrewSchemas = CrossCrewSummarySchema.properties;
// Internal lookup keys follow the shared Id contract, including owner/repository
// scopes. They are never emitted and must not use display redaction rules.
const crossCrewLookupKeySchema = sharedDefinition('Id');
const crossCrewObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const crossCrewId = (value: unknown): value is string =>
  Value.Check(crossCrewSchemas.pacts.items.properties.pactId, value) &&
  isPublicCrossCrewText(value);
const crossCrewPath = (value: unknown): value is string =>
  Value.Check(crossCrewSchemas.conflictWarnings.items.properties.paths.items, value) &&
  isPublicCrossCrewPath(value);
const crossCrewCompare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Full ISO timestamps only, including calendar validation before UTC normalization. */
function crossCrewTimestamp(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length > 29 ||
    !/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/.test(
      value,
    )
  )
    return undefined;
  const date = value.slice(0, 10);
  const day = new Date(`${date}T00:00:00.000Z`);
  const milliseconds = Date.parse(value);
  if (
    !Number.isFinite(milliseconds) ||
    !Number.isFinite(day.getTime()) ||
    day.toISOString().slice(0, 10) !== date
  )
    return undefined;
  const normalized = new Date(milliseconds).toISOString();
  return Value.Check(crossCrewSchemas.pacts.items.properties.expiresAt, normalized)
    ? normalized
    : undefined;
}

const validIssueNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** A cache miss or expired entry never schedules work on the dashboard read path. */
function cachedIssueMetadata(
  store: Pick<Store, 'getIssueMetadata'>,
  run: SharedRunRecord,
  scope: SharedScopeRecord,
): IssueMetadataPreview | undefined {
  const issueNumber = run.projection?.parentIssueNumber;
  if (
    scope.tenantId !== run.tenantId ||
    scope.scopeId !== run.scopeId ||
    !validIssueNumber(issueNumber)
  )
    return undefined;
  const key = {
    tenantId: run.tenantId,
    integrationId: scope.integrationId,
    installationId: scope.installationId,
    repositoryId: scope.repositoryId,
    issueNumber,
  };
  const record = store.getIssueMetadata(key);
  if (
    !record ||
    record.tenantId !== key.tenantId ||
    record.integrationId !== key.integrationId ||
    record.installationId !== key.installationId ||
    record.repositoryId !== key.repositoryId ||
    record.issueNumber !== key.issueNumber ||
    record.issueId !== run.parentIssueId ||
    typeof record.title !== 'string' ||
    typeof record.bodyExcerpt !== 'string' ||
    !Array.isArray(record.labels)
  )
    return undefined;
  const repo = `${scope.owner}/${scope.repository}`;
  if (
    !Value.Check(CrossCrewPeerDisplaySchema.properties.repo, repo) ||
    record.htmlUrl !== `https://github.com/${repo}/issues/${issueNumber}`
  )
    return undefined;
  const preview = {
    issueNumber,
    title: displayText(record.title, ISSUE_METADATA_LIMITS.titleLength),
    state: record.state,
    htmlUrl: record.htmlUrl,
    labels: [
      ...new Set(
        record.labels
          .filter((label): label is string => typeof label === 'string')
          .map((label) => displayText(label, ISSUE_METADATA_LIMITS.labelLength).trim())
          .filter(Boolean),
      ),
    ].slice(0, ISSUE_METADATA_LIMITS.labels),
    bodyExcerpt: displayText(record.bodyExcerpt, ISSUE_METADATA_LIMITS.bodyExcerptLength),
    fetchedAt: crossCrewTimestamp(record.fetchedAt),
  };
  return Value.Check(IssueMetadataSchema, preview) ? preview : undefined;
}

/** Deduplicate validated projections deterministically, without consuming a display budget. */
function distinctCrossCrewEntries<T>(entries: T[], key: (entry: T) => string): T[] {
  const seen = new Set<string>();
  return entries
    .sort(
      (a, b) =>
        crossCrewCompare(key(a), key(b)) || crossCrewCompare(JSON.stringify(a), JSON.stringify(b)),
    )
    .filter((entry) => {
      const id = key(entry);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
}

/** Sort before limiting; duplicate query results never consume the display budget. */
function boundedCrossCrewEntries<T>(entries: T[], key: (entry: T) => string): T[] {
  return distinctCrossCrewEntries(entries, key).slice(0, CROSS_CREW_SUMMARY_LIMITS.entries);
}

/**
 * Read-only, allowlisted coordination metadata for one participating shared run.
 * Every ledger read and membership check stays in its exact tenant and scope.
 * "Upstream" means the peer is this run's prerequisite. Accepted pacts remain
 * visible past expiresAt; terminal pacts remain visible for 24 hours after update.
 */
export function buildCrossCrewSummary(
  store: Pick<
    Store,
    'getSharedRun' | 'getCrewRun' | 'listCrossCrewPacts' | 'listCrossCrewDependencies'
  > &
    Partial<Pick<Store, 'getSharedScope' | 'getIssueMetadata'>>,
  run: SharedRunRecord,
  nowMs: number,
): CrossCrewSummary | undefined {
  const { tenantId, scopeId, runId } = run;
  if (
    !Value.Check(crossCrewLookupKeySchema, tenantId) ||
    !Value.Check(crossCrewLookupKeySchema, scopeId) ||
    !crossCrewId(runId) ||
    !Number.isFinite(nowMs)
  )
    return undefined;
  const membership = new Map<string, boolean>();
  const members = new Map<string, SharedRunRecord>();
  const isMember = (id: unknown): id is string => {
    if (!crossCrewId(id)) return false;
    let member = membership.get(id);
    if (member === undefined) {
      const shared = store.getSharedRun(tenantId, id);
      const native = store.getCrewRun(tenantId, id);
      member =
        shared?.tenantId === tenantId &&
        shared.scopeId === scopeId &&
        shared.runId === id &&
        native?.tenantId === tenantId &&
        native.id === id;
      membership.set(id, member);
      if (member && shared) members.set(id, shared);
    }
    return member;
  };
  if (!isMember(runId)) return undefined;
  const displays = new Map<string, CrossCrewPeerDisplay | undefined>();
  const peerDisplay = (id: string): { peerDisplay?: CrossCrewPeerDisplay } => {
    if (!store.getSharedScope || !store.getIssueMetadata) return {};
    if (!displays.has(id)) {
      const peer = members.get(id);
      const scope = store.getSharedScope(tenantId, scopeId);
      const issueNumber = peer?.projection?.parentIssueNumber;
      if (
        peer &&
        scope?.tenantId === tenantId &&
        scope.scopeId === scopeId &&
        scope.enabled &&
        validIssueNumber(issueNumber)
      ) {
        const repo = `${scope.owner}/${scope.repository}`;
        const issueMetadata = cachedIssueMetadata(
          { getIssueMetadata: (key) => store.getIssueMetadata!(key) },
          peer,
          scope,
        );
        const display = {
          runId: id,
          repo,
          issueNumber,
          issueUrl: `https://github.com/${repo}/issues/${issueNumber}`,
          ...(issueMetadata && { issueMetadata }),
        };
        displays.set(id, Value.Check(CrossCrewPeerDisplaySchema, display) ? display : undefined);
      } else {
        displays.set(id, undefined);
      }
    }
    const display = displays.get(id);
    return display ? { peerDisplay: display } : {};
  };
  const peerFor = (first: unknown, second: unknown) => {
    const peer = first === runId ? second : second === runId ? first : undefined;
    return peer !== runId && isMember(peer) ? peer : undefined;
  };
  const inScope = (row: unknown): row is Record<string, unknown> =>
    crossCrewObject(row) && row.tenantId === tenantId && row.scopeId === scopeId;
  const pacts: CrossCrewSummary['pacts'] = [];
  for (const row of store.listCrossCrewPacts(tenantId, scopeId, { runId })) {
    if (!inScope(row) || !crossCrewId(row.pactId)) continue;
    const peerRunId = peerFor(row.proposerRunId, row.targetRunId);
    const expiresAt = crossCrewTimestamp(row.expiresAt);
    const updatedAt = crossCrewTimestamp(row.updatedAt);
    if (!peerRunId || !expiresAt || !updatedAt || !crossCrewTimestamp(row.createdAt)) continue;
    const entry = {
      pactId: row.pactId,
      kind: row.kind,
      state: row.state,
      round: row.round,
      peerRunId,
      expiresAt,
    };
    if (!Value.Check(crossCrewSchemas.pacts.items, entry)) continue;
    const updatedMs = Date.parse(updatedAt);
    if (
      !['proposed', 'countered', 'accepted'].includes(entry.state) &&
      (updatedMs < nowMs - 24 * HOUR_MS || updatedMs > nowMs)
    )
      continue;
    pacts.push({ ...entry, ...peerDisplay(peerRunId) });
  }
  const dependencies: {
    entry: CrossCrewSummary['dependencies'][number];
    dependentTaskId: string | null | undefined;
  }[] = [];
  const rows = [
    ...store.listCrossCrewDependencies(tenantId, scopeId, { dependentRunId: runId }),
    ...store.listCrossCrewDependencies(tenantId, scopeId, { upstreamRunId: runId }),
  ];
  for (const row of rows) {
    if (!inScope(row) || !crossCrewId(row.depId)) continue;
    const peerRunId = peerFor(row.dependentRunId, row.upstreamRunId);
    if (!peerRunId || !crossCrewTimestamp(row.createdAt) || !crossCrewTimestamp(row.updatedAt))
      continue;
    const entry = {
      depId: row.depId,
      direction: row.dependentRunId === runId ? 'upstream' : 'downstream',
      peerRunId,
      gitMode: row.gitMode,
      state: row.state,
    };
    if (Value.Check(crossCrewSchemas.dependencies.items, entry))
      dependencies.push({
        entry: { ...entry, ...peerDisplay(peerRunId) },
        // Task references stay internal. Malformed references must not become run-wide counts.
        dependentTaskId:
          row.dependentTaskId === undefined
            ? undefined
            : typeof row.dependentTaskId === 'string' &&
                Value.Check(crossCrewLookupKeySchema, row.dependentTaskId)
              ? row.dependentTaskId
              : null,
      });
  }
  // Both ledger reads may contain the same depId. Deduplicate before counting or limiting.
  const distinctDependencies = distinctCrossCrewEntries(dependencies, ({ entry }) => entry.depId);
  const groupKey = ({
    peerRunId,
    direction,
    gitMode,
    state,
  }: Omit<CrossCrewDependencyGroup, 'dependentTaskCount' | 'runWideDependencyCount'>) =>
    JSON.stringify([peerRunId, direction, gitMode, state]);
  const groups = new Map<string, { group: CrossCrewDependencyGroup; taskIds: Set<string> }>();
  for (const { entry, dependentTaskId } of distinctDependencies) {
    if (dependentTaskId === null) continue;
    const key = groupKey(entry);
    let aggregate = groups.get(key);
    if (!aggregate) {
      aggregate = {
        group: {
          peerRunId: entry.peerRunId,
          direction: entry.direction,
          gitMode: entry.gitMode,
          state: entry.state,
          dependentTaskCount: 0,
          runWideDependencyCount: 0,
          ...(entry.peerDisplay && { peerDisplay: entry.peerDisplay }),
        },
        taskIds: new Set<string>(),
      };
      groups.set(key, aggregate);
    }
    if (dependentTaskId === undefined) aggregate.group.runWideDependencyCount += 1;
    else {
      aggregate.taskIds.add(dependentTaskId);
      aggregate.group.dependentTaskCount = aggregate.taskIds.size;
    }
  }
  const conflictWarnings: CrossCrewSummary['conflictWarnings'] = [];
  const warnings: unknown = run.crossCrewConflictWarnings;
  if (Array.isArray(warnings)) {
    for (const warning of warnings) {
      if (!crossCrewObject(warning)) continue;
      const { peerRunId } = warning;
      if (peerRunId === runId || !isMember(peerRunId) || !Array.isArray(warning.paths)) continue;
      const reportedAt = crossCrewTimestamp(warning.reportedAt);
      if (!reportedAt) continue;
      const paths = [...new Set(warning.paths.filter(crossCrewPath))]
        .sort(crossCrewCompare)
        .slice(0, CROSS_CREW_SUMMARY_LIMITS.paths);
      // The warning is meaningful even when no path can be disclosed.
      conflictWarnings.push({ peerRunId, paths, reportedAt, ...peerDisplay(peerRunId) });
    }
  }
  const summary: CrossCrewSummary = {
    pacts: boundedCrossCrewEntries(pacts, ({ pactId }) => pactId),
    dependencies: distinctDependencies
      .slice(0, CROSS_CREW_SUMMARY_LIMITS.entries)
      .map(({ entry }) => entry),
    dependencyGroups: boundedCrossCrewEntries(
      [...groups.values()].map(({ group }) => group),
      groupKey,
    ),
    conflictWarnings: boundedCrossCrewEntries(
      conflictWarnings,
      ({ peerRunId, reportedAt, paths }) => JSON.stringify([peerRunId, reportedAt, paths]),
    ),
  };
  return summary.pacts.length || summary.dependencies.length || summary.conflictWarnings.length
    ? summary
    : undefined;
}

const STAGE_TELEMETRY_TTL_MS = 5 * 60_000;

export class MissionControlService {
  private readonly telemetryCache = new Map<
    string,
    { computedAt: number; data: StageDurationTelemetry[] }
  >();

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly config: Config,
    private readonly presence: PresenceService,
    private readonly shared?: SharedService,
  ) {}

  private sessionLookup(now: number): SessionLookup {
    const cache = new Map<
      string,
      { active?: SharedSessionRecord[]; all?: SharedSessionRecord[] }
    >();
    const activeByTenant = new Map<string, SharedSessionRecord[]>();
    const store = this.store as Store & {
      listActiveSharedSessions?: (tenantId: string, nowIso: string) => SharedSessionRecord[];
    };
    return (tenantId, scopeId, selection) => {
      const key = JSON.stringify([tenantId, scopeId]);
      let sessions = cache.get(key);
      if (!sessions) {
        sessions = {};
        cache.set(key, sessions);
      }
      if (selection === 'active' && store.listActiveSharedSessions) {
        if (!sessions.active) {
          // The indexed query spans a tenant; share it across all of this pass's scopes.
          let active = activeByTenant.get(tenantId);
          if (!active) {
            active = store.listActiveSharedSessions(tenantId, new Date(now).toISOString());
            activeByTenant.set(tenantId, active);
          }
          sessions.active = active.filter((session) => session.scopeId === scopeId);
        }
        return sessions.active;
      }
      // Pool visibility also needs suspect sessions and expired sessions with live work.
      // Without the optional index, capacity checks reuse this same scoped query.
      return (sessions.all ??= store.listSharedSessions(tenantId, scopeId));
    };
  }

  invalidateStageTelemetry(tenantId?: string, project?: string): void {
    if (!tenantId) {
      this.telemetryCache.clear();
      return;
    }
    const prefix = project ? `${tenantId}\0${project}` : `${tenantId}\0`;
    for (const key of this.telemetryCache.keys()) {
      if (project ? key === prefix : key.startsWith(prefix)) {
        this.telemetryCache.delete(key);
      }
    }
  }

  private cachedStageTelemetry(
    tenantId: string,
    project: string,
    now: number,
    scopes: Map<string, SharedScopeRecord>,
  ): StageDurationTelemetry[] {
    const key = `${tenantId}\0${project}`;
    const cached = this.telemetryCache.get(key);
    if (cached && now >= cached.computedAt && now - cached.computedAt < STAGE_TELEMETRY_TTL_MS) {
      return cached.data;
    }
    const windowCutoff = new Date(now - SAMPLE_WINDOW_MS).toISOString();
    const recentRuns = this.store.listActiveAndRecentCrewRuns(tenantId, windowCutoff);
    const projectEntries = this.toEntries(recentRuns, tenantId, undefined, scopes).filter(
      (peer) => peer.project === project,
    );
    const data = this.stageTelemetry(projectEntries, now);
    this.telemetryCache.set(key, { computedAt: now, data });
    return data;
  }

  getNow(
    tenantId: string,
    query: MissionControlQuery = {},
    scopes?: ReadonlySet<string>,
  ): MissionControlSnapshot {
    const now = this.clock.now().getTime();
    const sessions = this.sessionLookup(now);
    const cutoff = now - (query.recentHours ?? 24) * HOUR_MS;
    const cutoffIso = new Date(cutoff).toISOString();
    const eligibleScopes = this.sharedScopes(tenantId, query.projectPath, scopes);
    const activeRuns = this.store.listActiveAndRecentCrewRuns(tenantId, cutoffIso);
    const entries = this.toEntries(activeRuns, tenantId, query.projectPath, eligibleScopes);
    const buckets: MissionControlSnapshot['buckets'] = {
      needsAttention: [],
      active: [],
      recentCompleted: [],
      historyCount: 0,
    };
    if (!isSharedTenant(tenantId) && !query.projectPath) {
      buckets.historyCount = this.store.countHistoryCrewRuns(tenantId, cutoffIso);
    } else {
      const historyPage = this.store.listHistoryCrewRuns(tenantId, cutoffIso, {
        limit: Number.MAX_SAFE_INTEGER,
      });
      buckets.historyCount = this.toEntries(
        historyPage.runs,
        tenantId,
        query.projectPath,
        eligibleScopes,
      ).length;
    }
    const live: ContributorPoolNodeView[] = [];
    const samples = new Map<string, StageDurationTelemetry[]>();
    const globalLive = this.store.countLiveCrewWorkers(tenantId);
    for (const entry of entries) {
      const state = this.state(entry.run);
      const bucket = lifecycle(entry.run, state, cutoff);
      if (bucket === 'history') {
        continue;
      }
      const telemetry =
        samples.get(entry.project) ??
        this.cachedStageTelemetry(tenantId, entry.project, now, eligibleScopes);
      samples.set(entry.project, telemetry);
      const result = this.project(entry, state, bucket, telemetry, now, globalLive, sessions);
      live.push(...result.nodes);
      if (result.board.bucket === 'needs_attention') buckets.needsAttention.push(result.board);
      else if (bucket === 'active') buckets.active.push(result.board);
      else buckets.recentCompleted.push(result.board);
    }
    buckets.needsAttention.sort(
      (a, b) =>
        Number(b.ownerNeeded) - Number(a.ownerNeeded) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.runId.localeCompare(b.runId),
    );
    live.push(
      ...this.sharedNodes(
        tenantId,
        eligibleScopes,
        entries.filter(({ run }) => !['done', 'stopped', 'failed'].includes(run.state)),
        now,
        sessions,
      ),
    );
    const visible = [...buckets.needsAttention, ...buckets.active];
    return {
      generatedAt: new Date(now).toISOString(),
      attentionCounts: {
        needsAuthor: countAttention(visible, 'needsAuthor'),
        needsSupervisor: countAttention(visible, 'needsSupervisor'),
        overdue: countAttention(visible, 'overdue'),
        deferred: countAttention(visible, 'deferred'),
        needsTriage: buckets.needsAttention.filter(
          (b) =>
            b.waitReason === 'waiting_on_operator_triage' ||
            b.waitDiagnostic?.verificationWait?.needsTriage === true ||
            !b.attention?.length,
        ).length,
        silentSlots: live
          .flatMap(({ activeAssignments }) => activeAssignments)
          .filter(({ pulse }) => pulse.isSilent).length,
        hibernatingSlots: live.filter(({ state }) => state === 'paused_limit').length,
      },
      buckets,
      contributorPool: live,
    };
  }

  getBoard(tenantId: string, runId: string, scopes?: ReadonlySet<string>): MissionControlBoard {
    const eligibleScopes = this.sharedScopes(tenantId, undefined, scopes);
    const run = this.store.getCrewRun(tenantId, runId);
    const entry = run ? this.toEntries([run], tenantId, undefined, eligibleScopes)[0] : undefined;
    if (!entry) throw new PostboxError('NOT_FOUND', 'run not found');
    const now = this.clock.now().getTime();
    const state = this.state(entry.run);
    const telemetry = this.cachedStageTelemetry(tenantId, entry.project, now, eligibleScopes);
    return this.project(
      entry,
      state,
      lifecycle(entry.run, state, now - 24 * HOUR_MS),
      telemetry,
      now,
      this.store.countLiveCrewWorkers(tenantId),
      this.sessionLookup(now),
    ).board;
  }

  listHistoryRuns(
    tenantId: string,
    query: CrewHistoryQuery = {},
    scopes?: ReadonlySet<string>,
  ): CrewHistoryResponse {
    const now = this.clock.now().getTime();
    const cutoffIso = new Date(now - (query.recentHours ?? 24) * HOUR_MS).toISOString();
    const limit = Math.min(200, Math.max(1, query.limit ?? 50));
    const eligibleScopes = this.sharedScopes(tenantId, query.projectPath, scopes);
    const countsByRun = this.store.getTaskCountsByRun(tenantId);

    const toSummary = (run: CrewRun): HistoryRunSummary => ({
      id: run.id,
      title: displayText(deriveRunTitle(run.brief, run.id), 160),
      state: run.state,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      counts: countsByRun.get(run.id) ?? {
        tasks: 0,
        shipped: 0,
        needsHuman: 0,
        failed: 0,
        blocked: 0,
      },
    });

    if (!isSharedTenant(tenantId) && !query.projectPath) {
      const page = this.store.listHistoryCrewRuns(tenantId, cutoffIso, {
        limit,
        cursor: query.cursor,
      });
      return {
        runs: page.runs.map(toSummary),
        nextCursor: page.nextCursor,
        total: page.total,
      };
    }

    const all = this.store.listHistoryCrewRuns(tenantId, cutoffIso, {
      limit: Number.MAX_SAFE_INTEGER,
    });
    const matched = this.toEntries(all.runs, tenantId, query.projectPath, eligibleScopes).map(
      (entry) => entry.run,
    );
    const total = matched.length;
    let filtered = matched;
    if (query.cursor) {
      const sep = query.cursor.indexOf('|');
      if (sep > 0) {
        const cursorUpdatedAt = query.cursor.slice(0, sep);
        const cursorId = query.cursor.slice(sep + 1);
        filtered = matched.filter(
          (r) =>
            r.updatedAt < cursorUpdatedAt || (r.updatedAt === cursorUpdatedAt && r.id < cursorId),
        );
      }
    }
    const pageRuns = filtered.slice(0, limit);
    const hasMore = filtered.length > limit;
    const last = pageRuns.at(-1);
    return {
      runs: pageRuns.map(toSummary),
      nextCursor: hasMore && last ? `${last.updatedAt}|${last.id}` : null,
      total,
    };
  }

  private sharedScopes(
    tenantId: string,
    projectPath?: string,
    authorized?: ReadonlySet<string>,
  ): Map<string, SharedScopeRecord> {
    const scopes = new Map<string, SharedScopeRecord>();
    if (!isSharedTenant(tenantId)) {
      assertLegacyAccess(this.store, tenantId);
      return scopes;
    }
    if (!authorized || this.shared?.tenantId !== tenantId)
      throw new PostboxError('FORBIDDEN', 'shared Mission Control requires scope authorization');
    for (const scopeId of authorized) {
      const scope = this.store.getSharedScope(tenantId, scopeId);
      if (
        scope?.enabled &&
        (!projectPath ||
          projectPath === `${scope.owner}/${scope.repository}` ||
          projectPath === `shared:${scope.repositoryId}`)
      )
        scopes.set(scopeId, scope);
    }
    return scopes;
  }

  private toEntries(
    runs: readonly CrewRun[],
    tenantId: string,
    projectPath?: string,
    scopes = this.sharedScopes(tenantId, projectPath),
  ): Entry[] {
    const sharedTenant = isSharedTenant(tenantId);
    return runs.flatMap((run): Entry[] => {
      if (!sharedTenant) {
        const project = resolve(run.workingContext.repoPath);
        return !projectPath || resolve(projectPath) === project ? [{ run, project }] : [];
      }
      const shared = this.store.getSharedRun(tenantId, run.id);
      const scope = shared && scopes.get(shared.scopeId);
      if (!scope || !shared) return [];
      const project = `${scope.owner}/${scope.repository}`;
      return [{ run, shared, scope, project }];
    });
  }

  private entries(
    tenantId: string,
    projectPath?: string,
    scopes = this.sharedScopes(tenantId, projectPath),
  ): Entry[] {
    return this.toEntries(this.store.listCrewRuns(tenantId), tenantId, projectPath, scopes);
  }

  private state(run: CrewRun): RunState {
    return run.state === 'paused' &&
      ['provider_quota_hold', 'quota_hibernating'].includes(String(run.summary?.reason))
      ? 'paused_limit'
      : run.state;
  }

  private data({ run, scope, shared }: Entry): RunData {
    const tasks = this.store.listTasks(run.id).filter(({ tenantId }) => tenantId === run.tenantId);
    const reviewsByTask = new Map<string, Review[]>();
    for (const review of this.store.listReviewsForRun(run.id)) {
      if (review.tenantId !== run.tenantId || review.crewRunId !== run.id) continue;
      let list = reviewsByTask.get(review.taskId);
      if (!list) {
        list = [];
        reviewsByTask.set(review.taskId, list);
      }
      list.push(review);
    }
    const reviews = new Map(
      tasks.map((task) => [
        task.id,
        (reviewsByTask.get(task.id) ?? []).sort(
          (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
      ]),
    );
    const shipped = new Set(
      tasks
        .filter((task) =>
          shared && scope
            ? this.shared?.missionControlAccepted(shared, scope, task, reviews.get(task.id) ?? [])
            : isCurrentAttemptShipped(task, reviews.get(task.id) ?? []),
        )
        .map(({ id }) => id),
    );
    const events = this.store
      .listCrewActivity(run.id)
      .filter(({ tenantId }) => run.tenantId === tenantId);
    return { tasks, reviews, shipped, events };
  }

  private stageTelemetry(entries: Entry[], now: number): StageDurationTelemetry[] {
    const samples = new Map<PipelineStage, number[]>();
    const add = (stage: PipelineStage, from: string | undefined, to: string | undefined) => {
      if (!from || !to) return;
      const finish = Date.parse(to);
      const seconds = Math.round((finish - Date.parse(from)) / 1000);
      if (!Number.isFinite(seconds) || seconds < 0 || finish < now - SAMPLE_WINDOW_MS) return;
      const list = samples.get(stage) ?? [];
      list.push(seconds);
      samples.set(stage, list);
    };
    for (const entry of entries) {
      if (Date.parse(entry.run.updatedAt) < now - SAMPLE_WINDOW_MS) continue;
      const { tasks, shipped, reviews, events } = this.data(entry);
      const plan = events.find(({ kind }) => kind === 'plan_submitted');
      add('clarifying', entry.run.createdAt, plan?.createdAt ?? tasks[0]?.createdAt);
      for (const task of tasks.filter(({ id }) => shipped.has(id))) {
        const activity = events
          .filter(({ taskId }) => task.id === taskId)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const claim = activity.filter(({ kind }) => kind === 'task_claimed').at(-1)?.createdAt;
        const done = activity.filter(({ kind }) => kind === 'task_completed').at(-1)?.createdAt;
        const assignments =
          entry.shared?.coordination?.assignments.filter(
            ({ taskId, attempt }) => taskId === task.id && attempt === task.attempt,
          ) ?? [];
        const work = assignments.find(
          ({ kind, state }) => kind === 'work' && state === 'completed',
        );
        const shippedAt = reviews
          .get(task.id)
          ?.find(
            ({ attempt, decision }) => attempt === task.attempt && decision === 'SHIP',
          )?.createdAt;
        add(
          'queued',
          task.attempt === 0 && task.dependsOn.length === 0 ? task.createdAt : undefined,
          claim ?? work?.createdAt,
        );
        add('in_dev', claim ?? work?.createdAt, done ?? work?.updatedAt);
        add('in_review', done ?? work?.updatedAt, shippedAt);
      }
    }
    return pipelineStages.flatMap((stage) => {
      const values = samples.get(stage)?.sort((a, b) => a - b);
      if (!values?.length) return [];
      const middle = Math.floor(values.length / 2);
      return [
        {
          stage,
          sampleCount: values.length,
          medianSeconds: Math.round(
            (values[middle]! + values[Math.floor((values.length - 1) / 2)]!) / 2,
          ),
          p90Seconds: values[Math.ceil(values.length * 0.9) - 1]!,
        },
      ];
    });
  }

  private project(
    entry: Entry,
    state: RunState,
    bucket: RunLifecycleBucket,
    telemetry: StageDurationTelemetry[],
    now: number,
    globalLive: number,
    sessions: SessionLookup,
  ) {
    const { run, shared, scope } = entry;
    const stalled =
      !shared &&
      !['done', 'failed', 'stopped'].includes(run.state) &&
      this.store.listInput('memberHealth', {
        tenantId: run.tenantId,
        runId: run.id,
        index: 'blocked',
        limit: 1,
      })[0]?.value.failure;
    if (stalled) bucket = 'needs_attention';
    const data = this.data(entry);
    const terminal = terminalDisplay(run, data.events);
    const recovery = shared && bucket === 'active' && requiresLeaseRecovery(shared);
    if (
      recovery ||
      (shared &&
        bucket === 'active' &&
        data.tasks.some((task) => task.state === 'failed' || task.state === 'needs_human'))
    )
      bucket = 'needs_attention';
    const waves = topologicalWaves(data.tasks);
    const members = this.store
      .listCrewMembers(run.id)
      .filter(({ tenantId }) => tenantId === run.tenantId);
    const live = members.filter(isLive);
    const byId = new Map(members.map((member) => [member.id, member]));
    const local = shared ? [] : live.map((member) => this.localSlot(run, member, data, now, state));
    const assignments = shared?.coordination?.assignments.filter((a) => a.state === 'active') ?? [];
    const sharedSessions =
      shared && assignments.length
        ? new Map(
            sessions(run.tenantId, shared.scopeId, 'all').map((session) => [
              session.sessionId,
              session,
            ]),
          )
        : undefined;
    const sharedPulses = new Map(
      assignments.map((assignment) => [assignment.assignmentId, this.sharedPulse(assignment, now)]),
    );
    const activity = new Map(
      local.flatMap(({ activeAssignments }) =>
        activeAssignments.map((slot) => [slot.taskId, slot] as const),
      ),
    );
    const records = this.store.listCrewRecords(run.tenantId, run.id);
    const decisionsByTask = new Map<string, number>();
    for (const { taskId } of this.store.listTaskDecisions(run.tenantId, run.id)) {
      if (taskId !== null) decisionsByTask.set(taskId, (decisionsByTask.get(taskId) ?? 0) + 1);
    }
    const currentAttempts = new Map(data.tasks.map(({ id, attempt }) => [id, attempt]));
    const gitByTask = new Map(
      this.store
        .listTaskAttemptGit(run.tenantId, run.id)
        .filter(({ taskId, attempt }) => currentAttempts.get(taskId) === attempt)
        .map((evidence) => [evidence.taskId, evidence]),
    );
    const charterHash = this.store.getRunGitState(run.tenantId, run.id)?.charterSha256;
    const { indicators, byTask } = projectAttention(
      this.store,
      run,
      shared,
      data.tasks,
      data.shipped,
      records,
      now,
    );
    const eligible = this.capabilityHosts(entry, now, sessions);
    const readiness = terminal ? nothingReady : this.readiness(entry, data, records, now);
    const qaWait = qaVerificationWaitForRun(entry, now);
    const verificationWaits: { jobId: string; display: VerificationWaitDisplay }[] = qaWait
      ? [{ jobId: 'qa', display: qaWait }]
      : [];
    const starved: StarvedItem[] = [];
    const cards: MissionControlCard[] = data.tasks.map((task) => {
      const reviews = data.reviews.get(task.id) ?? [];
      const lease = assignments.find(
        (assignment) => assignment.taskId === task.id && assignment.attempt === task.attempt,
      );
      const assignee = byId.get(lease?.memberId ?? task.claimedBy ?? '');
      const session = lease && sharedSessions?.get(lease.sessionId);
      const stage: PipelineStage = data.shipped.has(task.id)
        ? 'delivered'
        : task.state === 'completed'
          ? shared &&
            reviews.some(({ decision, attempt }) => decision === 'SHIP' && attempt === task.attempt)
            ? 'in_qa'
            : 'in_review'
          : isWorking(task)
            ? 'in_dev'
            : 'queued';
      const attention = byTask.get(task.id) ?? [];
      const failureAttention =
        shared && task.state === 'needs_human'
          ? records.find(
              (record) =>
                record.kind === 'blocker' &&
                record.key === `shared-worker-failure:${task.id}:${task.attempt}` &&
                record.payload.sharedWorkerFailure === true,
            )
          : undefined;
      const title = shared?.taskLabels[task.id]?.title ?? deriveRunTitle(task.description, task.id);
      const git = gitByTask.get(task.id);
      const activeRecheck = shared ? activeRecheckForTask(shared, task) : undefined;
      const taskVerificationWait =
        stage === 'delivered' || isWorking(task)
          ? null
          : activeRecheck
            ? reviewVerificationWaitForTask(entry, task, now)
            : stage === 'in_qa'
              ? qaWait
              : stage === 'in_review'
                ? reviewVerificationWaitForTask(entry, task, now)
                : workVerificationWaitForTask(entry, task, now);
      if (taskVerificationWait && stage !== 'in_qa') {
        verificationWaits.push({ jobId: task.id, display: taskVerificationWait });
      }
      const wait = attention[0]
        ? taskVerificationWait
          ? withVerificationWait(inputWait(attention[0]), taskVerificationWait)
          : inputWait(attention[0])
        : this.taskWait(
            entry,
            task,
            stage,
            data,
            live,
            state,
            globalLive,
            now,
            eligible,
            readiness,
            taskVerificationWait,
          );
      const found = wait.waitDiagnostic?.capabilityStarvation;
      if (found) starved.push({ waitReason: wait.waitReason, diagnostic: found });
      return {
        taskId: task.id,
        title: displayText(title, 160),
        description: displayText(task.description, 360),
        stage,
        state: task.state,
        ...(terminal && stage !== 'delivered' ? { displayState: terminal.kind } : {}),
        waveIndex: waves.get(task.id) ?? 1,
        dependsOn: task.dependsOn,
        role: task.role ?? 'worker',
        ...(task.workerHost || task.host ? { host: task.workerHost ?? task.host ?? null } : {}),
        attempt: task.attempt,
        maxAttempts: run.config.reviewIterationCap,
        attention,
        ownerNeeded: attention.some((a) => a.kind === 'needsAuthor'),
        ...wait,
        assignee:
          assignee && isLive(assignee)
            ? {
                actorId: assignee.id,
                githubLogin: null,
                provider: session
                  ? displayText(session.provider, 60)
                  : (roleFor(run, assignee.role)?.provider ?? 'bb'),
                ...(assignee.host ? { host: assignee.host } : {}),
                memberState: assignee.state,
                pulse: lease
                  ? (sharedPulses.get(lease.assignmentId) ?? null)
                  : (activity.get(task.id)?.pulse ?? null),
              }
            : null,
        ...(failureAttention && typeof failureAttention.payload.reason === 'string'
          ? { failureReason: displayText(failureAttention.payload.reason, 512) }
          : shared && task.state === 'failed'
            ? {
                failureReason: workerFailure(
                  shared.coordination?.outcomes.find(
                    (entry) =>
                      entry.taskId === task.id &&
                      entry.attempt === task.attempt &&
                      entry.outcome === 'failed',
                  )?.note,
                ),
              }
            : {}),
        findingsSummary: findings(reviews),
        decisionsCount: decisionsByTask.get(task.id) ?? 0,
        reviewedSha: gitSha(git?.reviewedSha),
        integratedSha: gitSha(git?.integratedSha),
        updatedAt: task.updatedAt,
      };
    });
    const totalWaves = Math.max(0, ...waves.values());
    const remaining = cards.filter(({ stage }) => stage !== 'delivered');
    const currentWave = remaining.length
      ? Math.min(...remaining.map(({ waveIndex }) => waveIndex))
      : totalWaves;
    const stage = cards.length
      ? (remaining.find(({ waveIndex }) => waveIndex === currentWave)?.stage ?? 'delivered')
      : state === 'done'
        ? 'delivered'
        : 'clarifying';
    const horizon = terminal
      ? { calibrating: false, estimatedRemainingSeconds: null, stageTelemetry: telemetry }
      : this.horizon(remaining, telemetry, stage);
    const boardVerificationWait = pickHigherPriorityWait(verificationWaits);
    if (boardVerificationWait?.needsTriage && bucket === 'active') {
      bucket = 'needs_attention';
    }
    const ownerNeeded = indicators.some((a) => a.kind === 'needsAuthor');
    const base: Wait = recovery
      ? diagnostic(
          'waiting_on_operator_triage',
          'Assignment quarantined; verify stop and recover its lease',
        )
      : stalled
        ? diagnostic(
            'waiting_on_operator_triage',
            `Member turn failed: ${stalled.cause}. Inspect Postbox supervision.`,
          )
        : state === 'paused_limit'
          ? diagnostic('quota_hibernating', 'Waiting for provider quota', 'provider_quota_hold')
          : indicators[0]
            ? inputWait(indicators[0])
            : bucket === 'needs_attention'
              ? diagnostic('waiting_on_operator_triage', 'An operator needs to inspect the run')
              : state === 'planning'
                ? diagnostic('waiting_on_planner', 'Waiting for the plan')
                : noWait;
    // Stage-level starvation (planner / QA) on top of what the waiting tasks reported,
    // only while the stage is queued and unclaimed.
    const stageItem = (
      waitReason: BoardWaitReason,
      active: boolean,
      field: 'planningCapabilities' | 'qaCapabilities',
      role: PlacementRole,
    ): StarvedItem | null => {
      if (!active) return null;
      const diagnostic = evaluateCapabilityStarvation(
        stageRequirements(entry, field),
        eligible(role),
      );
      return diagnostic ? { waitReason, diagnostic } : null;
    };
    const starvedItems = [
      ...starved,
      stageItem(
        'waiting_on_planner',
        state === 'planning' && readiness.planning,
        'planningCapabilities',
        'pm',
      ),
      stageItem('waiting_on_qa_slot', readiness.qa, 'qaCapabilities', 'qa'),
    ].filter((item): item is StarvedItem => item !== null);
    const starvation = mergeStarvation(starvedItems.map(({ diagnostic }) => diagnostic));
    // A more urgent wait keeps its own detail but still names what no host advertises.
    const attention =
      Boolean(stalled) ||
      state === 'paused_limit' ||
      indicators.length > 0 ||
      bucket === 'needs_attention';
    const preWait = !starvation
      ? base
      : attention
        ? withStarvation(base, starvation)
        : starvationWait(
            state === 'planning'
              ? 'waiting_on_planner'
              : commonWaitReason(starvedItems.map(({ waitReason }) => waitReason)),
            starvation,
          );
    const wait = !boardVerificationWait
      ? preWait
      : !recovery &&
          !stalled &&
          state !== 'paused_limit' &&
          !indicators.length &&
          (boardVerificationWait.needsTriage || !starvation)
        ? starvation
          ? withStarvation(verificationWaitResult(boardVerificationWait), starvation)
          : verificationWaitResult(boardVerificationWait)
        : withVerificationWait(preWait, boardVerificationWait);
    const projectedIssueNumber = shared?.projection?.parentIssueNumber;
    const issueNumber = validIssueNumber(projectedIssueNumber) ? projectedIssueNumber : null;
    const issueMetadata =
      shared && scope ? cachedIssueMetadata(this.store, shared, scope) : undefined;
    const activePulses = shared
      ? [...sharedPulses.values()]
      : local.flatMap(({ activeAssignments }) => activeAssignments.map(({ pulse }) => pulse));
    const tokenUsage = sumTokenUsage([
      readTokenUsage(run.summary?.tokenUsage),
      ...activePulses.map((pulse) => pulse.tokenUsage),
    ]);
    const crossCrew =
      shared?.tenantId === run.tenantId &&
      shared.runId === run.id &&
      scope?.tenantId === run.tenantId &&
      scope.scopeId === shared.scopeId
        ? buildCrossCrewSummary(this.store, shared, now)
        : undefined;
    const board: MissionControlBoard = {
      runId: run.id,
      sourceKind: shared ? 'shared_github' : 'local_crew',
      title: displayText(deriveRunTitle(run.brief, run.id), 160),
      brief: displayText(run.brief, 500),
      state,
      ...(terminal && { terminal }),
      bucket,
      stage,
      ownerNeeded,
      attention: indicators,
      ...wait,
      currentWave,
      totalWaves,
      horizon,
      counts: {
        totalTasks: cards.length,
        shippedTasks: data.shipped.size,
        activeTasks: terminal
          ? 0
          : cards.filter(
              ({ stage }) => stage === 'in_dev' || stage === 'in_review' || stage === 'in_qa',
            ).length,
        blockedTasks: terminal
          ? 0
          : cards.filter(({ state }) => state === 'blocked' || state === 'needs_human').length,
        needsAuthorTasks: countAttention(cards, 'needsAuthor'),
        needsSupervisorTasks: countAttention(cards, 'needsSupervisor'),
        deferredTasks: countAttention(cards, 'deferred'),
        overdueTasks: countAttention(cards, 'overdue'),
        needsTriageTasks: terminal
          ? 0
          : cards.filter(
              ({ attention, state, waitDiagnostic }) =>
                !attention?.length &&
                (state === 'needs_human' ||
                  state === 'failed' ||
                  waitDiagnostic?.verificationWait?.needsTriage === true),
            ).length,
      },
      github: scope
        ? {
            repo: entry.project,
            issueNumber,
            ...(issueMetadata && { issueMetadata }),
            issueUrl: issueNumber
              ? `https://github.com/${encodeURIComponent(scope.owner)}/${encodeURIComponent(scope.repository)}/issues/${issueNumber}`
              : null,
            prNumber: null,
            prUrl: null,
          }
        : null,
      tasks: cards,
      activeMembersCount: live.length,
      historicalMembersCount: members.length - live.length,
      ...(tokenUsage && { tokenUsage }),
      ...(crossCrew && { crossCrew }),
      charterSha256: charterHash?.length === 64 ? gitSha(charterHash) : null,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
    return { board, nodes: local };
  }

  /**
   * Online, non-draining hosts permitted for a role, resolved once per run
   * projection. Draining sessions stay visible in `sharedNodes()` but never
   * count as capacity here.
   */
  private capabilityHosts(entry: Entry, now: number, lookup: SessionLookup): EligibleHosts {
    const sessions = entry.shared ? lookup(entry.run.tenantId, entry.shared.scopeId, 'active') : [];
    const cache = new Map<PlacementRole, PlacementHostCandidate[]>();
    return (role) => {
      let hosts = cache.get(role);
      if (!hosts) {
        hosts = onlineEligibleHostsForRole(sessions, role, now);
        cache.set(role, hosts);
      }
      return hosts;
    };
  }

  /**
   * Mirrors `capabilityStarvation()` in `shared.ts`, so Mission Control reports
   * starvation exactly for the items the shared scheduler would hand out:
   * planning only while `planningState` is `queued`; work only for a ready or
   * blocked task held by no live work lease, no open question, no pending
   * change request, and whose prerequisites (every sibling for the integration
   * task) are accepted; review only for an unaccepted current attempt that
   * published a source digest and holds no live review lease; QA only while
   * `in_qa` with no live lease for the current attempt and integration SHA.
   * Acceptance is the scheduler's own (`missionControlAccepted`).
   */
  private readiness(
    entry: Entry,
    data: RunData,
    records: readonly CrewChangeRecord[],
    now: number,
  ): Readiness {
    const { run, shared } = entry;
    if (!shared) return localCrewReadiness;
    if (['done', 'failed', 'stopped'].includes(run.state) || shared.reconciliation?.blocked)
      return nothingReady;
    const assignments = shared.coordination?.assignments ?? [];
    const leased = (kind: SharedAssignmentKind, matches: (a: SharedAssignmentRecord) => boolean) =>
      assignments.some((a) => a.kind === kind && matches(a) && ownsLease(a, now));
    const changeHeld = changeHeldTaskIds(records);
    return {
      planning: shared.planningState === 'queued' && !questionBlocks(shared),
      qa:
        shared.qaState === 'in_qa' &&
        !leased(
          'qa',
          (a) =>
            a.attempt === shared.qaAttempt &&
            a.reviewedIntegrationSha === shared.reviewedIntegrationSha,
        ),
      work: (task) =>
        (task.state === 'ready' || task.state === 'blocked') &&
        !leased('work', (a) => a.taskId === task.id && a.attempt === task.attempt) &&
        !questionBlocks(shared, task.id) &&
        !changeHeld.has(task.id) &&
        (shared.taskLabels[task.id]?.integration
          ? data.tasks.filter((other) => other.id !== task.id).map(({ id }) => id)
          : task.dependsOn
        ).every((id) => data.shipped.has(id)),
      review: (task) =>
        task.state === 'completed' &&
        !data.shipped.has(task.id) &&
        !questionBlocks(shared, task.id) &&
        Boolean(completedOutcome(shared, task)?.sourceDigest) &&
        !leased('review', (a) => a.taskId === task.id && a.attempt === task.attempt),
    };
  }

  /**
   * The specialist-host notice when no online eligible host advertises every tag
   * a ready, unclaimed item requires, else undefined so the generic slot wait stands.
   */
  private starvation(
    waitReason: BoardWaitReason,
    required: string[],
    role: PlacementRole,
    eligible: EligibleHosts,
  ): Wait | undefined {
    const found = evaluateCapabilityStarvation(required, eligible(role));
    return found ? starvationWait(waitReason, found) : undefined;
  }

  private taskWait(
    entry: Entry,
    task: Task,
    stage: PipelineStage,
    data: RunData,
    live: CrewMember[],
    state: RunState,
    globalLive: number,
    now: number,
    eligible: EligibleHosts,
    readiness: Readiness,
    verificationWait: VerificationWaitDisplay | null = null,
  ): Wait {
    const { run, shared } = entry;
    if (state === 'stopped' || stage === 'delivered' || isWorking(task)) return noWait;
    if (task.state === 'failed' || task.state === 'needs_human' || state === 'paused') {
      const base = diagnostic(
        'waiting_on_operator_triage',
        'An operator needs to inspect the task',
      );
      return verificationWait ? withVerificationWait(base, verificationWait) : base;
    }
    const dependencyIds = task.dependsOn.filter((id) => !data.shipped.has(id));
    if (dependencyIds.length) {
      const base: Wait = {
        waitReason: 'waiting_on_dependencies',
        waitDiagnostic: {
          code: 'waiting_dependencies',
          detail: `Waiting for ${dependencyIds.join(', ')}`,
          dependencyIds,
        },
      };
      return verificationWait ? withVerificationWait(base, verificationWait) : base;
    }
    // Starvation is only reported while the stage is unclaimed; a claimed stage
    // keeps its generic wait even if the claiming host goes on to drain.
    if (stage === 'in_qa') {
      const starved = readiness.qa
        ? this.starvation(
            'waiting_on_qa_slot',
            stageRequirements(entry, 'qaCapabilities'),
            'qa',
            eligible,
          )
        : undefined;
      if (verificationWait) {
        return combineVerificationWaitWithStarvation(starved, verificationWait);
      }
      return (
        starved ?? diagnostic('waiting_on_qa_slot', 'Waiting for verified checks and integration')
      );
    }
    if (stage === 'in_review') {
      const starved = readiness.review(task)
        ? this.starvation(
            'waiting_on_reviewer_slot',
            taskRequirements(task, entry, 'review'),
            'reviewer',
            eligible,
          )
        : undefined;
      if (verificationWait) {
        return combineVerificationWaitWithStarvation(starved, verificationWait);
      }
      return starved ?? diagnostic('waiting_on_reviewer_slot', 'Waiting for a reviewer');
    }
    if (verificationWait?.needsTriage) {
      const starved = readiness.work(task)
        ? this.starvation(
            'waiting_on_worker_slot',
            taskRequirements(task, entry, 'work'),
            'dev',
            eligible,
          )
        : undefined;
      return combineVerificationWaitWithStarvation(starved, verificationWait);
    }
    if (state === 'paused_limit') {
      const base = diagnostic(
        'quota_hibernating',
        'Waiting for provider quota',
        'provider_quota_hold',
      );
      return verificationWait ? withVerificationWait(base, verificationWait) : base;
    }
    const summary = run.summary;
    if (
      typeof summary?.availableMemoryMb === 'number' &&
      typeof summary.minimumMemoryMb === 'number' &&
      summary.availableMemoryMb < summary.minimumMemoryMb
    ) {
      const base = diagnostic(
        'memory_pressure',
        `${summary.availableMemoryMb} MB < ${summary.minimumMemoryMb} MB`,
        'low_host_memory',
      );
      return verificationWait ? withVerificationWait(base, verificationWait) : base;
    }
    const affinity: Task & { preferredActorId?: unknown; affinityUntil?: unknown } = task;
    const preferred = affinity.preferredActorId;
    const expiry =
      typeof affinity.affinityUntil === 'string' ? Date.parse(affinity.affinityUntil) : NaN;
    const busy = new Set(data.tasks.filter(isWorking).map(({ claimedBy }) => claimedBy));
    if (
      typeof preferred === 'string' &&
      expiry > now &&
      live.some(({ id }) => id === preferred) &&
      !busy.has(preferred)
    ) {
      const remainingSeconds = Math.ceil((expiry - now) / 1000);
      {
        const base: Wait = {
          waitReason: 'waiting_on_worker_slot',
          waitDiagnostic: {
            code: 'rework_affinity_hold',
            detail: `Preferred worker ${preferred} has ${remainingSeconds}s to claim`,
            preferredActorId: preferred,
            remainingSeconds,
          },
        };
        return verificationWait ? withVerificationWait(base, verificationWait) : base;
      }
    }
    // A specialist task nobody online can claim waits on the host, not a slot.
    const starved = readiness.work(task)
      ? this.starvation(
          'waiting_on_worker_slot',
          taskRequirements(task, entry, 'work'),
          'dev',
          eligible,
        )
      : undefined;
    if (verificationWait) {
      return starved
        ? withVerificationWait(starved, verificationWait)
        : verificationWaitResult(verificationWait);
    }
    if (starved) return starved;
    const workers = live.filter(
      ({ role }) => role === 'worker' || roleFor(run, role)?.kind === 'worker',
    );
    const available = workers.some(
      ({ id, role }) => role === (task.role ?? 'worker') && !busy.has(id),
    );
    const cap = run.config.workerConcurrency;
    if (available || shared)
      return diagnostic('waiting_on_worker_slot', 'Waiting for a worker to claim the task');
    if (globalLive >= this.config.maxWorkers)
      return diagnostic(
        'waiting_on_worker_slot',
        `${globalLive} of ${this.config.maxWorkers} global member slots in use`,
        'global_member_cap',
      );
    if (workers.length >= cap)
      return diagnostic(
        'waiting_on_worker_slot',
        `${workers.length} of ${cap} project worker slots in use`,
        'run_parallel_cap',
      );
    return diagnostic('waiting_on_worker_slot', 'Waiting for a worker with the required role');
  }

  private horizon(remaining: Card[], telemetry: StageDurationTelemetry[], stage: PipelineStage) {
    if (stage === 'delivered')
      return { calibrating: false, estimatedRemainingSeconds: 0, stageTelemetry: telemetry };
    const medians = new Map(
      telemetry
        .filter(({ sampleCount }) => sampleCount >= 3)
        .map(({ stage, medianSeconds }) => [stage, medianSeconds]),
    );
    const paths = new Map<string, number>();
    let calibrating = !remaining.length;
    for (const task of [...remaining].sort((a, b) => a.waveIndex - b.waveIndex)) {
      const stages = pipelineStages
        .slice(pipelineStages.indexOf(task.stage), pipelineStages.indexOf('delivered'))
        .filter((candidate) => candidate !== 'in_qa' || task.stage === 'in_qa');
      const elapsed = stages.map((candidate) => medians.get(candidate));
      if (elapsed.some((seconds) => seconds == null)) calibrating = true;
      const seconds = elapsed.reduce<number>((sum, duration) => sum + (duration ?? 0), 0);
      const prerequisites = task.dependsOn.map((id) => paths.get(id) ?? 0);
      paths.set(task.taskId, seconds + Math.max(0, ...prerequisites));
    }
    return {
      calibrating,
      estimatedRemainingSeconds: calibrating ? null : Math.max(0, ...paths.values()),
      stageTelemetry: telemetry,
    };
  }

  private localSlot(
    run: CrewRun,
    member: CrewMember,
    data: RunData,
    now: number,
    state: RunState,
  ): ContributorPoolNodeView {
    const report = this.presence.getPulse(run.tenantId, member.id, now);
    const latest = data.events
      .filter(({ actorId }) => actorId === member.id)
      .map(({ createdAt }) => createdAt)
      .sort()
      .at(-1);
    const lastProgressAt =
      [report.lastProgressAt, latest]
        .filter((at): at is string => Boolean(at))
        .sort()
        .at(-1) ?? null;
    const pulse = pulseAt(
      report.phase,
      report.summary ?? member.currentActivity,
      lastProgressAt,
      now,
      report,
    );
    const task = data.tasks.find((item) => item.claimedBy === member.id && isWorking(item));
    const model =
      roleFor(run, member.role)?.model ??
      run.config.models[member.role as keyof CrewRun['config']['models']];
    const assignment =
      task !== undefined ||
      (member.role === 'planner' && state === 'planning') ||
      report.phase === 'reviewing';
    const provider = roleFor(run, member.role)?.provider ?? 'bb';
    const quotaStates = this.quotaStates(run.tenantId, member.id);
    return {
      nodeId: member.id,
      userId: member.id,
      githubLogin: null,
      hostLabel: 'BB',
      providers: providerId(provider),
      roles: [member.role],
      busySlots: assignment ? 1 : 0,
      maxSlots: 1,
      ramAvailableMb: null,
      state:
        state === 'paused_limit' || quotaPaused(quotaStates, provider) ? 'paused_limit' : 'online',
      quotaStates,
      activeAssignments: assignment
        ? [
            {
              runId: run.id,
              taskId: task?.id ?? null,
              role: member.role,
              pulse,
              ...(model ? { model: displayText(model, 100) } : {}),
            },
          ]
        : [],
      lastHeartbeatAt: member.lastHeartbeatAt ?? member.createdAt,
    };
  }

  private quotaStates(tenantId: string, nodeId: string): QuotaWindowState[] {
    return this.store.listSlotQuotaStates(tenantId, nodeId).flatMap((quota) => {
      const updatedAt = isoTimestamp(quota.updatedAt);
      if (!updatedAt) return [];
      return [
        {
          provider: quota.provider,
          state: quota.state,
          utilizationPct: Number.isFinite(quota.utilizationPct) ? quota.utilizationPct : null,
          resetsAt: isoTimestamp(quota.resetsAt),
          reason: quota.reason ? displayText(quota.reason, 120) : null,
          updatedAt,
        },
      ];
    });
  }

  private sharedPulse(assignment: SharedAssignmentRecord, now: number): SlotProgressPulse {
    const deadline = Date.parse(assignment.noProgressDeadlineAt);
    const window = this.config.shared?.leasePolicy?.noProgressMs ?? 900_000;
    const progressAt = Number.isFinite(deadline)
      ? new Date(deadline - window).toISOString()
      : assignment.createdAt;
    const progress = assignment.progress;
    return pulseAt(
      progress?.phase ?? 'idle',
      progress?.summary ?? null,
      progress?.lastProgressAt ?? progressAt,
      now,
      progress,
    );
  }

  private sharedNodes(
    tenantId: string,
    scopes: ReadonlyMap<string, SharedScopeRecord>,
    entries: Entry[],
    now: number,
    lookup: SessionLookup,
  ): ContributorPoolNodeView[] {
    if (!scopes.size) return [];
    const sessions = [...scopes.keys()].flatMap((scopeId) => lookup(tenantId, scopeId, 'all'));
    const byId = new Map(sessions.map((session) => [session.sessionId, session]));
    const assignments = new Map<string, Slot[]>();
    for (const { shared } of entries) {
      for (const assignment of shared?.coordination?.assignments ?? []) {
        if (assignment.state !== 'active') continue;
        const session = byId.get(assignment.sessionId);
        if (!session || session.scopeId !== shared?.scopeId) continue;
        const list = assignments.get(session.sessionId) ?? [];
        list.push({
          runId: assignment.runId,
          taskId: assignment.taskId ?? null,
          role:
            assignment.kind === 'review'
              ? 'reviewer'
              : assignment.kind === 'planning'
                ? 'planner'
                : 'worker',
          pulse: this.sharedPulse(assignment, now),
        });
        assignments.set(session.sessionId, list);
      }
    }
    return sessions.flatMap((session): ContributorPoolNodeView[] => {
      if (session.status === 'fenced') return [];
      const activeAssignments = assignments.get(session.sessionId) ?? [];
      const expired = Date.parse(session.expiresAt) <= now;
      if (expired && !activeAssignments.length) return [];
      const quotaStates = this.quotaStates(tenantId, session.sessionId);
      return [
        {
          nodeId: session.sessionId,
          userId: displayText(session.userId, 80),
          githubLogin: null,
          hostLabel: displayText(session.hostId, 80),
          providers: providerId(session.provider),
          roles: session.roles,
          busySlots: activeAssignments.length,
          maxSlots: session.maxConcurrent,
          ramAvailableMb: null,
          state:
            session.status === 'suspect' || expired
              ? 'suspect'
              : session.activity === 'draining'
                ? 'draining'
                : quotaPaused(quotaStates, session.provider)
                  ? 'paused_limit'
                  : 'online',
          quotaStates,
          activeAssignments,
          lastHeartbeatAt: session.updatedAt,
        },
      ];
    });
  }

  getStats(tenantId: string, { projectPath }: CrewStatsQuery = {}): CrewStatsResponse {
    const entries = this.entries(tenantId, projectPath);
    let shippedTasks = 0;
    let reviewRounds = 0;
    let stepBackCount = 0;
    let allRounds = 0;
    const reasons = new Map<string, number>();
    const pairs = new Map<
      string,
      {
        workerRole: string;
        workerModel: string | null;
        reviewerRole: string;
        reviewerModel: string | null;
        shippedTasks: number;
        reviewRounds: number;
      }
    >();
    for (const entry of entries) {
      const { run } = entry;
      if (run.state === 'paused' || run.state === 'failed') {
        const reason =
          typeof run.summary?.reason === 'string'
            ? displayText(run.summary.reason.split(':')[0]!, 80)
            : run.state;
        reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
      }
      const { tasks, reviews, shipped, events } = this.data(entry);
      const members = this.store.listCrewMembers(run.id);
      for (const task of tasks) {
        const rounds = reviews.get(task.id) ?? [];
        allRounds += rounds.length;
        stepBackCount += rounds.filter(({ decision }) => decision === 'MAJOR_RETHINK').length;
        if (!shipped.has(task.id)) continue;
        shippedTasks++;
        reviewRounds += rounds.length;
        const review = events
          .filter(({ taskId, kind }) => taskId === task.id && kind === 'review')
          .at(-1);
        const workerRole = task.role ?? 'worker';
        const reviewerRole = members.find(({ id }) => id === review?.actorId)?.role ?? 'reviewer';
        const modelFor = (role: string, fallback?: string) => {
          const model = roleFor(run, role)?.model ?? fallback;
          return model ? displayText(model, 100) : null;
        };
        const workerModel = modelFor(workerRole, run.config.models.worker);
        const reviewerModel = modelFor(reviewerRole, run.config.models.reviewer);
        const key = JSON.stringify([workerRole, workerModel, reviewerRole, reviewerModel]);
        const pair = pairs.get(key) ?? {
          workerRole,
          workerModel,
          reviewerRole,
          reviewerModel,
          shippedTasks: 0,
          reviewRounds: 0,
        };
        pair.shippedTasks++;
        pair.reviewRounds += rounds.length;
        pairs.set(key, pair);
      }
    }
    return {
      totalRuns: entries.length,
      shippedTasks,
      meanReviewRoundsPerShippedTask: shippedTasks ? reviewRounds / shippedTasks : 0,
      stepBackCount,
      stepBackRate: allRounds ? stepBackCount / allRounds : 0,
      reviewRoundsByModelPair: [...pairs.values()].map(({ reviewRounds: rounds, ...pair }) => ({
        ...pair,
        meanReviewRounds: rounds / pair.shippedTasks,
      })),
      reasons: [...reasons.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    };
  }
}
