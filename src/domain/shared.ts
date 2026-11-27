import type { GitHubClient } from '../adapters/github';
import type { SlotProgressPhase } from './wave1-types';
/** Dedicated shared coordination identity and persisted foundation records. */
export type SharedRole = 'planner' | 'worker' | 'reviewer';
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
  roles: SharedRole[];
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
  github?: GitHubClient;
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
}
export interface SharedGrantInput extends SharedEnvelope {
  scopeId: string;
  poolId: string;
  expectedRevision: number;
  roles: SharedRole[];
  capabilities: string[];
  workspaces: SharedWorkspace[];
  maxConcurrent: number;
  enabled: boolean;
}
export interface SharedRegisterInput extends SharedEnvelope {
  scopeId: string;
  hostId: string;
  agentId: string;
  bootId: string;
  roles: SharedRole[];
  capabilities: string[];
  workspaceIds: string[];
  maxConcurrent: number;
  runnerType: 'cli' | 'mcp' | 'bb';
  provider: string;
}
export interface SharedHeartbeatInput extends SharedEnvelope {
  scopeId: string;
  sessionId: string;
  generation: number;
  activity: string;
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
}
export type SharedOperation = keyof SharedInputs;
export interface SharedScopeRecord extends Omit<
  SharedScopeInput,
  keyof SharedEnvelope | 'expectedRevision'
> {
  tenantId: string;
  mailboxes?: { worker: string; reviewer: string };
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
  taskLabels: Record<string, SharedTaskDefinition>;
  requiredChecks?: string[];
  coordination?: SharedCoordinationState;
  memberIdentities: Array<{
    memberId: string;
    sessionId: string;
    role: SharedRole;
    number: number;
  }>;
}

export type SharedAssignmentKind = 'planning' | 'work' | 'review';
export interface SharedCheck {
  name: string;
  status: 'pass' | 'fail' | 'pending';
  evidenceDigest: string;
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
      }
    | {
        kind: 'work';
        taskId: string;
        expectedAttempt: number;
        expectedSourceDigest?: never;
        expectedPlanningAttempt?: never;
        designReviewReceiptId?: never;
      }
    | {
        kind: 'review';
        taskId: string;
        expectedAttempt: number;
        expectedSourceDigest: string;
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
        processState: 'running' | 'waiting';
      }
    | {
        kind: 'work' | 'review';
        taskId: string;
        attempt: number;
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
  role: SharedRole;
}
export interface SharedInboxAckInput extends SharedEnvelope {
  scopeId: string;
  sessionId: string;
  generation: number;
  messageIds: string[];
  role: SharedRole;
}
export interface SharedTaskDefinition {
  key: string;
  title: string;
  capabilities: string[];
  reviewCapabilities: string[];
  integration: boolean;
  selectedMemberId?: string;
}
export interface SharedInvitationRecord {
  messageId: string;
  mailboxActorId: string;
  kind: SharedAssignmentKind;
  taskId?: string;
  attempt?: number;
  planningAttempt?: number;
  sourceDigest?: string;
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
  role: 'worker';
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
  kind: 'issue' | 'child' | 'dependency' | 'dashboard';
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
