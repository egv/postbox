import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  ArbiterDirective,
  BlackboardRunEntry,
  BlackboardTaskEntry,
  CrossCrewArbiter,
  CrossCrewContext,
  CrossCrewDependency,
  CrossCrewDependencyTerms,
  CrossCrewEventContext,
  CrossCrewPact,
  CrossCrewPactDetails,
  CrossCrewPlanContext,
  PeerRelationDeclaration,
  ProjectBlackboardSnapshot,
} from '../domain/cross-crew';
import { serializeBlackboardData } from '../domain/cross-crew';
import { PostboxError } from '../domain/errors';
import { territoryOverlap } from '../domain/territory';
import type { TaskDecisionRecord } from '../domain/wave1-types';

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed))
    throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew timestamp');
  return parsed;
}

/** Caller-owned projection of persisted run data; building the snapshot performs no I/O. */
export interface BlackboardRunSource extends Omit<
  BlackboardRunEntry,
  'title' | 'territory' | 'contracts' | 'tasks' | 'decisions'
> {
  tenantId: string;
  scopeId: string;
  brief: string;
  territory?: readonly string[];
  contracts?: readonly string[];
  tasks?: readonly BlackboardTaskEntry[];
  decisions?: readonly TaskDecisionRecord[];
}

const BLACKBOARD_BYTES = 16_384;
// Leave room for other peers even when a single run has an unusually large plan.
const BLACKBOARD_ENTRY_BYTES = BLACKBOARD_BYTES / 2;
const DELIVERED_WINDOW_MS = 24 * 60 * 60 * 1000;
const DELIVERED_LIMIT = 20;

function jsonBytes(value: object | string): number {
  return Buffer.byteLength(serializeBlackboardData(value), 'utf8');
}

/** Include JSON and prompt escaping in budgets, cutting only between Unicode code points. */
function blackboardText(value: string, maxBytes: number): string {
  if (jsonBytes(value) <= maxBytes) return value;
  let result = '';
  let bytes = jsonBytes('…');
  for (const character of value) {
    const size = jsonBytes(character) - 2;
    if (bytes + size > maxBytes) break;
    result += character;
    bytes += size;
  }
  return result + '…';
}

/** References are kept exactly or omitted; truncation would change their meaning. */
function blackboardReferences(values: readonly string[] = []): string[] {
  return values.filter((value) => jsonBytes(value) <= 1024).slice(0, 32);
}

