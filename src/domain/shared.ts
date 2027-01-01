import type { VerifiedDiffEntry } from './verification-diff';
import type { GitHubClient, GitHubIssue } from '../adapters/github';
import type {
  CrossCrewArbiterMode,
  CrossCrewBulletin,
  CrossCrewBulletinAggregate,
  CrossCrewDeclarations,
  CrossCrewDeduplicateTerms,
  CrossCrewDependencyTerms,
  CrossCrewEscalationTerms,
  CrossCrewPartitionTerms,
  CrossCrewSharedContractTerms,
} from './cross-crew';
import type { ApprovedProfileManifest } from '../adapters/verification-profiles';
import type { PipelineStage, ReviewFinding, SlotProgressPhase, WaitReason } from './wave1-types';
import type {
  UnavailableVerificationReason,
  VerificationOutcome,
  VerificationReason,
} from './verification';
import type {
  ApprovedVerificationCheckPin,
  EffectiveVerificationPolicy,
  PlacementConfig,
} from './placement-rules';
export type { ApprovedVerificationCheckPin, EffectiveVerificationPolicy, PlacementConfig };
/** Dedicated shared coordination identity and persisted foundation records. */
export const SHARED_ROLES = ['planner', 'worker', 'reviewer', 'qa', 'pm', 'dev'] as const;
export type SharedTeamRole = (typeof SHARED_ROLES)[number];
export type CanonicalSharedRole = Exclude<SharedTeamRole, 'pm' | 'dev'>;
/** Role identifiers supported by the legacy runner and pool join transport. */
export type SharedRole = Exclude<CanonicalSharedRole, 'qa'>;
export function normalizeSharedRole(role: SharedTeamRole): CanonicalSharedRole {
  if (role === 'pm') return 'planner';
  if (role === 'dev') return 'worker';
  return role;
}

export const CANONICAL_STAGE_LABELS = [
  'postbox',
  'needs-author',
  'in-dev',
  'in-review',
  'in-qa',
  'pr-ready',
] as const;
export type CanonicalGitHubStageLabel = (typeof CANONICAL_STAGE_LABELS)[number];
export const CLASS_C_REASON_CATEGORIES = [
  'spec_contradiction',
  'architecture_or_schema_boundary',
  'security_or_auth_policy',
  'user_behavior_scope',
  'missing_external_prerequisite',
] as const;
export type ClassCReasonCategory = (typeof CLASS_C_REASON_CATEGORIES)[number];

export interface SharedTacticalDecisionInput {
  what: string;
  why: string;
  alternative: string;
}

export interface GitHubQuestionThread {
  questionId: string;
  runId: string;
  taskId?: string;
  githubIssueNumber: number;
  question: string;
  numberedQuestions?: string[];
  reasonCategory: ClassCReasonCategory;
  impactedBoundary: string;
  questionCommentId?: string;
  askedAt: string;
  status: 'open' | 'answered' | 'superseded';
  answerCommentId?: string;
  answeredByLogin?: string;
}

export interface QaCriterionCheck {
  criterion: string;
  passed: boolean;
  evidence?: string;
}
export interface QaCommandEvidence {
  command: string;
  exitCode: number;
  evidence?: string;
}
export interface QaVerificationReport {
  runId: string;
  attempt: number;
  reviewedIntegrationSha: string;
  verdict: 'QA_PASS' | 'QA_FAIL';
  criteriaChecks: QaCriterionCheck[];
  commandEvidence: QaCommandEvidence[];
  findings: ReviewFinding[];
}
export interface DeliveryPullRequest {
  runId: string;
  prNumber: number;
  prUrl: string;
  headBranch: string;
  headSha: string;
  baseBranch: string;
  updatedAt: string;
  mergedAt?: string;
  mergeCommitSha?: string;
  closedAt?: string;
  ciRerunHeadSha?: string;
  ciRerunCount?: number;
}
export interface FollowUpIssueRecord {
  findingId: string;
  issueId: string;
  issueNumber: number;
  issueUrl: string;
}

