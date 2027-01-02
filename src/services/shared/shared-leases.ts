import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../../domain/clock';
import { PostboxError } from '../../domain/errors';
import { activeRecheckForTask } from '../../domain/factory-legacy-recovery';
import { newId } from '../../domain/ids';
import type * as Coordination from '../../domain/shared';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedGrantRecord,
  SharedOperation,
  SharedPrincipal,
  SharedScopeRecord,
  SharedSessionRecord,
} from '../../domain/shared';
import { shouldRetrySharedWorkerFailure } from '../../domain/shared-worker-retry';
import type { Task } from '../../domain/types';
import { workerFailure } from '../../domain/worker-failure';
import { canonicalCrewPayload, type Store } from '../../store/store';
import type { ActorService } from '../actors';
import type { BusService } from '../bus';
import type {
  SharedAssignmentContext,
  SharedAuthenticationContext,
  SharedRunContext,
} from './shared-context';
import {
  claimBulletins,
  coordinationIdentity,
  sameBulletinBatch,
} from './shared-coordination-queue';
import { pendingPeerPreparations } from './shared-cross-crew-dependencies';
import {
  applySharedWorkerFailure,
  reconcileSharedWorkerAttention,
  type SharedRunWithWorkerAttention,
  type SharedWorkerFailureTransition,
} from './shared-worker-attention';
import {
  activeWaitingCandidateForTask,
  evaluateWaitingCandidateBaseAuthoritySync,
  sha256,
  validateWaitingCandidateAcceptedProofs,
  verifyWaitingCandidateBaseAuthority,
  type WaitingCandidateBaseAuthorityParams,
} from './shared-verification-proofs';

// Claim views must remain synchronous inside Store.transaction.
type SynchronousResult<T> = T & (T extends PromiseLike<unknown> ? never : unknown);

/** Facade-owned policy and cross-module operations; callbacks retain transaction ownership. */
export interface SharedLeasesCollaborators<AssignmentView> {
  authenticate(bearer: string | undefined): SharedAuthenticationContext;
  authorized<T>(
    credential: SharedCredential,
    scopeId: string,
    operation: SharedOperation,
    action: () => T,
  ): T;
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  currentSession(
    credential: SharedCredential,
    scopeId: string,
    sessionId: string,
    generation: number,
  ): SharedSessionRecord;
  grant(credential: SharedCredential, scope: SharedScopeRecord): SharedGrantRecord;
  replay<T>(
    credential: SharedCredential,
    operation: SharedOperation,
    input: { requestId: string; scopeId: string; correlationId: string },
    action: () => T,
  ): T;
  role(kind: Coordination.SharedAssignmentKind): Coordination.CanonicalSharedRole;
  hasRole(
    authority: Pick<SharedCredential, 'roles' | 'capabilities'>,
    role: Coordination.CanonicalSharedRole,
  ): boolean;
  eligible(
    credential: SharedCredential,
    session: SharedSessionRecord,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    invitation: Coordination.SharedInvitationRecord,
    options?: { skipReadinessCheck?: boolean; verifiedWaitingCandidateIds?: ReadonlySet<string> },
  ): boolean;
  waitingCandidateBaseContext(
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    wc: Coordination.SharedWaitingCandidateRecord,
  ): {
    params: WaitingCandidateBaseAuthorityParams & { repositoryPath: string | undefined };
    driftKey: string;
  };
  designAuthorization(
    scope: SharedScopeRecord,
    runId: string,
    selector: string,
  ): Coordination.SharedDesignAuthorization;
  assignmentArtifacts(
    context: SharedRunContext,
    assignment: Coordination.SharedAssignmentRecord,
  ): Coordination.SharedArtifact[];
  assignmentView(
    context: SharedRunContext,
    assignment: Coordination.SharedAssignmentRecord,
    token: string,
    verifiedWaitingCandidateIds?: ReadonlySet<string>,
  ): SynchronousResult<AssignmentView>;
  buildC3WorkHeaderLine(
    context: SharedRunContext,
    task: Task,
    assignmentId: string | undefined,
    verifiedWaitingCandidateIds?: ReadonlySet<string>,
    explicitWc?: Coordination.SharedWaitingCandidateRecord,
  ): string | undefined;
  isEvidenceOnlyTask(metadata: Coordination.SharedRunRecord, taskId: string): boolean;
  prerequisites(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    task: Task,
  ): boolean;
  outcomeFor(
    metadata: Coordination.SharedRunRecord,
    task: Task,
  ): Coordination.SharedOutcomeRecord | undefined;
  independentQa(
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    userId: string,
  ): boolean;
  requiredChecks(metadata: Coordination.SharedRunRecord, scope: SharedScopeRecord): string[];
  changes(runId: string): {
    view: Pick<Coordination.SharedChangeView, 'state'>;
    blocker: Pick<Coordination.SharedBlocker, 'classification'>;
  }[];
  reconcileWorkerAttention?(
    context: Pick<SharedRunContext, 'metadata' | 'run'>,
    now: string,
    persistCurrent?: boolean,
  ): void;
  syncVerificationAlertIntentsInTx(
    metadata: Coordination.SharedRunRecord,
    nowIso: string,
    nowMs?: number,
  ): boolean;
  retireInvitation(invitation: Coordination.SharedInvitationRecord, reason: string): void;
  notify(scopeId: string): void;
}

type LeasesStore = Pick<
  Store,
  | 'getSharedSession'
  | 'getCrewRun'
  | 'getCrewRevision'
  | 'putSharedRun'
  | 'getCrewMember'
  | 'updateCrewMember'
  | 'insertCrewMember'
  | 'listSharedRuns'
  | 'transaction'
  | 'getCrossCrewPact'
  | 'listCrossCrewDependencies'
  | 'getRunGitState'
  | 'getTask'
  | 'updateTask'
  | 'listTasks'
>;

type LeasesConfiguration = Pick<
  SharedConfiguration,
  'leasePolicy' | 'approvedProfileManifests' | 'verifierKeys'
>;

const reject = (
  condition: unknown,
  message = 'shared authority does not permit this operation',
): void => {
  if (!condition) throw new PostboxError('FORBIDDEN', message);
};

/** Owns assignment authority and allocation; Git awaits stay outside store transactions. */
export class SharedLeases<AssignmentView> {
  constructor(
    private readonly store: LeasesStore,
    private readonly clock: Clock,
    private readonly config: LeasesConfiguration,
    private readonly tenantId: string,
    private readonly actors: Pick<ActorService, 'register'>,
    private readonly bus: Pick<BusService, 'send'>,
    private readonly collaborators: SharedLeasesCollaborators<AssignmentView>,
  ) {}

  held(assignment: Coordination.SharedAssignmentRecord) {
    return assignment.state === 'active' || assignment.state === 'suspect';
  }

