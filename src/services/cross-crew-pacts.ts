import { createHash } from 'node:crypto';
import type { Clock } from '../domain/clock';
import type {
  ArbiterDirective,
  CrossCrewArbiter,
  CrossCrewDeclarations,
  CrossCrewDependencyTerms,
  CrossCrewEventContext,
  CrossCrewPact,
  CrossCrewPactParticipantScope,
  CrossCrewPactResponse,
} from '../domain/cross-crew';
import { wouldCreateCrossCrewCycle } from '../domain/cross-crew';
import { PostboxError } from '../domain/errors';
import type { GitHubQuestionThread, SharedRunRecord } from '../domain/shared';
import { CLASS_C_REASON_CATEGORIES } from '../domain/shared';
import { normalizeTerritory, territoryOverlap } from '../domain/territory';
import type { Task } from '../domain/types';
import type { Store } from '../store/store';
import {
  assertSynchronousCrewCallback,
  canonicalCrewPayload,
  runSynchronousCrewCallback,
  validateCrossCrewDependency,
  validateCrossCrewPact,
} from '../store/store';
import { buildBlackboardSnapshot, HybridPeerArbiter } from './cross-crew';
import { createGitHubQuestionIntent } from './shared-github';

/** Additive fields live in the existing shared-run JSON, including across restarts. */
export type CrossCrewPactRun = SharedRunRecord &
  CrossCrewDeclarations & {
    taskLabels: Record<string, SharedRunRecord['taskLabels'][string] & CrossCrewDeclarations>;
    pactHolds?: Record<string, string[]>;
    /** Older work waits until workers that predate a fallback release ownership. */
    pactFallbacks?: Record<string, string[]>;
    /** Both participants point to one question, stored/projected on the proposer. */
    pactQuestions?: Record<string, string>;
  };

export interface CrossCrewPactQuestion extends GitHubQuestionThread {
  pactId: string;
  parentIssues: Array<{ runId: string; issueId: string; issueNumber: number }>;
}

interface RunNotice {
  tenantId: string;
  scopeId: string;
  runId: string;
}

export interface CrossCrewPactCollaborators {
  /** Synchronous store mutations only. All three callbacks share the lifecycle transaction. */
  refreshReadyInTx?(notice: RunNotice): void;
  invitationInTx?(
    notice: RunNotice & { pact: CrossCrewPact; recipientRole: 'planner' | 'team_lead' },
  ): void;
  questionIntentInTx?(
    notice: RunNotice & { pact: CrossCrewPact; question: CrossCrewPactQuestion },
  ): void;
  /** Notifications/projection dispatch only; invoked after the outermost commit. */
  afterCommit?(notice: {
    tenantId: string;
    scopeId: string;
    runIds: string[];
    pactIds: string[];
  }): void;
}

type RecordDirective = Exclude<ArbiterDirective, { kind: 'allow' }>;
type PactEvent = Extract<
  CrossCrewEventContext['event'],
  { kind: 'pact_response' | 'pact_timeout' }
>;

function valid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new PostboxError('BAD_REQUEST', message);
}

function current(condition: unknown, message: string): asserts condition {
  if (!condition) throw new PostboxError('CONFLICT', message);
}

function texts(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((text) => typeof text === 'string' && text.trim());
}

const unique = (values: readonly string[]) => [...new Set(values)].sort();
const same = (left: unknown, right: unknown) =>
  canonicalCrewPayload(left) === canonicalCrewPayload(right);
const id = (kind: string, value: unknown) =>
  `cross-crew-${kind}-${createHash('sha256').update(canonicalCrewPayload(value)).digest('hex')}`;

function time(value: string): number {
  const parsed = Date.parse(value);
  valid(Number.isFinite(parsed), 'Invalid cross-crew timestamp');
  return parsed;
}

function paths(value: unknown): string[] {
  valid(texts(value), 'Invalid cross-crew territory');
  try {
    return unique(normalizeTerritory(value));
  } catch {
    throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew territory');
  }
}

function dependencyTerms(pact: CrossCrewPact): CrossCrewDependencyTerms[] {
  return pact.kind === 'sequence' || pact.kind === 'deduplicate'
    ? (pact.terms.dependencies ?? [])
    : [];
}

function dependencyKey(terms: CrossCrewDependencyTerms): string {
  return JSON.stringify([
    terms.dependentRunId,
    terms.dependentTaskId,
    terms.upstreamRunId,
    terms.upstreamTaskId,
    terms.gitMode,
  ]);
}

function ordered(participants: readonly CrossCrewPactParticipantScope[]) {
  return [...participants].sort(
    (a, b) => time(a.createdAt) - time(b.createdAt) || (a.runId < b.runId ? -1 : 1),
  );
}

function sameTerms(left: CrossCrewPact['terms'], right: CrossCrewPact['terms']) {
  return same(
    { ...left, participants: left.participants && ordered(left.participants) },
    { ...right, participants: right.participants && ordered(right.participants) },
  );
}

function requiresFallback(pact: CrossCrewPact, event: PactEvent, now: string): boolean {
  return (
    time(now) >= time(pact.expiresAt) ||
    (event.kind === 'pact_response' &&
      pact.round === 2 &&
      ['counter', 'reject'].includes(event.action))
  );
}

/**
 * Owns persisted pact transitions. Transport authorization, replay envelopes and scheduler
 * selection belong to callers. Policy and callbacks run synchronously inside the same
 * transaction as the complete dependency ledger read; GitHub I/O never runs here.
 */
