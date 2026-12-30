/**
 * Canonical shared domain contracts for Wave 1–4 (specs 033–050).
 *
 * Step 0 & Wave 2–4 Spine: freezes cross-track wire & store interfaces so parallel
 * crews import identical types without colliding on shared files.
 */

import type { CrewMemberState, CrewRunState } from './types';

// ---------------------------------------------------------------------------
// Pipeline Stages, Lifecycles & Attention Routing (038, 041, 043, 045, 049)
// ---------------------------------------------------------------------------

/** Normalized team pipeline stages across local BB and shared GitHub runs. */
export type PipelineStage =
  'clarifying' | 'queued' | 'in_dev' | 'in_review' | 'in_qa' | 'delivered';

/** Non-vanishing Mission Control run list buckets (043 FR-002). */
export type RunLifecycleBucket = 'needs_attention' | 'active' | 'recent_completed' | 'history';

/** Machine-readable reason why a run, task, or contributor slot is waiting (041, 043, 040). */
export type WaitReason =
  | 'none'
  | 'waiting_on_planner'
  | 'waiting_on_github_author'
  | 'waiting_on_operator_triage'
  | 'waiting_on_dependencies'
  | 'waiting_on_peer_pact'
  | 'waiting_on_peer_run'
  | 'waiting_on_worker_slot'
  | 'waiting_on_reviewer_slot'
  | 'waiting_on_qa_slot'
  | 'quota_hibernating'
  | 'memory_pressure'
  | 'integration_conflict'
  | 'silent_member';

/** Micro-progress phase reported by active member/runner heartbeats (043 FR-004). */
export type SlotProgressPhase =
  'idle' | 'reading' | 'editing' | 'testing' | 'reviewing' | 'pushing';

/** Normalized, secret-free step categories emitted by native provider telemetry (049). */
export type SanitizedStepCategory =
  'reading' | 'searching' | 'editing' | 'testing' | 'git' | 'subagent' | 'reviewing' | 'thinking';

/** Sanitized micro-step entry retained in a bounded per-turn ring buffer (049 FR-001). */
export interface SanitizedStepEvent {
  index: number;
  category: SanitizedStepCategory;
  label: string;
  startedAt: string;
  durationMs: number | null;
}

/** Cumulative token and API-equivalent cost burn extracted from provider streams (049 FR-002). */
export interface TurnTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
}

/** Live progress + silence telemetry attached to an active slot or member (041, 043, 049). */
export interface SlotProgressPulse {
  phase: SlotProgressPhase;
  summary: string | null;
  lastProgressAt: string | null;
  silentSeconds: number;
  isSilent: boolean;
  waitReason: WaitReason;
  recentSteps?: SanitizedStepEvent[];
  stepCount?: number;
  activeSubagents?: number;
  tokenUsage?: TurnTokenUsage | null;
}

// ---------------------------------------------------------------------------
// Calibrated Verdicts, Diff Red-Flags & Decision Ledger (034, 036, 037, 048)
// ---------------------------------------------------------------------------

/** Calibrated finding severities (034): P1 blocks, in-diff lean P2 blocks, P3 advisory. */
export type FindingSeverity = 'P1' | 'P2' | 'P3';

export type ReviewFindingClass = 'security' | 'data_loss' | 'auth' | 'standard';

export type ReviewFindingDisposition = 'blocking' | 'advisory' | 'deferred';

export interface ReviewFinding {
  id: string;
  severity: FindingSeverity;
  filePath: string | null;
  line: number | null;
  inDiff: boolean;
  title: string;
  detail: string;
  /** Non-deferrable risk class in Step-Back A-Rounds (034 FR-001/FR-006). */
  class?: ReviewFindingClass | null;
  /** Evaluated blocking vs deferred/advisory disposition on recorded reviews (034). */
  disposition?: ReviewFindingDisposition;
  /** Required by anti-bloat rule when a P2 proposes adding code/abstractions (034). */
  deleteOrSimplifyTarget?: string | null;
  /** Populated when promoted or carried from a deterministic 037/048 RED FLAG check. */
  sourceRedFlagCode?: RedFlagCode | null;
}