  /** Live runs retain suspect capacity until recovery; terminal runs release residual leases. */
  observeLeases(metadata: Coordination.SharedRunRecord) {
    if (!metadata.coordination) return;
    const crewRun = this.store.getCrewRun(this.tenantId, metadata.runId);
    const delivered =
      crewRun?.state === 'done' ||
      metadata.stage === 'delivered' ||
      metadata.deliveryPr?.mergedAt !== undefined;
    let changed = false;
    if (delivered || crewRun?.state === 'stopped') {
      const now = this.clock.now().toISOString();
      // Terminal delivery alone does not supersede QA. A reopened delivery can
      // still be preparing a peer before the explicit revalidation pin exists.
      const peerQaPending =
        metadata.deliveryPr &&
        crewRun &&
        ['executing', 'reviewing', 'paused'].includes(crewRun.state) &&
        metadata.planningState === 'complete' &&
        metadata.qaState === 'in_qa' &&
        this.store
          .listCrossCrewDependencies(this.tenantId, metadata.scopeId, {
            dependentRunId: metadata.runId,
          })
          .some(
            (dependency) =>
              dependency.state === 'satisfied' && dependency.gitMode === 'rebase_onto_peer',
          );
      if (delivered && metadata.planningState !== 'complete') {
        metadata.planningState = 'complete';
        changed = true;
      }
      for (const assignment of metadata.coordination.assignments) {
        if (!this.held(assignment)) continue;
        if (assignment.kind === 'qa' && (metadata.deliveryRevalidationSha || peerQaPending)) {
          this.fenceAssignment(
            { coordination: metadata.coordination },
            assignment,
            'integration_changed',
            now,
            'unconfirmed',
          );
          changed = true;
          continue;
        }
        assignment.state = delivered && assignment.kind === 'planning' ? 'completed' : 'fenced';
        assignment.updatedAt = now;
        const member = this.store.getCrewMember(this.tenantId, assignment.memberId);
        if (member?.state === 'active')
          this.store.updateCrewMember({
            ...member,
            state: 'finished',
            currentActivity: delivered ? 'run completed' : 'run stopped',
          });
        changed = true;
      }
      for (const job of metadata.coordination.verificationJobs ?? []) {
        let jobChanged = false;
        for (const gen of job.generations) {
          if (gen.state !== 'active' && gen.state !== 'suspect') continue;
          gen.state = 'fenced';
          gen.updatedAt = now;
          jobChanged = true;
        }
        if (job.state === 'pending' || job.state === 'leased' || job.state === 'suspect') {
          job.state = 'superseded';
          jobChanged = true;
        }
        if (jobChanged) {
          job.eligibilityGeneration += 1;
          job.updatedAt = now;
          changed = true;
        }
      }
      if (metadata.coordination.quarantines.length) {
        // A terminal run does not prove a superseded QA process has stopped.
        // Isolation permits replacement work; only verified stop releases this workspace.
        const retained = metadata.coordination.quarantines.filter(
          (quarantine) => quarantine.reason === 'integration_changed',
        );
        if (retained.length !== metadata.coordination.quarantines.length) {
          metadata.coordination.quarantines = retained;
          changed = true;
        }
      }
      if (changed) this.store.putSharedRun(metadata);
      return;
    }
    for (const assignment of metadata.coordination.assignments) {
      if (assignment.state !== 'active') continue;
      const session = this.store.getSharedSession(this.tenantId, assignment.sessionId);
      if (
        !this.leaseExpired(assignment) &&
        session?.status === 'active' &&
        session.generation === assignment.generation &&
        Date.parse(session.expiresAt) > this.clock.now().getTime()
      )
        continue;
      assignment.state = 'suspect';
      if (assignment.kind === 'planning') metadata.planningState = 'suspect';
      assignment.updatedAt = this.clock.now().toISOString();
      if (
        !metadata.coordination.quarantines.some((q) => q.assignmentId === assignment.assignmentId)
      )
        metadata.coordination.quarantines.push({
          assignmentId: assignment.assignmentId,
          scopeId: assignment.scopeId,
          poolId: assignment.poolId,
          hostId: assignment.hostId,
          workspaceId: assignment.workspaceId,
          reason: 'lease or host session no longer current; explicit recovery required',
        });
      changed = true;
    }
    const nowMs = this.clock.now().getTime();
    const nowIso = new Date(nowMs).toISOString();
    for (const job of metadata.coordination.verificationJobs ?? []) {
      for (const gen of job.generations) {
        if (gen.state !== 'active') continue;
        const session = this.store.getSharedSession(this.tenantId, gen.sessionId);
        const expired = [
          gen.leaseExpiresAt,
          gen.noProgressDeadlineAt,
          gen.continuousDeadlineAt,
        ].some((time) => nowMs >= Date.parse(time));
        if (
          !expired &&
          session?.status === 'active' &&
          session.generation === gen.sessionGeneration &&
          Date.parse(session.expiresAt) > nowMs
        )
          continue;
        gen.state = 'suspect';
        gen.updatedAt = nowIso;
        if (
          job.latestGeneration === gen.generation &&
          (job.state === 'leased' || job.state === 'pending')
        ) {
          job.state = 'suspect';
        }
        job.eligibilityGeneration += 1;
        job.updatedAt = nowIso;
        const quarantineId = `vjob:${job.jobId}:g${gen.generation}`;
        if (!metadata.coordination.quarantines.some((q) => q.assignmentId === quarantineId)) {
          metadata.coordination.quarantines.push({
            assignmentId: quarantineId,
            scopeId: job.scopeId,
            poolId: gen.poolId,
            hostId: gen.hostId,
            workspaceId: gen.workspaceId ?? `vjob-scratch:${job.jobId}`,
            reason:
              'verification job lease or host session no longer current; explicit recovery required',
            recordKind: 'verification_job',
            jobId: job.jobId,
            generation: gen.generation,
          });
        }
        changed = true;
      }
    }
    if (this.collaborators.syncVerificationAlertIntentsInTx(metadata, nowIso, nowMs))
      changed = true;
    if (changed) this.store.putSharedRun(metadata);
    if (crewRun)
      this.collaborators.reconcileWorkerAttention?.({ metadata, run: crewRun }, nowIso, false);
  }

  leaseExpired(assignment: Coordination.SharedAssignmentRecord): boolean {
    const now = this.clock.now().getTime();
    return [
      assignment.leaseExpiresAt,
      assignment.noProgressDeadlineAt,
      assignment.continuousDeadlineAt,
    ].some((time) => now >= Date.parse(time));
  }

  member(
    credential: SharedCredential,
    session: SharedSessionRecord,
    context: SharedRunContext,
    kind: Coordination.SharedAssignmentKind,
  ) {
    const role = this.collaborators.role(kind);
    const identity = context.metadata.memberIdentities.find(
      (m) => m.sessionId === session.sessionId && m.role === role,
    );
    const now = this.clock.now().toISOString();
    if (identity) {
      const member = this.store.getCrewMember(this.tenantId, identity.memberId);
      if (!member) throw new PostboxError('INTERNAL', 'member missing');
      this.store.updateCrewMember({
        ...member,
        state: 'active',
        currentActivity: role,
        lastHeartbeatAt: now,
      });
      return identity;
    }
    const actor = this.collaborators.authorized(credential, context.scope.scopeId, 'claim', () =>
      this.actors.register(this.tenantId, { displayName: 'shared ' + role, kind: 'agent' }),
    );
    const created = {
      memberId: actor.id,
      sessionId: session.sessionId,
      role,
      number: Math.max(0, ...context.metadata.memberIdentities.map((m) => m.number)) + 1,
    };
    context.metadata.memberIdentities.push(created);
    this.store.insertCrewMember({
      id: actor.id,
      tenantId: this.tenantId,
      crewRunId: context.run.id,
      role,
      bbThreadId: null,
      state: 'active',
      lastHeartbeatAt: now,
      currentActivity: role,
      createdAt: now,
    });
    return created;
  }

