import type {
  ArbiterDirective,
  CrossCrewArbiter,
  CrossCrewArbiterMode,
  CrossCrewDependency,
  CrossCrewPact,
} from '../../domain/cross-crew';
import type {
  PlacementRule,
  PlacementRunMetadata,
  VerificationStage,
} from '../../domain/placement-rules';
import type * as Coordination from '../../domain/shared';
import type {
  SharedAssignmentRecord,
  SharedCoordinationState,
  SharedCredential,
  SharedPrincipal,
  SharedScopeInput,
  SharedScopeRecord,
  SharedSessionRecord,
} from '../../domain/shared';
import type { CrewChangeRecord, CrewRun } from '../../domain/types';
import type { RunGitState, TaskAttemptGitRecord } from '../../domain/wave1-types';
import type { ReworkSourceBinding } from '../rework-base-authority';

/** Structural state shared by run operations; it carries no service implementation. */
export interface SharedRunContext {
  metadata: Coordination.SharedRunRecord;
  scope: SharedScopeRecord;
  run: CrewRun;
  coordination: SharedCoordinationState;
}

export interface SharedAuthenticationContext {
  principal: SharedPrincipal;
  credential: SharedCredential;
}

export interface SharedReconcileContext extends SharedRunContext {
  credential: SharedCredential;
}

export interface SharedAssignmentContext extends SharedRunContext {
  session: SharedSessionRecord;
  assignment: SharedAssignmentRecord;
}

export interface SharedPlanArbitration {
  pacts: CrossCrewPact[];
  dependencies: CrossCrewDependency[];
  coordinationMode: CrossCrewArbiterMode;
  negotiation?: Extract<ArbiterDirective, { kind: 'negotiate_pact' }>;
}

/** Planning ledger view shared without depending on the facade's inferred status type. */
export interface SharedPlanningChange {
  record: CrewChangeRecord;
  blocker: Coordination.SharedBlocker;
  decisionReason: string | undefined;
  view: Coordination.SharedChangeView;
}

export type SharedIssueGate = { strictIssueSections?: boolean };

/** Run-level placement metadata (056 FR-003) rides on the shared record next to `taskLabels`. */
export type SharedRunWithPlacement = Coordination.SharedRunRecord &
  PlacementRunMetadata & { planningChecks?: string[] };

/** Resolves a scope's declarative placement rules when none were set explicitly. */
export type PlacementRulesResolver = (
  scope: SharedScopeRecord,
) => readonly PlacementRule[] | undefined;

export type CrossCrewScopeSettings = Pick<
  SharedScopeInput,
  'coordinationMode' | 'pactTimeoutSeconds'
>;

export interface ResolvedCrossCrewCoordination {
  coordinationMode: CrossCrewArbiterMode;
  pactTimeoutSeconds: number;
  arbiter: CrossCrewArbiter;
}

export interface ResolveTrustedStageChecksInput {
  readonly stage: VerificationStage;
  readonly taskId?: string;
  /** Authorized coordinator checkout path (e.g. from `POSTBOX_SHARED_REPO_PATHS`). */
  readonly repositoryPath?: string;
  /** Authoritative run Git state pin from store (`store.getRunGitState`). */
  readonly runGitState?: RunGitState;
  /** Authoritative task-attempt Git record from store (`store.getTaskAttemptGit`). Required for `review`. */
  readonly taskAttemptGit?: TaskAttemptGitRecord;
  /** Latest earlier task-attempt Git record with matching immutable source/outcome evidence. */
  readonly previousTaskAttemptGit?: TaskAttemptGitRecord;
  /** Immutable producer or legacy publication binding for the selected earlier source. */
  readonly previousReworkBinding?: ReworkSourceBinding;
  /** Current coordinator task attempt from store (`task.attempt`). Required for `work` and `review`. */
  readonly expectedTaskAttempt?: number;
  /** Coordinator-only opt-in for D3b legacy verification recheck bound to the exact fenced producer assignment. */
  readonly allowLegacyRecheckProducerAssignmentId?: string;
  /** Whether the coordinator has PR delivery adapter (`Boolean(config.github?.upsertPullRequest)`). */
  readonly hasPullRequestAdapter?: boolean;
  /** Optional caller-supplied target identity; when provided, every coordinate must match coordinator pins. */
  readonly target?: unknown;
  /** Rejected when supplied: diff authority must come from the coordinator's authorized Git read. */
  readonly diff?: unknown;
  readonly policyDigest?: unknown;
  readonly issueLabels?: readonly string[];
  readonly plannedPaths?: readonly string[];
  readonly waitingCandidate?: Coordination.SharedWaitingCandidateRecord;
  readonly waitingBundle?: Coordination.SharedVerificationBundleRecord;
}

export type ResolvedTrustedStageChecks =
  | {
      readonly optedIn: false;
      readonly stage: VerificationStage;
      readonly pinnedChecks: readonly string[];
      readonly requiredChecks: readonly string[];
    }
  | {
      readonly optedIn: true;
      readonly stage: VerificationStage;
      readonly target: Coordination.VerificationTargetIdentity;
      readonly baseSha: string;
      readonly commitSha: string;
      readonly treeSha: string;
      readonly sourceDigest?: string;
      readonly diffDigest: string;
      readonly actualPaths: readonly string[];
      readonly pinnedChecks: readonly string[];
      readonly requiredChecks: readonly string[];
      readonly policyDigest?: string;
    };

export interface AuthoritativeStageSnapshotParams {
  scopeId: string;
  runId: string;
  stage: VerificationStage;
  target: Coordination.VerificationTargetIdentity;
  policyDigest: string;
  recheckSourceAttempt?: number;
  recheckProducerAssignmentId?: string;
}

export interface AuthoritativeStageSnapshot {
  resolved: Extract<ResolvedTrustedStageChecks, { optedIn: true }>;
  pinnedChecks: string[];
  issueLabels: string[];
  qaStage: Coordination.SharedRunRecord['qaStage'] | SharedScopeRecord['qaStage'];
  deliveryEnabled: boolean;
  repositoryPath: string;
  runGitBaseSha: string;
  runGitIntegrationSha: string | null;
  taskAttemptBaseSha?: string;
  taskAttemptReviewedSha?: string | null;
  previousTaskAttemptReviewedSha?: string | null;
  previousReworkBaseKey?: string;
  waitingCandidateId?: string;
  waitingCandidateBaseSha?: string;
  workAssignmentSourceDigest?: string;
}
