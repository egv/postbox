import { createHash } from 'node:crypto';
import type {
  ArbiterDirective,
  BlackboardRunEntry,
  CrossCrewArbiter,
  CrossCrewContext,
  CrossCrewDependency,
  CrossCrewDependencyTerms,
  CrossCrewEventContext,
  CrossCrewPact,
  CrossCrewPactDetails,
  CrossCrewPlanContext,
  PeerRelationDeclaration,
} from '../domain/cross-crew';
import { PostboxError } from '../domain/errors';
import { territoryOverlap } from '../domain/territory';

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed))
    throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew timestamp');
  return parsed;
}

function compareAge(
  left: Pick<BlackboardRunEntry, 'createdAt' | 'runId'>,
  right: Pick<BlackboardRunEntry, 'createdAt' | 'runId'>,
): number {
  return (
    timestamp(left.createdAt) - timestamp(right.createdAt) || compareText(left.runId, right.runId)
  );
}

function recordId(kind: 'pact' | 'dependency', context: CrossCrewContext, terms: unknown): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([context.tenantId, context.scopeId, terms]))
    .digest('hex');
  return `cross-crew:${kind}:${digest}`;
}

function unsupported(reason: string): never {
  throw new PostboxError(
    'UNSUPPORTED_CAPABILITY',
    `Cross-crew negotiation is not implemented: ${reason}`,
  );
}

/** Resolve only caller-supplied persisted IDs; proposal keys are not task IDs. */
function taskIds(context: CrossCrewPlanContext, keys: readonly string[]): string[] {
  const localTasks = context.blackboard.entries.find(
    (entry) => entry.runId === context.runId,
  )?.tasks;
  return keys
    .map((key) => {
      if (!context.plan.tasks.some((task) => task.key === key)) {
        throw new PostboxError('BAD_REQUEST', `Unknown cross-crew task key: ${key}`);
      }
      const matches = localTasks?.filter((task) => task.key === key) ?? [];
      if (matches.length !== 1 || !matches[0]!.taskId) {
        throw new PostboxError('CONFLICT', `Cross-crew task requires a persisted ID: ${key}`);
      }
      return matches[0]!.taskId;
    })
    .sort(compareText);
}

/** Unresolved active overlap belongs to the later negotiation policy. */
function requireResolvedOverlap(
  context: CrossCrewPlanContext,
  relations: readonly PeerRelationDeclaration[],
): void {
  const { plan } = context;
  for (const peer of context.blackboard.entries) {
    if (peer.runId === context.runId || ['done', 'stopped', 'failed'].includes(peer.state))
      continue;
    const peerTerritory = [...peer.territory, ...peer.tasks.flatMap((task) => task.territory)];
    const peerContracts = new Set([
      ...peer.contracts,
      ...peer.tasks.flatMap((task) => task.contracts),
    ]);
    const subjects = plan.tasks.length
      ? plan.tasks
      : [{ key: undefined, territory: plan.territory, contracts: plan.contracts }];
    for (const task of subjects) {
      // Task declarations refine the run summary; omitted fields inherit its scope.
      const territory = task.territory ?? plan.territory ?? [];
      const contracts = task.contracts ?? plan.contracts ?? [];
      const overlaps =
        territoryOverlap(territory, peerTerritory).length > 0 ||
        contracts.some((contract) => peerContracts.has(contract));
      const resolved = relations.some(
        (relation) =>
          relation.targetRunId === peer.runId &&
          (relation.taskKeys === undefined ||
            (task.key !== undefined && relation.taskKeys.includes(task.key))),
      );
      if (overlaps && !resolved) unsupported(`unresolved overlap with ${peer.runId}`);
    }
  }
}

/** Pure synchronous Class B policy. The coordinator owns persistence and dependency fulfillment. */
export class HybridPeerArbiter implements CrossCrewArbiter {
  readonly mode = 'hybrid';

