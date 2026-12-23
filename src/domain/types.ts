import type { ConsultationConfig } from '../../specs/031-advisor-council/schemas';
import type { RoleModelCandidate } from './model-failover';
import type {
  ApprovedVerificationCheckPin,
  CapabilityStarvationDiagnostic,
  EffectivePolicyContext,
  EffectiveVerificationPolicy,
  PlacementConfig,
  PlacementMatch,
  PlacementRole,
  PlacementRule,
  StageCheckEvaluationInput,
  VerificationStage,
} from './placement-rules';
import type { ReviewFinding } from './wave1-types';
/**
 * Entity types (the persisted domain model from data-model.md). Fields use
 * camelCase in code; the SQLite store maps them to snake_case columns.
 * Timestamps are ISO-8601 UTC strings.
 */

export {
  type ApprovedVerificationCheckPin,
  type CapabilityStarvationDiagnostic,
  type EffectivePolicyContext,
  type EffectiveVerificationPolicy,
  type PlacementConfig,
  type PlacementMatch,
  type PlacementRole,
  type PlacementRule,
  type StageCheckEvaluationInput,
  type VerificationStage,
};

export const DEFAULT_TENANT = 'default';

export type ActorKind = 'agent' | 'human';
export type MessageType = 'message' | 'request' | 'reply' | 'event';
export type DestKind = 'actor' | 'topic';
export type DeliveryState = 'pending' | 'acknowledged' | 'aged_out';

export interface Tenant {
  id: string;
  name: string;
  createdAt: string;
}

export interface Actor {
  id: string;
  tenantId: string;
  displayName: string;
  kind: ActorKind;
  createdAt: string;
}

