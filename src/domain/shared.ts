import type { GitHubClient, GitHubIssue } from '../adapters/github';
import type { PipelineStage, ReviewFinding, SlotProgressPhase, WaitReason } from './wave1-types';
import type { VerificationOutcome, VerificationReason } from './verification';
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
  ): Promise<SharedGitHubPullRequest[]>;
  upsertPullRequest?(
    scope: SharedRepositoryIdentity,
    input: SharedGitHubPullRequestInput,
    authorize?: () => void,
  ): Promise<SharedGitHubPullRequest>;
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
}
export interface SharedConfiguration {
  /** Optional owner-provisioned real bearer; reread and authenticated each automation pass. */
  automationCredentialFile?: string;
  /** Trusted App webhook origin secret; never a contributor/owner credential. */
  webhookSecret?: Uint8Array;
  github?: GitHubClient & SharedGitHubExtendedApi;
  collaborationId: string;
  keyId: string;
  replayKey: Uint8Array;
  credentials: SharedCredential[];
  acceptedDesigns?: SharedAcceptedDesign[];
  artifactOrigins?: string[];
  leasePolicy?: { noProgressMs?: number; continuousMs?: number };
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
}
export interface SharedHeartbeatInput extends SharedEnvelope {
  scopeId: string;
  sessionId: string;
  generation: number;
  activity: string;
  readiness?: SharedVerificationReadinessOffer[];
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
}
export type SharedOperation = keyof SharedInputs;
export interface SharedScopeRecord extends Omit<
  SharedScopeInput,
  keyof SharedEnvelope | 'expectedRevision'
> {
  tenantId: string;
  mailboxes?: { worker: string; reviewer: string; qa?: string };
  revision: number;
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
  operation: SharedOperation;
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
export interface SharedRunRecord {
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
  projectionState: 'pending' | 'confirmed' | 'uncertain' | 'blocked';
  dashboardCommentId?: string;
  taskLabels: Record<
    string,
    SharedTaskDefinition & {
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
  waitReason?: WaitReason;
  ownerNeeded?: boolean;
  questions?: GitHubQuestionThread[];
  qaReports?: QaVerificationReport[];
  deliveryPr?: DeliveryPullRequest;
  followUpIssues?: FollowUpIssueRecord[];
  coordination?: SharedCoordinationState;
  memberIdentities: Array<{
    memberId: string;
    sessionId: string;
    role: SharedTeamRole;
    number: number;
  }>;
}

export type SharedAssignmentKind = 'planning' | 'work' | 'review' | 'qa';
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
  );
export interface SharedReviewInput extends SharedResultIdentity {
  sourceDigest: string;
  decision: 'SHIP' | 'NEEDS_WORK' | 'MAJOR_RETHINK';
  feedback: string;
  findings?: ReviewFinding[];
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
  extends SharedEnvelope, SharedExecutionIdentity, QaVerificationReport {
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
  sourceDigest?: string;
  reviewedIntegrationSha?: string;
  checksDigest?: string;
  state: 'active' | 'claimed' | 'retired';
  eligibilityGeneration: number;
  assignmentId?: string;
  sessionId?: string;
  retirementReason?: string;
}
export interface SharedAssignmentRecord {
  assignmentId: string;
  kind: SharedAssignmentKind;
  runId: string;
  scopeId: string;
  taskId?: string;
  attempt?: number;
  planningAttempt?: number;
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
  progress?: SharedProgressReport & { lastProgressAt: string };
  leaseExpiresAt: string;
  renewBy: string;
  noProgressDeadlineAt: string;
  continuousDeadlineAt: string;
  state: 'active' | 'suspect' | 'completed' | 'reviewed' | 'fenced';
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
export interface SharedCoordinationState {
  coordinatorActorId: string;
  invitations: SharedInvitationRecord[];
  assignments: SharedAssignmentRecord[];
  outcomes: SharedOutcomeRecord[];
  reviewBindings: SharedReviewBinding[];
  quarantines: SharedQuarantine[];
  recoveries: SharedRecoveryRecord[];
  invitationGeneration: number;
  replacementWorkspaces?: Record<string, string>;
}

export interface SharedAdmitInput extends SharedEnvelope {
  scopeId: string;
  parentIssueId: string;
  parentIssueNumber: number;
}
export interface SharedPlanTask extends SharedTaskDefinition {
  description: string;
  dependsOn: string[];
  substantial: boolean;
  role: 'worker' | 'dev';
  existingIssueId?: string;
}
export interface SharedPlanInput extends SharedEnvelope, SharedExecutionIdentity {
  expectedRevision: number;
  designManifestDigest: string;
  designReviewReceiptId: string;
  expectedDesignRegistryRevision: number;
  planningAttempt: number;
  assignmentId: string;
  token: string;
  tasks: SharedPlanTask[];
}
export interface SharedReconcileInput extends SharedEnvelope {
  runId: string;
}
export interface SharedProjectionIntent {
  key: string;
  kind: 'issue' | 'child' | 'dependency' | 'dashboard' | 'question';
  questionId?: string;
  taskId?: string;
  dependencyId?: string;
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
export interface SharedChangeRequestInput extends SharedEnvelope {
  runId: string;
  blocker: SharedBlocker;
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
