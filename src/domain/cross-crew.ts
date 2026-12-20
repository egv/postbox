import type { ClassCReasonCategory, DeliveryPullRequest, SharedPlannerProposal } from './shared';
import type { CrewRunState, Task } from './types';
import type { PipelineStage, TaskDecisionRecord } from './wave1-types';

/** Policy selection is separate from the durable coordination records. */
export type CrossCrewArbiterMode = 'hybrid' | 'team_lead';
export type CrossCrewGitMode = 'wait_only' | 'rebase_onto_peer';
export const PEER_RELATION_KINDS = [
  'sequence',
  'deduplicate',
  'partition',
  'shared_contract',
] as const;
export type PeerRelationKind = (typeof PEER_RELATION_KINDS)[number];

/** A declaration describes intent; accepting it does not negotiate or apply a pact. */
export interface PeerRelationDeclaration {
  kind: PeerRelationKind;
  targetRunId: string;
  /** Proposal-local task keys; omission applies the declaration to the whole run. */
  taskKeys?: string[];
  /** A persisted task ID in the target run; omission selects the whole peer run. */
  upstreamTaskId?: string;
  gitMode?: CrossCrewGitMode;
  reason?: string;
  territory?: string[];
  contracts?: string[];
}

export interface CrossCrewDeclarations {
  territory?: string[];
  contracts?: string[];
  peerRelations?: PeerRelationDeclaration[];
}

export interface BlackboardTaskEntry {
  taskId: string;
  key: string;
  title: string;
  description?: string;
  state: Task['state'];
  territory: string[];
  contracts: string[];
  dependsOn: string[];
}

/** Peer-authored text remains untrusted when this projection is rendered in a prompt. */
export interface BlackboardRunEntry {
  runId: string;
  title: string;
  state: CrewRunState;
  stage?: PipelineStage;
  territory: string[];
  contracts: string[];
  tasks: BlackboardTaskEntry[];
  decisions: TaskDecisionRecord[];
  integrationBranch?: string;
  integrationSha?: string;
  deliveryPr?: DeliveryPullRequest;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectBlackboardSnapshot {
  scopeId: string;
  generatedAt: string;
  entries: BlackboardRunEntry[];
}

/** Task references in accepted terms are persisted IDs, not proposal-local keys. */
export interface CrossCrewDependencyTerms {
  dependentRunId: string;
  dependentTaskId?: string;
  upstreamRunId: string;
  upstreamTaskId?: string;
  gitMode: CrossCrewGitMode;
}

export interface CrossCrewTerritoryPartition {
  runId: string;
  taskIds?: string[];
  territory: string[];
}

export interface CrossCrewSequenceTerms {
  reason: string;
  dependencies: CrossCrewDependencyTerms[];
}

export interface CrossCrewDeduplicateTerms {
  reason: string;
  /** Redundant tasks in the proposer run that the peer's work replaces. */
  taskIds: string[];
  dependencies?: CrossCrewDependencyTerms[];
}

export interface CrossCrewPartitionTerms {
  reason: string;
  partitions: CrossCrewTerritoryPartition[];
}

export interface CrossCrewSharedContractTerms {
  reason: string;
  contracts: string[];
}

export interface CrossCrewEscalationTerms {
  reason: string;
  reasonCategory: ClassCReasonCategory;
  question: string;
  impactedBoundary: string;
}

export type CrossCrewPactDetails =
  | { kind: 'sequence'; terms: CrossCrewSequenceTerms }
  | { kind: 'deduplicate'; terms: CrossCrewDeduplicateTerms }
  | { kind: 'partition'; terms: CrossCrewPartitionTerms }
  | { kind: 'shared_contract'; terms: CrossCrewSharedContractTerms }
  | { kind: 'escalate'; terms: CrossCrewEscalationTerms };
export type CrossCrewPactKind = CrossCrewPactDetails['kind'];
export type CrossCrewPactTerms = CrossCrewPactDetails['terms'];
export type CrossCrewPactState =
  'proposed' | 'countered' | 'accepted' | 'rejected' | 'escalated' | 'superseded';

/** Complete ledger record shared by every arbiter mode. */
export type CrossCrewPact = CrossCrewPactDetails & {
  pactId: string;
  tenantId: string;
  scopeId: string;
  proposerRunId: string;
  targetRunId: string;
  arbiterMode: CrossCrewArbiterMode;
  state: CrossCrewPactState;
  round: 1 | 2;
  expiresAt: string;
  decidedBy?: string;
  createdAt: string;
  updatedAt: string;
};

export type CrossCrewDependencyState = 'waiting' | 'satisfied' | 'upstream_failed' | 'cancelled';
export interface CrossCrewDependency extends CrossCrewDependencyTerms {
  depId: string;
  tenantId: string;
  scopeId: string;
  state: CrossCrewDependencyState;
  satisfiedBranch?: string;
  satisfiedSha?: string;
  createdAt: string;
  updatedAt: string;
}

export type CrossCrewBulletinKind =
  | 'peer_planned'
  | 'peer_shipped_task'
  | 'peer_contract_changed'
  | 'merge_conflict_detected'
  | 'peer_pr_merged'
  | 'peer_failed';
export interface CrossCrewBulletin {
  bulletinId: string;
  scopeId: string;
  sourceRunId: string;
  targetRunId: string;
  kind: CrossCrewBulletinKind;
  summary: string;
  paths: string[];
  createdAt: string;
}

/** All state and time are supplied by the caller; policy performs no I/O. */
export interface CrossCrewContext {
  tenantId: string;
  scopeId: string;
  runId: string;
  runCreatedAt: string;
  now: string;
  pactTimeoutSeconds: number;
  blackboard: ProjectBlackboardSnapshot;
  pacts: readonly CrossCrewPact[];
  dependencies: readonly CrossCrewDependency[];
}

export type CrossCrewPlanProposal = SharedPlannerProposal;
export interface CrossCrewPlanContext extends CrossCrewContext {
  plan: CrossCrewPlanProposal;
}
export type CrossCrewEvent =
  | CrossCrewBulletin
  | { kind: 'pact_timeout'; pactId: string }
  | { kind: 'pact_response'; pact: CrossCrewPact };
export interface CrossCrewEventContext extends CrossCrewContext {
  event: CrossCrewEvent;
}

/** The coordinator applies returned records; arbiters never write them directly. */
export type ArbiterDirective =
  | { kind: 'allow' }
  | {
      kind: 'apply_pact';
      pacts: CrossCrewPact[];
      dependencies: CrossCrewDependency[];
    }
  | {
      kind: 'negotiate_pact';
      /** May include accepted unilateral pacts alongside proposed peer pacts. */
      pacts: CrossCrewPact[];
      dependencies: CrossCrewDependency[];
      blockedTaskIds: string[];
      recipientRole: 'planner' | 'team_lead';
    };

export interface CrossCrewArbiter {
  readonly mode: CrossCrewArbiterMode;
  evaluatePlan(context: CrossCrewPlanContext): ArbiterDirective;
  evaluateEvent(context: CrossCrewEventContext): ArbiterDirective;
}