export interface Credential {
  id: string;
  tenantId: string;
  actorId: string;
  tokenHash: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface Message {
  id: string;
  tenantId: string;
  correlationId: string;
  senderActorId: string;
  destKind: DestKind;
  dest: string;
  type: MessageType;
  body: unknown;
  headers: Record<string, unknown> | null;
  idempotencyKey: string | null;
  replyDeadline: string | null;
  createdAt: string;
}

export interface Delivery {
  id: string;
  tenantId: string;
  messageId: string;
  recipientActorId: string;
  state: DeliveryState;
  createdAt: string;
  ackedAt: string | null;
}

export type ReservationState = 'held' | 'released';

export interface Topic {
  id: string;
  tenantId: string;
  name: string;
  createdAt: string;
}

export interface Subscription {
  id: string;
  tenantId: string;
  topicId: string;
  actorId: string;
  createdAt: string;
}

export type CrewRunState =
  'planning' | 'executing' | 'reviewing' | 'paused' | 'done' | 'stopped' | 'failed';
export type CrewRole = 'planner' | 'worker' | 'reviewer';
export type CrewMemberState = 'spawning' | 'active' | 'dead' | 'finished';

/**
 * The orchestration behavior a role plugs into: a coordinator plans the run,
 * a worker claims and executes tasks, a reviewer judges completed work.
 */
export type RoleKind = 'coordinator' | 'worker' | 'reviewer';

/**
 * A per-tenant, editable role definition (feature 006). Built-in roles
 * (planner/worker/reviewer) are seeded from the current briefs and are editable
 * but not deletable; custom roles are worker- or reviewer-kind variants with
 * their own prompt and pinned model.
 */
export interface RoleDefinition {
  /** Safe slug identifying the role (e.g. "planner", "security-reviewer"). */
  key: string;
  /** Human-readable name for the settings UI. */
  label: string;
  /** The orchestration behavior this role plugs into. */
  kind: RoleKind;
  /** Short description shown to the planner when assigning tasks. */
  description: string;
  /** The agent brief template (run/brief/context interpolated at spawn). */
  prompt: string;
  /** Model pinned for this role, or null to use the run/default model. */
  model: string | null;
  /**
   * Capability tags (safe-token slugs, deduped) the planner reasons over when
   * choosing the best-fit role for a task (feature 007). Empty array is valid;
   * the engine never scores or matches these — selection is the planner's.
   */
  tags: string[];
  /**
   * Reasoning level id the model lists (e.g. low/medium/high/xhigh/max), passed
   * through to `bb thread spawn --reasoning-level`. Optional; set per role via
   * `.postbox/crew.yaml`. Undefined (the default) leaves the model's own default.
   */
  reasoningLevel?: string;
  /**
   * bb provider id (e.g. `codex`, `claude-code`) the member is spawned on, so one
   * crew can mix providers. Passed to `bb thread spawn --provider`. Optional; set
   * per role via `.postbox/crew.yaml`. Undefined uses bb's remembered provider.
   */
  provider?: string;
  /** Ordered alternatives to the primary provider/model during a quota pause. */
  fallbacks?: RoleModelCandidate[];
  /**
   * BB execution host id or machine name (e.g. `host_ajja5ehcxs`,
   * `Gennady’s MacBook Pro`) passed to `bb thread spawn --host`. Optional; set
   * per role globally or via `.postbox/crew.yaml`. Undefined runs on the run's
   * default host.
   */
  host?: string;
}

/**
 * Per-project settings keyed by the canonical repo path (feature 009). A run's
 * `workingContext.repoPath` canonicalizes to `projectPath`, and the project
 * carries its own knobs — initially just `maxParallelWorkers`, with room to grow
 * (e.g. default models). `maxParallelWorkers === null` means "use the global
 * default"; the scope is "global" when no row exists at all.
 */
export interface ProjectSettings {
  tenantId: string;
  /** Canonical repo path (absolute, symlinks resolved) — the project key. */
  projectPath: string;
  /** Per-project worker fan-out cap, or null to fall back to the global default. */
  maxParallelWorkers: number | null;
}

/**
 * A single role override from `.postbox/crew.yaml` (feature 010). Only the fields
 * present are applied over the matching global role (patch, not replace); a key
 * naming a new role adds a custom role (which must then carry a `kind`). `model`
 * may be explicitly `null`/empty to clear a pinned model. The engine never scores
 * `tags` — they only inform the planner (007).
 */
export interface RolePatch {
  label?: string;
  kind?: RoleKind;
  description?: string;
  prompt?: string;
  model?: string | null;
  tags?: string[];
  reasoningLevel?: string;
  provider?: string;
  /** A supplied list replaces the global list. An empty list clears it. */
  fallbacks?: RoleModelCandidate[];
  host?: string;
}

export interface CrewGateConfig {
  requireSpecSections?: string[];
  requireCleanSharedCheckout?: boolean;
  analystRole?: string;
  strictIssueSections?: boolean;
}

export interface CrewQualityCheckConfig {
  command: string[];
  reportJsonPath?: string;
  timeoutMs?: number;
  allowRepoQualityCommands?: boolean;
}

/**
 * The parsed-and-validated shape of a repo's `.postbox/crew.yaml` (feature 010).
 * It is the single per-project source of truth: the engine reads it at crew
 * start and the Settings UI writes it. `maxParallelWorkers` is a top-level
 * project knob (absent = use the global default); `roles` maps a role key to its
 * override. An empty object means "no project config" — identical to today.
 */
export interface CrewFileConfig {
  consultations?: ConsultationConfig;
  maxParallelWorkers?: number;
  roles?: Record<string, RolePatch>;
  stacks?: string[];
  gate?: CrewGateConfig;
  qualityCheck?: CrewQualityCheckConfig;
  allowRepoQualityCommands?: boolean;
  /**
   * Declarative label/path -> capability placement rules (feature 056 FR-002).
   * When present, rule capabilities are unioned onto matching tasks' and the QA
   * stage's `requiredCapabilities` at admission, plan submission, and QA
   * scheduling, so only specialist runners advertising them can claim the work.
   * Absent = no automatic placement (today's behavior).
   */
  placement?: PlacementConfig;
}

/** The built-in role keys and their kinds; these roles cannot be deleted. */
export const BUILTIN_ROLE_KEYS: Record<string, RoleKind> = {
  planner: 'coordinator',
  worker: 'worker',
  reviewer: 'reviewer',
};

export interface CrewRunConfig {
  mode: 'autonomous' | 'single_wave';
  workerConcurrency: number;
  reviewIterationCap: number;
  models: { planner?: string; worker?: string; reviewer?: string };
  /**
   * The run's effective role roster (feature 010 FR-001/FR-005): the global roles
   * overlaid by the repo's `.postbox/crew.yaml`, resolved once at crew start and
   * carried here so orchestration never re-reads the file per task. Absent on runs
   * created before this field existed — callers fall back to the global roster.
   */
  roles?: RoleDefinition[];
  qualityCheck?: CrewQualityCheckConfig;
  allowRepoQualityCommands?: boolean;
}

/** A BB project repository source registered on a specific execution host. */
export interface ProjectHostSource {
  hostId: string;
  hostName?: string;
  repoPath: string;
  isDefault?: boolean;
}

export interface CrewWorkingContext {
  repoPath: string;
  baseBranch?: string;
  isolation: 'shared' | 'worktree';
  /** bb project id for the spawn (`bb thread spawn --project`). Resolved at start
   *  from the calling thread or the repo path; `bb thread spawn` requires it. */
  bbProject?: string;
  /** Default BB host id when the project has no local checkout on the engine host. */
  defaultHost?: string;
  /** Registered BB host sources on `bbProject`, used to validate & route `host`. */
  projectHosts?: ProjectHostSource[];
}

export interface CrewRun {
  id: string;
  tenantId: string;
  brief: string;
  territory?: string[];
  territoryUpdated?: boolean;
  workingContext: CrewWorkingContext;
  config: CrewRunConfig;
  state: CrewRunState;
  summary: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface CrewMember {
  id: string;
  tenantId: string;
  crewRunId: string;
  /**
   * The role key this member fills: a built-in slot (`planner`/`worker`/
   * `reviewer`) or a custom role key. The orchestration slot it plugs into is
   * derived from the role definition's {@link RoleKind} (feature 006 FR-005).
   */
  role: string;
  bbThreadId: string | null;
  /** Target BB host id/name this member was placed on, when host-scoped. */
  host?: string | null;
  /** BB environment id this member runs in (captured from `bb thread spawn --json`). */
  environmentId?: string | null;
  state: CrewMemberState;
  lastHeartbeatAt: string | null;
  currentActivity: string | null;
  createdAt: string;
}

/** Append-only request, blocker, decision or amendment and its durable idempotent result. */
export interface CrewChangeRecord {
  tenantId: string;
  crewRunId: string;
  kind:
    | 'blocker'
    | 'request'
    | 'decision'
    | 'amendment'
    | 'retry'
    | 'review_recovery'
    | 'review_recovery_resolution'
    | 'review_recovery_dispatch'
    | 'stepback'
    | 'quality_report'
    | 'child_result'
    | 'embedded_capacity'
    | 'verification_recheck';
  key: string;
  payload: Record<string, unknown>;
  result: Record<string, unknown>;
}

export interface Task {
  id: string;
  tenantId: string;
  crewRunId: string;
  description: string;
  dependsOn: string[];
  /** The role key this task is tagged for; null/undefined = plain worker. */
  role?: string;
  /** Target BB host id for this task (from task.host or role.host); undefined = default host. */
  host?: string;
  /** BB host where the active/completed worker attempt executed. */
  workerHost?: string;
  /** BB worktree environment id created/used by the worker attempt, shared with its reviewer. */
  workerEnvironmentId?: string;
  state: 'blocked' | 'ready' | 'claimed' | 'in_progress' | 'completed' | 'failed' | 'needs_human';
  claimedBy: string | null;
  attempt: number;
  createdAt: string;
  updatedAt: string;
}

export interface Review {
  id: string;
  tenantId: string;
  crewRunId: string;
  taskId: string;
  attempt: number;
  decision: 'SHIP' | 'NEEDS_WORK' | 'MAJOR_RETHINK';
  feedback: string;
  findings?: ReviewFinding[];
  createdAt: string;
}

export type CrewActivityKind =
  | 'territory_overlap'
  | 'run_started'
  | 'member_joined'
  | 'plan_submitted'
  | 'task_claimed'
  | 'task_completed'
  | 'task_failed'
  | 'task_reopened'
  | 'review'
  | 'stepback'
  | 'stepback_followup_created'
  | 'quality_advisory'
  | 'guidance'
  | 'run_paused'
  | 'run_resumed'
  | 'run_cancelled'
  | 'member_dead'
  | 'run_complete';

/**
 * An append-only, human-readable entry in a crew run's activity timeline — the
 * data behind the panel's conversation view. One is recorded at each meaningful
 * transition so the run reads top-to-bottom like a group chat (feature 004).
 */
export interface CrewActivityEvent {
  id: string;
  tenantId: string;
  crewRunId: string;
  kind: CrewActivityKind;
  /** The member/operator who caused it, or null for system events. */
  actorId: string | null;
  /** planner | worker | reviewer | operator | system — for display + grouping. */
  role: string | null;
  /** The task this concerns, when applicable. */
  taskId: string | null;
  /** A ready-to-render sentence, e.g. "claimed task impl". */
  summary: string;
  /** Longer free text (review feedback, guidance, brief), when applicable. */
  detail: string | null;
  createdAt: string;
}

export interface Presence {
  actorId: string;
  tenantId: string;
  online: boolean;
  currentActivity: string | null;
  lastHeartbeatAt: string;
  updatedAt: string;
}

export interface Reservation {
  id: string;
  tenantId: string;
  path: string;
  holderActorId: string;
  crewRunId: string | null;
  state: ReservationState;
  createdAt: string;
  releasedAt: string | null;
}

/** The authenticated caller resolved by the auth middleware. */
export interface Caller {
  tenantId: string;
  actorId: string;
}
