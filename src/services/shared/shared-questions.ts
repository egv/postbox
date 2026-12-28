import type { Clock } from '../../domain/clock';
import { PostboxError } from '../../domain/errors';
import { newId } from '../../domain/ids';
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
import type { TaskDecisionRecord } from '../../domain/wave1-types';
import { logger } from '../../obs/logger';
import { canonicalCrewPayload, type Store } from '../../store/store';
import {
  createGitHubQuestionIntent,
  fenceGitHubReplyAsData,
  isAuthorizedQuestionResponder,
  isGitHubLogin,
} from '../shared-github';
import type { SharedReconcileContext, SharedRunContext } from './shared-context';
import { sha256 } from './shared-verification-proofs';

/** Facade-owned callbacks retain authority, replay and scheduling boundaries. */
export interface SharedQuestionsCollaborators {
  asyncCredential(bearer: string | undefined, principal: SharedPrincipal): SharedCredential;
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  currentSession(
    credential: SharedCredential,
    scopeId: string,
    sessionId: string,
    generation: number,
  ): SharedSessionRecord;
  accepted(metadata: Coordination.SharedRunRecord, scope: SharedScopeRecord, task: Task): boolean;
  hasRole(
    authority: Pick<SharedCredential, 'roles' | 'capabilities'>,
    role: Coordination.CanonicalSharedRole,
  ): boolean;
  leaseExpired(assignment: Coordination.SharedAssignmentRecord): boolean;
  held(assignment: Coordination.SharedAssignmentRecord): boolean;
  fenceAssignment(
    context: SharedRunContext,
    assignment: Coordination.SharedAssignmentRecord,
    reason: string,
    at: string,
    workspace?: 'released' | 'unconfirmed',
  ): void;
  replay<T>(
    credential: SharedCredential,
    operation: SharedOperation,
    input: { requestId: string; scopeId: string; correlationId: string },
    action: () => T,
  ): T;
  reconcileAuthority(
    bearer: string | undefined,
    principal: SharedPrincipal,
    runId: string,
  ): SharedReconcileContext;
  observeRemote(runId: string, authorize: () => void): Promise<boolean>;
  github(): NonNullable<SharedConfiguration['github']>;
  withLease<T>(integrationId: string, action: (fence: () => void) => Promise<T>): Promise<T>;
  /** Resolve projection collaborators at invocation time, after facade construction. */
  project(runId: string, authorize: () => void): Promise<void>;
  resumePlanning(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
    reason: string,
  ): void;
  refreshReady(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ): void;
  notify(scopeId: string): void;
}

export const waitingOnAuthor = 'waiting_on_github_author';

const reject = (
  condition: unknown,
  message = 'shared authority does not permit this operation',
): void => {
  if (!condition) throw new PostboxError('FORBIDDEN', message);
};

/** Owns GitHub questions and answer recovery, keeping I/O outside store transactions. */
export class SharedQuestions {
  constructor(
    private readonly store: Pick<
      Store,
      | 'getTask'
      | 'getCrewRevision'
      | 'updateTask'
      | 'updateCrewRun'
      | 'putSharedRun'
      | 'transaction'
      | 'getSharedRun'
      | 'getSharedRequest'
      | 'listSharedWebhooks'
      | 'listTaskDecisions'
      | 'appendTaskDecisions'
      | 'listTasks'
      | 'getCrossCrewPact'
      | 'putCrossCrewPact'
    >,
    private readonly clock: Clock,
    private readonly config: Pick<SharedConfiguration, 'github'>,
    private readonly tenantId: string,
    private readonly collaborators: SharedQuestionsCollaborators,
  ) {}

  questionBlocks(metadata: Coordination.SharedRunRecord, taskId?: string): boolean {
    return (metadata.questions ?? []).some(
      (question) => question.status === 'open' && (!question.taskId || question.taskId === taskId),
    );
  }

