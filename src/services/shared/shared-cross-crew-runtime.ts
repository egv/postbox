import type { Clock } from '../../domain/clock';
import { activeRecheckForTask } from '../../domain/factory-legacy-recovery';
import type * as Coordination from '../../domain/shared';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedOperation,
  SharedScopeRecord,
} from '../../domain/shared';
import type { Task } from '../../domain/types';
import type { Store } from '../../store/store';
import type { SharedRunContext } from './shared-context';
import { stageVerificationGateBlocked } from './shared-verification-authority';
import { activeWaitingCandidateForTask } from './shared-verification-proofs';

/** Facade-owned callbacks connect dependency updates to scheduling and delivery. */
export interface SharedCrossCrewRuntimeCollaborators {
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
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly config: Pick<SharedConfiguration, 'credentials' | 'github'>,
    private readonly tenantId: string,
    private readonly collaborators: SharedCrossCrewRuntimeCollaborators,
  ) {}

  private scopeCoordinatorCredential(scope: SharedScopeRecord): SharedCredential | undefined {
    const nowMs = this.clock.now().getTime();
    return this.config.credentials.find(
      (credential) =>
        credential.revokedAt === null &&
        Date.parse(credential.expiresAt) > nowMs &&
        credential.scopeIds.includes(scope.scopeId) &&
        credential.repositories.some(
          (repo) =>
            repo.installationId === scope.installationId &&
            repo.repositoryId === scope.repositoryId,
        ),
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
      if (!depRun || ['done', 'failed', 'stopped'].includes(depRun.state)) continue;
      if (credential) {
        const depContext = this.collaborators.boundRun(credential, dependentRunId);
        this.refreshReady(credential, depContext, options.correlationId, options.operation);
        this.store.putSharedRun(depContext.metadata);
      }
    }
    this.collaborators.notify(scopeId);
    return true;
  }

  refreshReady(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ) {
    const { metadata, scope, run } = context;
    if (
      ['done', 'failed', 'stopped', 'paused'].includes(run.state) ||
      metadata.reconciliation?.blocked ||
      this.collaborators.questionBlocks(metadata)
    )
      return;
    const now = this.clock.now().toISOString();
    for (const dep of this.store.listCrossCrewDependencies(this.tenantId, scope.scopeId, {
      dependentRunId: metadata.runId,
      state: 'waiting',
    })) {
      const upstreamRun = this.store.getCrewRun(this.tenantId, dep.upstreamRunId);
      const upstreamMetadata = this.store.getSharedRun(this.tenantId, dep.upstreamRunId);
      if (
        (upstreamRun && ['failed', 'stopped'].includes(upstreamRun.state)) ||
        upstreamMetadata?.reconciliation?.blocked
      ) {
        this.store.putCrossCrewDependency({
          ...dep,
          state: 'upstream_failed',
          updatedAt: now,
        });
      } else if (
        upstreamRun?.state === 'done' &&
        (!upstreamMetadata?.deliveryPr || Boolean(upstreamMetadata.deliveryPr.mergedAt))
      ) {
        // Persist this row before task prerequisites read it; the upstream may
        // have completed before this dependency was declared.
        this.store.putCrossCrewDependency({
          ...dep,
          state: 'satisfied',
          updatedAt: now,
          satisfiedBranch: upstreamMetadata?.deliveryPr?.baseBranch,
          satisfiedSha:
            upstreamMetadata?.deliveryPr?.mergeCommitSha ?? upstreamMetadata?.deliveryPr?.headSha,
        });
      }
    }
    for (const task of this.store.listTasks(context.run.id)) {
      for (const invitation of context.coordination.invitations.filter(
        (invite) => invite.taskId === task.id && invite.state !== 'retired',
      ))
        if (invitation.attempt !== task.attempt)
          this.collaborators.retireInvitation(invitation, 'task attempt superseded');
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
          const taskPeerDeps = crossCrewDeps.filter(
            (dep) =>
              (dep.state === 'waiting' || dep.state === 'upstream_failed') &&
              (dep.dependentTaskId === undefined || dep.dependentTaskId === task.id),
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