  workspaceKey(kind: Coordination.SharedAssignmentKind, taskId?: string) {
    return kind + ':' + (taskId ?? 'control');
  }

  heldVerificationGenerations() {
    return this.store
      .listSharedRuns(this.tenantId)
      .flatMap((run) => run.coordination?.verificationJobs ?? [])
      .flatMap((job) =>
        job.generations
          .filter((gen) => gen.state === 'active' || gen.state === 'suspect')
          .map((gen) => ({ job, gen })),
      );
  }

  heldCapacityUnits(
    filter: { poolId?: string; hostId?: string; runId?: string },
    ignoredAssignmentIds: ReadonlySet<string> = new Set(),
  ): number {
    let count = 0;
    for (const run of this.store.listSharedRuns(this.tenantId)) {
      const coord = run.coordination;
      if (!coord) continue;
      for (const a of coord.assignments) {
        if (!this.held(a) || ignoredAssignmentIds.has(a.assignmentId)) continue;
        if (filter.poolId !== undefined && a.poolId !== filter.poolId) continue;
        if (filter.hostId !== undefined && a.hostId !== filter.hostId) continue;
        if (filter.runId !== undefined && a.runId !== filter.runId) continue;
        count += 1;
      }
      for (const job of coord.verificationJobs ?? []) {
        for (const gen of job.generations) {
          if (gen.state !== 'active' && gen.state !== 'suspect') continue;
          if (filter.poolId !== undefined && gen.poolId !== filter.poolId) continue;
          if (filter.hostId !== undefined && gen.hostId !== filter.hostId) continue;
          if (filter.runId !== undefined && job.runId !== filter.runId) continue;
          count += 1;
        }
      }
    }
    return count;
  }

  chooseWorkspace(
    context: SharedRunContext,
    session: SharedSessionRecord,
    credential: SharedCredential,
    kind: Coordination.SharedAssignmentKind,
    taskId?: string,
  ): string {
    const grant = this.collaborators.grant(credential, context.scope);
    const all = this.store
      .listSharedRuns(this.tenantId)
      .flatMap((run) => run.coordination?.assignments ?? [])
      .filter((a) => this.held(a));
    // Coordination is control work. A parked Planner may retain its lease and
    // wake invitations while this session handles a pact; executable work keeps
    // all its capacity and workspace reservations.
    const parked = new Set(
      kind === 'coordination' &&
        context.metadata.planningState === 'planned' &&
        !this.collaborators
          .changes(context.run.id)
          .some(
            (change) =>
              change.view.state === 'approved' ||
              (change.view.state === 'pending' &&
                change.blocker.classification === 'in_scope_prerequisite'),
          )
        ? all
            .filter(
              (a) =>
                a.kind === 'planning' &&
                a.state === 'active' &&
                a.processState === 'waiting' &&
                !this.leaseExpired(a) &&
                a.runId === context.run.id &&
                a.sessionId === session.sessionId &&
                a.generation === session.generation &&
                a.poolId === session.poolId &&
                a.hostId === session.hostId &&
                a.userId === credential.userId,
            )
            .map((a) => a.assignmentId)
        : [],
    );
    const heldVjobs = this.heldVerificationGenerations();
    if (
      this.heldCapacityUnits({ poolId: session.poolId }, parked) >=
        Math.min(grant.maxConcurrent, credential.maxConcurrent) ||
      this.heldCapacityUnits({ poolId: session.poolId, hostId: session.hostId }, parked) >=
        session.maxConcurrent ||
      this.heldCapacityUnits({ runId: context.run.id }, parked) >= context.scope.maxConcurrent
    )
      throw new PostboxError('CAPACITY_EXCEEDED', 'pool, host or run capacity unavailable');
    const pinned = context.coordination.replacementWorkspaces?.[this.workspaceKey(kind, taskId)];
    const quarantines = this.store
      .listSharedRuns(this.tenantId)
      .flatMap((run) => run.coordination?.quarantines ?? []);
    const workspace = grant.workspaces.find(
      (w) =>
        session.workspaceIds.includes(w.id) &&
        w.repositoryId === context.scope.repositoryId &&
        (kind !== 'qa' || w.isolation === 'isolated') &&
        (!pinned || w.id === pinned) &&
        !all.some(
          (a) =>
            !parked.has(a.assignmentId) &&
            a.poolId === session.poolId &&
            a.hostId === session.hostId &&
            a.workspaceId === w.id,
        ) &&
        !heldVjobs.some(
          ({ gen }) =>
            gen.poolId === session.poolId &&
            gen.hostId === session.hostId &&
            gen.workspaceId === w.id,
        ) &&
        !quarantines.some(
          (q) =>
            q.poolId === session.poolId && q.hostId === session.hostId && q.workspaceId === w.id,
        ),
    );
    if (!workspace)
      throw new PostboxError('CAPACITY_EXCEEDED', 'no safe granted workspace available');
    return workspace.id;
  }

  async claimAsync(
    bearer: string | undefined,
    input: Coordination.SharedClaimInput,
    principal: SharedPrincipal,
  ) {
    const pre = this.store.transaction(() => {
      const current = this.collaborators.authenticate(bearer);
      reject(
        current.principal.userId === principal.userId &&
          current.principal.poolId === principal.poolId,
      );
      const context = this.collaborators.boundRun(current.credential, input.runId);
      const invitation = context.coordination.invitations.find(
        (i) => i.messageId === input.invitationMessageId,
      );
      if (!invitation || input.kind !== 'work' || !invitation.waitingCandidateId) {
        return undefined;
      }
      const wc = context.coordination.waitingCandidates?.find(
        (entry) => entry.waitingCandidateId === invitation.waitingCandidateId,
      );
      if (!wc || wc.resumeState !== 'checks_passed') return undefined;
      const baseCtx = this.collaborators.waitingCandidateBaseContext(
        context.scope,
        context.metadata,
        wc,
      );
      const baseAuth = evaluateWaitingCandidateBaseAuthoritySync(baseCtx.params);
      if (baseAuth !== 'needs_ancestry_check') return undefined;
      return {
        waitingCandidateId: wc.waitingCandidateId,
        driftKey: baseCtx.driftKey,
        params: {
          ...baseCtx.params,
          scope: structuredClone(baseCtx.params.scope),
          metadata: structuredClone(baseCtx.params.metadata),
          wc: structuredClone(baseCtx.params.wc),
          runGitState: baseCtx.params.runGitState
            ? structuredClone(baseCtx.params.runGitState)
            : undefined,
          taskAttemptGit: baseCtx.params.taskAttemptGit
            ? structuredClone(baseCtx.params.taskAttemptGit)
            : undefined,
          previousTaskAttemptGit: baseCtx.params.previousTaskAttemptGit
            ? structuredClone(baseCtx.params.previousTaskAttemptGit)
            : undefined,
        },
      };
    });
    const verifiedOk = pre ? await verifyWaitingCandidateBaseAuthority(pre.params) : false;
    if (pre && !verifiedOk) {
      throw new PostboxError(
        'CONFLICT',
        'preserved waiting candidate base SHA is no longer authorized',
      );
    }
    return this.store.transaction(() => {
      const current = this.collaborators.authenticate(bearer);
      reject(
        current.principal.userId === principal.userId &&
          current.principal.poolId === principal.poolId,
      );
      const verifiedIds = new Set<string>();
      if (pre) {
        const context = this.collaborators.boundRun(current.credential, input.runId);
        const wc = context.coordination.waitingCandidates?.find(
          (entry) => entry.waitingCandidateId === pre.waitingCandidateId,
        );
        if (!wc) {
          throw new PostboxError(
            'CONFLICT',
            'preserved waiting candidate drifted during claim verification',
          );
        }
        const nowCtx = this.collaborators.waitingCandidateBaseContext(
          context.scope,
          context.metadata,
          wc,
        );
        if (nowCtx.driftKey !== pre.driftKey) {
          throw new PostboxError(
            'CONFLICT',
            'preserved waiting candidate base authority drifted during claim verification',
          );
        }
        verifiedIds.add(pre.waitingCandidateId);
      }
      return this.claim(current.credential, input, verifiedIds);
    });
  }