  questionAuthority(
    credential: SharedCredential,
    input: Coordination.SharedQuestionAskInput,
  ): string | undefined {
    const context = this.collaborators.boundRun(credential, input.runId);
    reject(!context.metadata.reconciliation?.blocked, 'repository execution is quarantined');
    if (input.taskId) {
      const task = this.store.getTask(this.tenantId, input.taskId);
      if (task?.crewRunId !== input.runId)
        throw new PostboxError('NOT_FOUND', 'affected task not found');
      if (this.collaborators.accepted(context.metadata, context.scope, task))
        throw new PostboxError('CONFLICT', 'accepted work cannot be parked for a question');
    }
    if (credential.permissions.includes('operator')) return undefined;
    reject(input.sessionId !== undefined && input.generation !== undefined);
    const session = this.collaborators.currentSession(
      credential,
      context.scope.scopeId,
      input.sessionId!,
      input.generation!,
    );
    const owned = context.coordination.assignments.filter(
      (assignment) =>
        assignment.credentialId === credential.id &&
        assignment.sessionId === session.sessionId &&
        assignment.generation === session.generation &&
        assignment.state === 'active' &&
        session.workspaceIds.includes(assignment.workspaceId) &&
        !this.collaborators.leaseExpired(assignment),
    );
    const worker =
      input.taskId &&
      this.collaborators.hasRole(session, 'worker') &&
      owned.find(
        (assignment) =>
          assignment.kind === 'work' &&
          assignment.taskId === input.taskId &&
          this.store.getTask(this.tenantId, input.taskId!)?.attempt === assignment.attempt,
      );
    const planner =
      this.collaborators.hasRole(session, 'planner') &&
      credential.permissions.includes('plan') &&
      owned.find(
        (assignment) =>
          assignment.kind === 'planning' &&
          assignment.planningAttempt === context.metadata.planningAttempt,
      );
    const assignment = worker || planner;
    if (!assignment)
      throw new PostboxError(
        'FORBIDDEN',
        'an active PM or Dev assignment is required to ask GitHub',
      );
    return assignment.assignmentId;
  }

  openQuestion(
    context: SharedRunContext,
    input: Pick<
      Coordination.SharedQuestionAskInput,
      'taskId' | 'question' | 'numberedQuestions' | 'reasonCategory' | 'impactedBoundary'
    >,
    relinquishedAssignmentId?: string,
  ) {
    const { metadata, run, coordination } = context;
    if (!metadata.projection || ['done', 'failed', 'stopped'].includes(run.state))
      throw new PostboxError('CONFLICT', 'run cannot accept a GitHub question');
    if (
      metadata.questions?.some(
        (thread) => thread.status === 'open' && thread.taskId === input.taskId,
      )
    )
      throw new PostboxError('CONFLICT', 'a GitHub question is already open for this work');
    const now = this.clock.now().toISOString();
    const question: Coordination.GitHubQuestionThread = {
      questionId: newId(),
      runId: run.id,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      githubIssueNumber: metadata.projection.parentIssueNumber,
      question: input.question.trim(),
      ...(input.numberedQuestions
        ? { numberedQuestions: input.numberedQuestions.map((text) => text.trim()) }
        : {}),
      reasonCategory: input.reasonCategory,
      impactedBoundary: input.impactedBoundary.trim(),
      askedAt: now,
      status: 'open',
    };
    (metadata.questions ??= []).push(question);
    metadata.projection.intents.push(
      createGitHubQuestionIntent(question, this.store.getCrewRevision(this.tenantId, run.id)),
    );
    if (metadata.projectionState === 'confirmed') metadata.projectionState = 'pending';
    metadata.waitReason = waitingOnAuthor;
    metadata.ownerNeeded = true;
    const held = coordination.assignments.filter(
      (assignment) =>
        this.collaborators.held(assignment) &&
        (input.taskId ? assignment.taskId === input.taskId : assignment.kind === 'planning'),
    );
    // A live owner's ask hands back their lease. It cannot release a different assignment.
    for (const assignment of held)
      this.collaborators.fenceAssignment(
        context,
        assignment,
        waitingOnAuthor,
        now,
        assignment.assignmentId === relinquishedAssignmentId ? 'released' : 'unconfirmed',
      );
    if (held.some((assignment) => assignment.kind === 'planning')) {
      metadata.planningAttempt++;
      metadata.planningState = 'queued';
    }
    if (input.taskId) {
      const task = this.store.getTask(this.tenantId, input.taskId)!;
      if (
        held.some((assignment) => assignment.kind === 'work' && assignment.attempt === task.attempt)
      )
        this.store.updateTask({ ...task, state: 'blocked', claimedBy: null, updatedAt: now });
    } else {
      if (run.state !== 'paused' && run.summary?.manualPause !== true)
        metadata.pausedByQuestionId = question.questionId;
      this.store.updateCrewRun({ ...run, state: 'paused', updatedAt: now });
    }
    this.store.putSharedRun(metadata);
    this.collaborators.notify(context.scope.scopeId);
    return question;
  }

