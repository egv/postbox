import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { VERIFICATION_STAGES, isValidCapabilityTag } from '../domain/placement-rules';
import {
  ASSERTION_FAILURE_REASONS,
  UNAVAILABLE_VERIFICATION_REASONS,
  UNKNOWN_VERIFICATION_REASONS,
  isAssertionFailureReason,
} from '../domain/verification';
import type { PipelineStage, SanitizedStepCategory, WaitReason } from '../domain/wave1-types';
import { MAX_RECENT_STEPS } from '../domain/step-telemetry';
import { MAX_ISSUE_BODY_EXCERPT_LENGTH, MAX_ISSUE_TITLE_LENGTH } from '../domain/issue-metadata';

export const pipelineStages = [
  'clarifying',
  'queued',
  'in_dev',
  'in_review',
  'in_qa',
  'delivered',
] as const satisfies readonly PipelineStage[];

function literals<const T extends string>(values: readonly T[]) {
  return Type.Union(values.map((value) => Type.Literal(value)));
}
const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const count = Type.Integer({ minimum: 0 });
const stage = literals(pipelineStages);

export const GENERIC_VERIFICATION_CAPABILITY = 'required verification capability';
export const MAX_VERIFICATION_WAIT_AGE_SECONDS = 31_536_000;
export const MAX_VERIFICATION_REPLACEMENTS = 100;
export const VERIFICATION_WAIT_REASONS = [
  ...ASSERTION_FAILURE_REASONS,
  ...UNAVAILABLE_VERIFICATION_REASONS,
  ...UNKNOWN_VERIFICATION_REASONS,
  'awaiting_verification',
  'suspect_lease',
  'replacement_exhausted',
] as const;
export const VERIFICATION_WAIT_ATTENTION = [
  'waiting',
  'timed_escalation',
  'exhausted',
  'suspect_ownership',
  'assertion_failed',
] as const;
export const VERIFICATION_WAIT_ESCALATIONS = [
  'none',
  'timed_wait',
  'replacement_exhausted',
  'manual_triage',
] as const;
export const VERIFICATION_WAIT_NEXT_ACTIONS = [
  'wait_for_capable_runner',
  'inspect_timed_wait',
  'inspect_exhausted_verification',
  'inspect_suspect_ownership',
  'review_assertion_failure',
] as const;

export type VerificationWaitReason = (typeof VERIFICATION_WAIT_REASONS)[number];
export type VerificationWaitAttention = (typeof VERIFICATION_WAIT_ATTENTION)[number];
export type VerificationWaitEscalation = (typeof VERIFICATION_WAIT_ESCALATIONS)[number];
export type VerificationWaitNextAction = (typeof VERIFICATION_WAIT_NEXT_ACTIONS)[number];

export const VerificationWaitDiagnosticSchema = Type.Object(
  {
    stage: literals(VERIFICATION_STAGES),
    capability: Type.String({ minLength: 1, maxLength: 64 }),
    ageSeconds: Type.Optional(
      Type.Integer({ minimum: 0, maximum: MAX_VERIFICATION_WAIT_AGE_SECONDS }),
    ),
    replacementsUsed: Type.Optional(
      Type.Integer({ minimum: 0, maximum: MAX_VERIFICATION_REPLACEMENTS }),
    ),
    maxReplacements: Type.Optional(
      Type.Integer({ minimum: 0, maximum: MAX_VERIFICATION_REPLACEMENTS }),
    ),
    reason: literals(VERIFICATION_WAIT_REASONS),
    attention: literals(VERIFICATION_WAIT_ATTENTION),
    needsTriage: Type.Boolean(),
    escalation: literals(VERIFICATION_WAIT_ESCALATIONS),
    nextAction: literals(VERIFICATION_WAIT_NEXT_ACTIONS),
  },
  { additionalProperties: false },
);
export type VerificationWaitDiagnostic = Static<typeof VerificationWaitDiagnosticSchema>;

const SENSITIVE_CAPABILITY_PATTERN =
  /(?:bearer|password|secret|credential|tok_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|akia)/i;
const SK_SECRET_PREFIX_PATTERN = /(?:^|[:._-])sk-/i;
const OPAQUE_TOKEN_SEGMENT_PATTERN = /[A-Za-z0-9_-]{24,}/;

function hasWhitespaceOrControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(value);
}

export function isSafeVerificationCapabilityDisplay(value: unknown): value is string {
  if (value === GENERIC_VERIFICATION_CAPABILITY) return true;
  if (!isValidCapabilityTag(value)) return false;
  if (
    value.includes('/') ||
    value.includes('..') ||
    value.includes('://') ||
    hasWhitespaceOrControlChar(value) ||
    SENSITIVE_CAPABILITY_PATTERN.test(value) ||
    SK_SECRET_PREFIX_PATTERN.test(value) ||
    OPAQUE_TOKEN_SEGMENT_PATTERN.test(value)
  ) {
    return false;
  }
  return true;
}

export function isValidVerificationWaitDiagnostic(
  value: unknown,
): value is VerificationWaitDiagnostic {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (!Value.Check(VerificationWaitDiagnosticSchema, value)) return false;
  if (!isSafeVerificationCapabilityDisplay(value.capability)) return false;

  const { replacementsUsed, maxReplacements } = value;
  if (
    replacementsUsed !== undefined &&
    maxReplacements !== undefined &&
    replacementsUsed > maxReplacements
  ) {
    return false;
  }

  const assertionFailure = isAssertionFailureReason(value.reason);
  switch (value.attention) {
    case 'waiting':
      return (
        value.needsTriage === false &&
        value.escalation === 'none' &&
        value.nextAction === 'wait_for_capable_runner' &&
        !assertionFailure &&
        value.reason !== 'suspect_lease' &&
        value.reason !== 'replacement_exhausted'
      );
    case 'timed_escalation':
      return (
        value.needsTriage === true &&
        value.escalation === 'timed_wait' &&
        value.nextAction === 'inspect_timed_wait' &&
        !assertionFailure &&
        value.reason !== 'suspect_lease'
      );
    case 'exhausted':
      if (
        value.needsTriage !== true ||
        (value.escalation !== 'replacement_exhausted' && value.escalation !== 'manual_triage') ||
        value.nextAction !== 'inspect_exhausted_verification' ||
        assertionFailure ||
        value.reason === 'suspect_lease'
      ) {
        return false;
      }
      if (
        value.escalation === 'replacement_exhausted' &&
        replacementsUsed !== undefined &&
        maxReplacements !== undefined &&
        replacementsUsed !== maxReplacements
      ) {
        return false;
      }
      return true;
    case 'suspect_ownership':
      return (
        value.needsTriage === true &&
        value.escalation === 'none' &&
        value.nextAction === 'inspect_suspect_ownership' &&
        !assertionFailure &&
        value.reason !== 'replacement_exhausted'
      );
    case 'assertion_failed':
      return (
        value.needsTriage === true &&
        value.escalation === 'none' &&
        value.nextAction === 'review_assertion_failure' &&
        assertionFailure
      );
  }
}

const waitReasons = [
  'none',
  'waiting_on_planner',
  'waiting_on_github_author',
  'waiting_on_operator_triage',
  'waiting_on_dependencies',
  'waiting_on_peer_pact',
  'waiting_on_peer_run',
  'waiting_on_worker_slot',
  'waiting_on_reviewer_slot',
  'waiting_on_qa_slot',
  'quota_hibernating',
  'memory_pressure',
  'integration_conflict',
  'silent_member',
] as const satisfies readonly WaitReason[];
const waitReason = literals(waitReasons);
const boardWaitReasons = [
  ...waitReasons,
  'waiting_on_supervisor',
  'input_deferred',
  'input_overdue',
] as const;
const boardWaitReason = literals(boardWaitReasons);
const attention = Type.Optional(
  Type.Array(
    Type.Object({
      kind: literals(['needsAuthor', 'needsSupervisor', 'deferred', 'overdue']),
      reason: literals(['technical', 'owner_decision', 'approval']),
      deferredUntil: Type.Optional(Type.String()),
    }),
  ),
);
const memberState = literals(['spawning', 'active', 'dead', 'finished']);
const provider = literals(['claude-code', 'codex', 'bb', 'claudexor', 'glm', 'kimi']);
const waitCode = literals([
  ...boardWaitReasons,
  'waiting_dependencies',
  'rework_affinity_hold',
  'run_parallel_cap',
  'global_member_cap',
  'low_host_memory',
  'provider_quota_hold',
  'awaiting_owner_input',
]);
const waitDiagnostic = Type.Object({
  code: waitCode,
  detail: Type.String(),
  dependencyIds: Type.Optional(Type.Array(Type.String())),
  preferredActorId: Type.Optional(Type.String()),
  remainingSeconds: Type.Optional(count),
  verificationWait: Type.Optional(VerificationWaitDiagnosticSchema),
});
export type WaitDiagnostic = Static<typeof waitDiagnostic>;