  claim(
    credential: SharedCredential,
    input: Coordination.SharedClaimInput,
    verifiedWaitingCandidateIds?: ReadonlySet<string>,
  ) {
    const context = this.collaborators.boundRun(credential, input.runId);
    reject(!context.metadata.reconciliation?.blocked, 'repository execution is quarantined');
    if (['done', 'stopped', 'failed'].includes(context.run.state))
      throw new PostboxError('STALE_ASSIGNMENT', 'run is closed');
    const session = this.collaborators.currentSession(
      credential,
      context.scope.scopeId,
      input.sessionId,
      input.generation,
    );
    reject(this.collaborators.hasRole(session, this.collaborators.role(input.kind)));
    const invitation = context.coordination.invitations.find(
      (i) => i.messageId === input.invitationMessageId,
    );
    if (!invitation || invitation.kind !== input.kind || invitation.state === 'retired')
      throw new PostboxError('STALE_ASSIGNMENT', 'invitation is not current');
    if (input.kind === 'coordination') {
      if (input.coordinationKind === 'bulletin') {
        if (
          invitation.coordinationKind !== 'bulletin' ||
          !sameBulletinBatch(input.bulletinBatch, invitation.bulletinBatch)
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'bulletin invitation changed');
      } else {
        if (
          invitation.coordinationKind === 'bulletin' ||
          invitation.pactId !== input.pactId ||
          invitation.pactRound !== input.expectedPactRound
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'pact invitation changed');
        this.currentPact(context, input.pactId, input.expectedPactRound);
      }
    }
    reject(
      this.collaborators.eligible(
        credential,
        session,
        context.scope,
        context.metadata,
        invitation,
        {
          skipReadinessCheck: invitation.state === 'claimed',
          verifiedWaitingCandidateIds,
        },
      ),
    );
    if (input.kind === 'planning') {
      if (
        invitation.planningAttempt !== input.expectedPlanningAttempt ||
        context.metadata.planningAttempt !== input.expectedPlanningAttempt
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'planning attempt changed');
    } else if (input.kind === 'qa') {
      if (
        input.expectedAttempt !== invitation.attempt ||
        input.expectedIntegrationSha !== invitation.reviewedIntegrationSha
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'QA attempt or integration SHA changed');
    } else if (
      input.kind !== 'coordination' &&
      (invitation.taskId !== input.taskId ||
        invitation.attempt !== input.expectedAttempt ||
        (input.kind === 'review' && invitation.sourceDigest !== input.expectedSourceDigest))
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'task/source attempt changed');
    if (
      input.kind === 'work' &&
      this.collaborators.isEvidenceOnlyTask(context.metadata, input.taskId)
    )
      throw new PostboxError(
        'FORBIDDEN',
        'evidence-only delivery fulfillment is disabled until A5/C2',
      );
    const design =
      input.kind === 'planning'
        ? this.collaborators.designAuthorization(
            context.scope,
            input.runId,
            input.designReviewReceiptId,
          )
        : undefined;
    if (invitation.state === 'claimed') {
      const old = context.coordination.assignments.find(
        (a) => a.assignmentId === invitation.assignmentId,
      );
      if (!old || old.sessionId !== session.sessionId || old.generation !== session.generation)
        throw new PostboxError('CONFLICT', 'invitation already claimed');
      if (old.state !== 'active' || this.leaseExpired(old))
        throw new PostboxError('STALE_ASSIGNMENT', 'assignment is not active');
      if (design && canonicalCrewPayload(old.designAuthorization) !== canonicalCrewPayload(design))
        throw new PostboxError('DESIGN_NOT_ACCEPTED', 'design registry changed');
      this.collaborators.assignmentArtifacts(context, old);
    }
    return this.collaborators.replay(
      credential,
      'claim',
      { ...input, scopeId: context.scope.scopeId },
      () => {
        if (invitation.state !== 'active')
          throw new PostboxError('CONFLICT', 'invitation already claimed');
        if (['done', 'stopped', 'failed'].includes(context.run.state))
          throw new PostboxError('STALE_ASSIGNMENT', 'run is closed');
        if (
          input.kind === 'coordination' &&
          context.coordination.assignments.some(
            (assignment) => assignment.kind === 'coordination' && this.held(assignment),
          )
        )
          throw new PostboxError('CONFLICT', 'run already has an outstanding coordination turn');
        let task: Task | undefined;
        const resumingWc =
          input.kind === 'work' && invitation.waitingCandidateId
            ? context.coordination.waitingCandidates?.find(
                (entry) => entry.waitingCandidateId === invitation.waitingCandidateId,
              )
            : undefined;
        if (input.kind === 'work' || input.kind === 'review') {
          task = this.store.getTask(this.tenantId, input.taskId);
          if (!task || task.attempt !== input.expectedAttempt)
            throw new PostboxError('STALE_ASSIGNMENT', 'task attempt changed');
          if (
            input.kind === 'work' &&
            pendingPeerPreparations(this.store, context.metadata, context.scope, task).length
          )
            throw new PostboxError('DEPENDENCY_BLOCKED', 'confirmed peer Git preparation required');
          if (resumingWc) {
            if (
              (resumingWc.resumeState !== 'checks_passed' &&
                resumingWc.resumeState !== 'checks_failed') ||
              task.state !== 'blocked'
            ) {
              throw new PostboxError(
                'DEPENDENCY_BLOCKED',
                'waiting candidate is not ready for producer resume',
              );
            }
            if (resumingWc.resumeState === 'checks_passed') {
              const baseCtx = this.collaborators.waitingCandidateBaseContext(
                context.scope,
                context.metadata,
                resumingWc,
              );
              const baseAuth = evaluateWaitingCandidateBaseAuthoritySync(baseCtx.params);
              if (
                baseAuth === 'unauthorized' ||
                (baseAuth === 'needs_ancestry_check' &&
                  !verifiedWaitingCandidateIds?.has(resumingWc.waitingCandidateId))
              ) {
                throw new PostboxError(
                  'CONFLICT',
                  'preserved waiting candidate base SHA is no longer authorized',
                );
              }
              validateWaitingCandidateAcceptedProofs({
                config: this.config,
                scope: context.scope,
                metadata: context.metadata,
                wc: resumingWc,
                snapshotRequiredChecks: resumingWc.requiredChecks,
                nowMs: this.clock.now().getTime(),
              });
            }
          } else if (
            input.kind === 'work' &&
            (activeWaitingCandidateForTask(context.metadata, task) ||
              task.state !== 'ready' ||
              !this.collaborators.prerequisites(context.metadata, context.scope, task))
          ) {
            throw new PostboxError('DEPENDENCY_BLOCKED', 'current accepted prerequisites required');
          }
          const claimRecheck =
            input.kind === 'review' ? activeRecheckForTask(context.metadata, task) : undefined;
          const reviewStateReady =
            task.state === 'completed' ||
            ((task.state === 'blocked' || task.state === 'needs_human') &&
              claimRecheck?.state === 'review_ready' &&
              invitation.attempt === task.attempt);
          if (
            input.kind === 'review' &&
            (!reviewStateReady || !this.collaborators.outcomeFor(context.metadata, task))
          )
            throw new PostboxError('DEPENDENCY_BLOCKED', 'current immutable outcome required');
        }
        if (
          input.kind === 'qa' &&
          context.coordination.assignments.some(
            (prior) =>
              prior.userId === credential.userId &&
              prior.processInstanceId === input.processInstanceId,
          )
        )
          throw new PostboxError('CONFLICT', 'QA requires a fresh process for each assignment');
        const workspaceId = this.chooseWorkspace(
          context,
          session,
          credential,
          input.kind,
          task?.id,
        );
        if (input.kind === 'work' && task) {
          this.collaborators.buildC3WorkHeaderLine(
            context,
            task,
            resumingWc?.originalAssignmentId,
            verifiedWaitingCandidateIds,
            resumingWc,
          );
        }
        if (resumingWc && task) {
          const orig = context.coordination.assignments.find(
            (entry) => entry.assignmentId === resumingWc.originalAssignmentId,
          );
          if (
            !orig ||
            orig.kind !== 'work' ||
            orig.state !== 'waiting_verification' ||
            orig.userId !== credential.userId ||
            orig.poolId !== session.poolId ||
            orig.hostId !== session.hostId ||
            orig.agentId !== session.agentId ||
            orig.memberId !== resumingWc.originalProducerMemberId
          ) {
            throw new PostboxError(
              'STALE_ASSIGNMENT',
              'original waiting assignment cannot be resumed by this session',
            );
          }
          const now = this.clock.now().getTime();
          const time = new Date(now).toISOString();
          const token = randomBytes(32).toString('base64url');
          orig.credentialId = credential.id;
          orig.sessionId = session.sessionId;
          orig.generation = session.generation;
          orig.workspaceId = workspaceId;
          orig.tokenHash = sha256(token);
          orig.processInstanceId = input.processInstanceId;
          orig.leaseRevision += 1;
          orig.renewSequence = 0;
          orig.progressSequence = 0;
          orig.progressDigest = null;
          orig.leaseExpiresAt = new Date(now + 60_000).toISOString();
          orig.renewBy = new Date(now + 20_000).toISOString();
          orig.noProgressDeadlineAt = new Date(
            now + (this.config.leasePolicy?.noProgressMs ?? 900_000),
          ).toISOString();
          orig.continuousDeadlineAt = new Date(
            now + (this.config.leasePolicy?.continuousMs ?? 14_400_000),
          ).toISOString();
          orig.state = 'active';
          orig.updatedAt = time;
          orig.invitationMessageId = invitation.messageId;
          invitation.state = 'claimed';
          invitation.assignmentId = orig.assignmentId;
          invitation.sessionId = session.sessionId;
          resumingWc.resumeIncarnationId = newId();
          resumingWc.resumedTokenHash = orig.tokenHash;
          resumingWc.resumedProcessInstanceId = orig.processInstanceId;
          resumingWc.resumedSessionId = orig.sessionId;
          resumingWc.resumedGeneration = orig.generation;
          delete resumingWc.recordedResumeIncarnationId;
          delete resumingWc.recordedLeaseRevision;
          delete resumingWc.recordedAt;
          delete resumingWc.recordedProofDigest;
          resumingWc.resumedAt = time;
          resumingWc.updatedAt = time;
          context.metadata.waitReason = 'none';
          this.store.updateTask({
            ...task,
            state: 'claimed',
            claimedBy: orig.memberId,
            updatedAt: time,
          });
          orig.confirmationMessageId = this.collaborators.authorized(
            credential,
            context.scope.scopeId,
            'claim',
            () =>
              this.bus.send(
                { tenantId: this.tenantId, actorId: context.coordination.coordinatorActorId },
                {
                  destKind: 'actor',
                  dest: orig.memberId,
                  type: 'event',
                  correlationId: input.correlationId,
                  body: {
                    scopeId: context.scope.scopeId,
                    runId: input.runId,
                    kind: 'assignment',
                    summary: 'Authoritative resumed work assignment',
                    taskId: task.id,
                    attempt: task.attempt,
                    assignmentId: orig.assignmentId,
                    generation: session.generation,
                    assignmentKind: 'work',
                    createdAt: time,
                  },
                },
              ),
          ).messageId;
          this.store.putSharedRun(context.metadata);
          this.collaborators.notify(context.scope.scopeId);
          return this.collaborators.assignmentView(
            context,
            orig,
            token,
            verifiedWaitingCandidateIds,
          );
        }
        const member = this.member(credential, session, context, input.kind);
        const now = this.clock.now().getTime();
        const time = new Date(now).toISOString();
        const outcome = task && this.collaborators.outcomeFor(context.metadata, task);
        const token = randomBytes(32).toString('base64url');
        context.metadata.requiredChecks ??= [...context.scope.requiredChecks];
        const bulletinSnapshot =
          input.kind === 'coordination' ? claimBulletins(context.metadata) : undefined;
        if (
          input.kind === 'coordination' &&
          input.coordinationKind === 'bulletin' &&
          !bulletinSnapshot
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'bulletin work is no longer pending');
        const assignment: Coordination.SharedAssignmentRecord = {
          assignmentId: newId(),
          kind: input.kind,
          runId: input.runId,
          scopeId: context.scope.scopeId,
          ...(input.kind === 'planning'
            ? { planningAttempt: input.expectedPlanningAttempt, designAuthorization: design }
            : input.kind === 'coordination'
              ? {
                  ...(input.coordinationKind === 'bulletin'
                    ? { coordinationKind: 'bulletin' as const }
                    : { pactId: input.pactId, pactRound: input.expectedPactRound }),
                  ...bulletinSnapshot,
                }
              : input.kind === 'qa'
                ? {
                    attempt: input.expectedAttempt,
                    reviewedIntegrationSha: input.expectedIntegrationSha,
                  }
                : { taskId: task!.id, attempt: task!.attempt }),
          credentialId: credential.id,
          userId: credential.userId,
          poolId: session.poolId,
          hostId: session.hostId,
          agentId: session.agentId,
          sessionId: session.sessionId,
          generation: session.generation,
          memberId: member.memberId,
          workspaceId,
          tokenHash: sha256(token),
          processInstanceId: input.processInstanceId,
          leaseRevision: 0,
          renewSequence: 0,
          progressSequence: 0,
          progressDigest: null,
          processState: 'running',
          leaseExpiresAt: new Date(now + 60_000).toISOString(),
          renewBy: new Date(now + 20_000).toISOString(),
          noProgressDeadlineAt: new Date(
            now + (this.config.leasePolicy?.noProgressMs ?? 900_000),
          ).toISOString(),
          continuousDeadlineAt: new Date(
            now + (this.config.leasePolicy?.continuousMs ?? 14_400_000),
          ).toISOString(),
          state: 'active',
          requiredChecks:
            input.kind === 'coordination'
              ? []
              : [...this.collaborators.requiredChecks(context.metadata, context.scope)],
          ...(input.kind === 'review'
            ? { sourceDigest: outcome!.sourceDigest, checksDigest: outcome!.checksDigest }
            : {}),
          createdAt: time,
          updatedAt: time,
          invitationMessageId: invitation.messageId,
        };
        delete context.coordination.replacementWorkspaces?.[
          this.workspaceKey(input.kind, task?.id)
        ];
        context.coordination.assignments.push(assignment);
        invitation.state = 'claimed';
        invitation.assignmentId = assignment.assignmentId;
        invitation.sessionId = session.sessionId;
        if (input.kind === 'planning')
          context.metadata.planningState = this.store.listTasks(input.runId).length
            ? 'planned'
            : 'claimed';
        else if (input.kind === 'qa') context.metadata.waitReason = 'none';
        else if (input.kind === 'work')
          this.store.updateTask({
            ...task!,
            state: 'claimed',
            claimedBy: member.memberId,
            updatedAt: time,
          });
        if (input.kind !== 'planning')
          assignment.confirmationMessageId = this.collaborators.authorized(
            credential,
            context.scope.scopeId,
            'claim',
            () =>
              this.bus.send(
                { tenantId: this.tenantId, actorId: context.coordination.coordinatorActorId },
                {
                  destKind: 'actor',
                  dest: member.memberId,
                  type: 'event',
                  correlationId: input.correlationId,
                  body: {
                    scopeId: context.scope.scopeId,
                    runId: input.runId,
                    kind:
                      input.kind === 'coordination'
                        ? 'coordination_assigned'
                        : input.kind === 'qa'
                          ? 'qa_assigned'
                          : input.kind === 'work'
                            ? 'assignment'
                            : 'review_assigned',
                    summary: 'Authoritative ' + input.kind + ' assignment',
                    ...(input.kind === 'coordination'
                      ? coordinationIdentity(assignment)
                      : input.kind === 'qa'
                        ? {
                            attempt: input.expectedAttempt,
                            reviewedIntegrationSha: input.expectedIntegrationSha,
                          }
                        : { taskId: task!.id, attempt: task!.attempt }),
                    assignmentId: assignment.assignmentId,
                    generation: session.generation,
                    assignmentKind: input.kind,
                    createdAt: time,
                  },
                },
              ),
          ).messageId;
        this.store.putSharedRun(context.metadata);
        this.collaborators.notify(context.scope.scopeId);
        return this.collaborators.assignmentView(
          context,
          assignment,
          token,
          verifiedWaitingCandidateIds,
        );
      },
    );
  }