function projectBlackboardRun(source: BlackboardRunSource): BlackboardRunEntry | undefined {
  const tasks = [...(source.tasks ?? [])]
    .sort(
      (left, right) => compareText(left.key, right.key) || compareText(left.taskId, right.taskId),
    )
    .map((task): BlackboardTaskEntry => ({
      taskId: task.taskId,
      key: task.key,
      title: blackboardText(task.title, 256),
      ...(task.description === undefined
        ? {}
        : { description: blackboardText(task.description, 768) }),
      state: task.state,
      territory: blackboardReferences(task.territory),
      contracts: blackboardReferences(task.contracts),
      dependsOn: blackboardReferences(task.dependsOn),
    }))
    .filter((task) => jsonBytes(task) <= 4096)
    .slice(0, 20);
  const decisions = (source.decisions ?? [])
    .filter(
      (decision) =>
        decision.tenantId === source.tenantId &&
        decision.crewRunId === source.runId &&
        (decision.decisionClass === 'B' || decision.decisionClass === 'C'),
    )
    .sort(
      (left, right) =>
        timestamp(right.createdAt) - timestamp(left.createdAt) || compareText(left.id, right.id),
    )
    .map((decision): TaskDecisionRecord => ({
      id: decision.id,
      tenantId: decision.tenantId,
      crewRunId: decision.crewRunId,
      taskId: decision.taskId,
      decisionClass: decision.decisionClass,
      question: blackboardText(decision.question, 512),
      choice: blackboardText(decision.choice, 512),
      rationale: blackboardText(decision.rationale, 512),
      alternativesRejected: decision.alternativesRejected
        .slice(0, 4)
        .map((text) => blackboardText(text, 256)),
      decidedBy: decision.decidedBy,
      createdAt: decision.createdAt,
    }))
    .filter((decision) => jsonBytes(decision) <= 4096)
    .slice(0, 20);
  const rawDeliveryPr = source.deliveryPr?.runId === source.runId ? source.deliveryPr : undefined;
  const deliveryPr = rawDeliveryPr
    ? {
        runId: rawDeliveryPr.runId,
        prNumber: rawDeliveryPr.prNumber,
        prUrl: rawDeliveryPr.prUrl,
        headBranch: rawDeliveryPr.headBranch,
        headSha: rawDeliveryPr.headSha,
        baseBranch: rawDeliveryPr.baseBranch,
        updatedAt: rawDeliveryPr.updatedAt,
      }
    : undefined;
  // A partial pin is still its own source; never pair it with another revision.
  const useDelivery = source.integrationBranch === undefined && source.integrationSha === undefined;
  const integrationBranch = useDelivery ? deliveryPr?.headBranch : source.integrationBranch;
  const integrationSha = useDelivery ? deliveryPr?.headSha : source.integrationSha;
  const entry: BlackboardRunEntry = {
    runId: source.runId,
    title: blackboardText(source.brief.split(/\r?\n/, 1)[0]!.trim() || source.runId, 256),
    state: source.state,
    ...(source.stage === undefined ? {} : { stage: source.stage }),
    territory: blackboardReferences(source.territory),
    contracts: blackboardReferences(source.contracts),
    tasks,
    decisions,
    ...(integrationBranch && jsonBytes(integrationBranch) <= 1024 ? { integrationBranch } : {}),
    ...(integrationSha && jsonBytes(integrationSha) <= 1024 ? { integrationSha } : {}),
    ...(deliveryPr && jsonBytes(deliveryPr) <= 2048 ? { deliveryPr } : {}),
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  };
  // Keep at least one item in each category as long as possible. Never slice JSON
  // or truncate IDs, branch names, SHAs, territory prefixes or contract references.
  const lists = [entry.decisions, entry.tasks, entry.territory, entry.contracts];
  while (jsonBytes(entry) > BLACKBOARD_ENTRY_BYTES) {
    const list = lists.find((items) => items.length > 1) ?? lists.find((items) => items.length > 0);
    if (list) list.pop();
    else if (entry.deliveryPr) delete entry.deliveryPr;
    else return undefined;
  }
  return entry;
}

/**
 * Select exact tenant/scope siblings, excluding the requester. Completed runs with
 * a delivered stage or delivery PR contribute at most the 20 most recently updated
 * rows in the inclusive last 24 hours; nonterminal peers have no age/count cutoff.
 * Overlap ranks first, then
 * active work, newest update, and lexical run ID. Run and task declarations both
 * count; optional input declarations also support a requester not yet persisted.
 * This is a bounded awareness projection, not a complete coordination ledger.
 */