const sanitizedStepCategory = literals([
  'reading',
  'searching',
  'editing',
  'testing',
  'git',
  'subagent',
  'reviewing',
  'thinking',
] as const satisfies readonly SanitizedStepCategory[]);
export const SanitizedStepEventSchema = Type.Object({
  index: count,
  category: sanitizedStepCategory,
  label: Type.String(),
  startedAt: Type.String(),
  durationMs: nullable(count),
});
export const TurnTokenUsageSchema = Type.Object({
  inputTokens: count,
  cachedInputTokens: count,
  outputTokens: count,
  totalTokens: count,
  estimatedCostUsd: nullable(Type.Number({ minimum: 0 })),
});
const slotPulse = Type.Object({
  phase: literals(['idle', 'reading', 'editing', 'testing', 'reviewing', 'pushing']),
  summary: nullable(Type.String()),
  lastProgressAt: nullable(Type.String()),
  silentSeconds: count,
  isSilent: Type.Boolean(),
  waitReason,
  recentSteps: Type.Optional(Type.Array(SanitizedStepEventSchema, { maxItems: MAX_RECENT_STEPS })),
  stepCount: Type.Optional(count),
  activeSubagents: Type.Optional(count),
  tokenUsage: Type.Optional(nullable(TurnTokenUsageSchema)),
});
const stageDuration = Type.Object({
  stage,
  sampleCount: count,
  medianSeconds: nullable(count),
  p90Seconds: nullable(count),
});
const boardTaskCard = Type.Object({
  taskId: Type.String(),
  title: Type.String(),
  description: Type.String(),
  stage,
  state: Type.String(),
  // Display overlay only; the native task state and pipeline stage remain unchanged.
  displayState: Type.Optional(literals(['stopped', 'cancelled'])),
  waveIndex: count,
  dependsOn: Type.Array(Type.String()),
  role: nullable(Type.String()),
  host: Type.Optional(nullable(Type.String())),
  attempt: count,
  maxAttempts: count,
  ownerNeeded: Type.Boolean(),
  attention,
  waitReason: boardWaitReason,
  waitDiagnostic: Type.Optional(waitDiagnostic),
  assignee: nullable(
    Type.Object({
      actorId: Type.String(),
      githubLogin: nullable(Type.String()),
      provider: nullable(Type.String()),
      host: Type.Optional(nullable(Type.String())),
      memberState,
      pulse: nullable(slotPulse),
    }),
  ),
  failureReason: Type.Optional(Type.String({ maxLength: 512 })),
  findingsSummary: Type.Object({ p1: count, p2: count, p3: count }),
  decisionsCount: count,
  reviewedSha: nullable(Type.String()),
  integratedSha: nullable(Type.String()),
  updatedAt: Type.String(),
});

/** Per-run display budgets; IDs and paths are rejected, never truncated. */
export const CROSS_CREW_SUMMARY_LIMITS = {
  entries: 50,
  paths: 20,
  identifierLength: 128,
  pathLength: 240,
} as const;
const crossCrewIdentifier = Type.String({
  minLength: 1,
  maxLength: CROSS_CREW_SUMMARY_LIMITS.identifierLength,
  pattern: '^(?!.*\\.\\.)[A-Za-z0-9][A-Za-z0-9._:-]*(?![\\s\\S])',
});
const crossCrewTimestamp = Type.String({
  minLength: 24,
  maxLength: 24,
  pattern:
    '^\\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])T(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d\\.\\d{3}Z(?![\\s\\S])',
});
const crossCrewPath = Type.String({
  minLength: 1,
  maxLength: CROSS_CREW_SUMMARY_LIMITS.pathLength,
  pattern:
    '^(?!\\.{1,2}(?:/|$))(?!.*/\\.{1,2}(?:/|$))[A-Za-z0-9_@.-]+(?:/[A-Za-z0-9_@.-]+)*(?![\\s\\S])',
});
export const ISSUE_METADATA_LIMITS = {
  titleLength: MAX_ISSUE_TITLE_LENGTH,
  labels: 20,
  labelLength: 64,
  bodyExcerptLength: MAX_ISSUE_BODY_EXCERPT_LENGTH,
  urlLength: 512,
  repoLength: 140,
} as const;
const issueNumber = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const repositoryName = Type.String({
  maxLength: ISSUE_METADATA_LIMITS.repoLength,
  pattern: '^[A-Za-z0-9][A-Za-z0-9-]{0,38}/(?!\\.\\.?$)[A-Za-z0-9_.-]{1,100}(?![\\s\\S])',
});

