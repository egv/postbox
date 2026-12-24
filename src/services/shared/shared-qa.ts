import { randomBytes } from 'node:crypto';
import { GitGuardError } from '../../adapters/git-guards';
import type { Clock } from '../../domain/clock';
import { PostboxError } from '../../domain/errors';
import {
  evaluatePlacementCapabilities,
  evaluateStageRequiredChecks,
  mergeRequiredCapabilities,
  mergeRequiredChecks,
  type PlacementRule,
} from '../../domain/placement-rules';
import type * as Coordination from '../../domain/shared';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedOperation,
  SharedPrincipal,
  SharedScopeRecord,
  SharedSessionRecord,
} from '../../domain/shared';
import type { Task } from '../../domain/types';
import { sameTargetIdentity } from '../../domain/verification-diff';
import { canonicalCrewPayload, type Store } from '../../store/store';
import type { ActorService } from '../actors';
import type { BusService } from '../bus';
import type {
  AuthoritativeStageSnapshot,
  AuthoritativeStageSnapshotParams,
  SharedAssignmentContext,
  SharedAuthenticationContext,
  SharedReconcileContext,
  SharedRunContext,
  SharedRunWithPlacement,
} from './shared-context';
import { assertQaVerificationCoordinates, validateQaSubmission } from '../shared-qa-pr';
import {
  QA_COMPLETION_GATE_MESSAGE,
  stageVerificationGateBlocked,
} from './shared-verification-authority';
import {
  VerificationAuthorityUnavailableError,
  VerificationGitResolutionError,
} from './shared-verification-errors';
import {
  deriveVerificationJobIdentity,
  resolveAuthoritativeWorkInputsDigest,
  sha256,
  validateQaStageAcceptedProofs,
} from './shared-verification-proofs';

/** Facade-owned collaborators keep QA independent of delivery and readiness orchestration. */
export interface SharedQaCollaborators {
  authenticate(bearer: string | undefined): SharedAuthenticationContext;
  asyncCredential(bearer: string | undefined, principal: SharedPrincipal): SharedCredential;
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
  currentAssignment(
    credential: SharedCredential,
    input: Coordination.SharedQaSubmitInput & { expectedIntegrationSha: string },
    kind: 'qa',
    terminal: 'reviewed',
  ): SharedAssignmentContext;
  replay<T>(
    credential: SharedCredential,
    operation: SharedOperation,
    input: { requestId: string; scopeId: string; correlationId: string },
    action: () => T,
  ): T;
  questionBlocks(metadata: Coordination.SharedRunRecord): boolean;
  fenceAssignment(
    context: SharedRunContext,
    assignment: Coordination.SharedAssignmentRecord,
    reason: string,
    at: string,
  ): void;
  publishInvitation(
    credential: SharedCredential,
    context: SharedRunContext,
    kind: 'qa',
    correlationId: string,
    operation: SharedOperation,
  ): void;
  resolveAuthoritativeStageSnapshot(
    params: AuthoritativeStageSnapshotParams,
  ): Promise<AuthoritativeStageSnapshot>;
  upsertPendingVerificationJobInTx(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    derived: ReturnType<typeof deriveVerificationJobIdentity>,
    snapshot: AuthoritativeStageSnapshot,
    now: string,
  ): { job: Coordination.SharedVerificationJobRecord; created: boolean };
  clearJobRecoveryEscalationMarkers(job: Coordination.SharedVerificationJobRecord): boolean;
  reconcileVerificationOwnerNeededInTx(metadata: Coordination.SharedRunRecord): boolean;
  retireInvitation(invitation: Coordination.SharedInvitationRecord, reason: string): void;
  requiresDistinctReviewUser(scope: SharedScopeRecord): boolean;
  outcomeFor(
    metadata: Coordination.SharedRunRecord,
    task: Task,
  ): Coordination.SharedOutcomeRecord | undefined;
  refreshReady(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ): void;
  projectQaSubmission(
    authorize: () => SharedReconcileContext,
    input: Coordination.SharedQaSubmitInput,
    verdict: 'QA_PASS' | 'QA_FAIL',
  ): Promise<Coordination.DeliveryPullRequest | undefined>;
  deliveryPrView(deliveryPr: Coordination.DeliveryPullRequest): Coordination.DeliveryPullRequest;
  notifyTelemetryInvalidated(): void;
  notify(scopeId: string): void;
}

type QaStore = Pick<
  Store,
  | 'transaction'
  | 'getSharedRequest'
  | 'putSharedRun'
  | 'putSharedScope'
  | 'getCrewMember'
  | 'updateCrewMember'
  | 'listTasks'
  | 'getTaskAttemptGit'
  | 'updateTask'
>;

type QaConfiguration = Pick<
  SharedConfiguration,
  'approvedProfileManifests' | 'verifierKeys' | 'singleTaskQaFastTrack' | 'github'