export function buildBlackboardSnapshot(input: {
  tenantId: string;
  scopeId: string;
  runId: string;
  now: string;
  runs: readonly BlackboardRunSource[];
  territory?: readonly string[];
  contracts?: readonly string[];
}): ProjectBlackboardSnapshot {
  const now = timestamp(input.now);
  const snapshot: ProjectBlackboardSnapshot = {
    scopeId: input.scopeId,
    generatedAt: input.now,
    entries: [],
  };
  if (jsonBytes(snapshot) > BLACKBOARD_BYTES) {
    throw new PostboxError('BAD_REQUEST', 'Cross-crew blackboard envelope exceeds 16 KiB');
  }
  const scoped = input.runs.filter(
    (run) => run.tenantId === input.tenantId && run.scopeId === input.scopeId,
  );
  const requester = scoped.find((run) => run.runId === input.runId);
  const territory = [
    ...(input.territory ?? []),
    ...(requester?.territory ?? []),
    ...(requester?.tasks ?? []).flatMap((task) => task.territory),
  ];
  const contracts = new Set([
    ...(input.contracts ?? []),
    ...(requester?.contracts ?? []),
    ...(requester?.tasks ?? []).flatMap((task) => task.contracts),
  ]);
  const peers = scoped.filter(
    (run) => run.runId !== input.runId && run.state !== 'failed' && run.state !== 'stopped',
  );
  const compareRecent = (left: BlackboardRunSource, right: BlackboardRunSource) =>
    timestamp(right.updatedAt) - timestamp(left.updatedAt) || compareText(left.runId, right.runId);
  const delivered = peers
    .filter(
      (run) =>
        run.state === 'done' &&
        (run.stage === 'delivered' || run.deliveryPr?.runId === run.runId) &&
        timestamp(run.updatedAt) >= now - DELIVERED_WINDOW_MS &&
        timestamp(run.updatedAt) <= now,
    )
    .sort(compareRecent)
    .slice(0, DELIVERED_LIMIT);
  const ranked = [...peers.filter((run) => run.state !== 'done'), ...delivered]
    .map((run) => ({
      run,
      overlap:
        territoryOverlap(territory, [
          ...(run.territory ?? []),
          ...(run.tasks ?? []).flatMap((task) => task.territory),
        ]).length > 0 ||
        [...(run.contracts ?? []), ...(run.tasks ?? []).flatMap((task) => task.contracts)].some(
          (contract) => contracts.has(contract),
        ),
    }))
    .sort(
      (left, right) =>
        Number(right.overlap) - Number(left.overlap) ||
        Number(left.run.state === 'done') - Number(right.run.state === 'done') ||
        compareRecent(left.run, right.run),
    );
  for (const { run } of ranked) {
    const entry = projectBlackboardRun(run);
    if (!entry) continue;
    snapshot.entries.push(entry);
    // Measure the whole object, including its envelope, commas and escaped text.
    if (jsonBytes(snapshot) > BLACKBOARD_BYTES) snapshot.entries.pop();
  }
  return snapshot;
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

type PlanPact = Extract<CrossCrewPact, { kind: 'sequence' | 'deduplicate' }>;

const dependencyTermsKey = (terms: CrossCrewDependencyTerms) =>
  JSON.stringify([
    terms.dependentRunId,
    terms.dependentTaskId,
    terms.upstreamRunId,
    terms.upstreamTaskId,
    terms.gitMode,
  ]);

function existingDependencyTerms(context: CrossCrewPlanContext): Set<string> {
  return new Set(
    context.dependencies
      .filter(
        (dependency) =>
          dependency.tenantId === context.tenantId &&
          dependency.scopeId === context.scopeId &&
          dependency.state !== 'cancelled',
      )
      .map(dependencyTermsKey),
  );
}

/** Accepted terms remain binding after negotiation expiry, backed by the scoped ledger. */
function acceptedPlanPacts(
  context: CrossCrewPlanContext,
  dependencies: ReadonlySet<string>,
): PlanPact[] {
  return context.pacts.filter(
    (pact): pact is PlanPact =>
      pact.tenantId === context.tenantId &&
      pact.scopeId === context.scopeId &&
      (pact.proposerRunId === context.runId || pact.targetRunId === context.runId) &&
      pact.state === 'accepted' &&
      (pact.kind === 'sequence' || pact.kind === 'deduplicate') &&
      !!pact.terms.dependencies?.length &&
      pact.terms.dependencies.every(
        (terms) =>
          terms.dependentRunId === pact.proposerRunId &&
          terms.upstreamRunId === pact.targetRunId &&
          dependencies.has(dependencyTermsKey(terms)),
      ),
  );
}

/** Compare the actual intersection, so disjoint additions and narrower scope stay harmless. */
function preservesOverlap(
  previous: BlackboardTaskEntry,
  territory: readonly string[],
  contracts: readonly string[],
  peer: Pick<BlackboardTaskEntry, 'territory' | 'contracts'>,
): boolean {
  const intersections = (paths: readonly string[]) =>
    territoryOverlap(paths, peer.territory).map(({ left, right }) =>
      left.length >= right.length ? left : right,
    );
  const previousPaths = intersections(previous.territory);
  return (
    intersections(territory).every((path) =>
      previousPaths.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)),
    ) &&
    contracts.every(
      (contract) => !peer.contracts.includes(contract) || previous.contracts.includes(contract),
    )
  );
}

function isPeerActiveOrUnmerged(peer: BlackboardRunEntry, waitForUnmergedPr: boolean): boolean {
  if (!['done', 'stopped', 'failed'].includes(peer.state)) return true;
  return (
    waitForUnmergedPr &&
    peer.state === 'done' &&
    Boolean(peer.deliveryPr && !peer.deliveryPr.mergedAt)
  );
}

interface UnresolvedPeerOverlap {
  peer: BlackboardRunEntry;
  taskKeys: string[];
  wholeRun: boolean;
}