export interface SharedGitHubComment {
  id: string;
  body: string;
  userLogin: string;
  userType: string;
  authorAssociation: string;
  appCreator?: boolean;
  createdAt?: string;
}
export interface SharedGitHubIssueDetails extends GitHubIssue {
  authorLogin: string;
  assigneeLogins: string[];
}
export interface SharedGitHubPullRequest {
  number: number;
  url: string;
  headBranch: string;
  headSha: string;
  baseBranch: string;
}
export interface SharedGitHubPullRequestInput {
  title: string;
  body: string;
  headBranch: string;
  headSha: string;
  baseBranch: string;
  number?: number;
}
export interface SharedGitHubExtendedApi {
  getIssueDetails?(
    scope: SharedRepositoryIdentity,
    number: number,
  ): Promise<SharedGitHubIssueDetails>;
  listIssueCommentsDetailed?(
    scope: SharedRepositoryIdentity,
    number: number,
  ): Promise<SharedGitHubComment[]>;
  /** Add and remove only the requested labels, applying the delta to the issue's current labels. */
  syncIssueLabels?(
    scope: SharedRepositoryIdentity,
    number: number,
    change: { add: CanonicalGitHubStageLabel[]; remove: string[] },
    authorize: () => void,
  ): Promise<void>;
  checkCollaboratorStanding?(scope: SharedRepositoryIdentity, login: string): Promise<boolean>;
  getIntegrationRevision?(
    scope: SharedRepositoryIdentity,
    branch: string,
  ): Promise<{ headSha: string; treeSha: string }>;
  listPullRequests?(
    scope: SharedRepositoryIdentity,
    headBranch: string,
    baseBranch: string,
    options?: { fresh?: boolean },
  ): Promise<SharedGitHubPullRequest[]>;
  upsertPullRequest?(
    scope: SharedRepositoryIdentity,
    input: SharedGitHubPullRequestInput,
    authorize?: () => void,
  ): Promise<SharedGitHubPullRequest>;
  scanEligibleIssues?(
    scope: SharedRepositoryIdentity,
    eligibleLabel: string,
    firstPage?: number,
    authorize?: () => void,
  ): Promise<{ issues: GitHubIssue[]; nextPage?: number }>;
  getPullRequestStatus?(
    scope: SharedRepositoryIdentity,
    prNumber: number,
  ): Promise<SharedGitHubPullRequestStatus>;
  mergePullRequestIfReady?(
    scope: SharedRepositoryIdentity,
    input: {
      prNumber: number;
      expectedHeadSha: string;
      mergeMethod?: 'squash' | 'merge' | 'rebase';
    },
    authorize?: () => void,
  ): Promise<SharedGitHubMergeResult>;
  rerunFailedCheckRuns?(
    scope: SharedRepositoryIdentity,
    input: { headSha: string; rerun?: boolean },
    authorize?: () => void,
  ): Promise<{ rerunTriggered: boolean; workflowRunIds: string[]; failedChecks: string[] }>;
}
export type SharedGitHubAdapter = GitHubClient & SharedGitHubExtendedApi;
export interface SharedGitHubPullRequestStatus extends SharedGitHubPullRequest {
  state: 'open' | 'closed';
  merged: boolean;
  mergeCommitSha?: string;
  mergeable?: boolean | null;
  mergeableState?: string;
}
export interface SharedGitHubMergeResult {
  merged: boolean;
  sha?: string;
  reason?: 'checks_pending' | 'checks_failed' | 'not_mergeable';
}
export type SharedPermission = 'operator' | 'contribute' | 'plan' | 'watch' | 'audit' | 'reconcile';
export interface SharedWorkspace {
  id: string;
  repositoryId: string;
  isolation: 'exclusive' | 'isolated';
}
export interface SharedRepository {
  installationId: string;
  repositoryId: string;
}
export interface SharedRepositoryIdentity extends SharedRepository {
  owner: string;
  repository: string;
}
export interface SharedCredential {
  id: string;
  audience: string;
  tokenHash: string;
  userId: string;
  poolId: string | null;
  scopeIds: string[];
  permissions: SharedPermission[];
  repositories: SharedRepository[];
  roles: SharedTeamRole[];
  capabilities: string[];
  workspaces: SharedWorkspace[];
  maxConcurrent: number;
  expiresAt: string;
  revokedAt: string | null;
  verificationGrant?: SharedVerificationGrant;
}
export interface SharedConfiguration {
  /** Optional owner-provisioned real bearer; reread and authenticated each automation pass. */
  automationCredentialFile?: string;
  /** Trusted App webhook origin secret; never a contributor/owner credential. */
  webhookSecret?: Uint8Array;
  github?: SharedGitHubAdapter;
  collaborationId: string;
  keyId: string;
  replayKey: Uint8Array;
  credentials: SharedCredential[];
  /** Operator-provisioned Ed25519 verifier harness public keys (private keys stay outside sandbox/LLM/bearer). */
  verifierKeys?: SharedVerifierKeyRecord[];
  /** Operator-provisioned approved verification profile manifests for C2 execution-policy validation. */
  approvedProfileManifests?: ApprovedProfileManifest[];
  acceptedDesigns?: SharedAcceptedDesign[];
  artifactOrigins?: string[];
  leasePolicy?: { noProgressMs?: number; continuousMs?: number };
  /** Minimum interval (ms) between full fallback GitHub discovery scans when no webhook hint is queued. */
  discoveryScanIntervalMs?: number;
  /** Skip redundant integrated QA LLM turn on single-task runs without pinned QA verification checks. */
  singleTaskQaFastTrack?: boolean;
  /** Automatically merge delivered pull requests once GitHub reports green checks and mergeability. */
  autoMergePullRequests?: boolean;
  /** Automatically sequence unresolved cross-crew territory overlaps behind older active/unmerged runs. */
  deterministicPeerSequencing?: boolean;
  /** Trusted host dependency. S3 supplies the scoped GitHub App/REST implementation. */
  verifyRepository(identity: SharedRepositoryIdentity): Promise<SharedRepositoryIdentity>;
}
export interface SharedWebhookRecord {
  issue?: { id: string; number: number };
  comment?: SharedGitHubComment;
  issueActor?: { userLogin: string; userType: string };
  issueAuthorLogin?: string;
  issueAssigneeLogins?: string[];
  issueLabels?: string[];
  issueBodySha256?: string;
  correlationId?: string;
  conflicts?: Array<{ digest: string; event: string; receivedAt: string; correlationId?: string }>;
  tenantId: string;
  integrationId: string;
  deliveryId: string;
  digest: string;
  event: string;
  action: string;
  installationId: string;
  repositoryIds: string[];
  receivedAt: string;
  state: 'queued' | 'processed' | 'blocked';
  lastError?: string;
}
export interface SharedReconcileLease {
  /** Per-issue observation/invalidation generations, keyed by installation:repository:number. */
  issueMetadataVersions?: Record<string, number>;
  /** Last successful observation generation; distinguishes fresh reads from invalidations. */
  issueMetadataObservedVersions?: Record<string, number>;
  /** Persisted retry deadlines, including references with no successful metadata yet. */
  issueMetadataRetryAt?: Record<string, string>;
  watch?: Record<
    string,
    {
      scopeRevision: number;
      credentialId: string;
      installationId: string;
      repositoryId: string;
      nextPage?: number;
      configurationConflict?: { input: SharedAdmitInput; lastError: 'CONFLICT' };
      scanComplete: boolean;
      nextScanAt?: string;
      lastError?: string;
      unavailable?: {
        input: SharedAdmitInput;
        observedAt: string;
        lastError: 'NOT_FOUND' | 'FORBIDDEN';
        retained: boolean;
      };
      pending: Array<{
        input: SharedAdmitInput;
        lastError?: string;
        admissionStarted?: boolean;
        retryAt?: string;
      }>;
    }
  >;
  tenantId: string;
  integrationId: string;
  holder: string;
  generation: number;
  expiresAt: string;
  nextAttemptAt?: string;
  lastError?: string;
  retries: number;
}
export interface SharedPrincipal {
  readonly credentialId: string;
  readonly userId: string;
  readonly poolId: string | null;
  readonly tenantId: string;
}
export interface SharedEnvelope {
  contractVersion: '1.0';
  correlationId: string;
  requestId: string;
}
export type SharedReviewIndependence = 'distinct_user' | 'distinct_member';
export interface SharedScopeInput extends SharedEnvelope, SharedRepositoryIdentity {
  scopeId: string;
  expectedRevision: number;
  integrationId: string;
  eligibleLabel: string;
  allowedPoolIds: string[];
  plannerPoolIds: string[];
  requiredChecks: string[];
  maxConcurrent: number;
  enabled: boolean;
  acceptedDesignReceiptId: string;
  qaStage?: 'required' | 'off';
  reviewIndependence?: SharedReviewIndependence;
  baseBranch?: string;
  coordinationMode?: CrossCrewArbiterMode;
  pactTimeoutSeconds?: number;
  evidenceOnlyPolicy?: SharedEvidenceOnlyPolicy;
  verificationPolicy?: PlacementConfig;
}
export interface SharedGrantInput extends SharedEnvelope {
  scopeId: string;
  poolId: string;
  expectedRevision: number;
  roles: SharedTeamRole[];
  capabilities: string[];
  workspaces: SharedWorkspace[];
  maxConcurrent: number;
  enabled: boolean;
  verificationGrant?: SharedVerificationGrant;
}
export interface SharedVerificationReadinessOffer {
  scopeId: string;
  checkId: string;
  profileVersion: string;
  profileDigest: string;
  inputsDigest: string;
  requiredCapabilities: string[];
  probedAt: string;
  expiresAt: string;
  probeDigest: string;
}
export interface SharedReadinessBinding {
  sessionId: string;
  generation: number;
}
export interface SharedReadinessCheckHistory {
  lastProbedAtMs: number;
  withdrawnAtMs?: number;
  activeProbeDigest?: string;
  activeOfferFingerprint?: string;
  activeSessionId?: string;
  activeGeneration?: number;
  seenProbeDigests: string[];
}
export interface SharedRegisterInput extends SharedEnvelope {
  scopeId: string;
  hostId: string;
  agentId: string;
  bootId: string;
  roles: SharedTeamRole[];
  capabilities: string[];
  workspaceIds: string[];
  maxConcurrent: number;
  runnerType: 'cli' | 'mcp' | 'bb';
  provider: string;
  readiness?: SharedVerificationReadinessOffer[];
  protocolCapabilities?: string[];
}
export interface SharedHeartbeatInput extends SharedEnvelope {
  scopeId: string;
  sessionId: string;
  generation: number;
  activity: string;
  readiness?: SharedVerificationReadinessOffer[];
}
export interface SharedBlackboardInput extends SharedEnvelope {
  scopeId: string;
  runId?: string;
  sessionId?: string;
  generation?: number;
}
export interface SharedStatusInput {
  contractVersion: '1.0';
  correlationId: string;
  runId: string;
  sessionId?: string;
  generation?: number;
}
export interface SharedInputs {
  admit: SharedAdmitInput;
  plan: SharedPlanInput;
  reconcile: SharedReconcileInput;
  scope_put: SharedScopeInput;
  grant_put: SharedGrantInput;
  host_register: SharedRegisterInput;
  heartbeat: SharedHeartbeatInput;
  blackboard: SharedBlackboardInput;
  pact_propose: SharedPactProposeInput;
  pact_respond: SharedPactRespondInput;
  coordination_complete: SharedCoordinationCompleteInput;
  conflict_report: SharedConflictReportInput;
  status: SharedStatusInput;
  claim: SharedClaimInput;
  lease_renew: SharedLeaseRenewInput;
  outcome: SharedOutcomeInput;
  review: SharedReviewInput;
  recover: SharedRecoverInput;
  inbox: SharedInboxInput;
  inbox_ack: SharedInboxAckInput;
  change_request: SharedChangeRequestInput;
  change_decide: SharedChangeDecideInput;
  change_amend: SharedChangeAmendInput;
  question_ask: SharedQuestionAskInput;
  question_sync: SharedQuestionSyncInput;
  qa_submit: SharedQaSubmitInput;
  verification_inbox: SharedVerificationInboxInput;
  verification_claim: SharedVerificationClaimInput;
  verification_renew: SharedVerificationRenewInput;
  verification_report: SharedVerificationReportInput;
}
export type SharedOperation = keyof SharedInputs;
/** Durable internal mutations share replay storage without becoming public shared operations. */
export type SharedMutationOperation =
  | SharedOperation
  | 'assignment_failure'
  | 'factory_repository_onboard'
  | 'factory_scope_settings_update';
