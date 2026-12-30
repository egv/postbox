import { createHash } from 'node:crypto';
import type { Clock } from '../../domain/clock';
import type {
  ArbiterDirective,
  CrossCrewArbiter,
  CrossCrewPact,
  CrossCrewPactResponse,
} from '../../domain/cross-crew';
import { PostboxError } from '../../domain/errors';
import { activeRecheckForTask } from '../../domain/factory-legacy-recovery';
import type * as Coordination from '../../domain/shared';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedOperation,
  SharedScopeRecord,
} from '../../domain/shared';
import type { Task } from '../../domain/types';
import { logger } from '../../obs/logger';
import { canonicalCrewPayload, type Store } from '../../store/store';
import { CrossCrewPacts, type CrossCrewPactRun } from '../cross-crew-pacts';
import { hasSharedScopeAuthority } from '../shared-authorization';
import type { SharedRunContext } from './shared-context';
import {
  blockingCrossCrewDependencies,
  pendingPeerPreparations,
} from './shared-cross-crew-dependencies';
import { stageVerificationGateBlocked } from './shared-verification-authority';
import { activeWaitingCandidateForTask } from './shared-verification-proofs';
import { consumeBulletins, restoreBulletins } from './shared-coordination-queue';

/** Facade-owned callbacks connect dependency updates to scheduling and delivery. */
export interface SharedCrossCrewRuntimeCollaborators {
  scheduleCoordination?(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ): void;
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  notify(scopeId: string): void;
  questionBlocks(metadata: Coordination.SharedRunRecord, taskId?: string): boolean;
  retireInvitation(invitation: Coordination.SharedInvitationRecord, reason: string): void;
  isEvidenceOnlyTask(metadata: Coordination.SharedRunRecord, taskId: string): boolean;
  publishWaitingCandidateResumeInvitation(
    credential: SharedCredential,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    wc: Coordination.SharedWaitingCandidateRecord,
    correlationId: string,
    operation: SharedOperation,
  ): void;
  prerequisites(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    task: Task,
  ): boolean;
  publishInvitation(
    credential: SharedCredential,
    context: SharedRunContext,
    kind: Coordination.SharedAssignmentKind,
    correlationId: string,
    operation: SharedOperation,
    task?: Task,
  ): void;
  publishCoordinationInvitation?(
    credential: SharedCredential,
    context: SharedRunContext,
    pact: CrossCrewPact,
    correlationId: string,
    operation: SharedOperation,
  ): void;
  outcomeFor(
    metadata: Coordination.SharedRunRecord,
    task: Task,
  ): Coordination.SharedOutcomeRecord | undefined;
  accepted(metadata: Coordination.SharedRunRecord, scope: SharedScopeRecord, task: Task): boolean;
  changes(runId: string): Array<{
    view: Pick<Coordination.SharedChangeView, 'state'>;
    blocker: Pick<Coordination.SharedBlocker, 'affectedTaskIds'>;
  }>;
  deliveryEnabled(metadata: Coordination.SharedRunRecord, scope: SharedScopeRecord): boolean;
  effectiveQaStage(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    taskCount: number,
  ): 'required' | 'off';
  completeRun(
    context: SharedRunContext,
    verifiedQaChecksDigest?: string,
    completionContext?: {
      credential: SharedCredential;
      correlationId: string;
      operation: SharedOperation;
    },
  ): void;
}