function collectUnresolvedPeerOverlaps(
  context: CrossCrewPlanContext,
  relations: readonly PeerRelationDeclaration[],
  acceptedPacts: readonly PlanPact[],
  deterministicOverlapSequencing: boolean,
): UnresolvedPeerOverlap[] {
  const { plan } = context;
  const localIds = new Map(
    context.blackboard.entries
      .find((entry) => entry.runId === context.runId)
      ?.tasks.map((task) => [task.key, task.taskId]),
  );
  const localTaskIds = new Set(localIds.values());
  const previousTasks = new Map(context.previousTasks?.map((task) => [task.taskId, task]));
  const unresolved: UnresolvedPeerOverlap[] = [];
  for (const peer of context.blackboard.entries) {
    if (
      peer.runId === context.runId ||
      !isPeerActiveOrUnmerged(peer, deterministicOverlapSequencing)
    )
      continue;
    // The coordination consumer resolves omitted peer task declarations through the run.
    // A summary is only a separate subject until there are tasks to define its scope.
    const peerSubjects = peer.tasks.length
      ? peer.tasks
      : [{ taskId: undefined, territory: peer.territory, contracts: peer.contracts }];
    const subjects = plan.tasks.length
      ? plan.tasks
      : [{ key: undefined, territory: plan.territory, contracts: plan.contracts }];
    const taskKeys: string[] = [];
    let wholeRun = false;
    for (const task of subjects) {
      // Task declarations refine the run summary; omitted fields inherit its scope.
      const territory = task.territory ?? plan.territory ?? [];
      const contracts = task.contracts ?? plan.contracts ?? [];
      const overlappingPeerSubjects = peerSubjects.filter(
        (subject) =>
          territoryOverlap(territory, subject.territory).length > 0 ||
          contracts.some((contract) => subject.contracts.includes(contract)),
      );
      if (!overlappingPeerSubjects.length) continue;
      const taskId = task.key === undefined ? undefined : localIds.get(task.key);
      const previous = taskId === undefined ? undefined : previousTasks.get(taskId);
      const resolved =
        relations.some(
          (relation) =>
            relation.targetRunId === peer.runId &&
            (relation.taskKeys === undefined ||
              (task.key !== undefined && relation.taskKeys.includes(task.key))),
        ) ||
        acceptedPacts.some(
          (pact) =>
            pact.proposerRunId === context.runId &&
            pact.targetRunId === peer.runId &&
            // Whole-run deduplication still only replaces the tasks accepted in its terms.
            (pact.kind !== 'deduplicate' ||
              (taskId !== undefined && pact.terms.taskIds.includes(taskId))) &&
            pact.terms.dependencies!.some(
              (terms) => terms.dependentTaskId === undefined || terms.dependentTaskId === taskId,
            ),
        ) ||
        // Initial relations resolve the selected peer work against the whole upstream run,
        // even with a specific upstream wait. Preserve that existing overlap on amendments;
        // only the explicit upstream selection can cover new or expanded overlap.
        overlappingPeerSubjects.every((subject) =>
          acceptedPacts.some(
            (pact) =>
              pact.proposerRunId === peer.runId &&
              pact.targetRunId === context.runId &&
              (pact.kind !== 'deduplicate' ||
                (subject.taskId !== undefined && pact.terms.taskIds.includes(subject.taskId))) &&
              pact.terms.dependencies!.some(
                (terms) =>
                  (terms.upstreamTaskId === undefined ||
                    terms.upstreamTaskId === taskId ||
                    (localTaskIds.has(terms.upstreamTaskId) &&
                      previous !== undefined &&
                      previous.key === task.key &&
                      preservesOverlap(previous, territory, contracts, subject))) &&
                  (terms.dependentTaskId === undefined || terms.dependentTaskId === subject.taskId),
              ),
          ),
        );
      if (!resolved) {
        if (task.key === undefined) wholeRun = true;
        else if (
          deterministicOverlapSequencing &&
          previous !== undefined &&
          ['claimed', 'in_progress', 'completed'].includes(previous.state) &&
          overlappingPeerSubjects.every((subject) =>
            preservesOverlap(previous, territory, contracts, subject),
          )
        ) {
          // Immutable work already executing with unchanged territory keeps running.
          continue;
        } else {
          taskKeys.push(task.key);
        }
      }
    }
    if (wholeRun || taskKeys.length > 0) {
      unresolved.push({ peer, taskKeys, wholeRun });
    }
  }
  return unresolved;
}