>;

const reject = (
  condition: unknown,
  message = 'shared authority does not permit this operation',
): void => {
  if (!condition) throw new PostboxError('FORBIDDEN', message);
};

/** Owns QA submission and recovery; asynchronous verification stays outside store transactions. */
export class SharedQa {
  constructor(
    private readonly store: QaStore,
    private readonly clock: Clock,
    private readonly config: QaConfiguration,
    private readonly tenantId: string,
    private readonly actors: Pick<ActorService, 'register'>,
    private readonly bus: Pick<BusService, 'send'>,
    private readonly collaborators: SharedQaCollaborators,
  ) {}

  qaCapabilitiesOf(metadata: Coordination.SharedRunRecord): string[] {
    return (metadata as SharedRunWithPlacement).qaCapabilities ?? [];
  }

  /**
   * Run-level QA capabilities: issue labels plus every planned task's paths,
   * unioned across amendments so rule-derived tags are never weakened.
   */
  unionQaCapabilities(
    metadata: Coordination.SharedRunRecord,
    rules: readonly PlacementRule[],
    paths: readonly string[],
  ): void {
    const derived = evaluatePlacementCapabilities(rules, {
      issueLabels: (metadata as SharedRunWithPlacement).issueLabels ?? [],
      paths,
      role: 'qa',
    });
    const qaCapabilities = mergeRequiredCapabilities(this.qaCapabilitiesOf(metadata), derived);
    if (qaCapabilities.length) (metadata as SharedRunWithPlacement).qaCapabilities = qaCapabilities;
  }

  /**
   * Run-level QA check IDs: evaluated exclusively against the run's
   * admission-pinned `effectiveVerificationPolicy` and merged monotonically so
   * later config edits or amendments can never weaken mandatory QA gates.
   */
  unionQaChecks(
    metadata: Coordination.SharedRunRecord,
    plannedPaths: readonly string[],
    actualPaths: readonly string[] = [],
  ): void {
    const policy = metadata.effectiveVerificationPolicy;
    if (!policy) return;
    const evaluated = evaluateStageRequiredChecks(policy, {
      issueLabels: (metadata as SharedRunWithPlacement).issueLabels ?? [],
      plannedPaths,
      actualPaths,
      stage: 'qa',
    });
    const qaChecks = mergeRequiredChecks(metadata.qaChecks ?? [], evaluated);
    if (qaChecks.length) metadata.qaChecks = qaChecks;
  }