/** Display-only cached fields; repository identity and refresh scheduling stay in storage. */
export const IssueMetadataSchema = Type.Object(
  {
    issueNumber,
    title: Type.String({ minLength: 1, maxLength: ISSUE_METADATA_LIMITS.titleLength }),
    state: literals(['open', 'closed']),
    htmlUrl: Type.String({ minLength: 1, maxLength: ISSUE_METADATA_LIMITS.urlLength }),
    labels: Type.Array(
      Type.String({ minLength: 1, maxLength: ISSUE_METADATA_LIMITS.labelLength }),
      {
        maxItems: ISSUE_METADATA_LIMITS.labels,
        uniqueItems: true,
      },
    ),
    bodyExcerpt: Type.String({ maxLength: ISSUE_METADATA_LIMITS.bodyExcerptLength }),
    fetchedAt: crossCrewTimestamp,
  },
  { additionalProperties: false },
);
export type IssueMetadataPreview = Static<typeof IssueMetadataSchema>;

/** Web disclosure independently authorizes runId before exposing internal navigation. */
export const CrossCrewPeerDisplaySchema = Type.Object(
  {
    runId: Type.Optional(crossCrewIdentifier),
    repo: Type.Optional(repositoryName),
    issueNumber: Type.Optional(issueNumber),
    issueUrl: Type.Optional(
      Type.String({ minLength: 1, maxLength: ISSUE_METADATA_LIMITS.urlLength }),
    ),
    issueMetadata: Type.Optional(IssueMetadataSchema),
  },
  { additionalProperties: false },
);
export type CrossCrewPeerDisplay = Static<typeof CrossCrewPeerDisplaySchema>;

/** Counts cover the full validated ledger, before either dependency display budget. */
export const CrossCrewDependencyGroupSchema = Type.Object(
  {
    peerRunId: crossCrewIdentifier,
    direction: literals(['upstream', 'downstream']),
    gitMode: literals(['wait_only', 'rebase_onto_peer']),
    state: literals(['waiting', 'satisfied', 'upstream_failed']),
    // Distinct dependent task IDs; rows without a task never contribute to this count.
    dependentTaskCount: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    runWideDependencyCount: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    peerDisplay: Type.Optional(CrossCrewPeerDisplaySchema),
  },
  { additionalProperties: false },
);
export type CrossCrewDependencyGroup = Static<typeof CrossCrewDependencyGroupSchema>;