/** Unresolved active overlap belongs to the later negotiation policy. */
function requireResolvedOverlap(
  context: CrossCrewPlanContext,
  relations: readonly PeerRelationDeclaration[],
  acceptedPacts: readonly PlanPact[],
  deterministicOverlapSequencing: boolean,
): void {
  const localAge = { runId: context.runId, createdAt: context.runCreatedAt };
  for (const overlap of collectUnresolvedPeerOverlaps(
    context,
    relations,
    acceptedPacts,
    deterministicOverlapSequencing,
  )) {
    if (deterministicOverlapSequencing && compareAge(overlap.peer, localAge) > 0) {
      // Older-run-wins: the older local run proceeds ahead of a younger overlapping peer.
      continue;
    }
    unsupported(`unresolved overlap with ${overlap.peer.runId}`);
  }
}

export interface HybridPeerArbiterOptions {
  /**
   * When enabled, unnegotiated overlap with an active (or unmerged-PR) older peer
   * deterministically synthesizes older-run-wins `sequence` (`wait_only`) dependencies
   * instead of failing on unimplemented bilateral pact negotiation.
   */
  readonly deterministicOverlapSequencing?: boolean;
}

/** Pure synchronous Class B policy. The coordinator owns persistence and dependency fulfillment. */
export class HybridPeerArbiter implements CrossCrewArbiter {
  readonly mode = 'hybrid';
  private readonly deterministicOverlapSequencing: boolean;

  constructor(options: HybridPeerArbiterOptions = {}) {
    this.deterministicOverlapSequencing = options.deterministicOverlapSequencing === true;
  }

  evaluatePlan(context: CrossCrewPlanContext): ArbiterDirective {
    if (context.blackboard.scopeId !== context.scopeId) {
      throw new PostboxError('BAD_REQUEST', 'Cross-crew blackboard scope does not match');
    }
    const explicitRelations = [
      ...(context.plan.peerRelations ?? []),
      ...context.plan.tasks.flatMap((task) => task.peerRelations ?? []),
    ];
    const persistedTerms = existingDependencyTerms(context);
    const existingPacts = acceptedPlanPacts(context, persistedTerms);
    const localAge = { runId: context.runId, createdAt: context.runCreatedAt };
    const synthesizedRelations: PeerRelationDeclaration[] = this.deterministicOverlapSequencing
      ? collectUnresolvedPeerOverlaps(context, explicitRelations, existingPacts, true)
          .filter(({ peer }) => compareAge(peer, localAge) < 0)
          .sort((left, right) => compareAge(left.peer, right.peer))
          .map(({ peer, taskKeys, wholeRun }): PeerRelationDeclaration => ({
            kind: 'sequence',
            targetRunId: peer.runId,
            ...(wholeRun ? {} : { taskKeys }),
            gitMode: 'wait_only',
            reason: `Deterministic older-run-wins wait-for-merge behind peer ${peer.runId}`,
          }))
      : [];
    const relations = [...explicitRelations, ...synthesizedRelations];
    const accepted = relations.map((relation) => {
      if (relation.kind !== 'sequence' && relation.kind !== 'deduplicate') {
        unsupported(relation.kind);
      }
      const peer = context.blackboard.entries.find((entry) => entry.runId === relation.targetRunId);
      if (!peer || peer.runId === context.runId) {
        throw new PostboxError('BAD_REQUEST', 'Cross-crew relation requires a known peer run');
      }
      if (compareAge(peer, localAge) >= 0) {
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
    requireResolvedOverlap(context, relations, existingPacts, this.deterministicOverlapSequencing);
    if (!accepted.length) return { kind: 'allow' };

    accepted.sort(
      (left, right) =>
        compareAge(left.peer, right.peer) || compareText(left.pact.pactId, right.pact.pactId),
    );
    const pacts = new Map<string, CrossCrewPact>();
    const dependencies = new Map<string, CrossCrewDependency>();
    for (const acceptedPact of accepted) {
      // Repeating an unchanged agreement must not regenerate its records or decisions.
      if (
        existingPacts.some(
          (pact) =>
            pact.pactId === acceptedPact.pact.pactId &&
            pact.targetRunId === acceptedPact.pact.targetRunId &&
            pact.kind === acceptedPact.pact.kind &&
            isDeepStrictEqual(pact.terms, acceptedPact.pact.terms),
        )
      )
        continue;
      pacts.set(acceptedPact.pact.pactId, acceptedPact.pact);
      for (const terms of acceptedPact.dependencyTerms) {
        // New pact terms can share an existing obligation without rewriting its state or pins.
        if (persistedTerms.has(dependencyTermsKey(terms))) continue;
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
    if (!pacts.size) return { kind: 'allow' };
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