  private currentPact(context: SharedRunContext, pactId: string, pactRound: 1 | 2) {
    const pact = this.store.getCrossCrewPact(this.tenantId, context.scope.scopeId, pactId);
    if (
      !pact ||
      pact.round !== pactRound ||
      !(
        (pact.state === 'proposed' && pact.round === 1) ||
        (pact.state === 'countered' && pact.round === 2)
      ) ||
      (pact.round === 1 ? pact.targetRunId : pact.proposerRunId) !== context.run.id
    )
      throw new PostboxError(
        'STALE_ASSIGNMENT',
        'pact state, round or responding participant changed',
      );
    return pact;
  }

  currentAssignment(
    credential: SharedCredential,
    input: Coordination.SharedExecutionIdentity & {
      assignmentId: string;
      token: string;
      taskId?: string;
      attempt?: number;
      planningAttempt?: number;
      expectedIntegrationSha?: string;
      pactId?: string;
      pactRound?: 1 | 2;
      coordinationKind?: 'pact' | 'bulletin';
      bulletinBatch?: Coordination.SharedBulletinBatchIdentity;
    },
    kind: Coordination.SharedAssignmentKind,
    terminal?: 'completed' | 'reviewed',
  ): SharedAssignmentContext {
    const context = this.collaborators.boundRun(credential, input.runId);
    const session = this.collaborators.currentSession(
      credential,
      context.scope.scopeId,
      input.sessionId,
      input.generation,
    );
    const assignment = context.coordination.assignments.find(
      (a) => a.assignmentId === input.assignmentId,
    );
    if (
      !assignment ||
      assignment.kind !== kind ||
      assignment.credentialId !== credential.id ||
      assignment.userId !== credential.userId ||
      assignment.poolId !== session.poolId ||
      assignment.hostId !== session.hostId ||
      assignment.agentId !== session.agentId ||
      assignment.sessionId !== session.sessionId ||
      assignment.generation !== session.generation ||
      assignment.processInstanceId !== input.processInstanceId ||
      !timingSafeEqual(
        Buffer.from(assignment.tokenHash, 'hex'),
        Buffer.from(sha256(input.token), 'hex'),
      )
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'assignment owner/process/token is not current');
    if (assignment.state !== 'active' && assignment.state !== terminal)
      throw new PostboxError('STALE_ASSIGNMENT', 'assignment is fenced or suspect');
    if (
      assignment.state === 'active' &&
      (this.leaseExpired(assignment) || ['done', 'stopped', 'failed'].includes(context.run.state))
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'assignment lease or run expired');
    reject(
      this.collaborators.hasRole(session, this.collaborators.role(kind)) &&
        session.workspaceIds.includes(assignment.workspaceId),
    );
    if (kind === 'planning') {
      if (
        assignment.planningAttempt !== context.metadata.planningAttempt ||
        input.planningAttempt !== assignment.planningAttempt
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'planning attempt changed');
      const design = this.collaborators.designAuthorization(
        context.scope,
        input.runId,
        assignment.designAuthorization!.receiptId,
      );
      if (canonicalCrewPayload(design) !== canonicalCrewPayload(assignment.designAuthorization))
        throw new PostboxError('DESIGN_NOT_ACCEPTED', 'design authorization changed');
    } else if (kind === 'coordination') {
      if (assignment.coordinationKind === 'bulletin') {
        const invitation = context.coordination.invitations.find(
          (entry) => entry.messageId === assignment.invitationMessageId,
        );
        if (
          input.coordinationKind !== 'bulletin' ||
          input.pactId !== undefined ||
          input.pactRound !== undefined ||
          !sameBulletinBatch(input.bulletinBatch, assignment.bulletinBatch) ||
          invitation?.kind !== 'coordination' ||
          invitation.coordinationKind !== 'bulletin' ||
          invitation.assignmentId !== assignment.assignmentId ||
          invitation.sessionId !== assignment.sessionId ||
          (assignment.state === 'active' && invitation.state !== 'claimed')
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'bulletin assignment changed');
      } else {
        if (
          input.coordinationKind === 'bulletin' ||
          input.bulletinBatch !== undefined ||
          input.pactId !== assignment.pactId ||
          input.pactRound !== assignment.pactRound
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'pact assignment changed');
        // Completed coordination assignments can authenticate an already committed
        // response receipt, just as completed work authenticates outcome replay.
        if (assignment.state !== 'completed')
          this.currentPact(context, assignment.pactId!, assignment.pactRound!);
      }
    } else if (kind === 'qa') {
      // Peer confirmation can advance the durable pin before reconciliation retires old QA.
      const pin = this.store.getRunGitState(this.tenantId, context.run.id);
      if (
        input.attempt !== assignment.attempt ||
        input.expectedIntegrationSha !== assignment.reviewedIntegrationSha ||
        (assignment.state === 'active' &&
          (context.metadata.qaState !== 'in_qa' ||
            assignment.attempt !== context.metadata.qaAttempt ||
            assignment.reviewedIntegrationSha !== context.metadata.reviewedIntegrationSha ||
            (pin && assignment.reviewedIntegrationSha !== pin.integrationSha) ||
            !this.collaborators.independentQa(context.scope, context.metadata, credential.userId)))
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'QA attempt or integration SHA changed');
    } else {
      const task = this.store.getTask(this.tenantId, assignment.taskId!);
      // Completed work may authenticate its immutable receipt after a retry advances
      // the task. The operation must still enforce exact replay before any mutation.
      const committedWork =
        kind === 'work' &&
        terminal === 'completed' &&
        assignment.state === 'completed' &&
        context.coordination.outcomes.some(
          (outcome) =>
            outcome.assignmentId === assignment.assignmentId &&
            outcome.taskId === assignment.taskId &&
            outcome.attempt === assignment.attempt,
        );
      if (
        !task ||
        task.crewRunId !== context.run.id ||
        task.attempt < assignment.attempt! ||
        input.taskId !== assignment.taskId ||
        input.attempt !== assignment.attempt ||
        (task.attempt !== assignment.attempt && !committedWork)
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'task attempt changed');
      if (kind === 'review') {
        const outcome = this.collaborators.outcomeFor(context.metadata, task);
        if (
          !outcome ||
          outcome.sourceDigest !== assignment.sourceDigest ||
          outcome.checksDigest !== assignment.checksDigest
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'review source/checks changed');
      }
    }
    return { ...context, session, assignment };
  }