  async askQuestion(
    bearer: string | undefined,
    input: Coordination.SharedQuestionAskInput,
    principal: SharedPrincipal,
  ) {
    const authorize = () => {
      const credential = this.collaborators.asyncCredential(bearer, principal);
      const context = this.collaborators.boundRun(credential, input.runId);
      reject(!context.metadata.reconciliation?.blocked, 'repository execution is quarantined');
      if (!credential.permissions.includes('operator')) {
        reject(input.sessionId !== undefined && input.generation !== undefined);
        this.collaborators.currentSession(
          credential,
          context.scope.scopeId,
          input.sessionId!,
          input.generation!,
        );
      }
      return { ...context, credential };
    };
    const { question, scope } = this.store.transaction(() => {
      const context = authorize();
      const { credential, scope } = context;
      const question = this.collaborators.replay(
        credential,
        'question_ask',
        { ...input, scopeId: scope.scopeId },
        () => {
          const relinquishedAssignmentId = this.questionAuthority(credential, input);
          return this.openQuestion(context, input, relinquishedAssignmentId);
        },
      );
      return { question, scope };
    });
    await this.projectQuestion(input.runId, scope.integrationId, input.correlationId, () => {
      reject(
        authorize().scope.revision === scope.revision,
        'scope changed during question projection',
      );
    });
    return (
      this.store
        .getSharedRun(this.tenantId, input.runId)
        ?.questions?.find((thread) => thread.questionId === question.questionId) ?? question
    );
  }

  async projectQuestion(
    runId: string,
    integrationId: string,
    correlationId: string,
    authorize: () => void,
  ) {
    if (!this.config.github) return;
    try {
      await this.collaborators.withLease(integrationId, async (fence) => {
        const current = () => {
          fence();
          authorize();
        };
        await this.collaborators.project(runId, current);
      });
    } catch (error) {
      logger.warn(
        {
          correlationId,
          runId,
          code: error instanceof PostboxError ? error.code : 'EXTERNAL_UNAVAILABLE',
        },
        'GitHub question projection deferred',
      );
    }
  }

  questionView(metadata: Coordination.SharedRunRecord) {
    return {
      runId: metadata.runId,
      questions: metadata.questions ?? [],
      ...(metadata.waitReason ? { waitReason: metadata.waitReason } : {}),
      ...(metadata.ownerNeeded !== undefined ? { ownerNeeded: metadata.ownerNeeded } : {}),
    };
  }