  independentQa(
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    userId: string,
  ): boolean {
    if (!this.collaborators.requiresDistinctReviewUser(scope)) return true;
    const { outcomes = [], assignments = [] } = metadata.coordination ?? {};
    const tasks = this.store.listTasks(metadata.runId);
    const current = new Set(
      tasks.map((task) => this.collaborators.outcomeFor(metadata, task)?.assignmentId),
    );
    return !assignments.some(
      (assignment) =>
        assignment.kind === 'work' &&
        assignment.userId === userId &&
        (current.has(assignment.assignmentId) ||
          outcomes.some(
            (outcome) =>
              outcome.assignmentId === assignment.assignmentId &&
              outcome.outcome === 'completed' &&
              Boolean(
                this.store.getTaskAttemptGit(
                  this.tenantId,
                  metadata.runId,
                  outcome.taskId,
                  outcome.attempt,
                )?.integratedSha,
              ),
          )),
    );
  }
  supersedePriorQaVerificationJobsInTx(
    metadata: Coordination.SharedRunRecord,
    now: string,
    keep?: { qaAttempt: number; integratedCommitSha: string; integratedTreeSha: string },
  ) {
    let changed = false;
    for (const job of metadata.coordination?.verificationJobs ?? []) {
      if (job.stage !== 'qa' || job.state === 'superseded' || job.target.kind !== 'integrated_qa') {
        continue;
      }
      if (
        keep &&
        job.target.qaAttempt === keep.qaAttempt &&
        job.target.integratedCommitSha === keep.integratedCommitSha &&
        job.target.integratedTreeSha === keep.integratedTreeSha
      ) {
        continue;
      }
      job.state = 'superseded';
      this.collaborators.clearJobRecoveryEscalationMarkers(job);
      job.eligibilityGeneration += 1;
      job.updatedAt = now;
      for (const gen of job.generations) {
        if (gen.state === 'active') {
          gen.state = 'fenced';
          gen.tokenHash = sha256(randomBytes(32).toString('base64url'));
          gen.updatedAt = now;
        }
      }
      changed = true;
    }
    if (changed) {
      this.collaborators.reconcileVerificationOwnerNeededInTx(metadata);
    }
    for (const inv of metadata.coordination?.invitations ?? []) {
      if (inv.kind !== 'qa' || inv.state === 'retired') continue;
      if (
        keep &&
        inv.attempt === keep.qaAttempt &&
        inv.reviewedIntegrationSha === keep.integratedCommitSha &&
        (inv.reviewedIntegrationTreeSha === undefined ||
          inv.reviewedIntegrationTreeSha === keep.integratedTreeSha)
      ) {
        continue;
      }
      this.collaborators.retireInvitation(inv, 'integration_changed');
      changed = true;
    }
    return changed;
  }
  private publishRecoveredQaInvitation(
    credential: SharedCredential,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    target: Coordination.VerificationQaIdentity,
    requiredChecksDigest: string,
    summary: 'all_passed' | 'assertion_failed',
    matchedJobs: readonly Coordination.SharedVerificationJobRecord[],
    correlationId: string,
    operation: SharedOperation,
  ) {
    const coordination = metadata.coordination!;
    if (
      metadata.qaState !== 'in_qa' ||
      metadata.qaAttempt !== target.qaAttempt ||
      metadata.reviewedIntegrationSha !== target.integratedCommitSha ||
      metadata.reviewedIntegrationTreeSha !== target.integratedTreeSha
    ) {
      return;
    }
    if (
      coordination.invitations.some(
        (inv) =>
          inv.kind === 'qa' &&
          inv.state !== 'retired' &&
          inv.attempt === target.qaAttempt &&
          inv.reviewedIntegrationSha === target.integratedCommitSha &&
          inv.reviewedIntegrationTreeSha === target.integratedTreeSha &&
          inv.requiredChecksDigest === requiredChecksDigest &&
          inv.stageCheckOutcomeSummary === summary,
      )
    ) {
      return;
    }
    for (const inv of coordination.invitations) {
      if (
        inv.kind === 'qa' &&
        inv.state === 'active' &&
        inv.attempt === target.qaAttempt &&
        inv.reviewedIntegrationSha === target.integratedCommitSha &&
        (inv.reviewedIntegrationTreeSha !== target.integratedTreeSha ||
          inv.requiredChecksDigest !== requiredChecksDigest ||
          inv.stageCheckOutcomeSummary !== summary)
      ) {
        this.collaborators.retireInvitation(inv, 'verification_state_changed');
      }
    }
    const mailbox = (role: string) =>
      this.collaborators.authorized(credential, scope.scopeId, operation, () =>
        this.actors.register(this.tenantId, {
          displayName: 'shared ' + role + ' discovery',
          kind: 'agent',
        }),
      ).id;
    if (!scope.mailboxes?.qa) {
      scope.mailboxes ??= { worker: mailbox('worker'), reviewer: mailbox('reviewer') };
      scope.mailboxes.qa = mailbox('qa');
      this.store.putSharedScope(scope);
    }
    const actorId = scope.mailboxes.qa;
    const body = {
      scopeId: scope.scopeId,
      runId: metadata.runId,
      kind: 'qa_available',
      summary: 'Verify integrated run',
      createdAt: this.clock.now().toISOString(),
      attempt: target.qaAttempt,
      reviewedIntegrationSha: target.integratedCommitSha,
      capabilities: this.qaCapabilitiesOf(metadata),
    };
    const sent = this.collaborators.authorized(credential, scope.scopeId, operation, () =>
      this.bus.send(
        { tenantId: this.tenantId, actorId: coordination.coordinatorActorId },
        { destKind: 'actor', dest: actorId, body, type: 'event', correlationId },
      ),
    );
    const failedJobIds = matchedJobs
      .filter((entry) => entry.state === 'assertion_failed')
      .map((entry) => entry.jobId);
    coordination.invitations.push({
      messageId: sent.messageId,
      mailboxActorId: actorId,
      kind: 'qa',
      state: 'active',
      eligibilityGeneration: ++coordination.invitationGeneration,
      attempt: target.qaAttempt,
      reviewedIntegrationSha: target.integratedCommitSha,
      reviewedIntegrationTreeSha: target.integratedTreeSha,
      requiredChecksDigest,
      stageCheckOutcomeSummary: summary,
      verificationJobIds: matchedJobs.map((entry) => entry.jobId),
      ...(failedJobIds.length > 0 ? { failedJobIds } : {}),
    });
  }
  evaluateQaRecoveryJobsInTx(
    credential: SharedCredential,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    target: Coordination.VerificationQaIdentity,
    policyDigest: string,
    requiredChecksDigest: string,
    correlationId: string,
    operation: SharedOperation,
  ) {
    if (metadata.effectiveVerificationPolicy?.policyDigest !== policyDigest) return;
    if (
      metadata.qaState !== 'in_qa' ||
      metadata.qaAttempt !== target.qaAttempt ||
      metadata.reviewedIntegrationSha !== target.integratedCommitSha ||
      metadata.reviewedIntegrationTreeSha !== target.integratedTreeSha
    ) {
      return;
    }
    const matched = (metadata.coordination?.verificationJobs ?? []).filter(
      (entry) =>
        entry.stage === 'qa' &&
        entry.state !== 'superseded' &&
        entry.scopeId === scope.scopeId &&
        entry.runId === metadata.runId &&
        entry.policyDigest === policyDigest &&
        entry.requiredChecksDigest === requiredChecksDigest &&
        sameTargetIdentity(entry.target, target),
    );
    if (matched.length === 0) return;
    if (matched.some((entry) => entry.state === 'assertion_failed')) {
      metadata.waitReason = 'waiting_on_qa_slot';
      this.publishRecoveredQaInvitation(
        credential,
        scope,
        metadata,
        target,
        requiredChecksDigest,
        'assertion_failed',
        matched,
        correlationId,
        operation,
      );
      return;
    }
    if (matched.every((entry) => entry.state === 'passed')) {
      const entries: Coordination.VerificationRequiredCheck[] = [...matched]
        .sort((a, b) => (a.checkId < b.checkId ? -1 : a.checkId > b.checkId ? 1 : 0))
        .map((entry) => ({
          checkId: entry.checkId,
          stage: 'qa',
          profileVersion: entry.profileVersion,
          profileDigest: entry.profileDigest,
        }));
      if (sha256(canonicalCrewPayload(entries)) === requiredChecksDigest) {
        metadata.waitReason = 'waiting_on_qa_slot';
        this.publishRecoveredQaInvitation(
          credential,
          scope,
          metadata,
          target,
          requiredChecksDigest,
          'all_passed',
          matched,
          correlationId,
          operation,
        );
      }
    }
  }
  effectiveQaStage(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    taskCount: number,
  ): 'required' | 'off' {
    if (metadata.qaStage === 'required' || metadata.qaStage === 'off') return metadata.qaStage;
    if (scope.qaStage === 'required' || scope.qaStage === 'off') return scope.qaStage;
    if (
      this.config.singleTaskQaFastTrack === true &&
      taskCount === 1 &&
      !stageVerificationGateBlocked(metadata, 'qa')
    ) {
      return 'off';
    }
    return 'required';
  }