  renewLease(credential: SharedCredential, input: Coordination.SharedLeaseRenewInput) {
    const context = this.currentAssignment(credential, input, input.kind);
    const assignment = context.assignment;
    return this.collaborators.replay(
      credential,
      'lease_renew',
      { ...input, scopeId: context.scope.scopeId },
      () => {
        if (
          input.expectedLeaseRevision !== assignment.leaseRevision ||
          input.renewSequence !== assignment.renewSequence + 1
        )
          throw new PostboxError('STALE_REVISION', 'lease revision/sequence changed');
        if (
          !Number.isSafeInteger(input.progressSequence) ||
          input.progressSequence < assignment.progressSequence ||
          (input.progressSequence === assignment.progressSequence &&
            (input.progressDigest ?? null) !== assignment.progressDigest) ||
          (input.progressSequence > assignment.progressSequence &&
            (!input.progressDigest || input.progressDigest === assignment.progressDigest))
        )
          throw new PostboxError('CONFLICT', 'progress sequence/digest mismatch');
        const progressAdvanced = input.progressSequence > assignment.progressSequence;
        const previous = assignment.progress;
        const { phase, summary, lastProgressAt } = input;
        const reportedAt = lastProgressAt === undefined ? undefined : Date.parse(lastProgressAt);
        if (
          !progressAdvanced &&
          ((phase !== undefined && phase !== previous?.phase) ||
            (summary !== undefined && summary !== previous?.summary) ||
            (reportedAt !== undefined && reportedAt !== Date.parse(previous?.lastProgressAt ?? '')))
        )
          throw new PostboxError('CONFLICT', 'new progress metadata requires a new checkpoint');
        const now = this.clock.now().getTime();
        const noProgressWindow = this.config.leasePolicy?.noProgressMs ?? 900_000;
        const idlePlannedStandby =
          assignment.kind === 'planning' &&
          context.metadata.planningState === 'planned' &&
          input.processState === 'waiting' &&
          !this.collaborators
            .changes(context.metadata.runId)
            .some(
              (change) =>
                change.view.state === 'approved' ||
                (change.view.state === 'pending' &&
                  change.blocker.classification === 'in_scope_prerequisite'),
            );
        if (progressAdvanced) {
          const previousAt = Date.parse(previous?.lastProgressAt ?? assignment.createdAt);
          assignment.progress = {
            ...previous,
            ...(phase === undefined ? {} : { phase }),
            ...(summary === undefined ? {} : { summary }),
            lastProgressAt: new Date(
              Math.min(now, Math.max(previousAt, reportedAt ?? now)),
            ).toISOString(),
          };
        }
        if (progressAdvanced || idlePlannedStandby)
          assignment.noProgressDeadlineAt = new Date(now + noProgressWindow).toISOString();
        if (idlePlannedStandby) {
          assignment.continuousDeadlineAt = new Date(
            now + (this.config.leasePolicy?.continuousMs ?? 14_400_000),
          ).toISOString();
        }
        assignment.processState = input.processState;
        assignment.progressSequence = input.progressSequence;
        assignment.progressDigest = input.progressDigest ?? null;
        assignment.leaseRevision++;
        assignment.renewSequence = input.renewSequence;
        assignment.updatedAt = new Date(now).toISOString();
        assignment.leaseExpiresAt = new Date(
          Math.min(
            now + 60_000,
            Date.parse(assignment.noProgressDeadlineAt),
            Date.parse(assignment.continuousDeadlineAt),
          ),
        ).toISOString();
        assignment.renewBy = new Date(
          Math.min(now + 20_000, Date.parse(assignment.leaseExpiresAt)),
        ).toISOString();
        this.store.putSharedRun(context.metadata);
        return {
          assignmentId: assignment.assignmentId,
          kind: assignment.kind,
          leaseRevision: assignment.leaseRevision,
          leaseExpiresAt: assignment.leaseExpiresAt,
          sessionExpiresAt: context.session.expiresAt,
          processInstanceId: assignment.processInstanceId,
          renewSequence: assignment.renewSequence,
          progressSequence: assignment.progressSequence,
          state: 'active',
          noProgressDeadlineAt: assignment.noProgressDeadlineAt,
          continuousDeadlineAt: assignment.continuousDeadlineAt,
          renewBy: assignment.renewBy,
        };
      },
    );
  }