export class CrossCrewPacts {
  private readonly arbiters = new Map<string, CrossCrewArbiter>();
  private readonly collaborators: CrossCrewPactCollaborators;

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly tenantId: string,
    options: {
      arbiters?: readonly CrossCrewArbiter[];
      collaborators?: CrossCrewPactCollaborators;
    } = {},
  ) {
    for (const arbiter of [
      new HybridPeerArbiter({ bilateralNegotiation: true }),
      ...(options.arbiters ?? []),
    ])
      this.arbiters.set(arbiter.mode, arbiter);
    this.collaborators = options.collaborators ?? {};
  }

  /** Apply initial policy proposals (and unilateral agreements), never replace a live pact. */
  propose(input: { scopeId: string; runId: string; directive: ArbiterDirective }): CrossCrewPact[] {
    return this.store.transaction(() => {
      const { mode, timeout } = this.scope(input.scopeId);
      this.run(input.scopeId, input.runId);
      const directive = structuredClone(input.directive);
      if (directive.kind === 'allow') return [];
      this.directiveShape(directive);
      const now = this.clock.now().toISOString();
      const fresh: CrossCrewPact[] = [];
      for (const pact of directive.pacts) {
        const previous = this.store.getCrossCrewPact(this.tenantId, input.scopeId, pact.pactId);
        if (previous) {
          const replay =
            pact.state === 'accepted'
              ? { ...pact, decidedBy: pact.decidedBy ?? `cross-crew:${pact.arbiterMode}` }
              : pact;
          current(same(previous, replay), 'Cross-crew pact already exists with different terms');
          // Replays still validate the caller and participant scope, but do not repeat effects.
          for (const runId of [previous.proposerRunId, previous.targetRunId])
            this.run(input.scopeId, runId);
          current(previous.proposerRunId === input.runId, 'Pact requires its proposer');
          continue;
        }
        this.validatePact(input.scopeId, pact, mode);
        valid(
          pact.proposerRunId === input.runId &&
            pact.round === 1 &&
            (pact.state === 'proposed' ||
              (pact.state === 'accepted' &&
                (pact.kind === 'sequence' || pact.kind === 'deduplicate'))),
          'Invalid initial cross-crew pact state or proposer',
        );
        if (pact.state === 'accepted') {
          const proposer = this.run(input.scopeId, pact.proposerRunId).run;
          const target = this.run(input.scopeId, pact.targetRunId).run;
          valid(
            time(target.createdAt) < time(proposer.createdAt) ||
              (time(target.createdAt) === time(proposer.createdAt) && target.id < proposer.id),
            'Unilateral agreements must sequence behind an older peer',
          );
          valid(
            dependencyTerms(pact).length > 0 &&
              dependencyTerms(pact).every(
                (terms) =>
                  terms.dependentRunId === input.runId && terms.upstreamRunId === pact.targetRunId,
              ) &&
              (pact.kind !== 'deduplicate' ||
                pact.terms.taskIds.every(
                  (taskId) =>
                    this.task(input.scopeId, input.runId, taskId).crewRunId === input.runId,
                )),
            'Unilateral agreements may only constrain the proposer',
          );
        }
        // Arbitration can precede transaction acquisition. Preserve its timestamp and
        // bounded deadline, rather than requiring the clock to remain frozen until here.
        valid(
          pact.createdAt === pact.updatedAt &&
            time(pact.createdAt) <= time(now) &&
            time(pact.expiresAt) > time(now) &&
            time(pact.expiresAt) <= time(pact.createdAt) + timeout * 1000,
          'Invalid initial cross-crew pact deadline',
        );
        fresh.push(pact);
      }
      this.validateHolds(input.runId, directive);
      this.validateDependencies(input.scopeId, directive, now, true);
      if (!fresh.length) return directive.pacts;
      this.persist(input.scopeId, input.runId, { ...directive, pacts: fresh }, now);
      return directive.pacts.map((pact) =>
        this.store.getCrossCrewPact(this.tenantId, input.scopeId, pact.pactId)!,
      );
    });
  }

  respond(input: CrossCrewPactResponse & { scopeId: string; runId: string }): CrossCrewPact {
    return this.store.transaction(() => {
      const { scopeId, runId, ...response } = input;
      return this.transition(scopeId, runId, { ...response, kind: 'pact_response' });
    });
  }

  /** One coordinator timeout commits independently; failed transitions remain retryable. */
  expire(scopeId: string, pactId: string): CrossCrewPact | undefined {
    return this.store.transaction(() => {
      this.scope(scopeId);
      const pact = this.store.getCrossCrewPact(this.tenantId, scopeId, pactId);
      if (
        !pact ||
        !['proposed', 'countered', 'rejected'].includes(pact.state) ||
        time(pact.expiresAt) > this.clock.now().getTime()
      )
        return undefined;
      return this.transition(scopeId, pact.proposerRunId, {
        kind: 'pact_timeout',
        pactId: pact.pactId,
        expectedState: pact.state,
        expectedRound: pact.round,
      });
    });
  }

  /** A terminal pact is never reconsidered; a failed sweep leaves all its writes rolled back. */
  sweepTimeouts(scopeId: string): CrossCrewPact[] {
    return this.store.transaction(() => {
      this.scope(scopeId);
      const now = this.clock.now().getTime();
      return this.store
        .listCrossCrewPacts(this.tenantId, scopeId)
        .filter(
          (pact) =>
            ['proposed', 'countered', 'rejected'].includes(pact.state) &&
            time(pact.expiresAt) <= now,
        )
        .map((pact) =>
          this.transition(scopeId, pact.proposerRunId, {
            kind: 'pact_timeout',
            pactId: pact.pactId,
            expectedState: pact.state,
            expectedRound: pact.round,
          }),
        );
    });
  }

  heldTaskIds(scopeId: string, runId: string): string[] {
    return unique(
      Object.values({
        ...this.run(scopeId, runId).metadata.pactHolds,
        ...this.fallbackHolds(scopeId, runId),
      }).flat(),
    );
  }

  fallbackHolds(scopeId: string, runId: string): Record<string, string[]> {
    const metadata = this.store.getSharedRun(this.tenantId, runId) as CrossCrewPactRun | undefined;
    const holds: Record<string, string[]> = {};
    if (!metadata || metadata.scopeId !== scopeId) return holds;
    for (const [pactId, taskIds] of Object.entries(metadata.pactFallbacks ?? {})) {
      const pact = this.store.getCrossCrewPact(this.tenantId, scopeId, pactId);
      // Supersession cancels sequencing obligations, but existing workers still
      // own their overlap. Drain holds end only when that ownership is released.
      if (!pact || pact.kind !== 'sequence') continue;
      const newer = pact.terms.participants?.find((participant) => participant.runId !== runId);
      if (!newer) continue;
      const newerMetadata = this.store.getSharedRun(this.tenantId, newer.runId);
      if (
        newer.tasks.some(({ taskId }) => {
          const task = this.store.getTask(this.tenantId, taskId);
          return (
            (task && ['claimed', 'in_progress'].includes(task.state)) ||
            newerMetadata?.coordination?.assignments.some(
              (assignment) =>
                assignment.kind === 'work' &&
                assignment.taskId === taskId &&
                ['active', 'suspect', 'waiting_verification'].includes(assignment.state),
            )
          );
        })
      )
        holds[pactId] = taskIds;
    }
    return holds;
  }

  private scope(scopeId: string) {
    const scope = this.store.getSharedScope(this.tenantId, scopeId);
    current(scope && scope.enabled, 'Cross-crew scope is unavailable');
    const mode = scope.coordinationMode ?? 'hybrid';
    const timeout = scope.pactTimeoutSeconds ?? 600;
    valid(Number.isSafeInteger(timeout) && timeout > 0, 'Invalid cross-crew pact timeout');
    const arbiter = this.arbiters.get(mode);
    if (!arbiter)
      throw new PostboxError('UNSUPPORTED_CAPABILITY', `No cross-crew arbiter for ${mode}`);
    return { mode, timeout, arbiter };
  }

  private run(scopeId: string, runId: string) {
    const participant = this.storedRun(scopeId, runId);
    current(!participant.metadata.reconciliation?.blocked, 'Cross-crew participant is quarantined');
    return participant;
  }

  private storedRun(scopeId: string, runId: string) {
    const run = this.store.getCrewRun(this.tenantId, runId);
    const metadata = this.store.getSharedRun(this.tenantId, runId) as CrossCrewPactRun | undefined;
    current(
      run &&
        metadata &&
        run.tenantId === this.tenantId &&
        metadata.tenantId === this.tenantId &&
        metadata.scopeId === scopeId &&
        metadata.runId === run.id,
      'Cross-crew participant is unavailable in this scope',
    );
    return { run, metadata };
  }

  private task(scopeId: string, runId: string, taskId: string): Task {
    this.run(scopeId, runId);
    const task = this.store.getTask(this.tenantId, taskId);
    current(task && task.crewRunId === runId, 'Cross-crew task does not belong to its participant');
    return task;
  }

  private tasks(runId: string): Task[] {
    return this.store
      .listTasks(runId)
      .filter((task) => task.tenantId === this.tenantId && task.crewRunId === runId);
  }

  private mutable(scopeId: string, runId: string, taskId: string): Task {
    const task = this.task(scopeId, runId, taskId);
    current(this.isMutable(scopeId, task), 'Active or completed cross-crew work is immutable');
    return task;
  }

  private isMutable(scopeId: string, task: Task): boolean {
    const { run, metadata } = this.run(scopeId, task.crewRunId);
    return (
      ['blocked', 'ready'].includes(task.state) &&
      task.claimedBy === null &&
      !['done', 'failed', 'stopped'].includes(run.state) &&
      !metadata.coordination?.assignments.some(
        (assignment) =>
          assignment.taskId === task.id &&
          ['active', 'suspect', 'waiting_verification'].includes(assignment.state),
      )
    );
  }

  private declarations(scopeId: string, runId: string, taskId: string) {
    const { run, metadata } = this.run(scopeId, runId);
    const label = metadata.taskLabels[taskId];
    return {
      territory: paths(label?.territory ?? metadata.territory ?? run.territory ?? []),
      contracts: unique(label?.contracts ?? metadata.contracts ?? []),
    };
  }

  private directiveShape(directive: RecordDirective) {
    valid(
      directive &&
        ['apply_pact', 'negotiate_pact'].includes(directive.kind) &&
        Array.isArray(directive.pacts) &&
        directive.pacts.length > 0 &&
        Array.isArray(directive.dependencies) &&
        new Set(directive.pacts.map((pact) => pact.pactId)).size === directive.pacts.length,
      'Invalid cross-crew arbiter directive',
    );
    if (directive.kind === 'negotiate_pact')
      valid(
        texts(directive.blockedTaskIds) &&
          ['planner', 'team_lead'].includes(directive.recipientRole),
        'Invalid cross-crew negotiation directive',
      );
  }

  private validatePact(
    scopeId: string,
    pact: CrossCrewPact,
    mode: string,
    requireCurrentDeclarations = true,
  ) {
    validateCrossCrewPact(pact);
    valid(
      pact.tenantId === this.tenantId &&
        pact.scopeId === scopeId &&
        pact.arbiterMode === mode &&
        pact.proposerRunId !== pact.targetRunId &&
        !!pact.pactId &&
        typeof pact.terms.reason === 'string' &&
        pact.terms.reason.trim() &&
        (pact.decidedBy === undefined || pact.decidedBy === `cross-crew:${mode}`),
      'Invalid cross-crew pact identity or terms',
    );
    for (const value of [pact.createdAt, pact.updatedAt, pact.expiresAt]) time(value);
    const runIds = [pact.proposerRunId, pact.targetRunId];
    for (const runId of runIds) this.run(scopeId, runId);
    const participants = pact.terms.participants;
    if (participants !== undefined) {
      valid(
        Array.isArray(participants) &&
          participants.length === 2 &&
          runIds.every((runId) => participants.filter((p) => p.runId === runId).length === 1),
        'Pact requires its two scoped participants',
      );
      for (const participant of participants) {
        const { run } = this.run(scopeId, participant.runId);
        current(participant.createdAt === run.createdAt, 'Participant age has changed');
        valid(
          Array.isArray(participant.tasks) &&
            participant.tasks.length > 0 &&
            new Set(participant.tasks.map((task) => task.taskId)).size === participant.tasks.length,
          'Pact requires exact participant task scopes',
        );
        for (const snapshot of participant.tasks) {
          this.task(scopeId, participant.runId, snapshot.taskId);
          valid(texts(snapshot.contracts), 'Invalid participant contracts');
          const declarations = {
            territory: paths(snapshot.territory),
            contracts: unique(snapshot.contracts),
          };
          if (requireCurrentDeclarations)
            current(
              same(this.declarations(scopeId, participant.runId, snapshot.taskId), declarations),
              'Participant declarations have changed',
            );
        }
      }
      for (const participant of participants) {
        const peer = participants.find((entry) => entry.runId !== participant.runId)!;
        valid(
          participant.tasks.every((task) =>
            peer.tasks.some(
              (other) =>
                territoryOverlap(task.territory, other.territory).length > 0 ||
                task.contracts.some((contract) => other.contracts.includes(contract)),
            ),
          ),
          'Negotiation may only hold overlapping participant tasks',
        );
      }
    } else {
      valid(
        pact.state === 'accepted' && (pact.kind === 'sequence' || pact.kind === 'deduplicate'),
        'Negotiation requires durable participant task scopes',
      );
    }
    const scopedTask = (runId: string, taskId: string) => {
      this.task(scopeId, runId, taskId);
      valid(
        !participants ||
          participants.find((p) => p.runId === runId)?.tasks.some((t) => t.taskId === taskId),
        'Terms exceed the negotiated task scope',
      );
    };
    switch (pact.kind) {
      case 'sequence':
      case 'deduplicate': {
        const dependencies = pact.terms.dependencies;
        valid(
          (pact.kind === 'deduplicate' && dependencies === undefined) ||
            (Array.isArray(dependencies) &&
              (pact.kind === 'deduplicate' || dependencies.length > 0)),
          'Invalid pact dependency terms',
        );
        for (const terms of dependencies ?? []) {
          valid(
            runIds.includes(terms.dependentRunId) &&
              runIds.includes(terms.upstreamRunId) &&
              terms.dependentRunId !== terms.upstreamRunId &&
              ['wait_only', 'rebase_onto_peer'].includes(terms.gitMode),
            'Dependency endpoints must be the pact participants',
          );
          valid(
            !participants || terms.dependentTaskId !== undefined,
            'Dependency exceeds task scope',
          );
          if (terms.dependentTaskId !== undefined)
            scopedTask(terms.dependentRunId, terms.dependentTaskId);
          if (terms.upstreamTaskId !== undefined)
            scopedTask(terms.upstreamRunId, terms.upstreamTaskId);
        }
        if (pact.kind === 'deduplicate') {
          valid(
            texts(pact.terms.taskIds) && pact.terms.taskIds.length,
            'Invalid redundant task IDs',
          );
          for (const taskId of pact.terms.taskIds) {
            const task = this.store.getTask(this.tenantId, taskId);
            valid(task && runIds.includes(task.crewRunId), 'Invalid redundant task ownership');
            scopedTask(task.crewRunId, taskId);
            valid(
              !dependencies?.length || dependencies.some((dep) => dep.dependentTaskId === taskId),
              'Redundant tasks must match dependency terms',
            );
          }
        }
        break;
      }
      case 'partition': {
        valid(
          Array.isArray(pact.terms.partitions) && pact.terms.partitions.length,
          'Invalid partition',
        );
        const seen = new Set<string>();
        for (const partition of pact.terms.partitions) {
          valid(runIds.includes(partition.runId), 'Invalid partition participant');
          paths(partition.territory);
          const taskIds =
            partition.taskIds ??
            participants!.find((p) => p.runId === partition.runId)!.tasks.map((t) => t.taskId);
          valid(texts(taskIds) && taskIds.length, 'Invalid partition task IDs');
          for (const taskId of taskIds) {
            scopedTask(partition.runId, taskId);
            valid(!seen.has(taskId), 'A task has multiple territory partitions');
            seen.add(taskId);
          }
        }
        if (pact.state === 'accepted') {
          valid(
            participants!.every((p) => p.tasks.every((t) => seen.has(t.taskId))),
            'Partition is incomplete',
          );
          for (const left of pact.terms.partitions)
            for (const right of pact.terms.partitions)
              current(
                left.runId === right.runId ||
                  !territoryOverlap(left.territory, right.territory).length,
                'Accepted territory partitions still overlap',
              );
        }
        break;
      }
      case 'shared_contract':
        valid(texts(pact.terms.contracts), 'Invalid shared contracts');
        break;
      case 'escalate':
        valid(
          pact.state === 'escalated' &&
            CLASS_C_REASON_CATEGORIES.includes(pact.terms.reasonCategory) &&
            texts([pact.terms.question, pact.terms.impactedBoundary]),
          'Escalation requires an explicit Class C question and boundary',
        );
        break;
    }
  }

  private validateHolds(runId: string, directive: RecordDirective) {
    const pending = directive.pacts.filter((pact) =>
      ['proposed', 'countered'].includes(pact.state),
    );
    if (directive.kind === 'apply_pact') {
      valid(!pending.length, 'Pending pacts require a negotiation directive');
      return;
    }
    valid(pending.length, 'Negotiation requires a pending pact');
    const expected = pending.flatMap(
      (pact) =>
        pact.terms.participants?.find((p) => p.runId === runId)?.tasks.map((task) => task.taskId) ??
        [],
    );
    valid(
      same(unique(directive.blockedTaskIds), unique(expected)) &&
        directive.blockedTaskIds.length === new Set(directive.blockedTaskIds).size,
      'Task holds must exactly match the negotiated task scope',
    );
  }

  private validateDependencies(
    scopeId: string,
    directive: RecordDirective,
    now: string,
    initialProposal = false,
    validateApplicability = true,
  ) {
    // Never use a bounded blackboard or a run/state-filtered subset here.
    const existing = this.store.listCrossCrewDependencies(this.tenantId, scopeId);
    const accepted = directive.pacts.filter((pact) => pact.state === 'accepted');
    const required = new Set(accepted.flatMap(dependencyTerms).map(dependencyKey));
    const available = new Set(
      existing.filter((dep) => dep.state !== 'cancelled').map(dependencyKey),
    );
    const ids = new Set<string>();
    const supplied = new Set<string>();
    for (const dep of directive.dependencies) {
      validateCrossCrewDependency(dep);
      const key = dependencyKey(dep);
      valid(
        dep.tenantId === this.tenantId &&
          dep.scopeId === scopeId &&
          !!dep.depId &&
          required.has(key) &&
          !ids.has(dep.depId) &&
          !supplied.has(key),
        'Dependencies must exactly match accepted pact terms',
      );
      ids.add(dep.depId);
      supplied.add(key);
      current(dep.state !== 'cancelled', 'Cancelled dependencies cannot back an accepted pact');
      const previous = existing.find((row) => row.depId === dep.depId);
      if (previous) {
        current(same(previous, dep), 'Cannot replace an existing dependency');
      } else {
        valid(
          !available.has(key) &&
            dep.state === 'waiting' &&
            dep.satisfiedBranch === undefined &&
            dep.satisfiedSha === undefined &&
            dep.updatedAt === dep.createdAt &&
            (initialProposal
              ? accepted.some(
                  (pact) =>
                    pact.createdAt === dep.createdAt &&
                    dependencyTerms(pact).some((terms) => dependencyKey(terms) === key),
                )
              : dep.createdAt === now),
          'New dependencies must be unfulfilled obligations',
        );
        this.run(scopeId, dep.upstreamRunId);
        if (dep.upstreamTaskId) this.task(scopeId, dep.upstreamRunId, dep.upstreamTaskId);
        const taskIds = dep.dependentTaskId
          ? [dep.dependentTaskId]
          : this.tasks(dep.dependentRunId).map((task) => task.id);
        this.run(scopeId, dep.dependentRunId);
        if (validateApplicability)
          for (const taskId of taskIds) this.mutable(scopeId, dep.dependentRunId, taskId);
      }
      available.add(key);
    }
    valid(
      [...required].every((key) => available.has(key)),
      'Accepted pact dependencies are missing',
    );
    if (validateApplicability)
      current(
        !wouldCreateCrossCrewCycle({
          tenantId: this.tenantId,
          scopeId,
          existing,
          proposed: directive.dependencies,
        }),
        'Cross-crew dependency cycle',
      );
  }

  private transition(scopeId: string, runId: string, event: PactEvent): CrossCrewPact {
    const { mode, timeout, arbiter } = this.scope(scopeId);
    const { run } = this.run(scopeId, runId);
    const previous = this.store.getCrossCrewPact(this.tenantId, scopeId, event.pactId);
    current(previous, 'Cross-crew pact is unavailable in this scope');
    current(
      event.expectedState === previous.state && event.expectedRound === previous.round,
      'Cross-crew pact state or round has changed',
    );
    current(
      [previous.proposerRunId, previous.targetRunId].includes(runId) &&
        ((previous.state === 'proposed' && previous.round === 1) ||
          (previous.state === 'countered' && previous.round === 2) ||
          (event.kind === 'pact_timeout' && previous.state === 'rejected' && previous.round === 1)),
      'Cross-crew pact is not awaiting this transition',
    );
    if (event.kind === 'pact_response')
      current(
        runId === (previous.round === 1 ? previous.targetRunId : previous.proposerRunId),
        'Cross-crew pact is not awaiting this participant',
      );
    const now = this.clock.now().toISOString();
    // Other accepted pacts can change a shared task's declarations. Never apply stale
    // offers, but keep a termination path using the durable scope: these transitions
    // preserve declarations and add sequencing without rewriting existing work.
    const requireCurrentDeclarations = !(
      requiresFallback(previous, event, now) ||
      (event.kind === 'pact_response' && ['reject', 'escalate'].includes(event.action))
    );
    this.validatePact(scopeId, previous, mode, requireCurrentDeclarations);
    const context: CrossCrewEventContext = {
      tenantId: this.tenantId,
      scopeId,
      runId,
      runCreatedAt: run.createdAt,
      now,
      pactTimeoutSeconds: timeout,
      pacts: this.store.listCrossCrewPacts(this.tenantId, scopeId),
      dependencies: this.store.listCrossCrewDependencies(this.tenantId, scopeId),
      blackboard: this.blackboard(scopeId, runId, now),
      event,
    };
    const evaluate = arbiter.evaluateEvent.bind(arbiter, structuredClone(context));
    assertSynchronousCrewCallback(evaluate);
    const directive = runSynchronousCrewCallback(evaluate);
    valid(directive.kind !== 'allow', 'Arbiter did not resolve the requested pact transition');
    this.directiveShape(directive);
    valid(directive.pacts.length === 1, 'A response must transition exactly one pact');
    const next = directive.pacts[0]!;
    this.validatePact(scopeId, next, mode, requireCurrentDeclarations);
    this.validateTransition(previous, next, event, now);
    this.validateHolds(runId, directive);
    const fallback = requiresFallback(previous, event, now);
    // Validate the arbiter's complete canonical dependency proposal before
    // checking whether new obligations can still attach to its dependent work.
    this.validateDependencies(scopeId, directive, now, false, !fallback);
    if (fallback) {
      const superseded = this.resolveFallbackCycles(scopeId, directive, now);
      const [older] = ordered(next.terms.participants!);
      const { metadata } = this.run(scopeId, older!.runId);
      metadata.pactFallbacks = {
        ...metadata.pactFallbacks,
        [next.pactId]: older!.tasks.map((task) => task.taskId),
      };
      this.store.putSharedRun(metadata);
      // A fallback adds sequencing obligations without rewriting completed work
      // or cancelling live processes. Existing workers drain behind an older hold.
      current(
        !wouldCreateCrossCrewCycle({
          tenantId: this.tenantId,
          scopeId,
          existing: this.store.listCrossCrewDependencies(this.tenantId, scopeId),
          proposed: directive.dependencies,
        }),
        'Cross-crew dependency cycle',
      );
      this.persist(
        scopeId,
        runId,
        { ...directive, pacts: [...superseded, ...directive.pacts] },
        now,
      );
    } else {
      this.persist(scopeId, runId, directive, now);
    }
    return this.store.getCrossCrewPact(this.tenantId, scopeId, next.pactId)!;
  }

  private resolveFallbackCycles(
    scopeId: string,
    directive: RecordDirective,
    now: string,
  ): CrossCrewPact[] {
    const existing = this.store.listCrossCrewDependencies(this.tenantId, scopeId);
    const cancelled = new Set<string>();
    const reaches = (from: string, target: string): boolean => {
      const pending = [from];
      const seen = new Set<string>();
      for (const runId of pending) {
        if (runId === target) return true;
        if (seen.has(runId)) continue;
        seen.add(runId);
        for (const edge of existing)
          if (edge.state !== 'cancelled' && edge.dependentRunId === runId)
            pending.push(edge.upstreamRunId);
      }
      return false;
    };
    // Cut obligations leaving the older run that would make it wait on the
    // newer participant. Preserve cancelled rows and superseded agreements as
    // history; unrelated waits and the original work remain untouched.
    for (const proposed of directive.dependencies)
      for (const edge of existing) {
        if (
          edge.state !== 'cancelled' &&
          edge.dependentRunId === proposed.upstreamRunId &&
          reaches(edge.upstreamRunId, proposed.dependentRunId)
        ) {
          cancelled.add(dependencyKey(edge));
          this.store.putCrossCrewDependency({ ...edge, state: 'cancelled', updatedAt: now });
        }
      }
    return this.store
      .listCrossCrewPacts(this.tenantId, scopeId)
      .filter(
        (pact) =>
          pact.state === 'accepted' &&
          dependencyTerms(pact).some((terms) => cancelled.has(dependencyKey(terms))),
      )
      .map((pact) => ({ ...pact, state: 'superseded', updatedAt: now }));
  }

  private validateTransition(
    previous: CrossCrewPact,
    next: CrossCrewPact,
    event: PactEvent,
    now: string,
  ) {
    for (const field of [
      'pactId',
      'tenantId',
      'scopeId',
      'proposerRunId',
      'targetRunId',
      'arbiterMode',
      'createdAt',
      'expiresAt',
    ] as const)
      current(next[field] === previous[field], 'Arbiter changed immutable pact identity');
    current(
      next.updatedAt === now &&
        next.terms.participants &&
        same(ordered(next.terms.participants), ordered(previous.terms.participants!)),
      'Arbiter changed the pact scope or timestamp',
    );
    if (requiresFallback(previous, event, now)) {
      const [older, newer] = ordered(previous.terms.participants!);
      current(
        next.state === 'accepted' &&
          next.round === previous.round &&
          next.kind === 'sequence' &&
          same(
            next.terms.dependencies,
            newer!.tasks.map((task) => ({
              dependentRunId: newer!.runId,
              dependentTaskId: task.taskId,
              upstreamRunId: older!.runId,
              gitMode: 'rebase_onto_peer',
            })),
          ),
        'Impasse must use deterministic older-run-wins sequencing',
      );
      return;
    }
    valid(event.kind === 'pact_response', 'Pact has not expired');
    if (event.action === 'counter') {
      const expected = structuredClone(event.proposal);
      expected.terms.participants = previous.terms.participants;
      if (expected.kind === 'partition')
        for (const part of expected.terms.partitions)
          part.taskIds ??= previous.terms
            .participants!.find((p) => p.runId === part.runId)
            ?.tasks.map((t) => t.taskId);
      current(
        next.state === 'countered' &&
          next.round === 2 &&
          next.kind === expected.kind &&
          sameTerms(next.terms, expected.terms),
        'Arbiter changed the counter proposal',
      );
    } else if (event.action === 'escalate') {
      current(
        next.state === 'escalated' &&
          next.round === previous.round &&
          next.kind === 'escalate' &&
          sameTerms(next.terms, { ...event.escalation, participants: previous.terms.participants }),
        'Arbiter changed the explicit escalation',
      );
    } else {
      valid(event.action === 'accept' || event.action === 'reject', 'Unknown pact response');
      current(
        next.state === (event.action === 'accept' ? 'accepted' : 'rejected') &&
          next.round === previous.round &&
          next.kind === previous.kind &&
          sameTerms(next.terms, previous.terms),
        'Arbiter changed the proposed agreement',
      );
    }
  }

  private blackboard(scopeId: string, runId: string, now: string) {
    const runs = this.store
      .listSharedRuns(this.tenantId)
      .filter((metadata) => metadata.scopeId === scopeId && !metadata.reconciliation?.blocked)
      .flatMap((record) => {
        const run = this.store.getCrewRun(this.tenantId, record.runId);
        if (!run) return [];
        const metadata = record as CrossCrewPactRun;
        return [
          {
            ...run,
            runId: run.id,
            scopeId,
            territory: metadata.territory ?? run.territory,
            contracts: metadata.contracts,
            tasks: this.tasks(run.id).map((task) => ({
              taskId: task.id,
              key: metadata.taskLabels[task.id]?.key ?? task.id,
              title: metadata.taskLabels[task.id]?.title ?? task.description,
              state: task.state,
              dependsOn: task.dependsOn,
              ...this.declarations(scopeId, run.id, task.id),
            })),
          },
        ];
      });
    return buildBlackboardSnapshot({ tenantId: this.tenantId, scopeId, runId, now, runs });
  }

  private persist(scopeId: string, actingRunId: string, directive: RecordDirective, now: string) {
    const ready = new Set<string>();
    const touched = new Set<string>();
    const invitations: Array<
      Parameters<NonNullable<CrossCrewPactCollaborators['invitationInTx']>>[0]
    > = [];
    const questions: Array<
      Parameters<NonNullable<CrossCrewPactCollaborators['questionIntentInTx']>>[0]
    > = [];
    for (const dependency of directive.dependencies) {
      const previous = this.store.getCrossCrewDependency(this.tenantId, scopeId, dependency.depId);
      if (previous) continue;
      this.store.putCrossCrewDependency(dependency);
      const tasks = dependency.dependentTaskId
        ? [this.task(scopeId, dependency.dependentRunId, dependency.dependentTaskId)]
        : this.tasks(dependency.dependentRunId);
      const dependentRun = this.store.getCrewRun(this.tenantId, dependency.dependentRunId);
      for (const task of tasks)
        if (task.state === 'ready' && !['done', 'failed', 'stopped'].includes(dependentRun!.state))
          this.store.updateTask({ ...task, state: 'blocked', updatedAt: now });
    }
    for (const record of directive.pacts) {
      const pact = structuredClone(record);
      if (['accepted', 'rejected', 'escalated', 'superseded'].includes(pact.state))
        pact.decidedBy = `cross-crew:${pact.arbiterMode}`;
      this.store.putCrossCrewPact(pact);
      for (const runId of [pact.proposerRunId, pact.targetRunId]) {
        touched.add(runId);
        ready.add(runId);
      }
      if (pact.state === 'accepted' || pact.state === 'superseded') {
        if (pact.state === 'accepted') this.applyAgreement(scopeId, pact, now);
        for (const runId of [pact.proposerRunId, pact.targetRunId]) {
          // Historical supersession can include a quarantined third participant;
          // removing its old pact hold must not require execution eligibility.
          const { metadata } =
            pact.state === 'superseded' ? this.storedRun(scopeId, runId) : this.run(scopeId, runId);
          delete metadata.pactHolds?.[pact.pactId];
          this.waitReason(metadata);
          this.store.putSharedRun(metadata);
          this.decision(pact, runId, now);
          ready.add(runId);
        }
      } else if (pact.state === 'escalated') {
        const question = this.openQuestion(scopeId, pact, now);
        questions.push({
          tenantId: this.tenantId,
          scopeId,
          runId: pact.proposerRunId,
          pact,
          question,
        });
      } else if (
        directive.kind === 'negotiate_pact' &&
        ['proposed', 'countered'].includes(pact.state)
      ) {
        const taskIds = pact.terms
          .participants!.find((p) => p.runId === actingRunId)!
          .tasks.map((task) => task.taskId);
        const { metadata } = this.run(scopeId, actingRunId);
        for (const taskId of taskIds) {
          const task = this.mutable(scopeId, actingRunId, taskId);
          if (task.state === 'ready')
            this.store.updateTask({ ...task, state: 'blocked', updatedAt: now });
        }
        metadata.pactHolds = { ...metadata.pactHolds, [pact.pactId]: unique(taskIds) };
        this.waitReason(metadata);
        this.store.putSharedRun(metadata);
        invitations.push({
          tenantId: this.tenantId,
          scopeId,
          runId: pact.round === 1 ? pact.targetRunId : pact.proposerRunId,
          pact,
          recipientRole: directive.recipientRole,
        });
      }
    }
    // All persistent state is visible to collaborators; any failure rolls it all back.
    for (const notice of invitations) this.invoke(this.collaborators.invitationInTx, notice);
    for (const notice of questions) this.invoke(this.collaborators.questionIntentInTx, notice);
    for (const runId of ready)
      this.invoke(this.collaborators.refreshReadyInTx, { tenantId: this.tenantId, scopeId, runId });
    const notice = {
      tenantId: this.tenantId,
      scopeId,
      runIds: [...touched],
      pactIds: directive.pacts.map((pact) => pact.pactId),
    };
    this.store.afterCommit(() => this.collaborators.afterCommit?.(structuredClone(notice)));
  }

  private waitReason(metadata: CrossCrewPactRun) {
    if (metadata.ownerNeeded || metadata.questions?.some((q) => q.status === 'open')) return;
    metadata.ownerNeeded = false;
    if (
      Object.values(metadata.pactHolds ?? {}).some((tasks) => tasks.length) &&
      (metadata.waitReason === undefined ||
        ['none', 'waiting_on_peer_pact', 'waiting_on_peer_run'].includes(metadata.waitReason))
    ) {
      metadata.waitReason = 'waiting_on_peer_pact';
    } else if (
      metadata.waitReason === undefined ||
      ['none', 'waiting_on_peer_pact', 'waiting_on_peer_run'].includes(metadata.waitReason)
    ) {
      metadata.waitReason = this.store
        .listCrossCrewDependencies(this.tenantId, metadata.scopeId, {
          dependentRunId: metadata.runId,
        })
        .some((dep) => dep.state === 'waiting')
        ? 'waiting_on_peer_run'
        : 'none';
    }
  }

  private applyAgreement(scopeId: string, pact: CrossCrewPact, now: string) {
    const replacements = new Map<string, CrossCrewDeclarations>();
    if (pact.kind === 'partition')
      for (const partition of pact.terms.partitions)
        for (const taskId of partition.taskIds ??
          pact.terms
            .participants!.find((p) => p.runId === partition.runId)!
            .tasks.map((t) => t.taskId))
          replacements.set(taskId, { territory: paths(partition.territory) });
    if (pact.kind === 'shared_contract')
      for (const participant of pact.terms.participants!)
        for (const task of participant.tasks)
          replacements.set(task.taskId, { contracts: unique(pact.terms.contracts) });
    if (pact.kind === 'deduplicate')
      for (const taskId of pact.terms.taskIds) {
        const task = this.store.getTask(this.tenantId, taskId)!;
        this.mutable(scopeId, task.crewRunId, taskId);
      }
    for (const runId of [pact.proposerRunId, pact.targetRunId]) {
      const { run, metadata } = this.run(scopeId, runId);
      let changed = false;
      // Capture inherited declarations before changing a summary, preserving unrelated work.
      const tasks = this.tasks(runId).map((task) => ({
        task,
        declarations: this.declarations(scopeId, runId, task.id),
      }));
      for (const { task, declarations } of tasks) {
        const replacement = replacements.get(task.id);
        if (
          !replacement ||
          Object.entries(replacement).every(([key, value]) =>
            same(value, declarations[key as 'territory' | 'contracts']),
          )
        )
          continue;
        this.mutable(scopeId, runId, task.id);
        current(metadata.taskLabels[task.id], 'Task declarations are unavailable');
        Object.assign(metadata.taskLabels[task.id]!, replacement);
        changed = true;
      }
      if (!changed) continue;
      const territory = unique(
        tasks.flatMap(
          ({ task, declarations }) =>
            metadata.taskLabels[task.id]?.territory ?? declarations.territory,
        ),
      );
      const contracts = unique(
        tasks.flatMap(
          ({ task, declarations }) =>
            metadata.taskLabels[task.id]?.contracts ?? declarations.contracts,
        ),
      );
      // Do not rewrite unrelated labels or change declarations they still inherit.
      const canSummarizeTerritory = tasks.every(
        ({ task, declarations }) =>
          metadata.taskLabels[task.id]?.territory !== undefined ||
          same(declarations.territory, territory),
      );
      if (canSummarizeTerritory) metadata.territory = territory;
      if (
        tasks.every(
          ({ task, declarations }) =>
            metadata.taskLabels[task.id]?.contracts !== undefined ||
            same(declarations.contracts, contracts),
        )
      )
        metadata.contracts = contracts;
      this.store.putSharedRun(metadata);
      if (
        (canSummarizeTerritory || metadata.territory !== undefined) &&
        !same(paths(run.territory ?? []), territory)
      )
        this.store.updateCrewRun({ ...run, territory, updatedAt: now });
    }
  }

  private decision(pact: CrossCrewPact, runId: string, now: string) {
    const decisionId = id('decision', [this.tenantId, pact.scopeId, pact.pactId, runId]);
    if (this.store.listTaskDecisions(this.tenantId, runId).some((entry) => entry.id === decisionId))
      return;
    this.store.insertTaskDecision({
      id: decisionId,
      tenantId: this.tenantId,
      crewRunId: runId,
      taskId: null,
      decisionClass: 'B',
      question: `How should runs ${pact.proposerRunId} and ${pact.targetRunId} coordinate?`,
      choice: `${pact.state === 'superseded' ? 'superseded' : pact.kind}: pact ${pact.pactId}`,
      rationale:
        pact.state === 'superseded'
          ? 'Superseded a conflicting agreement to enforce bounded older-run-wins sequencing. Existing work is preserved.'
          : pact.terms.reason,
      alternativesRejected: [
        pact.state === 'superseded'
          ? 'Retain a cyclic wait between overlapping runs'
          : 'Execute the overlapping work independently',
      ],
      decidedBy: `cross-crew:${pact.arbiterMode}`,
      createdAt: now,
    });
  }

  private openQuestion(scopeId: string, pact: CrossCrewPact, now: string): CrossCrewPactQuestion {
    valid(pact.kind === 'escalate', 'Expected Class C escalation');
    const parents = [pact.proposerRunId, pact.targetRunId].map((runId) => {
      const { metadata } = this.run(scopeId, runId);
      current(metadata.projection, 'Pact participant has no GitHub parent projection');
      return {
        runId,
        issueId: metadata.parentIssueId,
        issueNumber: metadata.projection.parentIssueNumber,
      };
    });
    const question: CrossCrewPactQuestion = {
      questionId: id('question', [this.tenantId, scopeId, pact.pactId]),
      pactId: pact.pactId,
      runId: pact.proposerRunId,
      githubIssueNumber: parents[0]!.issueNumber,
      parentIssues: parents,
      question: `${pact.terms.question.trim()}\n\nParent issues: ${parents.map((p) => `#${p.issueNumber} (${p.issueId}, run ${p.runId})`).join(' and ')}`,
      reasonCategory: pact.terms.reasonCategory,
      impactedBoundary: pact.terms.impactedBoundary,
      askedAt: now,
      status: 'open',
    };
    for (const runId of [pact.proposerRunId, pact.targetRunId]) {
      const { metadata } = this.run(scopeId, runId);
      metadata.pactQuestions = { ...metadata.pactQuestions, [pact.pactId]: question.questionId };
      metadata.ownerNeeded = true;
      metadata.waitReason = 'waiting_on_github_author';
      if (runId === pact.proposerRunId) {
        current(
          !metadata.questions?.some((q) => q.questionId === question.questionId),
          'Pact question already exists',
        );
        (metadata.questions ??= []).push(question);
        metadata.projection!.intents.push(
          createGitHubQuestionIntent(question, this.store.getCrewRevision(this.tenantId, runId)),
        );
        if (metadata.projectionState === 'confirmed') metadata.projectionState = 'pending';
      }
      this.store.putSharedRun(metadata);
    }
    return question;
  }

  private invoke<T>(callback: ((notice: T) => void) | undefined, notice: T) {
    if (!callback) return;
    const operation = callback.bind(undefined, structuredClone(notice));
    assertSynchronousCrewCallback(operation);
    runSynchronousCrewCallback(operation);
  }
}