export interface SharedScopeRecord extends Omit<
  SharedScopeInput,
  keyof SharedEnvelope | 'expectedRevision'
> {
  tenantId: string;
  mailboxes?: { worker: string; reviewer: string; qa?: string };
  /** Operator-authenticated monotonic repairEpoch proofs per stable environmentId (§3.8). */
  environmentRepairs?: SharedEnvironmentRepairProof[];
  revision: number;
  createdAt: string;
  updatedAt: string;
}
/**
 * Internal operator authorization for one exact tenant/scope/repository binding.
 * Credential and accepted-design IDs reference their authoritative records;
 * this record contains neither bearer material nor copied credential permissions.
 * Persisting it does not itself authenticate or authorize a runtime operation.
 */
export interface SharedScopeAuthorizationRecord extends SharedRepository {
  tenantId: string;
  scopeId: string;
  /** Stable authenticated operator subject, not a display name or repository owner. */
  operatorUserId: string;
  automationCredentialId: string;
  acceptedDesignReceiptId: string;
  /** Audit provenance of the authorization write. */
  requestId: string;
  correlationId: string;
  createdAt: string;
  updatedAt: string;
}
export interface SharedGrantRecord extends Omit<
  SharedGrantInput,
  keyof SharedEnvelope | 'expectedRevision'