export const CrossCrewSummarySchema = Type.Object(
  {
    pacts: Type.Array(
      Type.Object(
        {
          pactId: crossCrewIdentifier,
          kind: literals(['sequence', 'deduplicate', 'partition', 'shared_contract', 'escalate']),
          state: literals([
            'proposed',
            'countered',
            'accepted',
            'rejected',
            'escalated',
            'superseded',
          ]),
          round: Type.Union([Type.Literal(1), Type.Literal(2)]),
          peerRunId: crossCrewIdentifier,
          peerDisplay: Type.Optional(CrossCrewPeerDisplaySchema),
          expiresAt: crossCrewTimestamp,
        },
        { additionalProperties: false },
      ),
      { maxItems: CROSS_CREW_SUMMARY_LIMITS.entries },
    ),
    dependencies: Type.Array(
      Type.Object(
        {
          depId: crossCrewIdentifier,
          direction: literals(['upstream', 'downstream']),
          peerRunId: crossCrewIdentifier,
          peerDisplay: Type.Optional(CrossCrewPeerDisplaySchema),
          gitMode: literals(['wait_only', 'rebase_onto_peer']),
          state: literals(['waiting', 'satisfied', 'upstream_failed']),
        },
        { additionalProperties: false },
      ),
      { maxItems: CROSS_CREW_SUMMARY_LIMITS.entries },
    ),
    // Optional so stored projections and clients that only know depId rows remain valid.
    dependencyGroups: Type.Optional(
      Type.Array(CrossCrewDependencyGroupSchema, { maxItems: CROSS_CREW_SUMMARY_LIMITS.entries }),
    ),
    conflictWarnings: Type.Array(
      Type.Object(
        {
          peerRunId: crossCrewIdentifier,
          peerDisplay: Type.Optional(CrossCrewPeerDisplaySchema),
          // A valid conflict remains visible when every path is withheld.
          paths: Type.Array(crossCrewPath, {
            maxItems: CROSS_CREW_SUMMARY_LIMITS.paths,
            uniqueItems: true,
          }),
          reportedAt: crossCrewTimestamp,
        },
        { additionalProperties: false },
      ),
      { maxItems: CROSS_CREW_SUMMARY_LIMITS.entries },
    ),
  },
  { additionalProperties: false },
);
export type CrossCrewSummary = Static<typeof CrossCrewSummarySchema>;

/**
 * Optional for older clients/records. Cancellation activity supplies the stop time when
 * present; legacy records and other stop reasons fall back to the run's updatedAt.
 * The fallback is a last-known update, not proof of an exact stop time.
 */
export const RunTerminalDisplaySchema = Type.Object({
  kind: literals(['stopped', 'cancelled']),
  reason: nullable(Type.String({ maxLength: 240 })),
  at: Type.String(),
  timestampSource: literals(['cancellation_activity', 'run_updated_at']),
});

export const RunBoardProjectionSchema = Type.Object({
  runId: Type.String(),
  sourceKind: literals(['local_crew', 'shared_github']),
  title: Type.String(),
  brief: Type.String(),
  state: literals([
    'planning',
    'executing',
    'reviewing',
    'paused',
    'paused_limit',
    'done',
    'stopped',
    'failed',
  ]),
  terminal: Type.Optional(RunTerminalDisplaySchema),
  bucket: literals(['needs_attention', 'active', 'recent_completed', 'history']),
  stage,
  ownerNeeded: Type.Boolean(),
  attention,
  waitReason: boardWaitReason,
  waitDiagnostic: Type.Optional(waitDiagnostic),
  currentWave: count,
  totalWaves: count,
  horizon: Type.Object({
    calibrating: Type.Boolean(),
    estimatedRemainingSeconds: nullable(count),
    stageTelemetry: Type.Array(stageDuration),
  }),
  counts: Type.Object({
    totalTasks: count,
    shippedTasks: count,
    activeTasks: count,
    blockedTasks: count,
    needsAuthorTasks: count,
    needsSupervisorTasks: Type.Optional(count),
    deferredTasks: Type.Optional(count),
    overdueTasks: Type.Optional(count),
    needsTriageTasks: count,
  }),
  github: nullable(
    Type.Object({
      repo: nullable(Type.String()),
      issueNumber: nullable(count),
      issueUrl: nullable(Type.String()),
      issueMetadata: Type.Optional(IssueMetadataSchema),
      prNumber: nullable(count),
      prUrl: nullable(Type.String()),
    }),
  ),
  tasks: Type.Array(boardTaskCard),
  activeMembersCount: count,
  historicalMembersCount: count,
  tokenUsage: Type.Optional(nullable(TurnTokenUsageSchema)),
  crossCrew: Type.Optional(CrossCrewSummarySchema),
  charterSha256: nullable(Type.String()),
  createdAt: Type.String(),
  updatedAt: Type.String(),
});
export type CrewBoardResponse = Static<typeof RunBoardProjectionSchema>;