  async blockQaAsync(
    bearer: string | undefined,
    input: Coordination.SharedQaSubmitInput,
    principal: SharedPrincipal,
  ) {
    // 1. Check exact lost-response replay when QA assignment is already fenced (token rotated).
    let guardFailure: string | undefined;
    const pre = this.store.transaction(() => {
      const current = this.collaborators.authenticate(bearer);
      reject(
        current.principal.userId === principal.userId &&
          current.principal.poolId === principal.poolId,
      );
      const context = this.collaborators.boundRun(current.credential, input.runId);
      const session = this.collaborators.currentSession(
        current.credential,
        context.scope.scopeId,
        input.sessionId,
        input.generation,
      );
      const assignment = context.coordination.assignments.find(
        (entry) => entry.assignmentId === input.assignmentId,
      );
      if (assignment?.state === 'fenced') {
        if (
          assignment.kind !== 'qa' ||
          assignment.credentialId !== current.credential.id ||
          assignment.userId !== current.credential.userId ||
          assignment.poolId !== session.poolId ||
          assignment.hostId !== session.hostId ||
          assignment.agentId !== session.agentId ||
          assignment.sessionId !== session.sessionId ||
          assignment.generation !== session.generation ||
          assignment.processInstanceId !== input.processInstanceId ||
          assignment.attempt !== input.attempt ||
          assignment.reviewedIntegrationSha !== input.reviewedIntegrationSha
        ) {
          throw new PostboxError(
            'STALE_ASSIGNMENT',
            'assignment owner/process/token is not current',
          );
        }
        const fingerprint = sha256(
          canonicalCrewPayload({
            userId: current.credential.userId,
            poolId: current.credential.poolId,
            input: { ...input, scopeId: context.scope.scopeId },
          }),
        );
        const previous = this.store.getSharedRequest(
          this.tenantId,
          current.credential.id,
          'qa_submit',
          input.requestId,
        );
        if (previous && previous.fingerprint === fingerprint) {
          return { replayed: true as const, response: structuredClone(previous.response) };
        }
        throw new PostboxError('STALE_ASSIGNMENT', 'QA assignment is fenced');
      }
      const authed = this.collaborators.currentAssignment(
        current.credential,
        { ...input, expectedIntegrationSha: input.reviewedIntegrationSha },
        'qa',
        'reviewed',
      );
      if (
        authed.assignment.state !== 'active' ||
        authed.metadata.reconciliation?.blocked ||
        this.collaborators.questionBlocks(authed.metadata)
      ) {
        throw new PostboxError('STALE_ASSIGNMENT', 'QA assignment is not current');
      }
      const tree = authed.metadata.reviewedIntegrationTreeSha;
      if (!tree) throw new PostboxError('CONFLICT', 'verified integration tree is missing');
      // Always enforce REVIEWER_MODIFIED_TREE BEFORE QA_BLOCKED_VERIFICATION!
      if (
        input.worktreeDirty ||
        input.headSha !== input.reviewedIntegrationSha ||
        input.observedTreeSha !== tree
      ) {
        const now = this.clock.now().toISOString();
        this.collaborators.fenceAssignment(
          authed,
          authed.assignment,
          'REVIEWER_MODIFIED_TREE',
          now,
        );
        authed.metadata.waitReason = 'waiting_on_qa_slot';
        authed.metadata.qaAttempt = input.attempt + 1;
        this.supersedePriorQaVerificationJobsInTx(authed.metadata, now);
        this.collaborators.publishInvitation(
          current.credential,
          authed,
          'qa',
          input.correlationId,
          'qa_submit',
        );
        this.store.putSharedRun(authed.metadata);
        guardFailure = 'REVIEWER_MODIFIED_TREE';
        return { replayed: true as const, response: undefined };
      }
      const policy = authed.metadata.effectiveVerificationPolicy;
      if (!policy) {
        throw new PostboxError(
          'FORBIDDEN',
          'QA_BLOCKED_VERIFICATION requires an admission-pinned effectiveVerificationPolicy',
        );
      }
      if ((authed.metadata.qaStage ?? authed.scope.qaStage ?? 'required') === 'off') {
        throw new PostboxError('CONFLICT', 'cannot block QA verification when qaStage is off');
      }
      if (input.findings.length > 0) {
        throw new PostboxError(
          'BAD_REQUEST',
          'QA_BLOCKED_VERIFICATION cannot include substantive findings; submit QA_FAIL',
        );
      }
      if (
        !Array.isArray(input.unavailableCheckIds) ||
        input.unavailableCheckIds.length === 0 ||
        new Set(input.unavailableCheckIds).size !== input.unavailableCheckIds.length
      ) {
        throw new PostboxError(
          'BAD_REQUEST',
          'QA_BLOCKED_VERIFICATION requires non-empty unique unavailableCheckIds',
        );
      }
      assertQaVerificationCoordinates(input as never, authed.scope.scopeId, tree);
      if (
        authed.metadata.qaState !== 'in_qa' ||
        authed.metadata.qaAttempt !== input.attempt ||
        authed.metadata.reviewedIntegrationSha !== input.reviewedIntegrationSha
      ) {
        throw new PostboxError('STALE_ASSIGNMENT', 'QA integration state changed');
      }
      return {
        replayed: false as const,
        scopeId: authed.scope.scopeId,
        runId: authed.run.id,
        assignmentId: authed.assignment.assignmentId,
        leaseRevision: authed.assignment.leaseRevision,
        qaAttempt: input.attempt,
        integratedCommitSha: input.reviewedIntegrationSha,
        integratedTreeSha: tree,
        policy,
        policyDigest: policy.policyDigest,
      };
    });
    if (guardFailure) {
      throw new PostboxError('CONFLICT', guardFailure + ': QA changed the pinned integration tree');
    }
    if (pre.replayed) return pre.response;

    // 2. Resolve authoritative QA-stage snapshot OUTSIDE the synchronous store tx.
    const target: Coordination.VerificationQaIdentity = {
      kind: 'integrated_qa',
      scopeId: pre.scopeId,
      runId: pre.runId,
      qaAttempt: pre.qaAttempt,
      integratedCommitSha: pre.integratedCommitSha,
      integratedTreeSha: pre.integratedTreeSha,
    };
    const snapshot = await this.collaborators.resolveAuthoritativeStageSnapshot({
      scopeId: pre.scopeId,
      runId: pre.runId,
      stage: 'qa',
      target,
      policyDigest: pre.policyDigest,
    });
    const requiredChecks = [...new Set(snapshot.resolved.requiredChecks)].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    if (requiredChecks.length === 0) {
      throw new PostboxError(
        'CONFLICT',
        'cannot block verification when no QA-stage verification checks are required',
      );
    }
    const requiredCheckSet = new Set(requiredChecks);
    for (const checkId of input.unavailableCheckIds!) {
      if (!requiredCheckSet.has(checkId)) {
        throw new PostboxError(
          'BAD_REQUEST',
          `unavailableCheckId ${checkId} is not a required QA check for this integration`,
        );
      }
    }
    const expectedEntries: Coordination.VerificationRequiredCheck[] = requiredChecks.map(
      (checkId) => {
        const pin = pre.policy.checks[checkId];
        if (!pin) {
          throw new PostboxError(
            'CONFLICT',
            'required QA check is missing profile pin in effectiveVerificationPolicy',
          );
        }
        return {
          checkId,
          stage: 'qa',
          profileVersion: pin.profileVersion,
          profileDigest: pin.profileDigest,
        };
      },
    );
    const requiredChecksDigest = sha256(canonicalCrewPayload(expectedEntries));
    const transferKey = `qa-${sha256(canonicalCrewPayload(target)).slice(0, 32)}`;
    const plannedJobs = requiredChecks.map((checkId) => {
      const pin = pre.policy.checks[checkId]!;
      const inputsDigest = resolveAuthoritativeWorkInputsDigest(this.config, pin, checkId);
      return deriveVerificationJobIdentity({
        scopeId: pre.scopeId,
        runId: pre.runId,
        stage: 'qa',
        target,
        checkId,
        profileVersion: pin.profileVersion,
        profileDigest: pin.profileDigest,
        policyDigest: pre.policyDigest,
        inputsDigest,
        requiredChecksDigest,
        transferKey,
      });
    });

    // 3. Atomically materialize pending QA side jobs, fence ONLY QA assignment (no quarantine!),
    //    rotate QA tokenHash, retire claimed QA invitation, keep qaState='in_qa', qaAttempt unchanged,
    //    reviewedIntegrationSha/TreeSha intact, qaReports untouched, no PR opened/updated.
    let notifyScopeId: string | undefined;
    const response = this.store.transaction(() => {
      const current = this.collaborators.authenticate(bearer);
      reject(
        current.principal.userId === principal.userId &&
          current.principal.poolId === principal.poolId,
      );
      const context = this.collaborators.currentAssignment(
        current.credential,
        { ...input, expectedIntegrationSha: input.reviewedIntegrationSha },
        'qa',
        'reviewed',
      );
      return this.collaborators.replay(
        current.credential,
        'qa_submit',
        { ...input, scopeId: context.scope.scopeId },
        () => {
          if (
            context.assignment.state !== 'active' ||
            context.assignment.assignmentId !== pre.assignmentId ||
            context.assignment.leaseRevision !== pre.leaseRevision
          ) {
            throw new PostboxError('STALE_ASSIGNMENT', 'QA assignment changed during block');
          }
          const policy = context.metadata.effectiveVerificationPolicy;
          if (!policy || policy.policyDigest !== pre.policyDigest) {
            throw new PostboxError('CONFLICT', 'verification policy drifted during QA block');
          }
          if (
            context.metadata.qaState !== 'in_qa' ||
            context.metadata.qaAttempt !== pre.qaAttempt ||
            context.metadata.reviewedIntegrationSha !== pre.integratedCommitSha ||
            context.metadata.reviewedIntegrationTreeSha !== pre.integratedTreeSha
          ) {
            throw new PostboxError('STALE_ASSIGNMENT', 'QA integration pin drifted during block');
          }
          const now = this.clock.now().toISOString();
          for (const derived of plannedJobs) {
            this.collaborators.upsertPendingVerificationJobInTx(
              context.metadata,
              context.scope,
              derived,
              snapshot,
              now,
            );
          }
          context.assignment.tokenHash = sha256(randomBytes(32).toString('base64url'));
          context.assignment.state = 'fenced';
          context.assignment.updatedAt = now;
          for (const inv of context.coordination.invitations) {
            if (inv.assignmentId === context.assignment.assignmentId && inv.state === 'claimed') {
              this.collaborators.retireInvitation(inv, 'blocked_verification');
            }
          }
          const member = this.store.getCrewMember(this.tenantId, context.assignment.memberId)!;
          this.store.updateCrewMember({
            ...member,
            state: 'finished',
            currentActivity: 'blocked_verification',
          });
          context.metadata.waitReason = 'waiting_on_verification_checks';
          this.evaluateQaRecoveryJobsInTx(
            current.credential,
            context.scope,
            context.metadata,
            target,
            pre.policyDigest,
            requiredChecksDigest,
            input.correlationId,
            'qa_submit',
          );
          this.store.putSharedRun(context.metadata);
          notifyScopeId = context.scope.scopeId;
          return {
            runId: input.runId,
            attempt: input.attempt,
            reviewedIntegrationSha: input.reviewedIntegrationSha,
            verdict: 'QA_BLOCKED_VERIFICATION' as const,
            criteriaChecks: input.criteriaChecks,
            commandEvidence: input.commandEvidence,
            findings: [],
            unavailableCheckIds: [...input.unavailableCheckIds!],
          };
        },
      );
    });
    if (notifyScopeId) {
      this.collaborators.notifyTelemetryInvalidated();
      this.collaborators.notify(notifyScopeId);
    }
    return response;
  }

