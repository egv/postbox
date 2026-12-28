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

/** Use the prompt representation when budgeting peer data, including escaped delimiters. */
export function serializeBlackboardData(value: object | string): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026');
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

export interface CrossCrewPactTaskScope {
  taskId: string;
  territory: string[];
  contracts: string[];
}

/** Durable overlap and age snapshots, independent of the bounded blackboard projection. */
export interface CrossCrewPactParticipantScope {
  runId: string;
  createdAt: string;
  tasks: CrossCrewPactTaskScope[];
}

export interface CrossCrewScopedTerms {
  /** Stored in the existing terms JSON; absent on legacy unilateral agreements. */
  participants?: CrossCrewPactParticipantScope[];
}

export interface CrossCrewSequenceTerms extends CrossCrewScopedTerms {
  reason: string;
  dependencies: CrossCrewDependencyTerms[];
}

export interface CrossCrewDeduplicateTerms extends CrossCrewScopedTerms {
  reason: string;
  /** Redundant tasks in the dependent run (the proposer for unilateral agreements). */
  taskIds: string[];
  dependencies?: CrossCrewDependencyTerms[];
}

export interface CrossCrewPartitionTerms extends CrossCrewScopedTerms {
  reason: string;
  partitions: CrossCrewTerritoryPartition[];
}

export interface CrossCrewSharedContractTerms extends CrossCrewScopedTerms {
  reason: string;
  contracts: string[];
}

export interface CrossCrewEscalationTerms extends CrossCrewScopedTerms {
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

type CrossCrewCycleEdge = Readonly<
  Pick<CrossCrewDependency, 'tenantId' | 'scopeId' | 'dependentRunId' | 'upstreamRunId' | 'state'>
>;

/**
 * True if the combined persisted and proposed run graph contains any cycle,
 * including a pre-existing one. Supply the complete ledger, not a bounded
 * blackboard projection. Both inputs are filtered to the exact tenant/scope.
 * Cancelled rows contribute no edge; waiting, satisfied and upstream_failed
 * rows still define structural dependencies. Task IDs and git mode do not
 * affect the run graph, and duplicate run pairs count only once.
 * This is an additive check: proposed rows do not replace existing rows.
 * Inputs are never mutated; loading and transactional enforcement are caller-owned.
 */
export function wouldCreateCrossCrewCycle(input: {
  tenantId: string;
  scopeId: string;
  existing: readonly CrossCrewCycleEdge[];
  proposed: readonly CrossCrewCycleEdge[];
}): boolean {
  const graph = new Map<string, Set<string>>();
  const indegree = new Map<string, number>();
  for (const edges of [input.existing, input.proposed]) {
    for (const edge of edges) {
      if (
        edge.tenantId !== input.tenantId ||
        edge.scopeId !== input.scopeId ||
        edge.state === 'cancelled'
      ) {
        continue;
      }
      const { dependentRunId, upstreamRunId } = edge;
      let upstreams = graph.get(dependentRunId);
      if (!upstreams) {
        upstreams = new Set();
        graph.set(dependentRunId, upstreams);
      }
      if (upstreams.has(upstreamRunId)) continue;
      upstreams.add(upstreamRunId);
      if (!indegree.has(dependentRunId)) indegree.set(dependentRunId, 0);
      indegree.set(upstreamRunId, (indegree.get(upstreamRunId) ?? 0) + 1);
    }
  }

  // Iterative topological traversal also handles ledgers deeper than the call stack.
  const ready: string[] = [];
  for (const [runId, count] of indegree) {
    if (count === 0) ready.push(runId);
  }
  for (const runId of ready) {
    for (const upstreamRunId of graph.get(runId) ?? []) {
      const remaining = indegree.get(upstreamRunId)! - 1;
      indegree.set(upstreamRunId, remaining);
      if (remaining === 0) ready.push(upstreamRunId);
    }
  }
  return ready.length !== indegree.size;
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

/** Bounded per-target awareness; the bus retains individual milestone identities. */
export interface CrossCrewBulletinAggregate {
  entries: CrossCrewBulletin[];
  summary: string;
  paths: string[];
  updatedAt: string;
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
  /** Coordinator-owned effective local declarations before an additive amendment. */
  previousTasks?: readonly BlackboardTaskEntry[];
}

/** The caller supplies the observed ledger version; policy never trusts a replacement pact. */
export interface CrossCrewPactExpectation {
  expectedState: CrossCrewPactState;
  expectedRound: 1 | 2;
}

export type CrossCrewPactResponse = CrossCrewPactExpectation & {
  pactId: string;
} & (
    | { action: 'accept' }
    | { action: 'reject' }
    | { action: 'counter'; proposal: Exclude<CrossCrewPactDetails, { kind: 'escalate' }> }
    | { action: 'escalate'; escalation: CrossCrewEscalationTerms }
  );
export type CrossCrewPactResponseAction = CrossCrewPactResponse['action'];

export type CrossCrewEvent =
  | CrossCrewBulletin
  | ({ kind: 'pact_timeout'; pactId: string } & Partial<CrossCrewPactExpectation>)
  | ({ kind: 'pact_response' } & CrossCrewPactResponse);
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