export type RedFlagCode =
  | 'SKIPPED_OR_FOCUSED_TEST'
  | 'TYPE_OR_LINT_SUPPRESSION'
  | 'EMPTY_CATCH_OR_SWALLOWED_ERROR'
  | 'NEW_SOURCE_WITHOUT_TESTS'
  | 'SUSPECTED_SECRET_LITERAL'
  | 'SECRET_LEAK_DETECTED'
  | 'UNSAFE_CLOSURE_KEYWORD'
  | 'CUSTOM_QUALITY_CHECK_WARNING';

export interface RedFlagAdvisory {
  code: RedFlagCode;
  filePath: string;
  line: number | null;
  snippet: string;
  explanation: string;
}

/** Class A: breaking/architecture, Class B: tactical default, Class C: product/UX scope (036). */
export type DecisionClass = 'A' | 'B' | 'C';

export interface TaskDecisionRecord {
  id: string;
  tenantId: string;
  crewRunId: string;
  taskId: string | null;
  decisionClass: DecisionClass;
  question: string;
  choice: string;
  rationale: string;
  alternativesRejected: string[];
  decidedBy: string;
  createdAt: string;
}

/** Alias used by Wave 2 decision-ledger callers (036, 045). */
export type TaskDecisionEntry = TaskDecisionRecord;

// ---------------------------------------------------------------------------
// Worktree Git Guards, Asymmetric Sessions, Quota & Runner Pool (033, 035, 040, 044)
// ---------------------------------------------------------------------------

export type ProviderDriverId = 'claude-code' | 'codex' | 'bb' | 'claudexor' | 'glm' | 'kimi';

export type SessionReusePolicy = 'sticky_rework' | 'fresh_per_attempt';

export interface PeerGitPreparation {
  depId: string;
  satisfiedSha: string;
  expectedIntegrationSha: string;
  state: 'prepared' | 'confirmed' | 'conflict';
  integratedSha?: string;
  conflictingPaths?: string[];
  updatedAt: string;
}

export interface RunGitState {
  crewRunId: string;
  tenantId: string;
  baseBranch: string;
  baseSha: string;
  integrationBranch: string;
  integrationSha: string;
  peerPreparations?: PeerGitPreparation[];
  updatedAt: string;
}

export interface TaskAttemptGitRecord {
  crewRunId: string;
  tenantId: string;
  taskId: string;
  attempt: number;
  baseSha: string;
  reviewedSha: string | null;
  integratedSha: string | null;
  rescueRef: string | null;
  updatedAt: string;
}

export type ContributorNodeState =
  'online' | 'paused_limit' | 'memory_throttled' | 'suspect' | 'draining' | 'offline';

export interface QuotaWindowState {
  provider: ProviderDriverId;
  state: 'ok' | 'soft_throttle' | 'paused_limit';
  utilizationPct: number | null;
  resetsAt: string | null;
  reason: string | null;
  updatedAt: string;
}