  async passQaAsync(
    bearer: string | undefined,
    input: Coordination.SharedQaSubmitInput,
    principal: SharedPrincipal,
  ) {
    if (input.unavailableCheckIds !== undefined) {
      throw new PostboxError('BAD_REQUEST', 'QA_PASS cannot include unavailableCheckIds');
    }
    const pre = this.store.transaction(() => {
      const current = this.collaborators.authenticate(bearer);
      reject(
        current.principal.userId === principal.userId &&
          current.principal.poolId === principal.poolId,
      );
      const context = this.collaborators.currentAssignment(
        current.credential,
        { ...input, expectedIntegrationSha: input.reviewedIntegrationSha },
        'qa',
        'reviewed',
      );
      const fingerprint = sha256(
        canonicalCrewPayload({
          userId: current.credential.userId,
          poolId: current.credential.poolId,
          input: { ...input, scopeId: context.scope.scopeId },
        }),
      );
      const previous = this.store.getSharedRequest(
        this.tenantId,
        current.credential.id,
        'qa_submit',
        input.requestId,
      );
      if (previous && previous.fingerprint === fingerprint) {
        return { bypass: true as const };
      }
      const tree = context.metadata.reviewedIntegrationTreeSha;
      if (
        !tree ||
        input.worktreeDirty ||
        input.headSha !== input.reviewedIntegrationSha ||
        input.observedTreeSha !== tree
      ) {
        return { bypass: true as const };
      }
      if (!stageVerificationGateBlocked(context.metadata, 'qa')) {
        return { bypass: true as const };
      }
      const policy = context.metadata.effectiveVerificationPolicy;
      if (!policy) {
        throw new PostboxError('DEPENDENCY_BLOCKED', QA_COMPLETION_GATE_MESSAGE);
      }
      return {
        bypass: false as const,
        scopeId: context.scope.scopeId,
        runId: context.run.id,
        qaAttempt: input.attempt,
        integratedCommitSha: input.reviewedIntegrationSha,
        integratedTreeSha: tree,
        policyDigest: policy.policyDigest,
      };
    });
    if (pre.bypass) {
      return this.submitQa(bearer, input, principal);
    }
    const target: Coordination.VerificationQaIdentity = {
      kind: 'integrated_qa',
      scopeId: pre.scopeId,
      runId: pre.runId,
      qaAttempt: pre.qaAttempt,
      integratedCommitSha: pre.integratedCommitSha,
      integratedTreeSha: pre.integratedTreeSha,
    };
    let snapshot: AuthoritativeStageSnapshot;
    try {
      snapshot = await this.collaborators.resolveAuthoritativeStageSnapshot({
        scopeId: pre.scopeId,
        runId: pre.runId,
        stage: 'qa',
        target,
        policyDigest: pre.policyDigest,
      });
    } catch (error) {
      if (
        error instanceof VerificationAuthorityUnavailableError ||
        error instanceof VerificationGitResolutionError
      ) {
        throw new PostboxError('DEPENDENCY_BLOCKED', error.message);
      }
      throw error;
    }
    const verifiedQaChecksDigest = this.store.transaction(() => {
      const current = this.collaborators.authenticate(bearer);
      reject(
        current.principal.userId === principal.userId &&
          current.principal.poolId === principal.poolId,
      );
      const context = this.collaborators.currentAssignment(
        current.credential,
        { ...input, expectedIntegrationSha: input.reviewedIntegrationSha },
        'qa',
        'reviewed',
      );
      if (
        context.metadata.qaState !== 'in_qa' ||
        context.metadata.qaAttempt !== pre.qaAttempt ||
        context.metadata.reviewedIntegrationSha !== pre.integratedCommitSha ||
        context.metadata.reviewedIntegrationTreeSha !== pre.integratedTreeSha
      ) {
        throw new PostboxError('STALE_ASSIGNMENT', 'QA integration pin drifted during QA_PASS');
      }
      return validateQaStageAcceptedProofs({
        config: this.config,
        scope: context.scope,
        metadata: context.metadata,
        target,
        policyDigest: pre.policyDigest,
        snapshotRequiredChecks: snapshot.resolved.requiredChecks,
        nowMs: this.clock.now().getTime(),
        callerRequiredChecksDigest: input.requiredChecksDigest,
      }).expectedRequiredChecksDigest;
    });
    return this.submitQa(bearer, input, principal, verifiedQaChecksDigest);
  }