const contributor = Type.Object({
  nodeId: Type.String(),
  userId: Type.String(),
  githubLogin: nullable(Type.String()),
  hostLabel: Type.String(),
  providers: Type.Array(provider),
  roles: Type.Array(Type.String()),
  busySlots: count,
  maxSlots: count,
  ramAvailableMb: nullable(count),
  state: literals(['online', 'paused_limit', 'memory_throttled', 'suspect', 'draining', 'offline']),
  quotaStates: Type.Array(
    Type.Object({
      provider,
      state: literals(['ok', 'soft_throttle', 'paused_limit']),
      utilizationPct: nullable(Type.Number()),
      resetsAt: nullable(Type.String()),
      reason: nullable(Type.String()),
      updatedAt: Type.String(),
    }),
  ),
  activeAssignments: Type.Array(
    Type.Object({
      runId: Type.String(),
      taskId: nullable(Type.String()),
      role: Type.String(),
      model: Type.Optional(Type.String()),
      pulse: slotPulse,
    }),
  ),
  lastHeartbeatAt: Type.String(),
});

export const MissionControlSnapshotSchema = Type.Object({
  generatedAt: Type.String(),
  attentionCounts: Type.Object({
    needsAuthor: count,
    needsSupervisor: Type.Optional(count),
    overdue: Type.Optional(count),
    deferred: Type.Optional(count),
    needsTriage: count,
    silentSlots: count,
    hibernatingSlots: count,
  }),
  buckets: Type.Object({
    needsAttention: Type.Array(RunBoardProjectionSchema),
    active: Type.Array(RunBoardProjectionSchema),
    recentCompleted: Type.Array(RunBoardProjectionSchema),
    historyCount: count,
  }),
  contributorPool: Type.Array(contributor),
});
export type MissionControlResponse = Static<typeof MissionControlSnapshotSchema>;

export const CrewStatsResponseSchema = Type.Object({
  totalRuns: count,
  shippedTasks: count,
  meanReviewRoundsPerShippedTask: Type.Number({ minimum: 0 }),
  stepBackCount: count,
  stepBackRate: Type.Number({ minimum: 0 }),
  reviewRoundsByModelPair: Type.Array(
    Type.Object({
      workerRole: Type.String(),
      workerModel: nullable(Type.String()),
      reviewerRole: Type.String(),
      reviewerModel: nullable(Type.String()),
      shippedTasks: count,
      meanReviewRounds: Type.Number({ minimum: 0 }),
    }),
  ),
  reasons: Type.Array(Type.Object({ reason: Type.String(), count })),
});
export type CrewStatsResponse = Static<typeof CrewStatsResponseSchema>;

const projectPath = Type.Optional(Type.String({ minLength: 1, maxLength: 4096 }));
export const MissionControlQuerySchema = Type.Object(
  {
    projectPath,
    recentHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })),
  },
  { additionalProperties: false },
);
export type MissionControlQuery = Static<typeof MissionControlQuerySchema>;
export const CrewStatsQuerySchema = Type.Object({ projectPath }, { additionalProperties: false });
export type CrewStatsQuery = Static<typeof CrewStatsQuerySchema>;
export const MissionControlBoardParams = Type.Object({ id: Type.String({ minLength: 1 }) });
export const MissionControlBoardToolSchema = Type.Object(
  {
    crewRunId: MissionControlBoardParams.properties.id,
  },
  { additionalProperties: false },
);

export const CrewHistoryQuerySchema = Type.Object(
  {
    projectPath,
    recentHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  },
  { additionalProperties: false },
);
export type CrewHistoryQuery = Static<typeof CrewHistoryQuerySchema>;

export const HistoryRunSummarySchema = Type.Object({
  id: Type.String(),
  title: Type.String(),
  state: Type.Union([
    Type.Literal('planning'),
    Type.Literal('executing'),
    Type.Literal('reviewing'),
    Type.Literal('paused'),
    Type.Literal('done'),
    Type.Literal('stopped'),
    Type.Literal('failed'),
  ]),
  createdAt: Type.String(),
  updatedAt: Type.String(),
  counts: Type.Object({
    tasks: count,
    shipped: count,
    needsHuman: count,
    failed: count,
    blocked: count,
  }),
});
export type HistoryRunSummary = Static<typeof HistoryRunSummarySchema>;

export const CrewHistoryResponseSchema = Type.Object({
  runs: Type.Array(HistoryRunSummarySchema),
  nextCursor: nullable(Type.String()),
  total: count,
});
export type CrewHistoryResponse = Static<typeof CrewHistoryResponseSchema>;