  evaluatePlan(context: CrossCrewPlanContext): ArbiterDirective {
    if (context.blackboard.scopeId !== context.scopeId) {
      throw new PostboxError('BAD_REQUEST', 'Cross-crew blackboard scope does not match');
    }
    const relations = [
      ...(context.plan.peerRelations ?? []),
      ...context.plan.tasks.flatMap((task) => task.peerRelations ?? []),
    ];
    const accepted = relations.map((relation) => {
      if (relation.kind !== 'sequence' && relation.kind !== 'deduplicate') {
        unsupported(relation.kind);
      }
      const peer = context.blackboard.entries.find((entry) => entry.runId === relation.targetRunId);
      if (!peer || peer.runId === context.runId) {
        throw new PostboxError('BAD_REQUEST', 'Cross-crew relation requires a known peer run');
      }
      if (compareAge(peer, { runId: context.runId, createdAt: context.runCreatedAt }) >= 0) {
        throw new PostboxError(
          'CONFLICT',
          'Unilateral cross-crew relations must target an older run',
        );
      }
      if (
        relation.upstreamTaskId !== undefined &&
        !peer.tasks.some((task) => task.taskId === relation.upstreamTaskId)
      ) {
        throw new PostboxError('BAD_REQUEST', 'Unknown cross-crew upstream task ID');
      }
      if (relation.taskKeys !== undefined && relation.taskKeys.length === 0) {
        throw new PostboxError('BAD_REQUEST', 'Cross-crew task selection must not be empty');
      }
      // Omitted taskKeys means whole-run scope, including declarations nested in tasks.
      const selectedIds =
        relation.taskKeys === undefined
          ? relation.kind === 'deduplicate'
            ? taskIds(
                context,
                context.plan.tasks.map((task) => task.key),
              )
            : []
          : taskIds(context, relation.taskKeys);
      if (relation.kind === 'deduplicate' && selectedIds.length === 0) {
        throw new PostboxError('BAD_REQUEST', 'Deduplication requires redundant tasks');
      }
      const dependencyTerms: CrossCrewDependencyTerms[] = (
        relation.taskKeys === undefined ? [undefined] : selectedIds
      ).map((dependentTaskId) => ({
        dependentRunId: context.runId,
        ...(dependentTaskId === undefined ? {} : { dependentTaskId }),
        upstreamRunId: peer.runId,
        ...(relation.upstreamTaskId === undefined
          ? {}
          : { upstreamTaskId: relation.upstreamTaskId }),
        gitMode: relation.gitMode ?? 'rebase_onto_peer',
      }));
      const reason = relation.reason ?? `Class B ${relation.kind} behind older peer ${peer.runId}`;
      const details: CrossCrewPactDetails =
        relation.kind === 'sequence'
          ? { kind: 'sequence', terms: { reason, dependencies: dependencyTerms } }
          : {
              kind: 'deduplicate',
              terms: { reason, taskIds: selectedIds, dependencies: dependencyTerms },
            };
      const expiresAt = new Date(timestamp(context.now) + context.pactTimeoutSeconds * 1000);
      if (!Number.isFinite(expiresAt.getTime()) || context.pactTimeoutSeconds < 0) {
        throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew pact timeout');
      }
      const pact: CrossCrewPact = {
        ...details,
        pactId: recordId('pact', context, [context.runId, peer.runId, details]),
        tenantId: context.tenantId,
        scopeId: context.scopeId,
        proposerRunId: context.runId,
        targetRunId: peer.runId,
        arbiterMode: this.mode,
        state: 'accepted',
        round: 1,
        expiresAt: expiresAt.toISOString(),
        decidedBy: `cross-crew:${this.mode}`,
        createdAt: context.now,
        updatedAt: context.now,
      };
      return { peer, pact, dependencyTerms };
    });
    requireResolvedOverlap(context, relations);
    if (!accepted.length) return { kind: 'allow' };

    accepted.sort(
      (left, right) =>
        compareAge(left.peer, right.peer) || compareText(left.pact.pactId, right.pact.pactId),
    );
    const pacts = new Map<string, CrossCrewPact>();
    const dependencies = new Map<string, CrossCrewDependency>();
    for (const acceptedPact of accepted) {
      pacts.set(acceptedPact.pact.pactId, acceptedPact.pact);
      for (const terms of acceptedPact.dependencyTerms) {
        const depId = recordId('dependency', context, terms);
        dependencies.set(depId, {
          ...terms,
          depId,
          tenantId: context.tenantId,
          scopeId: context.scopeId,
          state: 'waiting',
          createdAt: context.now,
          updatedAt: context.now,
        });
      }
    }
    return {
      kind: 'apply_pact',
      pacts: [...pacts.values()],
      dependencies: [...dependencies.values()],
    };
  }

  evaluateEvent(context: CrossCrewEventContext): ArbiterDirective {
    return unsupported(`event ${context.event.kind}`);
  }
}