export interface PoolInvite {
  inviteId: string;
  tenantId: string;
  codeHash: string;
  repoScope: string;
  allowedRoles: Array<'pm' | 'dev' | 'reviewer' | 'qa'>;
  /** Optional host/platform capability ceiling (e.g. `macos`, `xcode`, `linux`); undefined allows any non-reserved capability tag. */
  allowedCapabilities?: string[];
  maxSlotsCeiling: number;
  expiresAt: string;
  maxUses: number;
  usedCount: number;
  createdByActorId: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface ContributorPoolNodeView {
  nodeId: string;
  userId: string;
  githubLogin: string | null;
  hostLabel: string;
  providers: ProviderDriverId[];
  roles: string[];
  capabilities?: string[];
  busySlots: number;
  maxSlots: number;
  ramAvailableMb: number | null;
  state: ContributorNodeState;
  quotaStates: QuotaWindowState[];
  activeAssignments: Array<{
    runId: string;
    taskId: string | null;
    role: string;
    pulse: SlotProgressPulse;
  }>;
  lastHeartbeatAt: string;
}

// ---------------------------------------------------------------------------
// Layered Charter & Preflight Intake Gate (038, 039)
// ---------------------------------------------------------------------------

export type CharterMergeDirective = 'replace' | 'append' | 'skip';

export interface CharterSectionSummary {
  key: string;
  byteLength: number;
  sourceLayer: 'factory' | 'stack' | 'project';
  directive: CharterMergeDirective;
}

export interface CharterBundle {
  charterSha256: string;
  totalBytes: number;
  maxBytes: number;
  stackName: string | null;
  renderedMarkdown: string;
  topSectionsByBytes: CharterSectionSummary[];
}

export interface PreflightIssueCheck {
  code: string;
  severity: 'blocking' | 'warning';
  section: string | null;
  message: string;
}

export interface PreflightGateResult {
  passed: boolean;
  ownerNeeded: boolean;
  checks: PreflightIssueCheck[];
  charterSha256: string | null;
  estimatedTaskCount: number | null;
}

// ---------------------------------------------------------------------------
// Unified Mission Control Read Projections (041, 043, 049)
// ---------------------------------------------------------------------------

export interface StageDurationTelemetry {
  stage: PipelineStage;
  sampleCount: number;
  medianSeconds: number | null;
  p90Seconds: number | null;
}

export type BoardWaitReason =
  WaitReason | 'waiting_on_supervisor' | 'input_deferred' | 'input_overdue';
export interface BoardAttention {
  kind: 'needsAuthor' | 'needsSupervisor' | 'deferred' | 'overdue';
  reason: 'technical' | 'owner_decision' | 'approval';
  deferredUntil?: string;
}

export interface BoardTaskCardView {
  taskId: string;
  title: string;
  description: string;
  stage: PipelineStage;
  state: string;
  /** Terminal display overlay for unfinished work; never a persisted task state. */
  displayState?: 'stopped' | 'cancelled';
  waveIndex: number;
  dependsOn: string[];
  role: string | null;
  host?: string | null;
  attempt: number;
  maxAttempts: number;
  ownerNeeded: boolean;
  attention?: BoardAttention[];
  waitReason: BoardWaitReason;
  assignee: {
    actorId: string;
    githubLogin: string | null;
    provider: string | null;
    host?: string | null;
    memberState: CrewMemberState;
    pulse: SlotProgressPulse | null;
  } | null;
  failureReason?: string;
  findingsSummary: { p1: number; p2: number; p3: number };
  decisionsCount: number;
  reviewedSha: string | null;
  integratedSha: string | null;
  updatedAt: string;
}

export interface RunBoardProjection {
  runId: string;
  sourceKind: 'local_crew' | 'shared_github';
  title: string;
  brief: string;
  state: CrewRunState | 'paused_limit';
  /**
   * Derived from the summary and cancellation activity, never written back to the run.
   * Older records without cancellation activity use updatedAt as a last-known time.
   */
  terminal?: {
    kind: 'stopped' | 'cancelled';
    reason: string | null;
    at: string;
    timestampSource: 'cancellation_activity' | 'run_updated_at';
  };
  bucket: RunLifecycleBucket;
  stage: PipelineStage;
  ownerNeeded: boolean;
  attention?: BoardAttention[];
  waitReason: BoardWaitReason;
  currentWave: number;
  totalWaves: number;
  horizon: {
    calibrating: boolean;
    estimatedRemainingSeconds: number | null;
    stageTelemetry: StageDurationTelemetry[];
  };
  counts: {
    totalTasks: number;
    shippedTasks: number;
    activeTasks: number;
    blockedTasks: number;
    needsAuthorTasks: number;
    needsSupervisorTasks?: number;
    deferredTasks?: number;
    overdueTasks?: number;
    needsTriageTasks: number;
  };
  github: {
    repo: string | null;
    issueNumber: number | null;
    issueUrl: string | null;
    prNumber: number | null;
    prUrl: string | null;
  } | null;
  tasks: BoardTaskCardView[];
  activeMembersCount: number;
  historicalMembersCount: number;
  charterSha256: string | null;
  tokenUsage?: TurnTokenUsage | null;
  createdAt: string;
  updatedAt: string;
}

export interface MissionControlSnapshot {
  generatedAt: string;
  attentionCounts: {
    needsAuthor: number;
    needsSupervisor?: number;
    deferred?: number;
    overdue?: number;
    needsTriage: number;
    silentSlots: number;
    hibernatingSlots: number;
  };
  buckets: {
    needsAttention: RunBoardProjection[];
    active: RunBoardProjection[];
    recentCompleted: RunBoardProjection[];
    historyCount: number;
  };
  contributorPool: ContributorPoolNodeView[];
}