  async syncQuestions(
    bearer: string | undefined,
    input: Coordination.SharedQuestionSyncInput,
    principal: SharedPrincipal,
  ) {
    const authorize = () => this.collaborators.reconcileAuthority(bearer, principal, input.runId);
    const initial = authorize();
    const envelope = { ...input, scopeId: initial.scope.scopeId };
    const previous = this.store.getSharedRequest(
      this.tenantId,
      initial.credential.id,
      'question_sync',
      input.requestId,
    );
    const result = () => {
      const { credential, metadata } = authorize();
      return this.collaborators.replay(credential, 'question_sync', envelope, () =>
        this.questionView(metadata),
      );
    };
    if (previous) return this.store.transaction(result);
    await this.collaborators.withLease(initial.scope.integrationId, async (fence) => {
      const current = () => {
        fence();
        return authorize();
      };
      if (await this.collaborators.observeRemote(input.runId, current)) {
        await this.ingestQuestionAnswers(current, input.correlationId, 'question_sync');
        await this.collaborators.project(input.runId, current);
      }
    });
    return this.store.transaction(result);
  }

  async ingestQuestionAnswers(
    authorize: () => SharedReconcileContext,
    correlationId: string,
    operation: 'reconcile' | 'question_sync',
  ) {
    const { scope, metadata } = authorize();
    const questions = metadata.questions?.filter(
      (question) => question.status === 'open' && question.questionCommentId,
    );
    if (!questions?.length || !metadata.projection) return;
    const github = this.collaborators.github();
    const number = metadata.projection.parentIssueNumber;
    const currentAuthority = () => {
      const current = authorize();
      if (
        current.scope.revision !== scope.revision ||
        current.metadata.parentIssueId !== metadata.parentIssueId ||
        current.metadata.projection?.parentIssueNumber !== number
      )
        throw new PostboxError('STALE_REVISION', 'GitHub question authority changed');
      return current;
    };
    const details = await github.getIssueDetails?.(scope, number);
    currentAuthority();
    if (
      details &&
      (details.id !== metadata.parentIssueId ||
        details.pullRequest ||
        !details.labels.includes(scope.eligibleLabel))
    )
      throw new PostboxError('FORBIDDEN', 'GitHub question parent changed');
    const hints = this.store
      .listSharedWebhooks(this.tenantId, scope.integrationId)
      .filter(
        (delivery) =>
          delivery.state !== 'blocked' &&
          delivery.installationId === scope.installationId &&
          delivery.repositoryIds.includes(scope.repositoryId) &&
          delivery.issue?.id === metadata.parentIssueId &&
          delivery.issue.number === number,
      );
    const comments = (await github.listIssueCommentsDetailed?.(scope, number)) ?? [];
    currentAuthority();
    type Candidate = {
      comment: Coordination.SharedGitHubComment;
      standing?: { authorLogin?: string; assigneeLogins?: string[] };
      editedParentHash?: string;
      observedAt?: string;
    };
    const candidates = new Map<string, Candidate>();
    for (const comment of comments) candidates.set(comment.id, { comment, standing: details });
    for (const hint of hints) {
      if (hint.event !== 'issue_comment' || !hint.comment || !hint.issueActor) continue;
      candidates.set(hint.comment.id, {
        comment: hint.comment,
        standing: { authorLogin: hint.issueAuthorLogin, assigneeLogins: hint.issueAssigneeLogins },
        observedAt: hint.receivedAt,
      });
    }
    // A removed label alone carries no answer. Require a changed issue and an
    // authenticated actor who removed the label or edited the issue after removing it.
    if (
      hints.some(
        (hint) =>
          hint.event === 'issues' &&
          hint.issueBodySha256 &&
          hint.issueLabels &&
          !hint.issueLabels.includes('needs-author'),
      )
    ) {
      const parent = details ?? (await github.getIssue(scope, number));
      currentAuthority();
      const hash = sha256(canonicalCrewPayload({ title: parent.title, body: parent.body }));
      if (
        parent.id === metadata.parentIssueId &&
        !parent.labels.includes('needs-author') &&
        hash !== metadata.reconciliation?.parentHash
      ) {
        const bodyDigest = sha256(parent.body);
        for (const hint of hints) {
          if (
            hint.event !== 'issues' ||
            !hint.issueActor ||
            hint.issueBodySha256 !== bodyDigest ||
            !hint.issueLabels ||
            hint.issueLabels.includes('needs-author')
          )
            continue;
          candidates.set('issue:' + hint.deliveryId, {
            comment: {
              id: 'issue:' + hint.deliveryId,
              ...hint.issueActor,
              body: parent.body,
              authorAssociation: 'NONE',
            },
            standing: {
              authorLogin: hint.issueAuthorLogin,
              assigneeLogins: hint.issueAssigneeLogins,
            },
            observedAt: hint.receivedAt,
            editedParentHash: hash,
          });
        }
      }
    }
    for (const question of questions) {
      for (const candidate of candidates.values()) {
        const { comment, editedParentHash } = candidate;
        const time = Date.parse(comment.createdAt ?? candidate.observedAt ?? '');
        if (
          (Number.isFinite(time) &&
            Math.floor(time / 1000) < Math.floor(Date.parse(question.askedAt) / 1000)) ||
          (editedParentHash && !Number.isFinite(time)) ||
          !comment.body.trim() ||
          (!editedParentHash &&
            (!/^[1-9][0-9]{0,29}$/.test(comment.id) ||
              BigInt(comment.id) <= BigInt(question.questionCommentId!)))
        )
          continue;
        let granted = isAuthorizedQuestionResponder(comment, candidate.standing);
        if (
          !granted &&
          editedParentHash &&
          isGitHubLogin(comment.userLogin) &&
          github.checkCollaboratorStanding
        ) {
          const collaborator = await github.checkCollaboratorStanding(scope, comment.userLogin);
          currentAuthority();
          granted = isAuthorizedQuestionResponder(comment, candidate.standing, collaborator);
        }
        if (!granted) continue;
        if (
          this.store.transaction(() =>
            this.recordQuestionAnswer(
              currentAuthority(),
              question,
              candidate,
              correlationId,
              operation,
            ),
          )
        )
          break;
      }
    }
  }