  /** Release a recovered process's workspace without recovering its assignment again. */
  releaseIsolatedQaQuarantine(
    context: SharedRunContext,
    assignment: Coordination.SharedAssignmentRecord,
    credential: SharedCredential,
    input: Coordination.SharedRecoverInput,
  ): boolean {
    const { coordination } = context;
    if (
      input.proofKind !== 'verified_stop' ||
      assignment.kind !== 'qa' ||
      assignment.state !== 'fenced' ||
      !assignment.recoveredByRequestId ||
      !coordination.quarantines.some(
        (row) =>
          row.assignmentId === assignment.assignmentId && row.reason === 'integration_changed',
      )
    )
      return false;
    const recovery = coordination.recoveries.find(
      (row) =>
        row.requestId === assignment.recoveredByRequestId &&
        row.assignmentId === assignment.assignmentId &&
        row.processInstanceId === assignment.processInstanceId &&
        row.proofKind === 'isolated_workspace',
    );
    if (!recovery) return false;
    if (
      this.store.getCrewRevision(this.tenantId, input.runId) !== input.expectedRevision ||
      assignment.leaseRevision !== input.expectedLeaseRevision
    )
      throw new PostboxError('STALE_REVISION', 'run/lease revision changed');
    reject(
      !input.replacementWorkspaceId ||
        input.replacementWorkspaceId === recovery.replacementWorkspaceId,
      'follow-up recovery cannot change replacement workspace',
    );
    coordination.quarantines = coordination.quarantines.filter(
      (row) => row.assignmentId !== assignment.assignmentId,
    );
    coordination.recoveries.push({
      requestId: input.requestId,
      assignmentId: assignment.assignmentId,
      processInstanceId: assignment.processInstanceId,
      userId: credential.userId,
      proofKind: input.proofKind,
      proofEvidenceDigest: input.proofEvidenceDigest,
      ...(input.replacementWorkspaceId
        ? { replacementWorkspaceId: input.replacementWorkspaceId }
        : {}),
      at: this.clock.now().toISOString(),
    });
    this.store.putSharedRun(context.metadata);
    this.collaborators.notify(context.scope.scopeId);
    return true;
  }