/** Reconciles cross-crew dependencies and readiness within the caller's transaction. */
export class SharedCrossCrewRuntime {
  readonly pacts: CrossCrewPacts;
  private proposalExecution?: {
    credential: SharedCredential;
    correlationId: string;
    operation: SharedOperation;
  };

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly config: Pick<SharedConfiguration, 'credentials' | 'github'>,
    private readonly tenantId: string,
    private readonly collaborators: SharedCrossCrewRuntimeCollaborators,
    crossCrewArbiters: readonly CrossCrewArbiter[] = [],
  ) {
    this.pacts = new CrossCrewPacts(store, clock, tenantId, {
      arbiters: crossCrewArbiters,
      collaborators: {
        invitationInTx: ({ scopeId, runId, pact }) => {
          const scope = this.store.getSharedScope(this.tenantId, scopeId)!;
          const credential =
            this.proposalExecution?.credential ?? this.scopeCoordinatorCredential(scope);
          if (!credential || !this.collaborators.publishCoordinationInvitation)
            throw new PostboxError('FORBIDDEN', 'No coordinator can publish the pact invitation');
          const context = this.collaborators.boundRun(credential, runId);
          this.reconcilePactState(context);
          this.collaborators.publishCoordinationInvitation(
            credential,
            context,
            pact,
            this.proposalExecution?.correlationId ?? `cross-crew-pact:${pact.pactId}`,
            this.proposalExecution?.operation ?? 'reconcile',
          );
          this.store.putSharedRun(context.metadata);
        },
        refreshReadyInTx: ({ scopeId, runId }) => {
          const scope = this.store.getSharedScope(this.tenantId, scopeId)!;
          const credential =
            this.proposalExecution?.credential ?? this.scopeCoordinatorCredential(scope);
          if (!credential) {
            // Expiry is coordinator-owned. Retire a finished round even when
            // there is no currently authorized publisher for new work.
            const metadata = this.store.getSharedRun(this.tenantId, runId);
            const run = this.store.getCrewRun(this.tenantId, runId);
            if (metadata?.coordination && run) {
              this.reconcilePactState({
                metadata,
                scope,
                run,
                coordination: metadata.coordination,
              });
              this.store.putSharedRun(metadata);
            }
            return;
          }
          const context = this.collaborators.boundRun(credential, runId);
          this.refreshReady(
            credential,
            context,
            this.proposalExecution?.correlationId ?? 'cross-crew-pact',
            this.proposalExecution?.operation ?? 'reconcile',
          );
          this.store.putSharedRun(context.metadata);
        },
        afterCommit: ({ scopeId }) => this.collaborators.notify(scopeId),
      },
    });
  }

  /** Observation must advance deadlines without waiting for a peer runner. */
  sweepTimeouts(): void {
    const now = this.clock.now().getTime();
    for (const scope of this.store.listSharedScopes(this.tenantId)) {
      if (!scope.enabled) continue;
      for (const pact of this.store.listCrossCrewPacts(this.tenantId, scope.scopeId)) {
        if (
          !['proposed', 'countered', 'rejected'].includes(pact.state) ||
          !(Date.parse(pact.expiresAt) <= now)
        )
          continue;
        try {
          // Re-read and validate under this pact's own transaction. An unavailable
          // participant must not block other pacts, even in the same scope.
          this.pacts.expire(scope.scopeId, pact.pactId);
        } catch (error) {
          logger.warn(
            {
              tenantId: this.tenantId,
              scopeId: scope.scopeId,
              pactId: pact.pactId,
              code: error instanceof PostboxError ? error.code : 'INTERNAL',
            },
            'Cross-crew pact timeout deferred',
          );
        }
      }
      const credential = this.scopeCoordinatorCredential(scope);
      if (!credential) continue;
      for (const record of this.store.listSharedRuns(this.tenantId)) {
        const metadata = record as CrossCrewPactRun;
        if (
          metadata.scopeId !== scope.scopeId ||
          metadata.reconciliation?.blocked ||
          !Object.keys(metadata.pactFallbacks ?? {}).length
        )
          continue;
        this.store.transaction(() => {
          const context = this.collaborators.boundRun(credential, metadata.runId);
          const current = context.metadata as CrossCrewPactRun;
          const holds = this.pacts.fallbackHolds(scope.scopeId, metadata.runId);
          const released = Object.keys(current.pactFallbacks ?? {}).filter(
            (pactId) => !holds[pactId],
          );
          if (!released.length) return;
          for (const pactId of released) delete current.pactFallbacks![pactId];
          this.store.putSharedRun(current);
          this.refreshReady(credential, context, 'cross-crew-fallback-drained', 'reconcile');
          this.store.putSharedRun(context.metadata);
          this.collaborators.notify(scope.scopeId);
        });
      }
    }
  }

  respondPact(
    credential: SharedCredential,
    input: CrossCrewPactResponse & { scopeId: string; runId: string },
    correlationId: string,
  ): CrossCrewPact {
    const previous = this.proposalExecution;
    this.proposalExecution = { credential, correlationId, operation: 'pact_respond' };
    try {
      return this.store.transaction(() => {
        const metadata = this.store.getSharedRun(this.tenantId, input.runId)!;
        for (const assignment of metadata.coordination?.assignments ?? [])
          if (
            assignment.kind === 'coordination' &&
            assignment.state === 'active' &&
            assignment.pactId === input.pactId &&
            assignment.pactRound === input.expectedRound
          )
            consumeBulletins(assignment);
        this.store.putSharedRun(metadata);
        // A rejected transition rolls consumption back with the pact. Timeout
        // fallback never enters this authenticated response path.
        return this.pacts.respond(input);
      });
    } finally {
      this.proposalExecution = previous;
    }
  }

  proposePacts(
    credential: SharedCredential,
    context: SharedRunContext,
    directive: ArbiterDirective,
    correlationId: string,
    operation: SharedOperation,
  ): void {
    const proposals = this.newPlanProposals(context, directive);
    // Lifecycle validation reads the complete graph and its labels from the store.
    // This write and every callback remain in the caller's planning transaction.
    this.store.putSharedRun(context.metadata);
    const previous = this.proposalExecution;
    this.proposalExecution = { credential, correlationId, operation };
    try {
      if (proposals.kind !== 'allow')
        this.pacts.propose({
          scopeId: context.scope.scopeId,
          runId: context.run.id,
          directive: proposals,
        });
      const persisted = this.store.getSharedRun(this.tenantId, context.run.id)!;
      // Planning still owns references to its projection intents and assignment.
      // Merge the lifecycle's scheduling effects without replacing that projection.
      Object.assign(context.coordination, persisted.coordination);
      Object.assign(context.metadata, persisted, {
        projection: context.metadata.projection,
        coordination: context.coordination,
      });
    } finally {
      this.proposalExecution = previous;
    }
  }

  private newPlanProposals(
    context: SharedRunContext,
    directive: ArbiterDirective,
  ): ArbiterDirective {
    if (
      directive.kind !== 'negotiate_pact' ||
      !Array.isArray(directive.pacts) ||
      !Array.isArray(directive.dependencies)
    )
      return directive;
    if (directive.pacts.some((pact) => !pact || typeof pact.pactId !== 'string'))
      throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew arbiter pact');
    const pending = (pact: CrossCrewPact) =>
      ['proposed', 'countered', 'rejected'].includes(pact.state);
    const observed = new Set<string>();
    for (const pact of directive.pacts) {
      const previous =
        pact?.pactId &&
        this.store.getCrossCrewPact(this.tenantId, context.scope.scopeId, pact.pactId);
      if (!previous || !pending(previous)) continue;
      if (
        canonicalCrewPayload(previous) !== canonicalCrewPayload(pact) ||
        ![previous.proposerRunId, previous.targetRunId].includes(context.run.id) ||
        previous.arbiterMode !== (context.scope.coordinationMode ?? 'hybrid')
      )
        throw new PostboxError('CONFLICT', 'Existing participant pact has changed');
      for (const runId of [previous.proposerRunId, previous.targetRunId]) {
        const run = this.store.getCrewRun(this.tenantId, runId);
        const metadata = this.store.getSharedRun(this.tenantId, runId);
        if (
          !run ||
          !metadata ||
          run.tenantId !== this.tenantId ||
          metadata.tenantId !== this.tenantId ||
          metadata.scopeId !== context.scope.scopeId ||
          metadata.runId !== run.id ||
          metadata.reconciliation?.blocked
        )
          throw new PostboxError('CONFLICT', 'Cross-crew participant is unavailable in this scope');
      }
      observed.add(pact.pactId);
    }
    if (!observed.size) return directive;
    const heldTasks = (pacts: CrossCrewPact[]) => {
      const ids = new Set<string>();
      for (const pact of pacts.filter(pending)) {
        const participants = pact.terms?.participants;
        const participant = Array.isArray(participants)
          ? participants.find((entry) => entry?.runId === context.run.id)
          : undefined;
        if (
          !Array.isArray(participant?.tasks) ||
          participant.tasks.some((task) => typeof task?.taskId !== 'string' || !task.taskId.trim())
        )
          throw new PostboxError('BAD_REQUEST', 'Pact requires its participant task scope');
        for (const task of participant.tasks) ids.add(task.taskId);
      }
      return [...ids].sort();
    };
    if (
      new Set(directive.pacts.map((pact) => pact.pactId)).size !== directive.pacts.length ||
      !['planner', 'team_lead'].includes(directive.recipientRole) ||
      !Array.isArray(directive.blockedTaskIds) ||
      directive.blockedTaskIds.some((id) => typeof id !== 'string' || !id.trim()) ||
      directive.blockedTaskIds.length !== new Set(directive.blockedTaskIds).size ||
      canonicalCrewPayload([...directive.blockedTaskIds].sort()) !==
        canonicalCrewPayload(heldTasks(directive.pacts))
    )
      throw new PostboxError(
        'BAD_REQUEST',
        'Task holds must exactly match the negotiated task scope',
      );
    // Both participants may amend unrelated work while retaining this exact
    // durable pact. Initial-proposal authority applies only to new records.
    const pacts = directive.pacts.filter((pact) => !observed.has(pact.pactId));
    if (!pacts.length) {
      if (directive.dependencies.length)
        throw new PostboxError('BAD_REQUEST', 'Pending pacts cannot add dependency obligations');
      return { kind: 'allow' };
    }
    return pacts.some(pending)
      ? { ...directive, pacts, blockedTaskIds: heldTasks(pacts) }
      : { kind: 'apply_pact', pacts, dependencies: directive.dependencies };
  }

  private holdsForRun(metadata: Coordination.SharedRunRecord, scope: SharedScopeRecord) {
    const holds = this.pacts.fallbackHolds(scope.scopeId, metadata.runId);
    for (const pact of this.store.listCrossCrewPacts(this.tenantId, scope.scopeId, {
      runId: metadata.runId,
    })) {
      if (!['proposed', 'countered', 'rejected', 'escalated'].includes(pact.state)) continue;
      // A proposal parks its proposer; a counter parks both sides. The snapshot
      // is durable authority even if a process restarts without cached hold maps.
      if (pact.proposerRunId !== metadata.runId && pact.round !== 2 && pact.state !== 'escalated')
        continue;
      const tasks = pact.terms.participants?.find((p) => p.runId === metadata.runId)?.tasks;
      if (tasks?.length) holds[pact.pactId] = tasks.map((task) => task.taskId);
    }
    return holds;
  }

  taskHeldByPact(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    taskId: string,
  ): boolean {
    return Object.values(this.holdsForRun(metadata, scope)).some((ids) => ids.includes(taskId));
  }

  private reconcilePactState(context: SharedRunContext): void {
    const { metadata, scope, coordination } = context;
    const now = this.clock.now().toISOString();
    const holds = this.holdsForRun(metadata, scope);
    const heldIds = new Set(Object.values(holds).flat());
    const pactMetadata = metadata as CrossCrewPactRun;
    if (heldIds.size || pactMetadata.pactHolds) pactMetadata.pactHolds = holds;
    if (
      heldIds.size &&
      !metadata.ownerNeeded &&
      !this.collaborators.questionBlocks(metadata) &&
      (!metadata.waitReason ||
        ['none', 'waiting_on_peer_run', 'waiting_on_peer_pact'].includes(metadata.waitReason))
    ) {
      metadata.waitReason = 'waiting_on_peer_pact';
      metadata.ownerNeeded = false;
    } else if (!heldIds.size && metadata.waitReason === 'waiting_on_peer_pact') {
      metadata.waitReason = 'none';
    }
    const currentRound = (pactId?: string, round?: number) => {
      const pact = pactId && this.store.getCrossCrewPact(this.tenantId, scope.scopeId, pactId);
      return (
        pact &&
        ['proposed', 'countered'].includes(pact.state) &&
        pact.round === round &&
        (pact.round === 1 ? pact.targetRunId : pact.proposerRunId) === metadata.runId
      );
    };
    for (const invitation of coordination.invitations) {
      if (invitation.state === 'retired') continue;
      if (
        invitation.kind === 'coordination' &&
        invitation.coordinationKind !== 'bulletin' &&
        !currentRound(invitation.pactId, invitation.pactRound)
      ) {
        this.collaborators.retireInvitation(
          invitation,
          'pact round is no longer awaiting response',
        );
      } else if (
        invitation.kind === 'work' &&
        invitation.state === 'active' &&
        invitation.taskId &&
        heldIds.has(invitation.taskId)
      ) {
        this.collaborators.retireInvitation(invitation, 'waiting on peer pact');
      }
    }
    for (const assignment of coordination.assignments) {
      if (
        assignment.kind === 'coordination' &&
        assignment.coordinationKind !== 'bulletin' &&
        !currentRound(assignment.pactId, assignment.pactRound)
      ) {
        restoreBulletins(metadata, assignment);
        if (['active', 'suspect'].includes(assignment.state)) {
          assignment.state = 'completed';
          assignment.updatedAt = now;
        }
        // Coordination leases perform no workspace execution. Retiring their
        // round releases only their own reservation, including after recovery.
        coordination.quarantines = coordination.quarantines.filter(
          (entry) => entry.assignmentId !== assignment.assignmentId,
        );
      }
    }
    for (const task of this.store.listTasks(metadata.runId))
      if (heldIds.has(task.id) && task.state === 'ready')
        this.store.updateTask({ ...task, state: 'blocked', updatedAt: now });
  }

  private scopeCoordinatorCredential(scope: SharedScopeRecord): SharedCredential | undefined {
    const nowMs = this.clock.now().getTime();
    return this.config.credentials.find(
      (credential) =>
        credential.audience === 'shared-v1' &&
        credential.revokedAt === null &&
        Date.parse(credential.expiresAt) > nowMs &&
        credential.permissions.some(
          (permission) => permission === 'operator' || permission === 'reconcile',
        ) &&
        hasSharedScopeAuthority(this.store, this.tenantId, credential, scope),
    );
  }

  failDownstreamCrossCrewDependenciesInTx(
    scopeId: string,
    upstreamRunId: string,
    now: string,
    options?: {
      credential?: SharedCredential;
      correlationId?: string;
      operation?: SharedOperation;
    },
  ): boolean {
    const waiting = this.store.listCrossCrewDependencies(this.tenantId, scopeId, {
      upstreamRunId,
      state: 'waiting',
    });
    if (!waiting.length) return false;
    const affectedDependentRunIds = new Set<string>();
    for (const dep of waiting) {
      this.store.putCrossCrewDependency({
        ...dep,
        state: 'upstream_failed',
        updatedAt: now,
      });
      affectedDependentRunIds.add(dep.dependentRunId);
    }
    const scope = this.store.getSharedScope(this.tenantId, scopeId);
    const credential =
      options?.credential ?? (scope ? this.scopeCoordinatorCredential(scope) : undefined);
    for (const dependentRunId of affectedDependentRunIds) {
      const depMetadata = this.store.getSharedRun(this.tenantId, dependentRunId);
      const depRun = this.store.getCrewRun(this.tenantId, dependentRunId);
      if (
        !depMetadata ||
        !depRun ||
        ['done', 'failed', 'stopped'].includes(depRun.state) ||
        depMetadata.reconciliation?.blocked
      )
        continue;
      if (credential) {
        const depContext = this.collaborators.boundRun(credential, dependentRunId);
        this.refreshReady(
          credential,
          depContext,
          options?.correlationId ?? 'cross-crew-upstream-failed',
          options?.operation ?? 'reconcile',
        );
        this.store.putSharedRun(depContext.metadata);
      } else if (!depMetadata.ownerNeeded) {
        depMetadata.waitReason = 'waiting_on_operator_triage';
        depMetadata.ownerNeeded = false;
        this.store.putSharedRun(depMetadata);
      }
    }
    return true;
  }

  satisfyDownstreamCrossCrewDependenciesInTx(
    scopeId: string,
    upstreamRunId: string,
    options: {
      now: string;
      upstreamTaskId?: string;
      satisfiedBranch?: string;
      satisfiedSha?: string;
      credential?: SharedCredential;
      correlationId: string;
      operation: SharedOperation;
    },
  ): boolean {
    const waiting = this.store
      .listCrossCrewDependencies(this.tenantId, scopeId, {
        upstreamRunId,
        state: 'waiting',
      })
      .filter((dep) =>
        options.upstreamTaskId !== undefined
          ? dep.upstreamTaskId === options.upstreamTaskId && dep.gitMode === 'wait_only'
          : true,
      );
    if (!waiting.length) return false;
    const affectedDependentRunIds = new Set<string>();
    for (const dep of waiting) {
      this.store.putCrossCrewDependency({
        ...dep,
        state: 'satisfied',
        ...(options.satisfiedBranch ? { satisfiedBranch: options.satisfiedBranch } : {}),
        ...(options.satisfiedSha ? { satisfiedSha: options.satisfiedSha } : {}),
        updatedAt: options.now,
      });
      affectedDependentRunIds.add(dep.dependentRunId);
    }
    const scope = this.store.getSharedScope(this.tenantId, scopeId);
    const credential =
      options.credential ?? (scope ? this.scopeCoordinatorCredential(scope) : undefined);
    for (const dependentRunId of affectedDependentRunIds) {
      const depRun = this.store.getCrewRun(this.tenantId, dependentRunId);
      if (!depRun || ['failed', 'stopped'].includes(depRun.state)) continue;
      if (credential) {
        const depContext = this.collaborators.boundRun(credential, dependentRunId);
        this.refreshReady(credential, depContext, options.correlationId, options.operation);
        this.store.putSharedRun(depContext.metadata);
      }
    }
    this.collaborators.notify(scopeId);
    return true;
  }

  private canPrepareDelivery(context: SharedRunContext): boolean {
    const { metadata, scope, run } = context;
    return Boolean(
      scope.enabled &&
      ['done', 'executing', 'reviewing'].includes(run.state) &&
      // Active runs need a preparation trigger before their first PR can exist.
      (run.state !== 'done' || metadata.deliveryPr) &&
      !metadata.deliveryPr?.mergedAt &&
      !metadata.deliveryPr?.closedAt &&
      !metadata.reconciliation?.blocked &&
      !this.collaborators.questionBlocks(metadata),
    );
  }

  private retainDeliveryPreparationTrigger(context: SharedRunContext): void {
    if (!this.canPrepareDelivery(context)) return;
    const { metadata, scope, coordination } = context;
    const dependencies = pendingPeerPreparations(this.store, metadata, scope);
    if (!dependencies.length) return;
    const now = this.clock.now().toISOString();
    const pending = metadata.pendingBulletins ?? metadata.bulletins?.entries ?? [];
    const held = coordination.assignments
      .filter((assignment) => ['active', 'suspect'].includes(assignment.state))
      .flatMap((assignment) => assignment.bulletins?.entries ?? []);
    for (const dependency of dependencies) {
      const bulletinId = `peer-preparation:${createHash('sha256')
        .update(canonicalCrewPayload([dependency.depId, dependency.satisfiedSha ?? null]))
        .digest('hex')}`;
      if (
        [...pending, ...held].some(
          (entry) =>
            entry.bulletinId === bulletinId ||
            (metadata.reconciliation?.decisions[`git-preparation:${dependency.depId}`] &&
              entry.kind === 'merge_conflict_detected' &&
              entry.sourceRunId === dependency.upstreamRunId),
        )
      )
        continue;
      // Unlike peer milestones, this durable input also reaches completed runs.
      // Retain it until confirmation, including after a no-action planner turn.
      pending.push({
        bulletinId,
        scopeId: scope.scopeId,
        sourceRunId: dependency.upstreamRunId,
        targetRunId: metadata.runId,
        kind: 'peer_shipped_task',
        summary: `Prepare peer Git history for dependency ${dependency.depId} at ${dependency.satisfiedSha ?? 'an unavailable revision'} using git_state before delivery.`,
        paths: [],
        createdAt: now,
      });
    }
    metadata.pendingBulletins = pending;
    if (context.run.state === 'done') {
      // Reopen only coordination; accepted tasks and the former planner lease stay closed.
      context.run = { ...context.run, state: 'executing', updatedAt: now };
      this.store.updateCrewRun(context.run);
      metadata.stage = 'in_dev';
      if (!metadata.ownerNeeded) metadata.waitReason = 'waiting_on_peer_run';
    }
  }

  reconcileCoordination(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ): void {
    this.reconcilePactState(context);
    this.retainDeliveryPreparationTrigger(context);
    this.collaborators.scheduleCoordination?.(credential, context, correlationId, operation);
  }

  refreshReady(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ) {
    const { metadata, scope, run } = context;
    const executionBlocked =
      ['done', 'failed', 'stopped', 'paused'].includes(run.state) ||
      Boolean(metadata.reconciliation?.blocked) ||
      this.collaborators.questionBlocks(metadata);
    const now = this.clock.now().toISOString();
    for (const dep of this.store.listCrossCrewDependencies(this.tenantId, scope.scopeId, {
      dependentRunId: metadata.runId,
      state: 'waiting',
    })) {
      const upstreamRun = this.store.getCrewRun(this.tenantId, dep.upstreamRunId);
      const upstreamMetadata = this.store.getSharedRun(this.tenantId, dep.upstreamRunId);
      const upstreamPrClosed = Boolean(
        upstreamMetadata?.deliveryPr?.closedAt && !upstreamMetadata.deliveryPr.mergedAt,
      );
      // Timeout fallback can add dependencies after execution stops. Open delivery
      // still needs peer history; other guarded runs only observe closed upstreams.
      if (
        executionBlocked &&
        !upstreamPrClosed &&
        !(this.canPrepareDelivery(context) && dep.gitMode === 'rebase_onto_peer')
      )
        continue;
      if (
        (upstreamRun && ['failed', 'stopped'].includes(upstreamRun.state)) ||
        upstreamMetadata?.reconciliation?.blocked
      ) {
        this.store.putCrossCrewDependency({
          ...dep,
          state: 'upstream_failed',
          updatedAt: now,
        });
      } else if (upstreamPrClosed) {
        this.store.putCrossCrewDependency({
          ...dep,
          state: dep.gitMode === 'wait_only' ? 'cancelled' : 'upstream_failed',
          updatedAt: now,
        });
      } else if (
        upstreamRun?.state === 'done' &&
        (!upstreamMetadata?.deliveryPr || Boolean(upstreamMetadata.deliveryPr.mergedAt))
      ) {
        // Persist this row before task prerequisites read it; the upstream may
        // have completed before this dependency was declared.
        const upstreamPin = this.store.getRunGitState(this.tenantId, dep.upstreamRunId);
        this.store.putCrossCrewDependency({
          ...dep,
          state: 'satisfied',
          updatedAt: now,
          satisfiedBranch:
            upstreamMetadata?.deliveryPr?.baseBranch ?? upstreamPin?.integrationBranch,
          satisfiedSha:
            upstreamMetadata?.deliveryPr?.mergeCommitSha ??
            upstreamMetadata?.deliveryPr?.headSha ??
            upstreamPin?.integrationSha,
        });
      }
    }
    this.reconcileCoordination(credential, context, correlationId, operation);
    if (executionBlocked) return;
    for (const task of this.store.listTasks(context.run.id)) {
      for (const invitation of context.coordination.invitations.filter(
        (invite) => invite.taskId === task.id && invite.state !== 'retired',
      ))
        if (invitation.attempt !== task.attempt)
          this.collaborators.retireInvitation(invitation, 'task attempt superseded');
      if (this.taskHeldByPact(metadata, scope, task.id)) continue;
      if (this.collaborators.isEvidenceOnlyTask(metadata, task.id)) {
        // Approved evidence-only declarations stay visible and pinned, but
        // executable work invitations/claims are withheld until A5/C2.
        for (const invitation of context.coordination.invitations.filter(
          (invite) =>
            invite.taskId === task.id && invite.kind === 'work' && invite.state !== 'retired',
        ))
          this.collaborators.retireInvitation(
            invitation,
            'evidence-only execution disabled until A5/C2',
          );
        if (task.state === 'ready')
          this.store.updateTask({ ...task, state: 'blocked', updatedAt: now });
        continue;
      }
      const activeWc = activeWaitingCandidateForTask(metadata, task);
      if (activeWc) {
        for (const invitation of context.coordination.invitations.filter(
          (invite) =>
            invite.taskId === task.id &&
            invite.attempt === task.attempt &&
            invite.kind === 'work' &&
            !invite.waitingCandidateId &&
            invite.state !== 'retired',
        )) {
          this.collaborators.retireInvitation(
            invitation,
            'waiting on deferred verification candidate',
          );
        }
        const orig = context.coordination.assignments.find(
          (entry) => entry.assignmentId === activeWc.originalAssignmentId,
        );
        if (orig?.state === 'waiting_verification') {
          if (
            activeWc.resumeState === 'checks_passed' ||
            activeWc.resumeState === 'checks_failed'
          ) {
            this.collaborators.publishWaitingCandidateResumeInvitation(
              credential,
              scope,
              metadata,
              activeWc,
              correlationId,
              operation,
            );
          }
          if (task.state !== 'blocked') {
            this.store.updateTask({ ...task, state: 'blocked', updatedAt: now });
          }
          continue;
        }
        if (orig?.state === 'active') {
          continue;
        }
      }
      if (activeRecheckForTask(metadata, task)) {
        continue;
      }
      if (
        (task.state === 'blocked' || task.state === 'ready') &&
        this.collaborators.prerequisites(context.metadata, context.scope, task)
      ) {
        if (task.state !== 'ready')
          this.store.updateTask({ ...task, state: 'ready', updatedAt: now });
        this.collaborators.publishInvitation(
          credential,
          context,
          'work',
          correlationId,
          operation,
          {
            ...task,
            state: 'ready',
          },
        );
      } else if (task.state === 'blocked' || task.state === 'ready') {
        if (task.state === 'ready')
          this.store.updateTask({ ...task, state: 'blocked', updatedAt: now });
        for (const invitation of context.coordination.invitations)
          if (
            invitation.kind === 'work' &&
            invitation.taskId === task.id &&
            invitation.state === 'active'
          )
            this.collaborators.retireInvitation(invitation, 'task prerequisites are not ready');
      } else if (
        task.state === 'completed' &&
        !this.collaborators.questionBlocks(metadata, task.id) &&
        this.collaborators.outcomeFor(metadata, task)?.sourceDigest &&
        !this.collaborators.accepted(metadata, scope, task)
      ) {
        this.collaborators.publishInvitation(
          credential,
          context,
          'review',
          correlationId,
          operation,
          task,
        );
      }
    }
    const tasks = this.store.listTasks(run.id);
    if (!tasks.length) return;
    const integration = tasks.find((task) => metadata.taskLabels[task.id]?.integration);
    const accepted = tasks.every((task) => this.collaborators.accepted(metadata, scope, task));
    if (!accepted || !integration) {
      const awaitingReview = tasks.some(
        (task) => task.state === 'completed' && !this.collaborators.accepted(metadata, scope, task),
      );
      metadata.stage = awaitingReview ? 'in_review' : 'in_dev';
      const hasActiveOrReadyWork =
        awaitingReview ||
        tasks.some(
          (task) =>
            ['ready', 'claimed', 'in_progress'].includes(task.state) ||
            Boolean(activeWaitingCandidateForTask(metadata, task)) ||
            Boolean(activeRecheckForTask(metadata, task)),
        );
      if (hasActiveOrReadyWork) {
        if (metadata.waitReason === 'waiting_on_peer_run') {
          metadata.waitReason = 'none';
        }
        return;
      }
      const crossCrewDeps = this.store.listCrossCrewDependencies(this.tenantId, scope.scopeId, {
        dependentRunId: metadata.runId,
      });
      if (crossCrewDeps.length && !this.collaborators.questionBlocks(metadata)) {
        const activeChanges = this.collaborators.changes(run.id);
        let heldByUpstreamFailed = false;
        let heldSolelyByWaitingPeer = false;
        for (const task of tasks) {
          if (task.state !== 'blocked') continue;
          if (this.collaborators.isEvidenceOnlyTask(metadata, task.id)) continue;
          if (this.collaborators.questionBlocks(metadata, task.id)) continue;
          if (
            activeChanges.some(
              (change) =>
                change.view.state !== 'applied' &&
                change.view.state !== 'declined' &&
                change.blocker.affectedTaskIds.includes(task.id),
            )
          )
            continue;
          const label = metadata.taskLabels[task.id];
          const intraDeps = label?.integration
            ? tasks.filter((other) => other.id !== task.id).map((other) => other.id)
            : task.dependsOn;
          const intraSatisfied = intraDeps.every((id) => {
            const depTask = tasks.find((t) => t.id === id);
            return depTask !== undefined && this.collaborators.accepted(metadata, scope, depTask);
          });
          if (!intraSatisfied) continue;
          const taskPeerDeps = blockingCrossCrewDependencies(
            this.store,
            metadata,
            scope,
            task,
            tasks,
          );
          if (taskPeerDeps.some((dep) => dep.state === 'upstream_failed')) {
            heldByUpstreamFailed = true;
          } else if (taskPeerDeps.some((dep) => dep.state === 'waiting')) {
            heldSolelyByWaitingPeer = true;
          }
        }
        if (heldByUpstreamFailed && !metadata.ownerNeeded) {
          metadata.waitReason = 'waiting_on_operator_triage';
          metadata.ownerNeeded = false;
        } else if (
          heldSolelyByWaitingPeer &&
          metadata.waitReason !== 'waiting_on_peer_pact' &&
          metadata.waitReason !== 'waiting_on_operator_triage' &&
          metadata.waitReason !== 'waiting_on_verification_checks' &&
          !metadata.ownerNeeded &&
          !tasks.some((t) => t.state === 'needs_human' || t.state === 'failed')
        ) {
          metadata.waitReason = 'waiting_on_peer_run';
          metadata.ownerNeeded = false;
        }
      }
      return;
    }
    const blockingDependencies = blockingCrossCrewDependencies(this.store, metadata, scope);
    if (blockingDependencies.length) {
      if (!metadata.ownerNeeded)
        metadata.waitReason = blockingDependencies.some((dep) => dep.state === 'upstream_failed')
          ? 'waiting_on_operator_triage'
          : 'waiting_on_peer_run';
      return;
    }
    if (metadata.waitReason === 'waiting_on_peer_run') metadata.waitReason = 'none';
    if (['uncertain', 'blocked'].includes(metadata.projectionState)) return;
    if (this.collaborators.deliveryEnabled(metadata, scope)) {
      const qaStage = this.collaborators.effectiveQaStage(metadata, scope, tasks.length);
      metadata.qaAttempt ??= 0;
      metadata.qaState ??= 'idle';
      if (metadata.qaState === 'idle' || metadata.qaState === 'failed')
        metadata.stage = 'in_review';
      if (
        !this.config.github?.getIntegrationRevision ||
        (qaStage === 'off' && stageVerificationGateBlocked(metadata, 'qa')) ||
        ((qaStage === 'off' || metadata.qaState === 'passed') &&
          (!this.config.github.listPullRequests || !this.config.github.upsertPullRequest))
      ) {
        metadata.waitReason = 'waiting_on_operator_triage';
        metadata.ownerNeeded = false;
      }
      if (metadata.qaState === 'in_qa')
        this.collaborators.publishInvitation(credential, context, 'qa', correlationId, operation);
      return;
    }
    if (stageVerificationGateBlocked(metadata, 'qa')) {
      metadata.waitReason = 'waiting_on_operator_triage';
      metadata.ownerNeeded = false;
      return;
    }
    this.collaborators.completeRun(context, undefined, { credential, correlationId, operation });
  }
}