  recordQuestionAnswer(
    context: SharedReconcileContext,
    question: Coordination.GitHubQuestionThread,
    answer: { comment: Coordination.SharedGitHubComment; editedParentHash?: string },
    correlationId: string,
    operation: 'reconcile' | 'question_sync',
  ): boolean {
    const { metadata, run, credential, scope } = context;
    const current = metadata.questions?.find((thread) => thread.questionId === question.questionId);
    if (
      !current ||
      current.status !== 'open' ||
      current.questionCommentId !== question.questionCommentId ||
      metadata.reconciliation?.blocked
    )
      return false;
    const { comment, editedParentHash } = answer;
    if (editedParentHash && metadata.reconciliation?.parentHash === editedParentHash) return false;
    const source = editedParentHash ? { editedParentHash } : { commentId: comment.id };
    const decisionId = sha256(canonicalCrewPayload({ runId: run.id, ...source }));
    if (
      this.store.listTaskDecisions(this.tenantId, run.id).some((entry) => entry.id === decisionId)
    )
      return false;
    const login = comment.userLogin.toLowerCase();
    const now = this.clock.now().toISOString();
    const decision: TaskDecisionRecord = {
      id: decisionId,
      tenantId: this.tenantId,
      crewRunId: run.id,
      taskId: current.taskId ?? null,
      decisionClass: 'C',
      question: current.question,
      choice: fenceGitHubReplyAsData(login, comment.id, comment.body),
      rationale: editedParentHash
        ? 'Verified GitHub issue clarification'
        : 'Verified GitHub issue reply',
      alternativesRejected: [],
      decidedBy: 'github:@' + login,
      createdAt: now,
    };
    this.store.appendTaskDecisions(this.tenantId, [decision]);
    current.status = 'answered';
    current.answeredByLogin = login;
    if (!editedParentHash) current.answerCommentId = comment.id;
    if (editedParentHash && metadata.reconciliation) {
      metadata.reconciliation.parentHash = editedParentHash;
      delete metadata.reconciliation.decisions.scope;
    }
    // Both participants link to the proposer's single durable question. Resolving
    // that question terminates its escalation, without changing accepted work.
    const participants = new Map<string, SharedRunContext>([[run.id, context]]);
    for (const [pactId, questionId] of Object.entries(metadata.pactQuestions ?? {})) {
      if (questionId !== current.questionId) continue;
      const pact = this.store.getCrossCrewPact(this.tenantId, scope.scopeId, pactId);
      if (!pact || pact.state !== 'escalated' || pact.proposerRunId !== run.id) continue;
      this.store.putCrossCrewPact({ ...pact, state: 'superseded', updatedAt: now });
      for (const runId of [pact.proposerRunId, pact.targetRunId]) {
        const participant =
          participants.get(runId) ?? this.collaborators.boundRun(credential, runId);
        delete participant.metadata.pactQuestions?.[pactId];
        delete participant.metadata.pactHolds?.[pactId];
        participants.set(runId, participant);
      }
    }
    const ownsPause =
      metadata.pausedByQuestionId === current.questionId ||
      // Persisted question pauses may predate the ownership marker. Only this
      // run-level answer can recover one; task answers and manual pauses cannot.
      (metadata.pausedByQuestionId === undefined &&
        run.state === 'paused' &&
        run.summary?.manualPause !== true &&
        !current.taskId);
    if (ownsPause) {
      const nextQuestion = metadata.questions?.find(
        (thread) => thread.status === 'open' && !thread.taskId,
      );
      // Keep ownership durable while another run-level or pact question holds
      // the run so its final answer can resume queued planning.
      if (nextQuestion) metadata.pausedByQuestionId = nextQuestion.questionId;
      else delete metadata.pausedByQuestionId;
    }
    for (const participant of participants.values()) {
      const peerMetadata = participant.metadata;
      if (participant.run.id !== run.id) {
        const peerDecisionId = sha256(
          canonicalCrewPayload({ runId: participant.run.id, ...source }),
        );
        if (
          !this.store
            .listTaskDecisions(this.tenantId, participant.run.id)
            .some((entry) => entry.id === peerDecisionId)
        )
          this.store.appendTaskDecisions(this.tenantId, [
            { ...decision, id: peerDecisionId, crewRunId: participant.run.id, taskId: null },
          ]);
      }
      const hasOpenQuestion =
        peerMetadata.questions?.some((thread) => thread.status === 'open') ||
        Object.keys(peerMetadata.pactQuestions ?? {}).some(
          (pactId) =>
            this.store.getCrossCrewPact(this.tenantId, scope.scopeId, pactId)?.state ===
            'escalated',
        );
      if (!hasOpenQuestion && peerMetadata.waitReason === waitingOnAuthor) {
        peerMetadata.ownerNeeded = false;
        peerMetadata.waitReason =
          participant.run.summary?.manualPause === true ? 'waiting_on_operator_triage' : 'none';
      }
      this.store.putSharedRun(peerMetadata);
    }
    if (
      ownsPause &&
      run.state === 'paused' &&
      run.summary?.manualPause !== true &&
      !this.questionBlocks(metadata)
    ) {
      context.run = {
        ...run,
        state: this.store.listTasks(run.id).length ? 'executing' : 'planning',
        updatedAt: now,
      };
      this.store.updateCrewRun(context.run);
      if (metadata.planningState === 'queued')
        this.collaborators.resumePlanning(
          credential,
          context,
          correlationId,
          operation,
          'GitHub clarification received',
        );
    }
    for (const participant of participants.values()) {
      this.collaborators.refreshReady(credential, participant, correlationId, operation);
      this.store.putSharedRun(participant.metadata);
    }
    this.collaborators.notify(scope.scopeId);
    return true;
  }
}