  async submitQa(
    bearer: string | undefined,
    input: Coordination.SharedQaSubmitInput,
    principal: SharedPrincipal,
    verifiedQaChecksDigest?: string,
  ) {
    const authorize = () => {
      const credential = this.collaborators.asyncCredential(bearer, principal);
      return {
        credential,
        ...this.collaborators.currentAssignment(
          credential,
          { ...input, expectedIntegrationSha: input.reviewedIntegrationSha },
          'qa',
          'reviewed',
        ),
      };
    };
    const result = this.store.transaction(() => {
      const context = authorize();
      const { credential, metadata, scope, assignment } = context;
      return this.collaborators.replay(
        credential,
        'qa_submit',
        { ...input, scopeId: scope.scopeId },
        () => {
          if (
            assignment.state !== 'active' ||
            metadata.reconciliation?.blocked ||
            this.collaborators.questionBlocks(metadata)
          )
            throw new PostboxError('STALE_ASSIGNMENT', 'QA assignment is not current');
          const tree = metadata.reviewedIntegrationTreeSha;
          if (!tree) throw new PostboxError('CONFLICT', 'verified integration tree is missing');
          let report;
          const now = this.clock.now().toISOString();
          const member = this.store.getCrewMember(this.tenantId, assignment.memberId)!;
          try {
            if (input.verdict === 'QA_BLOCKED_VERIFICATION') {
              throw new PostboxError(
                metadata.effectiveVerificationPolicy ? 'BAD_REQUEST' : 'FORBIDDEN',
                metadata.effectiveVerificationPolicy
                  ? 'QA_BLOCKED_VERIFICATION must be submitted via async QA handler'
                  : 'QA_BLOCKED_VERIFICATION requires an admission-pinned effectiveVerificationPolicy',
              );
            }
            report = validateQaSubmission(
              input as Coordination.SharedQaSubmitInput & { verdict: 'QA_PASS' | 'QA_FAIL' },
              tree,
            );
          } catch (error) {
            if (!(error instanceof GitGuardError) || error.code !== 'REVIEWER_MODIFIED_TREE')
              throw error;
            this.collaborators.fenceAssignment(context, assignment, error.code, now);
            metadata.waitReason = 'waiting_on_qa_slot';
            metadata.qaAttempt = input.attempt + 1;
            this.supersedePriorQaVerificationJobsInTx(metadata, now);
            this.collaborators.publishInvitation(
              credential,
              context,
              'qa',
              input.correlationId,
              'qa_submit',
            );
            this.store.putSharedRun(metadata);
            return { guard: error.code } as const;
          }
          assertQaVerificationCoordinates(input as never, scope.scopeId, tree);
          if (
            report.verdict === 'QA_PASS' &&
            !verifiedQaChecksDigest &&
            stageVerificationGateBlocked(metadata, 'qa')
          ) {
            throw new PostboxError('DEPENDENCY_BLOCKED', QA_COMPLETION_GATE_MESSAGE);
          }
          (metadata.qaReports ??= []).push(report);
          assignment.state = 'reviewed';
          assignment.updatedAt = now;
          this.store.updateCrewMember({
            ...member,
            state: 'finished',
            currentActivity: report.verdict,
          });
          metadata.waitReason = 'none';
          if (report.verdict === 'QA_PASS') {
            metadata.qaState = 'passed';
            if (!this.config.github?.listPullRequests || !this.config.github.upsertPullRequest) {
              metadata.waitReason = 'waiting_on_operator_triage';
              metadata.ownerNeeded = false;
            }
          } else {
            metadata.qaState = 'failed';
            metadata.qaAttempt = report.attempt + 1;
            delete metadata.reviewedIntegrationSha;
            delete metadata.reviewedIntegrationTreeSha;
            this.supersedePriorQaVerificationJobsInTx(metadata, now);
            const integration = this.store
              .listTasks(context.run.id)
              .find((task) => metadata.taskLabels[task.id]?.integration);
            if (!integration)
              throw new PostboxError('CONFLICT', 'shared integration task is missing');
            const outcome = this.collaborators.outcomeFor(metadata, integration);
            const producer = context.coordination.assignments.find(
              (row) => row.assignmentId === outcome?.assignmentId,
            );
            if (producer) {
              producer.state = 'fenced';
              producer.updatedAt = now;
            }
            this.store.updateTask({
              ...integration,
              attempt: integration.attempt + 1,
              state: 'blocked',
              claimedBy: null,
              updatedAt: now,
            });
            this.collaborators.refreshReady(credential, context, input.correlationId, 'qa_submit');
          }
          this.store.putSharedRun(metadata);
          this.collaborators.notify(scope.scopeId);
          return report;
        },
      );
    });
    if ('guard' in result)
      throw new PostboxError('CONFLICT', result.guard + ': QA changed the pinned integration tree');
    const deliveryPr = await this.collaborators.projectQaSubmission(
      authorize,
      input,
      result.verdict,
    );
    return {
      ...result,
      ...(result.verdict === 'QA_PASS' && deliveryPr
        ? { deliveryPr: this.collaborators.deliveryPrView(deliveryPr) }
        : {}),
    };
  }
}