> {
  tenantId: string;
  ownerUserId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
export interface SharedSessionRecord extends Omit<SharedRegisterInput, keyof SharedEnvelope> {
  tenantId: string;
  actorId: string;
  sessionId: string;
  credentialId: string;
  userId: string;
  poolId: string;
  generation: number;
  expiresAt: string;
  status: 'active' | 'suspect' | 'fenced';
  activity: string;
  readinessBinding?: SharedReadinessBinding;
  readinessHistory?: Record<string, SharedReadinessCheckHistory>;
  readinessBoundaryAtMs?: number;
  createdAt: string;
  updatedAt: string;
}
export interface SharedRequestRecord {
  tenantId: string;
  credentialId: string;
  operation: SharedMutationOperation;
  requestId: string;
  scopeId: string;
  correlationId: string;
  userId: string;
  poolId: string | null;
  createdAt: string;
  fingerprint: string;
  response: unknown;
}
/** Native crew rows stay authoritative; this contains projection/identity metadata only. */
export interface SharedRunRecord extends CrossCrewDeclarations {
  reconciliation?: {
    blocked?: 'opted_out' | 'repository_revoked';
    parentHash?: string;
    parentState?: string;
    decisions: Record<string, string>;
  };
  tenantId: string;
  runId: string;
  scopeId: string;
  parentIssueId: string;
  projection?: SharedGitHubProjection;
  planningAttempt: number;
  planningState: 'queued' | 'claimed' | 'planned' | 'suspect' | 'complete';
  pactHolds?: Record<string, string[]>;
  pactQuestions?: Record<string, string>;
  /** Coalesced peer milestones; scheduling consumes these separately from publication. */
  bulletins?: CrossCrewBulletinAggregate;
  /** Durable pending milestones, including those outside the bounded display aggregate. */
  pendingBulletins?: CrossCrewBulletin[];
  /** Sanitized bilateral reports from an authorized published SHIP result. */
  crossCrewConflictWarnings?: SharedCrossCrewConflictWarning[];
  /** Persisted failure observation, retained through recovery to identify later transitions. */
  failureMilestone?: { causes: string[]; revision: number };
  projectionState: 'pending' | 'confirmed' | 'uncertain' | 'blocked';
  dashboardCommentId?: string;
  taskLabels: Record<
    string,
    SharedTaskDefinition &
      CrossCrewDeclarations & {
        /** Redacted operator input for exactly one work attempt, including reissued invitations. */
        retryGuidance?: { attempt: number; text: string };
      }
  >;
  requiredChecks?: string[];
  stage?: PipelineStage;
  qaStage?: 'required' | 'off';
  baseBranch?: string;
  evidenceOnlyPolicy?: SharedEvidenceOnlyPolicy;
  effectiveVerificationPolicy?: EffectiveVerificationPolicy;
  qaChecks?: string[];
  qaAttempt?: number;
  qaState?: 'idle' | 'in_qa' | 'passed' | 'failed';
  reviewedIntegrationSha?: string;
  reviewedIntegrationTreeSha?: string;
  waitReason?: WaitReason | 'waiting_on_verification_checks';
  ownerNeeded?: boolean;
  questions?: GitHubQuestionThread[];
  /** The question that paused this run; an operator pause remains independent. */
  pausedByQuestionId?: string;
  qaReports?: QaVerificationReport[];
  deliveryPr?: DeliveryPullRequest;
  /** Confirmed peer preparation changed an open PR; delivery must revalidate this revision. */
  deliveryRevalidationSha?: string;
  /** Retained identities require readback before another create can be attempted. */
  deliveryWriteClaims?: string[];
  /** PR-only recovery state; verified entries fence delayed empty readbacks after cleanup. */
  deliveryWriteClaimMetadata?: Record<
    string,
    {
      claimedAt: string;
      attempts: number;
      attemptId?: string;
      verifiedAt?: string;
    }
  >;
  deliveryCiReworkCount?: number;
  followUpIssues?: FollowUpIssueRecord[];
  coordination?: SharedCoordinationState;
  memberIdentities: Array<{
    memberId: string;
    sessionId: string;
    role: SharedTeamRole;
    number: number;
  }>;
}

export type SharedAssignmentKind = 'planning' | 'coordination' | 'work' | 'review' | 'qa';
export interface SharedCheck {
  name: string;
  status: 'pass' | 'fail' | 'pending';
  evidenceDigest: string;
  verification?: VerificationCheckResult;
}
export interface SharedArtifact {
  uri: string;
  digest: string;
  shareWithTaskIds: string[];
  kind: 'source' | 'evidence' | 'pr';
}
export interface SharedDesignReceipt {
  id: string;
  runId: string;
  taskId: string;
  attempt: number;
  authorMemberId: string;
  reviewerMemberId: string;
  reviewerUserId: string;
  manifestDigest: string;
  decision: 'SHIP';
  proofEvidenceDigest: string;
  validatedByOperatorId: string;
}
export interface SharedAcceptedDesign {
  receiptId: string;
  receipt: SharedDesignReceipt;
  authorizedScopeIds: string[];
  registryRevision: number;
  enabled: boolean;
}
export interface SharedDesignAuthorization {
  receiptId: string;
  manifestDigest: string;
  registryRevision: number;
  scopeId: string;
  runId: string;
  designRunId: string;
  designTaskId: string;
  designTaskAttempt: number;
  reviewerMemberId: string;
  decision: 'SHIP';
}
export interface SharedExecutionIdentity {
  runId: string;
  sessionId: string;
  generation: number;
  processInstanceId: string;
}

export interface SharedCrossCrewConflictWarning {
  peerRunId: string;
  paths: string[];
  reportedAt: string;
}

/** Publication recovery has no live assignment and is validated separately. */
export type SharedConflictReportInput = SharedEnvelope &
  Omit<SharedExecutionIdentity, 'processInstanceId'> & {
    scopeId: string;
    taskId: string;
    attempt: number;
    sourceDigest: string;
    baseSha: string;
    reviewedSha: string;
    integratedSha: string;
    peerRunId: string;
    paths: string[];
  } & (
    | {
        authority: 'review';
        assignmentId: string;
        processInstanceId: string;
        token: string;
      }
    | {
        authority: 'publication_recovery';
        assignmentId?: never;
        processInstanceId?: never;
        token?: never;
      }
  );

export interface SharedConflictReportResult extends SharedCrossCrewConflictWarning {
  runId: string;
}

/** Planner-authored terms never supply coordinator-owned participant snapshots. */
type SharedPactTerms<T> = Omit<T, 'participants'> & { participants?: never };
type SharedPactDependencyTerms = CrossCrewDependencyTerms & { dependentTaskId: string };
export type SharedPactProposal =
  | {
      kind: 'sequence';
      terms: SharedPactTerms<{ reason: string; dependencies: SharedPactDependencyTerms[] }>;
    }
  | {
      kind: 'deduplicate';
      terms: SharedPactTerms<Omit<CrossCrewDeduplicateTerms, 'dependencies'>> & {
        dependencies?: SharedPactDependencyTerms[];
      };
    }
  | { kind: 'partition'; terms: SharedPactTerms<CrossCrewPartitionTerms> }
  | { kind: 'shared_contract'; terms: SharedPactTerms<CrossCrewSharedContractTerms> };

/** Exact coordinator-owned membership captured at claim time; never append later bulletins. */
export interface SharedBulletinBatchIdentity {
  readonly batchId: string;
  readonly bulletinIds: readonly string[];
}

/** An omitted discriminator preserves the existing pact wire identity. */
export type SharedCoordinationIdentity =
  | {
      coordinationKind?: 'pact';
      pactId: string;
      pactRound: 1 | 2;
      bulletinBatch?: never;
    }
  | {
      coordinationKind: 'bulletin';
      readonly bulletinBatch: SharedBulletinBatchIdentity;
      pactId?: never;
      pactRound?: never;
    };

/** Bulletin awareness can finish without proposing or responding to a pact. */
export interface SharedPlannerBulletinResponse {
  action: 'no_action';
}

export type SharedCoordinationCompleteInput = SharedPactAssignmentIdentity &
  Extract<SharedCoordinationIdentity, { coordinationKind: 'bulletin' }> &
  SharedPlannerBulletinResponse;

/** Acknowledges exactly the claimed batch; later bulletins belong to another claim. */
export type SharedCoordinationCompletionReceipt = SharedExecutionIdentity &
  Extract<SharedCoordinationIdentity, { coordinationKind: 'bulletin' }> &
  SharedPlannerBulletinResponse & {
    assignmentId: string;
    completedAt: string;
    replayed: boolean;
  };

/** Reusable provider output: the runner supplies all identity and fencing fields. */
export type SharedPlannerPactResponse =
  | { action: 'accept' | 'reject'; proposal?: never; escalation?: never }
  | { action: 'counter'; proposal: SharedPactProposal; escalation?: never }
  | {
      action: 'escalate';
      escalation: SharedPactTerms<CrossCrewEscalationTerms>;
      proposal?: never;
    };

interface SharedPactAssignmentIdentity extends SharedEnvelope, SharedExecutionIdentity {
  assignmentId: string;
  token: string;
}
export interface SharedPactProposeInput extends SharedPactAssignmentIdentity {
  expectedRevision: number;
  targetRunId: string;
  proposal: SharedPactProposal;
}
export type SharedPactRespondInput = SharedPactAssignmentIdentity &
  SharedPlannerPactResponse & { pactId: string } & (
    | { expectedState: 'proposed'; expectedRound: 1 }
    | { expectedState: 'countered'; expectedRound: 2 }
  );

export type SharedClaimInput = SharedEnvelope &
  SharedExecutionIdentity & { invitationMessageId: string } & (
    | {
        kind: 'planning';
        expectedPlanningAttempt: number;
        designReviewReceiptId: string;
        taskId?: never;
        expectedAttempt?: never;
        expectedSourceDigest?: never;
        expectedIntegrationSha?: never;
      }
    | {
        kind: 'coordination';
        coordinationKind?: 'pact';
        pactId: string;
        expectedPactRound: 1 | 2;
        bulletinBatch?: never;
        taskId?: never;
        expectedAttempt?: never;
        expectedSourceDigest?: never;
        expectedPlanningAttempt?: never;
        designReviewReceiptId?: never;
        expectedIntegrationSha?: never;
      }
    | {
        kind: 'coordination';
        coordinationKind: 'bulletin';
        readonly bulletinBatch: SharedBulletinBatchIdentity;
        pactId?: never;
        expectedPactRound?: never;
        taskId?: never;
        expectedAttempt?: never;
        expectedSourceDigest?: never;
        expectedPlanningAttempt?: never;
        designReviewReceiptId?: never;
        expectedIntegrationSha?: never;
      }
    | {
        kind: 'work';
        taskId: string;
        expectedAttempt: number;
        expectedSourceDigest?: never;
        expectedPlanningAttempt?: never;
        designReviewReceiptId?: never;
        expectedIntegrationSha?: never;
      }
    | {
        kind: 'review';
        taskId: string;
        expectedAttempt: number;
        expectedSourceDigest: string;
        expectedPlanningAttempt?: never;
        designReviewReceiptId?: never;
        expectedIntegrationSha?: never;
      }
    | {
        kind: 'qa';
        expectedAttempt: number;
        expectedIntegrationSha: string;
        taskId?: never;
        expectedSourceDigest?: never;
        expectedPlanningAttempt?: never;
        designReviewReceiptId?: never;
      }
  );
type SharedProgressReport = {
  phase?: SlotProgressPhase;
  summary?: string;
  lastProgressAt?: string;
};
export type SharedLeaseRenewInput = SharedEnvelope &
  SharedProgressReport &
  SharedExecutionIdentity & {
    assignmentId: string;
    token: string;
    expectedLeaseRevision: number;
    renewSequence: number;
    progressSequence: number;
    progressDigest?: string;
  } & (
    | {
        kind: 'planning';
        planningAttempt: number;
        taskId?: never;
        attempt?: never;
        expectedIntegrationSha?: never;
        processState: 'running' | 'waiting';
      }
    | (SharedCoordinationIdentity & {
        kind: 'coordination';
        taskId?: never;
        attempt?: never;
        planningAttempt?: never;
        expectedIntegrationSha?: never;
        processState: 'running';
      })
    | {
        kind: 'work' | 'review';
        taskId: string;
        attempt: number;
        planningAttempt?: never;
        expectedIntegrationSha?: never;
        processState: 'running';
      }
    | {
        kind: 'qa';
        attempt: number;
        expectedIntegrationSha: string;
        taskId?: never;
        planningAttempt?: never;
        processState: 'running';
      }
  );
interface SharedResultIdentity extends SharedEnvelope, SharedExecutionIdentity {
  taskId: string;
  assignmentId: string;
  attempt: number;
  token: string;
  evidenceDigest: string;
}
export type SharedOutcomeInput = SharedResultIdentity & {
  note?: string;
  decisions?: SharedTacticalDecisionInput[];
  requiredChecksDigest?: string;
  verificationResults?: VerificationCheckResult[];
  blocker?: {
    classification:
      'in_scope_prerequisite' | 'owner_decision' | 'authority_decision' | 'execution_failure';
    reason: string;
    affectedTaskIds: string[];
    evidenceDigest: string;
  };
} & (
    | {
        outcome: 'completed';
        sourceDigest: string;
        checks: SharedCheck[];
        artifacts: SharedArtifact[];
      }
    | {
        outcome: 'failed';
        note: string;
        sourceDigest?: string;
        checks?: SharedCheck[];
        artifacts?: SharedArtifact[];
      }
    | {
        outcome: 'deferred_verification';
        baseSha: string;
        commitSha: string;
        treeSha: string;
        sourceDigest: string;
        transferKey: string;
        unavailableCheckIds: string[];
        policyDigest?: string;
        requiredChecksDigest?: string;
      }
  );
export interface SharedReviewInput extends SharedResultIdentity {
  sourceDigest: string;
  decision: 'SHIP' | 'NEEDS_WORK' | 'MAJOR_RETHINK' | 'BLOCKED_VERIFICATION';
  feedback: string;
  findings?: ReviewFinding[];
  unavailableCheckIds?: string[];
  requiredChecksDigest?: string;
  verificationResults?: VerificationCheckResult[];
}
export interface SharedQuestionAskInput extends SharedEnvelope {
  runId: string;
  taskId?: string;
  sessionId?: string;
  generation?: number;
  question: string;
  numberedQuestions?: string[];
  reasonCategory: ClassCReasonCategory;
  impactedBoundary: string;
}
export interface SharedQuestionSyncInput extends SharedEnvelope {
  runId: string;
}
export interface SharedQaSubmitInput
  extends SharedEnvelope, SharedExecutionIdentity, Omit<QaVerificationReport, 'verdict'> {
  verdict: QaVerificationReport['verdict'] | 'QA_BLOCKED_VERIFICATION';
  unavailableCheckIds?: string[];
  assignmentId: string;
  token: string;
  headSha: string;
  observedTreeSha: string;
  worktreeDirty: boolean;
  requiredChecksDigest?: string;
  verificationResults?: VerificationCheckResult[];
}
export type SharedRecoverInput = SharedEnvelope & {
  runId: string;
  expectedRevision: number;
  assignmentId: string;
  expectedLeaseRevision: number;
  proofEvidenceDigest: string;
  note: string;
} & (
    | { proofKind: 'verified_stop'; replacementWorkspaceId?: string }
    | { proofKind: 'isolated_workspace'; replacementWorkspaceId: string }
  );
export interface SharedInboxInput {
  contractVersion: '1.0';
  correlationId: string;
  scopeId: string;
  sessionId: string;
  generation: number;
  waitMs: number;
  limit: number;
  role: SharedTeamRole;
}
export interface SharedInboxAckInput extends SharedEnvelope {
  scopeId: string;
  sessionId: string;
  generation: number;
  messageIds: string[];
  role: SharedTeamRole;
}
/** Quarantined assignments still reserve capacity, but they are not live work. */
export function requiresLeaseRecovery(run: SharedRunRecord): boolean {
  return (
    run.planningState === 'suspect' ||
    !!run.coordination?.assignments.some((a) => a.state === 'suspect')
  );
}

export interface SharedTaskDefinition {
  key: string;
  title: string;
  capabilities: string[];
  reviewCapabilities: string[];
  workChecks?: string[];
  reviewChecks?: string[];
  integration: boolean;
  selectedMemberId?: string;
  deliveryMode?: TaskDeliveryMode;
  evidenceOnlyDeclaration?: SharedEvidenceOnlyDeclaration;
}
export interface SharedInvitationRecord {
  messageId: string;
  mailboxActorId: string;
  kind: SharedAssignmentKind;
  taskId?: string;
  attempt?: number;
  planningAttempt?: number;
  coordinationKind?: 'pact' | 'bulletin';
  readonly bulletinBatch?: SharedBulletinBatchIdentity;
  pactId?: string;
  pactRound?: 1 | 2;
  sourceDigest?: string;
  reviewedIntegrationSha?: string;
  checksDigest?: string;
  state: 'active' | 'claimed' | 'retired';
  eligibilityGeneration: number;
  assignmentId?: string;
  sessionId?: string;
  retirementReason?: string;
  waitingCandidateId?: string;
  originalAssignmentId?: string;
  originalProducerMemberId?: string;
  originalProducerUserId?: string;
  baseSha?: string;
  commitSha?: string;
  treeSha?: string;
  reviewedIntegrationTreeSha?: string;
  requiredChecksDigest?: string;
  workResumeState?: SharedWaitingCandidateResumeState;
  stageCheckOutcomeSummary?: 'all_passed' | 'assertion_failed';
  verificationJobIds?: string[];
  failedJobIds?: string[];
}
export interface SharedAssignmentRecord {
  assignmentId: string;
  kind: SharedAssignmentKind;
  runId: string;
  scopeId: string;
  taskId?: string;
  attempt?: number;
  planningAttempt?: number;
  coordinationKind?: 'pact' | 'bulletin';
  readonly bulletinBatch?: SharedBulletinBatchIdentity;
  /** Immutable content captured at claim; removed only on consumption or requeue. */
  bulletins?: CrossCrewBulletinAggregate;
  pactId?: string;
  pactRound?: 1 | 2;
  credentialId: string;
  userId: string;
  poolId: string;
  hostId: string;
  agentId: string;
  sessionId: string;
  generation: number;
  memberId: string;
  workspaceId: string;
  tokenHash: string;
  processInstanceId: string;
  leaseRevision: number;
  renewSequence: number;
  progressSequence: number;
  progressDigest: string | null;
  /** Last authenticated process state; used only for parked Planner admission. */
  processState?: 'running' | 'waiting';
  progress?: SharedProgressReport & { lastProgressAt: string };
  leaseExpiresAt: string;
  renewBy: string;
  noProgressDeadlineAt: string;
  continuousDeadlineAt: string;
  state: 'active' | 'suspect' | 'completed' | 'reviewed' | 'fenced' | 'waiting_verification';
  requiredChecks: string[];
  sourceDigest?: string;
  reviewedIntegrationSha?: string;
  checksDigest?: string;
  designAuthorization?: SharedDesignAuthorization;
  createdAt: string;
  updatedAt: string;
  invitationMessageId: string;
  confirmationMessageId?: string;
  recoveredByRequestId?: string;
  /** Contributor-confirmed local cessation, separate from operator recovery proof. */
  failure?: {
    requestId: string;
    failureClass: 'execution_rejected' | 'invalid_result' | 'workspace_unavailable';
    localCessationConfirmed: true;
    at: string;
  };
}
export interface SharedOutcomeRecord {
  taskId: string;
  attempt: number;
  assignmentId: string;
  outcome: 'completed' | 'failed';
  blocker?: SharedBlocker;
  sourceDigest?: string;
  evidenceDigest: string;
  checks: SharedCheck[];
  checksDigest: string;
  artifacts: SharedArtifact[];
  note?: string;
  decisions?: SharedTacticalDecisionInput[];
  completedAt: string;
}
export interface SharedReviewBinding {
  reviewId: string;
  assignmentId: string;
  taskId: string;
  attempt: number;
  sourceDigest: string;
  checksDigest: string;
  evidenceDigest: string;
  reviewerUserId: string;
  reviewerMemberId: string;
}
export interface SharedQuarantine {
  assignmentId: string;
  scopeId: string;
  poolId: string;
  hostId: string;
  workspaceId: string;
  reason: string;
  recordKind?: 'assignment' | 'verification_job';
  jobId?: string;
  generation?: number;
}
export interface SharedRecoveryRecord {
  requestId: string;
  assignmentId: string;
  processInstanceId: string;
  userId: string;
  proofKind: 'verified_stop' | 'isolated_workspace';
  proofEvidenceDigest: string;
  replacementWorkspaceId?: string;
  at: string;
}
export interface SharedChildResultNoticeRecord {
  messageId: string;
  planningAttempt: number;
  taskId: string;
  attempt: number;
  assignmentId: string;
}
export interface SharedCoordinationState {
  coordinatorActorId: string;
  invitations: SharedInvitationRecord[];
  assignments: SharedAssignmentRecord[];
  outcomes: SharedOutcomeRecord[];
  childResultNotices?: SharedChildResultNoticeRecord[];
  reviewBindings: SharedReviewBinding[];
  quarantines: SharedQuarantine[];
  recoveries: SharedRecoveryRecord[];
  invitationGeneration: number;
  replacementWorkspaces?: Record<string, string>;
  verificationJobs?: SharedVerificationJobRecord[];
  verificationBundles?: SharedVerificationBundleRecord[];
  verificationEvidence?: SharedRetainedVerificationEvidence[];
  waitingCandidates?: SharedWaitingCandidateRecord[];
  legacyVerificationRechecks?: SharedLegacyVerificationRecheckRecord[];
}

export interface SharedAdmitInput extends SharedEnvelope {
  scopeId: string;
  parentIssueId: string;
  parentIssueNumber: number;
}
export interface SharedPlanTask extends SharedTaskDefinition, CrossCrewDeclarations {
  description: string;
  dependsOn: string[];
  substantial: boolean;
  role: 'worker' | 'dev';
  existingIssueId?: string;
}
export interface SharedPlannerProposal extends CrossCrewDeclarations {
  tasks: SharedPlanTask[];
}
export interface SharedPlanInput
  extends SharedEnvelope, SharedExecutionIdentity, SharedPlannerProposal {
  expectedRevision: number;
  designManifestDigest: string;
  designReviewReceiptId: string;
  expectedDesignRegistryRevision: number;
  planningAttempt: number;
  assignmentId: string;
  token: string;
}
export interface SharedReconcileInput extends SharedEnvelope {
  runId: string;
}
export interface SharedProjectionIntent {
  key: string;
  kind: 'issue' | 'child' | 'dependency' | 'dashboard' | 'question' | 'verification_alert';
  questionId?: string;
  taskId?: string;
  dependencyId?: string;
  alertKey?: string;
  noticeKind?: 'escalation' | 'missing_capability';
  alertStatus?: 'active' | 'cleared';
  clearedAt?: string;
  marker: string;
  state: 'pending' | 'sending' | 'confirmed' | 'uncertain' | 'blocked';
  owner?: string;
  generation: number;
  retries: number;
  desiredRevision: number;
  title?: string;
  body?: string;
  payloadHash: string;
  remoteId?: string;
  lastError?: string;
  nextAttemptAt?: string;
}
export interface SharedGitHubProjection {
  parentIssueNumber: number;
  tasks: Record<
    string,
    { substantial: boolean; marker: string; issueId?: string; issueNumber?: number }
  >;
  intents: SharedProjectionIntent[];
}

export type SharedBlocker = NonNullable<SharedOutcomeInput['blocker']>;
export interface SharedChildResultBinding {
  sessionId: string;
  generation: number;
  planningAttempt: number;
  planningAssignmentId: string;
  noticeMessageId: string;
  taskId: string;
  attempt: number;
  assignmentId: string;
  evidenceDigest: string;
}
export interface SharedChangeRequestInput extends SharedEnvelope {
  runId: string;
  blocker: SharedBlocker;
  childResult?: SharedChildResultBinding;
}
export interface SharedChangeView {
  requestId: string;
  state: 'pending' | 'approved' | 'declined' | 'applied';
  revision: number;
  affectedTaskIds: string[];
}

export interface SharedChangeDecideInput extends SharedEnvelope {
  runId: string;
  changeRequestId: string;
  expectedRevision: number;
  decision: 'approved' | 'declined';
  reason: string;
}
export interface SharedChangeAmendInput extends Omit<SharedPlanInput, 'tasks'> {
  changeRequestId: string;
  newTasks: SharedPlanTask[];
  addDependencies: Array<{ taskId: string; dependsOn: string[] }>;
}

export const VERIFICATION_STAGES = ['work', 'review', 'qa'] as const;
export type VerificationStage = (typeof VERIFICATION_STAGES)[number];

export interface VerificationCandidateIdentity {
  kind: 'candidate';
  scopeId: string;
  runId: string;
  taskId: string;
  workAttempt: number;
  originalProducerMemberId: string;
  originalProducerUserId: string;
  baseSha: string;
  commitSha: string;
  treeSha: string;
  sourceDigest: string;
}

export interface VerificationQaIdentity {
  kind: 'integrated_qa';
  scopeId: string;
  runId: string;
  qaAttempt: number;
  integratedCommitSha: string;
  integratedTreeSha: string;
}

export type VerificationTargetIdentity = VerificationCandidateIdentity | VerificationQaIdentity;

export interface VerificationRequiredCheck {
  checkId: string;
  stage: VerificationStage;
  profileVersion: string;
  profileDigest: string;
}

export interface VerificationRequiredChecksPin {
  requiredChecks: VerificationRequiredCheck[];
  requiredChecksDigest: string;
}

export type VerificationStageTarget =
  | { stage: 'work' | 'review'; target: VerificationCandidateIdentity }
  | { stage: 'qa'; target: VerificationQaIdentity };

interface VerificationCheckInputBase {
  checkId: string;
  profileVersion: string;
  profileDigest: string;
  policyDigest: string;
  inputDigest: string;
  assignmentGeneration: number;
  requiredChecksDigest: string;
}

export type VerificationCheckInput = VerificationCheckInputBase & VerificationStageTarget;

export type VerificationCheckResult = VerificationCheckInput & {
  evidenceDigest: string;
  outcome: VerificationOutcome;
  reason: VerificationReason;
};

export interface VerificationCandidateReceipt {
  candidate: VerificationCandidateIdentity;
  ref: string;
  durability: 'local_only';
  preservedAt: string;
  receiptDigest: string;
}

export const EVIDENCE_ONLY_CATEGORIES = ['measurement', 'reproduction'] as const;
export type EvidenceOnlyCategory = (typeof EVIDENCE_ONLY_CATEGORIES)[number];

export const TASK_DELIVERY_MODES = ['source', 'evidence_only'] as const;
export type TaskDeliveryMode = (typeof TASK_DELIVERY_MODES)[number];

export interface SharedEvidenceOnlyPolicy {
  enabled: boolean;
  policyVersion: string;
  policyDigest: string;
  allowedCategories: EvidenceOnlyCategory[];
  requiredChecks: string[];
}

export interface SharedEvidenceOnlyDeclaration {
  category: EvidenceOnlyCategory;
  policyVersion: string;
  policyDigest: string;
  requiredChecks: string[];
}

export const VERIFICATION_JOBS_PROTOCOL_V1 = 'verification-jobs-v1';
export const CHILD_RESULTS_PROTOCOL_V1 = 'child-results-v1';

export const VERIFICATION_JOB_STATES = [
  'pending',
  'leased',
  'suspect',
  'passed',
  'assertion_failed',
  'waiting_unavailable',
  'escalated',
  'superseded',
] as const;
export type VerificationJobState = (typeof VERIFICATION_JOB_STATES)[number];

export const VERIFICATION_JOB_GENERATION_STATES = [
  'active',
  'passed',
  'assertion_failed',
  'unavailable',
  'unknown',
  'suspect',
  'fenced',
  'expired',
] as const;
export type VerificationJobGenerationState = (typeof VERIFICATION_JOB_GENERATION_STATES)[number];

/** Additive, default-off positive grant for verification check-job execution and bundle transfer. */
export interface SharedVerificationGrant {
  enabled: boolean;
  stages: VerificationStage[];
  checkIds: string[];
  profileDigests: string[];
  allowBundleRead: boolean;
  allowBundleUpload: boolean;
}

export interface FailedVerificationEnvironment {
  environmentId: string;
  failedAt: string;
  failedGeneration: number;
  failureReason: UnavailableVerificationReason;
  failedProbeDigest: string;
  failedAtRepairEpoch: number;
}

/** Operator-only durable monotonic repair proof for a stable environmentId (§3.8 / §4.2). */
export interface SharedEnvironmentRepairProof {
  environmentId: string;
  repairEpoch: number;
  repairedAt: string;
  repairedByOperatorId: string;
  reason: string;
  evidenceDigest: string;
}

export interface SharedVerificationJobRecoveryState {
  replacementsUsed: number;
  maxReplacements: number;
  failedEnvironments: FailedVerificationEnvironment[];
  waitingSince?: string;
  waitEscalatedAt?: string;
  exhaustedEscalatedAt?: string;
  lastOutcome?: VerificationOutcome;
  lastReason?: VerificationReason;
}

export interface SharedAcceptedVerificationAttestation {
  keyId: string;
  algorithm: 'ed25519';
  nonceHash: string;
  issuedAt: string;
  executorRef: string;
  sandboxBoundaryId: string;
  environmentId: string;
  inputBundleDigest: string;
  reprobeReceiptDigest: string;
  evidenceBundleDigest: string;
  attestationDigest: string;
  signature: string;
}

export interface SharedVerificationJobGeneration {
  generation: number;
  leaseId: string;
  credentialId: string;
  userId: string;
  poolId: string;
  hostId: string;
  agentId: string;
  sessionId: string;
  sessionGeneration: number;
  processInstanceId: string;
  workspaceId?: string;
  tokenHash: string;
  claimNonceHash: string;
  leaseRevision: number;
  renewSequence: number;
  leaseExpiresAt: string;
  renewBy: string;
  noProgressDeadlineAt: string;
  continuousDeadlineAt: string;
  probeDigest: string;
  environmentId: string;
  attemptFingerprint: string;
  state: VerificationJobGenerationState;
  failureReason?: VerificationReason;
  evidenceDigest?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SharedVerificationJobRecord {
  jobId: string;
  runId: string;
  scopeId: string;
  stage: VerificationStage;
  target: VerificationTargetIdentity;
  checkId: string;
  profileVersion: string;
  profileDigest: string;
  policyDigest: string;
  inputsDigest: string;
  inputDigest: string;
  requiredChecksDigest: string;
  eligibilityGeneration: number;
  state: VerificationJobState;
  latestGeneration: number;
  generations: SharedVerificationJobGeneration[];
  acceptedResult?: VerificationCheckResult;
  acceptedAttestation?: SharedAcceptedVerificationAttestation;
  acceptedReportDigest?: string;
  acceptedEvidenceRef?: string;
  acceptedGeneration?: number;
  acceptedAt?: string;
  transferKey?: string;
  recovery: SharedVerificationJobRecoveryState;
  createdAt: string;
  updatedAt: string;
}

export interface SharedVerificationJobIdentityKey {
  scopeId: string;
  runId: string;
  stage: VerificationStage;
  target: VerificationTargetIdentity;
  checkId: string;
  profileVersion: string;
  profileDigest: string;
  policyDigest: string;
  inputsDigest: string;
}

export interface SharedPendingVerificationJobInput extends SharedVerificationJobIdentityKey {
  requiredChecksDigest: string;
  transferKey?: string;
}

export interface AllocateVerificationJobGenerationInput {
  runId: string;
  jobId: string;
  expectedEligibilityGeneration: number;
  leaseId: string;
  credentialId: string;
  userId: string;
  poolId: string;
  hostId: string;
  agentId: string;
  sessionId: string;
  sessionGeneration: number;
  processInstanceId: string;
  workspaceId?: string;
  tokenHash: string;
  claimNonceHash: string;
  leaseExpiresAt: string;
  renewBy: string;
  noProgressDeadlineAt: string;
  continuousDeadlineAt: string;
  probeDigest: string;
  environmentId: string;
  attemptFingerprint: string;
}

export interface SharedVerificationBundleRecord {
  transferKey: string;
  bundleDigest: string;
  scopeId: string;
  runId: string;
  stage: VerificationStage;
  target: VerificationTargetIdentity;
  diffEntries?: VerifiedDiffEntry[];
  actualPaths?: string[];
  diffDigest?: string;
  createdAt: string;
}

export type SharedLegacyVerificationRecheckState =
  'checking' | 'review_ready' | 'cleared' | 'failed';

export interface SharedLegacyVerificationRecheckRecord {
  recheckId: string;
  requestId: string;
  scopeId: string;
  runId: string;
  taskId: string;
  sourceAttempt: number;
  currentTaskAttempt: number;
  priorReviewId: string;
  priorProducerAssignmentId: string;
  originalProducerMemberId: string;
  originalProducerUserId: string;
  baseSha: string;
  commitSha: string;
  treeSha: string;
  sourceDigest: string;
  checksDigest: string;
  policyDigest: string;
  requiredChecksDigest: string;
  requiredChecks: string[];
  transferKey: string;
  verificationJobIds: string[];
  state: SharedLegacyVerificationRecheckState;
  confirmedByUserId: string;
  confirmedByCredentialId: string;
  confirmVerificationOnly: true;
  createdAt: string;
  updatedAt: string;
  clearedByReviewId?: string;
  failedByReviewId?: string;
}

export type SharedWaitingCandidateResumeState =
  'waiting_checks' | 'checks_passed' | 'checks_failed';

export interface SharedWaitingCandidateRecord {
  waitingCandidateId: string;
  originalAssignmentId: string;
  originalProducerMemberId: string;
  originalProducerUserId: string;
  taskId: string;
  workAttempt: number;
  baseSha: string;
  commitSha: string;
  treeSha: string;
  sourceDigest: string;
  policyDigest: string;
  requiredChecks: string[];
  requiredChecksDigest: string;
  unavailableCheckIds: string[];
  transferKey: string;
  verificationJobIds: string[];
  resumeState: SharedWaitingCandidateResumeState;
  failedJobIds?: string[];
  resumedAt?: string;
  resumeIncarnationId?: string;
  resumedTokenHash?: string;
  resumedProcessInstanceId?: string;
  resumedSessionId?: string;
  resumedGeneration?: number;
  recordedResumeIncarnationId?: string;
  recordedLeaseRevision?: number;
  recordedAt?: string;
  recordedProofDigest?: string;
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SharedRetainedVerificationEvidence {
  evidenceRef: string;
  jobId: string;
  generation: number;
  evidenceDigest: string;
  entries: VerificationEvidenceManifestEntry[];
  retainedAt: string;
}

export interface SharedVerifierKeyRecord {
  keyId: string;
  publicKey: string;
  tenantId: string;
  scopeId: string;
  poolId: string;
  hostId: string;
  allowedProfileDigests: string[];
  allowedSandboxBoundaryIds: string[];
  expiresAt: string;
  revokedAt: string | null;
}

export interface VerificationEvidenceManifestEntry {
  kind: string;
  digests: Record<string, string>;
}

export interface VerificationReprobeReceipt {
  probeDigest: string;
  probedAt: string;
  expiresAt: string;
  profileDigest: string;
  inputsDigest: string;
  status: 'ready' | 'unavailable' | 'unknown';
  outcome: 'pass' | 'unavailable' | 'unknown';
  reason: VerificationReason;
  trusted: boolean;
  receiptDigest: string;
}

export interface VerificationAttestation {
  keyId: string;
  algorithm: 'ed25519';
  nonce: string;
  issuedAt: string;
  executorRef: string;
  sandboxBoundaryId: string;
  environmentId: string;
  inputBundleDigest: string;
  reprobeReceiptDigest: string;
  evidenceBundleDigest: string;
  attestationDigest: string;
  signature: string;
}

export interface VerificationReportEnvelope {
  jobId: string;
  generation: number;
  leaseId: string;
  token: string;
  result: VerificationCheckResult;
  reprobe: VerificationReprobeReceipt;
  attestation: VerificationAttestation;
  evidence: VerificationEvidenceManifestEntry[];
}

export interface SharedVerificationReportInput extends SharedEnvelope, VerificationReportEnvelope {
  runId: string;
  sessionId: string;
  sessionGeneration: number;
  processInstanceId: string;
}

export interface SharedVerificationReportView {
  jobId: string;
  runId: string;
  scopeId: string;
  generation: number;
  state: VerificationJobState;
  generationState: VerificationJobGenerationState;
  acceptedResult?: VerificationCheckResult;
  acceptedAttestation?: SharedAcceptedVerificationAttestation;
  acceptedReportDigest?: string;
  acceptedEvidenceRef?: string;
  acceptedGeneration?: number;
  acceptedAt?: string;
  outcome: VerificationOutcome;
  reason: VerificationReason;
  replayed: boolean;
}

export interface SharedVerificationInboxInput extends SharedEnvelope {
  scopeId: string;
  runId?: string;
  sessionId: string;
  sessionGeneration: number;
}

export interface SharedVerificationInboxItem {
  jobId: string;
  runId: string;
  scopeId: string;
  stage: VerificationStage;
  target: VerificationTargetIdentity;
  checkId: string;
  profileVersion: string;
  profileDigest: string;
  policyDigest: string;
  inputsDigest: string;
  inputDigest: string;
  requiredChecksDigest: string;
  eligibilityGeneration: number;
  state: VerificationJobState;
  transferKey?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SharedVerificationInboxView {
  scopeId: string;
  items: SharedVerificationInboxItem[];
}

export interface SharedVerificationClaimInput extends SharedEnvelope {
  runId: string;
  scopeId: string;
  sessionId: string;
  sessionGeneration: number;
  processInstanceId: string;
  jobId: string;
  expectedEligibilityGeneration: number;
  workspaceId?: string;
}

export interface SharedVerificationClaimView {
  jobId: string;
  runId: string;
  scopeId: string;
  stage: VerificationStage;
  target: VerificationTargetIdentity;
  checkId: string;
  profileVersion: string;
  profileDigest: string;
  policyDigest: string;
  inputsDigest: string;
  inputDigest: string;
  requiredChecksDigest: string;
  transferKey?: string;
  generation: number;
  eligibilityGeneration: number;
  leaseId: string;
  token: string;
  claimNonce: string;
  environmentId: string;
  probeDigest: string;
  workspaceId?: string;
  processInstanceId: string;
  leaseRevision: number;
  renewSequence: number;
  leaseExpiresAt: string;
  renewBy: string;
  noProgressDeadlineAt: string;
  continuousDeadlineAt: string;
  state: VerificationJobState;
  generationState: VerificationJobGenerationState;
  createdAt: string;
}

export interface SharedVerificationRenewInput extends SharedEnvelope {
  runId: string;
  sessionId: string;
  sessionGeneration: number;
  processInstanceId: string;
  jobId: string;
  generation: number;
  leaseId: string;
  token: string;
  expectedLeaseRevision: number;
  renewSequence: number;
}

export interface SharedVerificationRenewView {
  jobId: string;
  runId: string;
  scopeId: string;
  generation: number;
  leaseId: string;
  processInstanceId: string;
  leaseRevision: number;
  renewSequence: number;
  leaseExpiresAt: string;
  renewBy: string;
  noProgressDeadlineAt: string;
  continuousDeadlineAt: string;
  sessionExpiresAt: string;
  state: VerificationJobGenerationState;
}