  fenceAssignment(
    context: Pick<SharedRunContext, 'coordination'>,
    assignment: Coordination.SharedAssignmentRecord,
    reason: string,
    at: string,
    workspace: 'released' | 'unconfirmed' = 'unconfirmed',
  ) {
    assignment.state = 'fenced';
    assignment.updatedAt = at;
    const { coordination } = context;
    const member = this.store.getCrewMember(this.tenantId, assignment.memberId)!;
    if (
      !coordination.assignments.some(
        (other) =>
          other.assignmentId !== assignment.assignmentId &&
          other.memberId === assignment.memberId &&
          this.held(other),
      )
    )
      this.store.updateCrewMember({ ...member, state: 'dead', currentActivity: reason });
    const invitation = coordination.invitations.find(
      ({ messageId }) => messageId === assignment.invitationMessageId,
    );
    if (invitation && invitation.state !== 'retired')
      this.collaborators.retireInvitation(invitation, reason);
    const quarantine = coordination.quarantines.find(
      (row) => row.assignmentId === assignment.assignmentId,
    );
    if (quarantine) quarantine.reason = reason;
    else if (workspace === 'unconfirmed')
      coordination.quarantines.push({
        assignmentId: assignment.assignmentId,
        scopeId: assignment.scopeId,
        poolId: assignment.poolId,
        hostId: assignment.hostId,
        workspaceId: assignment.workspaceId,
        reason,
      });
  }
}

/** Preserve callers' live projection/coordination references when a helper changes the hold. */
function syncWorkerAttentionMetadata(
  store: Pick<Store, 'getSharedRun'>,
  metadata: Coordination.SharedRunRecord,
): void {
  const saved = store.getSharedRun(
    metadata.tenantId,
    metadata.runId,
  ) as SharedRunWithWorkerAttention;
  const current = metadata as SharedRunWithWorkerAttention;
  current.waitReason = saved.waitReason;
  current.ownerNeeded = saved.ownerNeeded;
  if (saved.workerAttention) current.workerAttention = saved.workerAttention;
  else delete current.workerAttention;
}

/** Apply only after the immutable outcome and released assignment have been constructed. */
export function applySharedWorkerOutcomeFailure(
  store: Store,
  context: SharedRunContext,
  outcome: Coordination.SharedOutcomeRecord,
  retire: (invitation: Coordination.SharedInvitationRecord) => void,
): SharedWorkerFailureTransition | undefined {
  if (outcome.outcome !== 'failed') return;
  const { metadata, run, coordination } = context;
  store.putSharedRun(metadata);
  const transition = applySharedWorkerFailure(store, {
    tenantId: metadata.tenantId,
    runId: run.id,
    taskId: outcome.taskId,
    attempt: outcome.attempt,
    now: outcome.completedAt,
    category: workerFailure(outcome.note),
    blocker: outcome.blocker,
    eligible: shouldRetrySharedWorkerFailure({
      outcome: outcome.outcome,
      note: outcome.note,
      attempt: outcome.attempt,
      // Classify the cause independently; applySharedWorkerFailure enforces the real cap
      // and parks an otherwise eligible initial failure when no retry fits that cap.
      reviewIterationCap: Math.max(2, run.config.reviewIterationCap),
      blocker: outcome.blocker,
      effectiveVerificationPolicy: metadata.effectiveVerificationPolicy,
      hasWaitingCandidate: Boolean(
        coordination.waitingCandidates?.some(
          (candidate) =>
            candidate.originalAssignmentId === outcome.assignmentId ||
            (candidate.taskId === outcome.taskId && candidate.workAttempt === outcome.attempt),
        ),
      ),
    }),
  });
  syncWorkerAttentionMetadata(store, metadata);
  if (transition.action === 'retry' && transition.task) {
    for (const invitation of coordination.invitations)
      if (
        invitation.taskId === outcome.taskId &&
        invitation.attempt === outcome.attempt &&
        invitation.state !== 'retired'
      )
        retire(invitation);
    // Readiness must be checked afresh, including when a paused run cannot publish yet.
    store.updateTask({ ...transition.task, state: 'blocked' });
  }
  return transition;
}

/** Reconcile durable operator recovery without losing surrounding transaction edits. */
export function reconcileSharedWorkerAttentionContext(
  store: Store,
  context: Pick<SharedRunContext, 'metadata' | 'run'>,
  now: string,
  persistCurrent = true,
): void {
  if (!(context.metadata as SharedRunWithWorkerAttention).workerAttention) return;
  if (persistCurrent) store.putSharedRun(context.metadata);
  reconcileSharedWorkerAttention(store, {
    tenantId: context.metadata.tenantId,
    runId: context.run.id,
    now,
  });
  syncWorkerAttentionMetadata(store, context.metadata);
}
