import { Value } from '@sinclair/typebox/value';
import { sharedDefinition } from '../../contracts/shared';
import type { Clock } from '../../domain/clock';
import type { CrossCrewPact } from '../../domain/cross-crew';
import { PostboxError } from '../../domain/errors';
import { activeRecheckForTask } from '../../domain/factory-legacy-recovery';
import { CHILD_RESULTS_PROTOCOL_V1, normalizeSharedRole } from '../../domain/shared';
import type * as Coordination from '../../domain/shared';
import type {
  SharedCredential,
  SharedOperation,
  SharedScopeRecord,
  SharedSessionRecord,
} from '../../domain/shared';
import type { Task } from '../../domain/types';
import { sameTargetIdentity } from '../../domain/verification-diff';
import { workerFailure } from '../../domain/worker-failure';
import { canonicalCrewPayload, type Store } from '../../store/store';
import type { ActorService } from '../actors';
import type { BusService } from '../bus';
import type { SharedAuthenticationContext, SharedRunContext } from './shared-context';
import { automaticRetryProducer } from './shared-worker-attention';
import {
  evaluateWaitingCandidateBaseAuthoritySync,
  sha256,
  verifyWaitingCandidateBaseAuthority,
  type WaitingCandidateBaseAuthorityParams,
} from './shared-verification-proofs';
import type { WakeupRegistry } from '../wakeup';
import {
  coordinationIdentity,
  pendingBulletinBatch,
  sameBulletinBatch,
} from './shared-coordination-queue';

/** Policy and authority stay on the facade; transaction callbacks remain synchronous. */
export interface SharedInvitationsCollaborators {
  questionBlocks(metadata: Coordination.SharedRunRecord): boolean;
  scheduleCoordination?(
    credential: SharedCredential,
    metadata: Coordination.SharedRunRecord,
    correlationId: string,
  ): void;
  authenticate(bearer: string | undefined): SharedAuthenticationContext;
  authorized<T>(
    credential: SharedCredential,
    scopeId: string,
    operation: SharedOperation,
    action: () => T,
  ): T;
  changes(runId: string): Array<{
    record: { key: string };
    blocker: Coordination.SharedBlocker;
    view: Pick<Coordination.SharedChangeView, 'state'>;
  }>;
  childResultsDeliveryOpen(metadata: Coordination.SharedRunRecord): boolean;
  controlNotices(runId: string): Array<{ messageId: string; changeRequestId: string }>;
  currentSession(
    credential: SharedCredential,
    scopeId: string,
    sessionId: string,
    generation: number,
  ): SharedSessionRecord;
  designAuthorization(
    scope: SharedScopeRecord,
    runId: string,
    selector: string,
  ): Coordination.SharedDesignAuthorization;
  eligible(
    credential: SharedCredential,
    session: SharedSessionRecord,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    invitation: Coordination.SharedInvitationRecord,
    options?: { skipReadinessCheck?: boolean; verifiedWaitingCandidateIds?: ReadonlySet<string> },
  ): boolean;
  ensureChildResultNotice(
    credential: SharedCredential,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    outcome: Coordination.SharedOutcomeRecord,
    operation: SharedOperation,
    correlationId: string,
  ): boolean;
  hasRole(
    authority: Pick<SharedCredential, 'roles' | 'capabilities'>,
    role: Coordination.CanonicalSharedRole,
  ): boolean;
  isOwnedActiveClaimedInvitation(
    metadata: Coordination.SharedRunRecord,
    session: SharedSessionRecord,
    invitation: Coordination.SharedInvitationRecord,
  ): boolean;
  leaseExpired(assignment: Coordination.SharedAssignmentRecord): boolean;
  notify(scopeId: string): void;
  observeLeases(metadata: Coordination.SharedRunRecord): void;
  outcomeFor(
    metadata: Coordination.SharedRunRecord,
    task: Task,
  ): Coordination.SharedOutcomeRecord | undefined;
  qaCapabilitiesOf(metadata: Coordination.SharedRunRecord): string[];
  replay<T>(
    credential: SharedCredential,
    operation: SharedOperation,
    input: { requestId: string; scopeId: string; correlationId: string },
    action: () => T,
  ): T;
  role(kind: Coordination.SharedAssignmentKind): Coordination.CanonicalSharedRole;
  scope(credential: SharedCredential, scopeId: string): SharedScopeRecord;
  waitingCandidateBaseContext(
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    wc: Coordination.SharedWaitingCandidateRecord,
  ): {
    params: WaitingCandidateBaseAuthorityParams & { repositoryPath: string | undefined };
    driftKey: string;
  };
}

const reject = (
  condition: unknown,
  message = 'shared authority does not permit this operation',
): void => {
  if (!condition) throw new PostboxError('FORBIDDEN', message);
};

/** Inbox delivery and invitation lifecycle, composed through the shared facade. */
export class SharedInvitations {
  constructor(
    private readonly store: Pick<
      Store,
      | 'getDeliveryForMessageAndRecipient'
      | 'getMessage'
      | 'getTask'
      | 'getCrewRecord'
      | 'getCrossCrewPact'
      | 'listCrossCrewPacts'
      | 'listSharedRuns'
      | 'putSharedRun'
      | 'putSharedScope'
      | 'setDeliveryState'
      | 'transaction'
    >,
    private readonly clock: Clock,
    private readonly tenantId: string,
    private readonly actors: Pick<ActorService, 'register'>,
    private readonly bus: Pick<BusService, 'ack' | 'fetchSelected' | 'send'>,
    private readonly wakeup: Pick<WakeupRegistry, 'wait'>,
    private readonly collaborators: SharedInvitationsCollaborators,
  ) {}

  async inbox(bearer: string | undefined, input: Coordination.SharedInboxInput) {
    const role = normalizeSharedRole(input.role);
    const read = async () => {
      const pending = this.store.transaction(() => {
        const { credential } = this.collaborators.authenticate(bearer);
        const session = this.collaborators.currentSession(
          credential,
          input.scopeId,
          input.sessionId,
          input.generation,
        );
        reject(this.collaborators.hasRole(session, role));
        const scope = this.collaborators.scope(credential, input.scopeId);
        const wakeActors = new Set([session.actorId]);
        const selected = new Map<string, string[]>();
        const add = (actorId: string, messageId: string) => {
          const ids = selected.get(actorId) ?? [];
          ids.push(messageId);
          selected.set(actorId, ids);
        };
        for (const metadata of this.store
          .listSharedRuns(this.tenantId)
          .filter((run) => run.scopeId === input.scopeId)) {
          if (!metadata.coordination) continue;
          if (role === 'planner') wakeActors.add(metadata.coordination.coordinatorActorId);
          this.collaborators.observeLeases(metadata);
          if (role === 'planner')
            this.collaborators.scheduleCoordination?.(credential, metadata, input.correlationId);
          for (const invitation of metadata.coordination.invitations) {
            if (invitation.state === 'retired' || this.collaborators.role(invitation.kind) !== role)
              continue;
            const ownedClaimed =
              invitation.state === 'claimed'
                ? this.collaborators.isOwnedActiveClaimedInvitation(metadata, session, invitation)
                : false;
            if (invitation.state === 'claimed' && !ownedClaimed) continue;
            const preWc =
              invitation.kind === 'work' && invitation.waitingCandidateId
                ? metadata.coordination.waitingCandidates?.find(
                    (entry) => entry.waitingCandidateId === invitation.waitingCandidateId,
                  )
                : undefined;
            const preCheckIds = new Set<string>();
            if (preWc && preWc.resumeState === 'checks_passed') {
              const preBaseCtx = this.collaborators.waitingCandidateBaseContext(
                scope,
                metadata,
                preWc,
              );
              if (
                evaluateWaitingCandidateBaseAuthoritySync(preBaseCtx.params) ===
                'needs_ancestry_check'
              ) {
                preCheckIds.add(preWc.waitingCandidateId);
              }
            }
            if (
              !this.collaborators.eligible(credential, session, scope, metadata, invitation, {
                skipReadinessCheck: ownedClaimed,
                verifiedWaitingCandidateIds: preCheckIds,
              })
            )
              continue;
            add(invitation.mailboxActorId, invitation.messageId);
          }
          if (role === 'planner') {
            const control = metadata.coordination.assignments.find(
              (a) =>
                a.kind === 'planning' &&
                a.sessionId === session.sessionId &&
                a.generation === session.generation &&
                a.planningAttempt === metadata.planningAttempt &&
                a.state === 'active' &&
                !this.collaborators.leaseExpired(a),
            );
            if (control) {
              const design = this.collaborators.designAuthorization(
                this.collaborators.scope(credential, metadata.scopeId),
                metadata.runId,
                control.designAuthorization!.receiptId,
              );
              if (
                canonicalCrewPayload(design) !== canonicalCrewPayload(control.designAuthorization)
              )
                throw new PostboxError(
                  'DESIGN_NOT_ACCEPTED',
                  'current coordinator design required',
                );
              for (const notice of this.collaborators.controlNotices(metadata.runId)) {
                const change = this.collaborators
                  .changes(metadata.runId)
                  .find((c) => c.record.key === notice.changeRequestId);
                if (
                  !change ||
                  !(
                    change.view.state === 'approved' ||
                    (change.view.state === 'pending' &&
                      change.blocker.classification === 'in_scope_prerequisite')
                  )
                )
                  continue;
                const body = this.store.getMessage(this.tenantId, notice.messageId)?.body as
                  Record<string, unknown> | undefined;
                if (body?.planningAttempt === metadata.planningAttempt)
                  add(metadata.coordination.coordinatorActorId, notice.messageId);
              }
              if (
                session.protocolCapabilities?.includes(CHILD_RESULTS_PROTOCOL_V1) &&
                this.collaborators.childResultsDeliveryOpen(metadata)
              ) {
                const scopeForRun = this.collaborators.scope(credential, metadata.scopeId);
                let created = false;
                for (const outcome of metadata.coordination.outcomes) {
                  if (
                    this.collaborators.ensureChildResultNotice(
                      credential,
                      scopeForRun,
                      metadata,
                      outcome,
                      'inbox',
                      input.correlationId,
                    )
                  )
                    created = true;
                }
                if (created) this.store.putSharedRun(metadata);
                for (const notice of metadata.coordination.childResultNotices ?? []) {
                  if (notice.planningAttempt === metadata.planningAttempt)
                    add(metadata.coordination.coordinatorActorId, notice.messageId);
                }
              }
            }
          }
          for (const assignment of metadata.coordination.assignments) {
            if (
              assignment.sessionId === session.sessionId &&
              assignment.generation === session.generation &&
              this.collaborators.role(assignment.kind) === role &&
              assignment.confirmationMessageId
            )
              add(assignment.memberId, assignment.confirmationMessageId);
          }
        }
        const pendingBaseChecks: Array<{
          waitingCandidateId: string;
          runId: string;
          driftKey: string;
          params: Parameters<typeof verifyWaitingCandidateBaseAuthority>[0];
        }> = [];
        for (const metadata of this.store
          .listSharedRuns(this.tenantId)
          .filter((run) => run.scopeId === input.scopeId)) {
          if (!metadata.coordination) continue;
          for (const invitation of metadata.coordination.invitations) {
            if (
              invitation.state === 'retired' ||
              invitation.kind !== 'work' ||
              !invitation.waitingCandidateId
            ) {
              continue;
            }
            const wc = metadata.coordination.waitingCandidates?.find(
              (entry) => entry.waitingCandidateId === invitation.waitingCandidateId,
            );
            if (!wc || wc.resumeState !== 'checks_passed') continue;
            const baseCtx = this.collaborators.waitingCandidateBaseContext(scope, metadata, wc);
            if (
              evaluateWaitingCandidateBaseAuthoritySync(baseCtx.params) === 'needs_ancestry_check'
            ) {
              pendingBaseChecks.push({
                waitingCandidateId: wc.waitingCandidateId,
                runId: metadata.runId,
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
              });
            }
          }
        }
        const reads = [...selected].map(([actorId, messageIds]) =>
          this.collaborators.authorized(credential, input.scopeId, 'inbox', () =>
            this.bus.fetchSelected({ tenantId: this.tenantId, actorId }, messageIds),
          ),
        );
        return { reads, actorId: session.actorId, wakeActors: [...wakeActors], pendingBaseChecks };
      });
      const items = (await Promise.all(pending.reads)).flat();
      const verifiedBaseByWcId = new Map<string, { runId: string; driftKey: string }>();
      for (const check of pending.pendingBaseChecks) {
        if (await verifyWaitingCandidateBaseAuthority(check.params)) {
          verifiedBaseByWcId.set(check.waitingCandidateId, {
            runId: check.runId,
            driftKey: check.driftKey,
          });
        }
      }
      const deliveries = this.store.transaction(() => {
        const { credential } = this.collaborators.authenticate(bearer);
        const session = this.collaborators.currentSession(
          credential,
          input.scopeId,
          input.sessionId,
          input.generation,
        );
        reject(this.collaborators.hasRole(session, role));
        const scope = this.collaborators.scope(credential, input.scopeId);
        const runs = this.store
          .listSharedRuns(this.tenantId)
          .filter((run) => run.scopeId === input.scopeId);
        const result: Record<string, unknown>[] = [];
        for (const item of items) {
          const body = item.message.body as Record<string, unknown> | null;
          if (!body || typeof body.runId !== 'string') continue;
          const metadata = runs.find((run) => run.runId === body.runId);
          if (!metadata?.coordination) continue;
          const common = {
            messageId: item.message.id,
            correlationId: item.message.correlationId,
            scopeId: input.scopeId,
            runId: metadata.runId,
            summary:
              typeof body.summary === 'string'
                ? body.summary.slice(0, 2048) || 'Shared coordination'
                : 'Shared coordination',
            createdAt: item.message.createdAt,
          };
          const invitation = metadata.coordination.invitations.find(
            (i) => i.messageId === item.message.id,
          );
          const ownedClaimed =
            invitation?.state === 'claimed'
              ? this.collaborators.isOwnedActiveClaimedInvitation(metadata, session, invitation)
              : false;
          if (
            invitation &&
            this.collaborators.role(invitation.kind) === role &&
            invitation.state !== 'retired' &&
            (invitation.state !== 'claimed' || ownedClaimed) &&
            this.collaborators.eligible(credential, session, scope, metadata, invitation, {
              skipReadinessCheck: ownedClaimed,
              verifiedWaitingCandidateIds: (() => {
                const ok = new Set<string>();
                if (invitation.kind === 'work' && invitation.waitingCandidateId) {
                  const rec = verifiedBaseByWcId.get(invitation.waitingCandidateId);
                  const wc = metadata.coordination!.waitingCandidates?.find(
                    (entry) => entry.waitingCandidateId === invitation.waitingCandidateId,
                  );
                  if (rec && rec.runId === metadata.runId && wc) {
                    const nowCtx = this.collaborators.waitingCandidateBaseContext(
                      scope,
                      metadata,
                      wc,
                    );
                    if (nowCtx.driftKey === rec.driftKey) ok.add(wc.waitingCandidateId);
                  }
                }
                return ok;
              })(),
            })
          ) {
            if (invitation.kind === 'planning')
              result.push({
                ...common,
                kind: 'planning_request',
                planningAttempt: invitation.planningAttempt,
              });
            else if (invitation.kind === 'coordination')
              result.push({
                ...common,
                kind: 'coordination_request',
                ...coordinationIdentity(invitation),
              });
            else if (invitation.kind === 'qa')
              result.push({
                ...common,
                kind: 'qa_available',
                attempt: invitation.attempt,
                reviewedIntegrationSha: invitation.reviewedIntegrationSha,
                capabilities: this.collaborators.qaCapabilitiesOf(metadata),
              });
            else
              result.push({
                ...common,
                kind: invitation.kind === 'work' ? 'work_available' : 'review_available',
                taskId: invitation.taskId,
                attempt: invitation.attempt,
                capabilities:
                  invitation.kind === 'work'
                    ? metadata.taskLabels[invitation.taskId!]!.capabilities
                    : metadata.taskLabels[invitation.taskId!]!.reviewCapabilities,
                ...(invitation.kind === 'review'
                  ? { sourceDigest: invitation.sourceDigest, checksDigest: invitation.checksDigest }
                  : {}),
              });
            continue;
          }
          if (body.kind === 'change_request' && role === 'planner') {
            const control = metadata.coordination.assignments.find(
              (a) =>
                a.kind === 'planning' &&
                a.sessionId === session.sessionId &&
                a.generation === session.generation &&
                a.state === 'active' &&
                a.planningAttempt === metadata.planningAttempt &&
                !this.collaborators.leaseExpired(a),
            );
            const notice = this.collaborators
              .controlNotices(metadata.runId)
              .find((n) => n.messageId === item.message.id);
            const change = this.collaborators
              .changes(metadata.runId)
              .find((c) => c.record.key === notice?.changeRequestId);
            if (
              control &&
              change &&
              body.planningAttempt === metadata.planningAttempt &&
              (change.view.state === 'approved' ||
                (change.view.state === 'pending' &&
                  change.blocker.classification === 'in_scope_prerequisite'))
            ) {
              const design = this.collaborators.designAuthorization(
                this.collaborators.scope(credential, metadata.scopeId),
                metadata.runId,
                control.designAuthorization!.receiptId,
              );
              if (
                canonicalCrewPayload(design) !== canonicalCrewPayload(control.designAuthorization)
              )
                throw new PostboxError(
                  'DESIGN_NOT_ACCEPTED',
                  'current coordinator design required',
                );
              result.push({
                ...common,
                kind: 'change_request',
                planningAttempt: metadata.planningAttempt,
                changeRequestId: change.record.key,
                blocker: structuredClone(change.blocker),
              });
            }
            continue;
          }
          if (body.kind === 'child_results_ready' && role === 'planner') {
            if (
              !session.protocolCapabilities?.includes(CHILD_RESULTS_PROTOCOL_V1) ||
              !this.collaborators.childResultsDeliveryOpen(metadata)
            )
              continue;
            const control = metadata.coordination.assignments.find(
              (a) =>
                a.kind === 'planning' &&
                a.sessionId === session.sessionId &&
                a.generation === session.generation &&
                a.state === 'active' &&
                a.planningAttempt === metadata.planningAttempt &&
                !this.collaborators.leaseExpired(a),
            );
            const notice = metadata.coordination.childResultNotices?.find(
              (n) =>
                n.messageId === item.message.id && n.planningAttempt === metadata.planningAttempt,
            );
            const record =
              notice &&
              metadata.coordination.outcomes.find(
                (o) =>
                  o.taskId === notice.taskId &&
                  o.attempt === notice.attempt &&
                  o.assignmentId === notice.assignmentId,
              );
            if (control && notice && record && body.planningAttempt === metadata.planningAttempt) {
              const design = this.collaborators.designAuthorization(
                this.collaborators.scope(credential, metadata.scopeId),
                metadata.runId,
                control.designAuthorization!.receiptId,
              );
              if (
                canonicalCrewPayload(design) !== canonicalCrewPayload(control.designAuthorization)
              )
                throw new PostboxError(
                  'DESIGN_NOT_ACCEPTED',
                  'current coordinator design required',
                );
              const checksPassed = record.checks.filter((c) => c.status === 'pass').length;
              const checksFailed = record.checks.filter((c) => c.status === 'fail').length;
              result.push({
                ...common,
                summary: 'Child outcome ready',
                kind: 'child_results_ready',
                planningAttempt: metadata.planningAttempt,
                taskId: record.taskId,
                attempt: record.attempt,
                assignmentId: record.assignmentId,
                outcome: record.outcome,
                evidenceDigest: record.evidenceDigest,
                ...(record.sourceDigest ? { sourceDigest: record.sourceDigest } : {}),
                checksPassed,
                checksFailed,
                ...(record.outcome === 'failed'
                  ? { failureCause: workerFailure(record.note).slice(0, 512) }
                  : {}),
                ...(record.blocker?.classification
                  ? { blockerClassification: record.blocker.classification }
                  : {}),
                completedAt: record.completedAt,
              });
            }
            continue;
          }
          if (
            body.kind === 'assignment' ||
            body.kind === 'review_assigned' ||
            body.kind === 'qa_assigned' ||
            body.kind === 'coordination_assigned' ||
            body.kind === 'assignment_fenced'
          ) {
            const assignment = metadata.coordination.assignments.find(
              (a) => a.assignmentId === body.assignmentId,
            );
            if (
              !assignment ||
              assignment.sessionId !== session.sessionId ||
              assignment.generation !== session.generation ||
              assignment.kind === 'planning' ||
              this.collaborators.role(assignment.kind) !== role
            )
              continue;
            if (assignment.state === 'fenced' && body.kind !== 'assignment_fenced') continue;
            const task = assignment.taskId && this.store.getTask(this.tenantId, assignment.taskId);
            if (
              assignment.kind === 'coordination' &&
              !this.currentCoordination(metadata, assignment)
            )
              continue;
            if (
              assignment.kind !== 'qa' &&
              assignment.kind !== 'coordination' &&
              (!task || task.attempt !== assignment.attempt)
            )
              continue;
            result.push({
              ...common,
              kind: body.kind,
              ...(assignment.kind === 'coordination'
                ? coordinationIdentity(assignment)
                : task
                  ? { taskId: task.id }
                  : { reviewedIntegrationSha: assignment.reviewedIntegrationSha }),
              ...(assignment.kind === 'coordination' ? {} : { attempt: assignment.attempt }),
              assignmentId: assignment.assignmentId,
              generation: assignment.generation,
              assignmentKind: assignment.kind,
            });
          }
        }
        const batch: Record<string, unknown>[] = [];
        const seen = new Set<unknown>();
        let bytes = Buffer.byteLength(JSON.stringify({ deliveries: [] }), 'utf8');
        for (const item of result) {
          if (seen.has(item.messageId)) continue;
          if (batch.length >= input.limit) break;
          if (!Value.Check(sharedDefinition('InboxView'), { deliveries: [item] }))
            throw new PostboxError('INTERNAL', 'invalid shared inbox notice');
          const size = Buffer.byteLength(JSON.stringify(item), 'utf8') + (batch.length ? 1 : 0);
          if (bytes + size > 512 * 1024) {
            if (!batch.length)
              throw new PostboxError('INTERNAL', 'shared inbox notice exceeds response budget');
            break;
          }
          batch.push(item);
          seen.add(item.messageId);
          bytes += size;
        }
        return batch;
      });
      return { deliveries, actorId: pending.actorId, wakeActors: pending.wakeActors };
    };
    let result = await read();
    if (result.deliveries.length === 0 && input.waitMs > 0) {
      const controller = new AbortController();
      const waiting = Promise.race(
        result.wakeActors.map((actorId) =>
          this.wakeup.wait(actorId, input.waitMs, controller.signal),
        ),
      );
      try {
        result = await read();
        if (!result.deliveries.length) {
          await waiting;
          result = await read();
        }
      } finally {
        controller.abort();
      }
    }
    return { deliveries: result.deliveries };
  }
  ackInbox(credential: SharedCredential, input: Coordination.SharedInboxAckInput) {
    const role = normalizeSharedRole(input.role);
    const session = this.collaborators.currentSession(
      credential,
      input.scopeId,
      input.sessionId,
      input.generation,
    );
    reject(this.collaborators.hasRole(session, role));
    const scope = this.collaborators.scope(credential, input.scopeId);
    const runs = this.store
      .listSharedRuns(this.tenantId)
      .filter((run) => run.scopeId === scope.scopeId);
    const recipients: Array<{ messageId: string; actorId: string }> = [];
    for (const messageId of input.messageIds) {
      let assignment: Coordination.SharedAssignmentRecord | undefined;
      let retiredWinner = false;
      let actorId: string | undefined;
      let metadata: Coordination.SharedRunRecord | undefined;
      for (const run of runs) {
        const childNotice = run.coordination?.childResultNotices?.find(
          (n) => n.messageId === messageId,
        );
        if (childNotice && role === 'planner') {
          if (!session.protocolCapabilities?.includes(CHILD_RESULTS_PROTOCOL_V1))
            throw new PostboxError('FORBIDDEN', 'child-results-v1 capability required');
          if (!this.collaborators.childResultsDeliveryOpen(run))
            throw new PostboxError('CONFLICT', 'run is not open for child result ack');
          const body = this.store.getMessage(this.tenantId, messageId)?.body as
            Record<string, unknown> | undefined;
          const record = run.coordination?.outcomes.find(
            (o) =>
              o.taskId === childNotice.taskId &&
              o.attempt === childNotice.attempt &&
              o.assignmentId === childNotice.assignmentId,
          );
          assignment = run.coordination?.assignments.find(
            (a) =>
              a.kind === 'planning' &&
              a.sessionId === session.sessionId &&
              a.generation === session.generation &&
              a.planningAttempt === run.planningAttempt &&
              a.state === 'active',
          );
          if (
            !record ||
            body?.kind !== 'child_results_ready' ||
            body?.planningAttempt !== run.planningAttempt ||
            childNotice.planningAttempt !== run.planningAttempt
          )
            throw new PostboxError('CONFLICT', 'durable child outcome required before ack');
          metadata = run;
          actorId = run.coordination!.coordinatorActorId;
          break;
        }
        const notice = this.collaborators
          .controlNotices(run.runId)
          .find((n) => n.messageId === messageId);
        if (notice && role === 'planner') {
          const body = this.store.getMessage(this.tenantId, messageId)?.body as
            Record<string, unknown> | undefined;
          const change = this.collaborators
            .changes(run.runId)
            .find((c) => c.record.key === notice.changeRequestId);
          assignment = run.coordination?.assignments.find(
            (a) =>
              a.kind === 'planning' &&
              a.sessionId === session.sessionId &&
              a.generation === session.generation &&
              a.planningAttempt === run.planningAttempt,
          );
          if (
            !change ||
            !['applied', 'declined'].includes(change.view.state) ||
            body?.planningAttempt !== run.planningAttempt
          )
            throw new PostboxError('CONFLICT', 'durable change result required before ack');
          metadata = run;
          actorId = run.coordination!.coordinatorActorId;
          break;
        }
        const invitation = run.coordination?.invitations.find(
          (invite) => invite.messageId === messageId,
        );
        if (invitation) {
          assignment = run.coordination!.assignments.find(
            (a) => a.assignmentId === invitation.assignmentId,
          );
          // Retiring a completed pact round prevents another claim, while its
          // winning assignment retains authority to acknowledge the delivery.
          const completedCoordination =
            invitation.kind === 'coordination' &&
            invitation.state === 'retired' &&
            assignment?.kind === 'coordination' &&
            assignment.state === 'completed';
          retiredWinner =
            invitation.kind === 'work' &&
            invitation.state === 'retired' &&
            assignment?.kind === 'work' &&
            assignment.invitationMessageId === messageId &&
            assignment.sessionId === invitation.sessionId &&
            assignment.taskId !== undefined &&
            assignment.taskId === invitation.taskId &&
            assignment.attempt === invitation.attempt &&
            automaticRetryProducer(this.store, run, assignment.taskId) === assignment;
          if (invitation.state !== 'claimed' && !completedCoordination && !retiredWinner)
            throw new PostboxError(
              'STALE_ASSIGNMENT',
              'only current invitation winner may acknowledge',
            );
          actorId = invitation.mailboxActorId;
          metadata = run;
          break;
        }
        for (const member of run.memberIdentities.filter(
          (m) => m.sessionId === session.sessionId && m.role === role,
        )) {
          if (
            !this.store.getDeliveryForMessageAndRecipient(this.tenantId, messageId, member.memberId)
          )
            continue;
          const message = this.store.getMessage(this.tenantId, messageId);
          const body = message?.body as Record<string, unknown> | undefined;
          if (
            !body ||
            ![
              'assignment',
              'review_assigned',
              'qa_assigned',
              'coordination_assigned',
              'assignment_fenced',
            ].includes(String(body.kind))
          )
            continue;
          assignment = run.coordination?.assignments.find(
            (a) => a.assignmentId === body.assignmentId,
          );
          actorId = member.memberId;
          metadata = run;
          break;
        }
        if (assignment) break;
      }
      if (!assignment || !actorId || !metadata)
        throw new PostboxError('FORBIDDEN', 'message not owned by this session');
      if (
        assignment.sessionId !== session.sessionId ||
        assignment.generation !== session.generation ||
        assignment.userId !== credential.userId ||
        this.collaborators.role(assignment.kind) !== role ||
        assignment.state === 'fenced' ||
        assignment.state === 'suspect'
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'message assignment is not current');
      if (assignment.kind === 'planning') {
        if (
          metadata.planningAttempt !== assignment.planningAttempt ||
          metadata.planningState !== 'planned' ||
          this.collaborators.leaseExpired(assignment)
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'planning result is not durably current');
        const design = this.collaborators.designAuthorization(
          scope,
          metadata.runId,
          assignment.designAuthorization!.receiptId,
        );
        if (canonicalCrewPayload(design) !== canonicalCrewPayload(assignment.designAuthorization))
          throw new PostboxError('DESIGN_NOT_ACCEPTED', 'design authorization changed');
      } else if (assignment.kind === 'coordination') {
        const invitation = metadata.coordination!.invitations.find(
          (entry) => entry.messageId === assignment.invitationMessageId,
        );
        if (
          !invitation ||
          invitation.kind !== 'coordination' ||
          invitation.assignmentId !== assignment.assignmentId ||
          invitation.sessionId !== assignment.sessionId ||
          invitation.coordinationKind !== assignment.coordinationKind ||
          invitation.pactId !== assignment.pactId ||
          invitation.pactRound !== assignment.pactRound ||
          (messageId !== invitation.messageId && messageId !== assignment.confirmationMessageId)
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'coordination invitation winner changed');
        const pact =
          assignment.pactId &&
          this.store.getCrossCrewPact(this.tenantId, metadata.scopeId, assignment.pactId);
        if (
          assignment.coordinationKind !== 'bulletin' &&
          (!pact ||
            assignment.pactRound === undefined ||
            pact.round < assignment.pactRound ||
            (assignment.pactRound === 1 ? pact.targetRunId : pact.proposerRunId) !== metadata.runId)
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'coordination pact binding changed');
        if (assignment.state !== 'completed' || this.currentCoordination(metadata, assignment))
          throw new PostboxError(
            'CONFLICT',
            'durable pact response required before acknowledgement',
          );
      } else if (assignment.kind === 'qa') {
        if (
          assignment.state !== 'reviewed' ||
          !metadata.qaReports?.some(
            (report) =>
              report.attempt === assignment.attempt &&
              report.reviewedIntegrationSha === assignment.reviewedIntegrationSha,
          )
        )
          throw new PostboxError('CONFLICT', 'durable QA report required before acknowledgement');
      } else {
        const task = this.store.getTask(this.tenantId, assignment.taskId!);
        if (
          !task ||
          task.crewRunId !== metadata.runId ||
          (task.attempt !== assignment.attempt && !(retiredWinner && task.attempt >= 1))
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'message attempt changed');
        if (assignment.state !== 'completed' && assignment.state !== 'reviewed')
          throw new PostboxError('CONFLICT', 'durable result required before acknowledgement');
        if (
          assignment.kind === 'review' &&
          this.collaborators.outcomeFor(metadata, task)?.sourceDigest !== assignment.sourceDigest
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'message source changed');
      }
      recipients.push({ messageId, actorId });
    }
    return this.collaborators.replay(credential, 'inbox_ack', input, () => ({
      acknowledged: recipients.flatMap((recipient) =>
        this.collaborators.authorized(credential, input.scopeId, 'inbox_ack', () =>
          this.bus.ack({ tenantId: this.tenantId, actorId: recipient.actorId }, [
            recipient.messageId,
          ]),
        ),
      ),
    }));
  }
  retireInvitation(invitation: Coordination.SharedInvitationRecord, reason: string) {
    invitation.state = 'retired';
    invitation.retirementReason = reason;
    const delivery = this.store.getDeliveryForMessageAndRecipient(
      this.tenantId,
      invitation.messageId,
      invitation.mailboxActorId,
    );
    if (delivery?.state === 'pending') this.store.setDeliveryState(delivery.id, 'aged_out', null);
  }
  private currentCoordination(
    metadata: Coordination.SharedRunRecord,
    identity: Pick<
      Coordination.SharedInvitationRecord,
      'coordinationKind' | 'bulletinBatch' | 'pactId' | 'pactRound'
    >,
  ): boolean {
    if (identity.coordinationKind === 'bulletin')
      return !!metadata.coordination?.assignments.some(
        (assignment) =>
          assignment.kind === 'coordination' &&
          assignment.state === 'active' &&
          sameBulletinBatch(assignment.bulletinBatch, identity.bulletinBatch),
      );
    const pact =
      identity.pactId &&
      this.store.getCrossCrewPact(this.tenantId, metadata.scopeId, identity.pactId);
    return Boolean(
      pact &&
      ['proposed', 'countered'].includes(pact.state) &&
      pact.round === identity.pactRound &&
      (pact.round === 1 ? pact.targetRunId : pact.proposerRunId) === metadata.runId,
    );
  }
  publishCoordinationInvitation(
    credential: SharedCredential,
    context: SharedRunContext,
    pact: CrossCrewPact,
    correlationId: string,
    operation: SharedOperation,
  ) {
    if (!this.currentCoordination(context.metadata, { pactId: pact.pactId, pactRound: pact.round }))
      throw new PostboxError(
        'STALE_ASSIGNMENT',
        'coordination pact or responding participant changed',
      );
    return this.scheduleCoordination(credential, context, correlationId, operation);
  }
  /** One invitation owns the run's coordination slot; ledgers retain the rest. */
  scheduleCoordination(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ) {
    if (
      context.metadata.reconciliation?.blocked ||
      ['done', 'failed', 'stopped', 'paused'].includes(context.run.state) ||
      this.collaborators.questionBlocks(context.metadata) ||
      context.coordination.invitations.some(
        (row) => row.kind === 'coordination' && row.state !== 'retired',
      ) ||
      context.coordination.assignments.some(
        (row) => row.kind === 'coordination' && ['active', 'suspect'].includes(row.state),
      )
    )
      return;
    const pact = this.store
      .listCrossCrewPacts(this.tenantId, context.scope.scopeId, { runId: context.run.id })
      .filter((row) =>
        this.currentCoordination(context.metadata, { pactId: row.pactId, pactRound: row.round }),
      )
      .sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || a.pactId.localeCompare(b.pactId),
      )[0];
    if (pact || pendingBulletinBatch(context.metadata))
      this.publishInvitation(
        credential,
        context,
        'coordination',
        correlationId,
        operation,
        undefined,
        pact,
      );
  }
  publishInvitation(
    credential: SharedCredential,
    context: SharedRunContext,
    kind: Coordination.SharedAssignmentKind,
    correlationId: string,
    operation: SharedOperation,
    task?: Task,
    pact?: CrossCrewPact,
  ) {
    const bulletinBatch =
      kind === 'coordination' && !pact ? pendingBulletinBatch(context.metadata) : undefined;
    if (kind === 'coordination' && !pact && !bulletinBatch) return;
    const role = this.collaborators.role(kind);
    const outcome = task && this.collaborators.outcomeFor(context.metadata, task);
    const target =
      kind === 'planning'
        ? { planningAttempt: context.metadata.planningAttempt }
        : kind === 'coordination'
          ? pact
            ? { pactId: pact.pactId, pactRound: pact.round }
            : { coordinationKind: 'bulletin' as const, bulletinBatch: bulletinBatch! }
          : kind === 'qa'
            ? {
                attempt: context.metadata.qaAttempt,
                reviewedIntegrationSha: context.metadata.reviewedIntegrationSha,
              }
            : {
                taskId: task!.id,
                attempt: task!.attempt,
                ...(kind === 'review'
                  ? { sourceDigest: outcome!.sourceDigest, checksDigest: outcome!.checksDigest }
                  : {}),
              };
    if (
      context.coordination.invitations.some(
        (invitation) =>
          invitation.kind === kind &&
          invitation.state !== 'retired' &&
          (kind === 'coordination' ||
            Object.entries(target).every(
              ([key, value]) => invitation[key as keyof typeof target] === value,
            )),
      )
    )
      return;
    const mailbox = (role: string) =>
      this.collaborators.authorized(credential, context.scope.scopeId, operation, () =>
        this.actors.register(this.tenantId, {
          displayName: 'shared ' + role + ' discovery',
          kind: 'agent',
        }),
      ).id;
    if (role !== 'planner' && !context.scope.mailboxes?.[role]) {
      context.scope.mailboxes ??= { worker: mailbox('worker'), reviewer: mailbox('reviewer') };
      if (role === 'qa') context.scope.mailboxes.qa = mailbox('qa');
      this.store.putSharedScope(context.scope);
    }
    const actorId =
      role === 'planner'
        ? context.coordination.coordinatorActorId
        : context.scope.mailboxes![role]!;
    const label = task && context.metadata.taskLabels[task.id];
    const names = {
      planning: 'planning_request',
      coordination: 'coordination_request',
      work: 'work_available',
      review: 'review_available',
      qa: 'qa_available',
    };
    const body = {
      scopeId: context.scope.scopeId,
      runId: context.run.id,
      kind: names[kind],
      summary:
        label?.title ??
        (kind === 'coordination'
          ? pact
            ? 'Respond to peer pact'
            : 'Review peer bulletins'
          : kind === 'qa'
            ? 'Verify integrated run'
            : 'Scoped planning'),
      createdAt: this.clock.now().toISOString(),
      ...target,
      ...(kind === 'planning' || kind === 'coordination'
        ? {}
        : {
            capabilities:
              kind === 'qa'
                ? this.collaborators.qaCapabilitiesOf(context.metadata)
                : kind === 'review'
                  ? label!.reviewCapabilities
                  : (label?.capabilities ?? []),
          }),
    };
    const sent = this.collaborators.authorized(credential, context.scope.scopeId, operation, () =>
      this.bus.send(
        { tenantId: this.tenantId, actorId: context.coordination.coordinatorActorId },
        { destKind: 'actor', dest: actorId, body, type: 'event', correlationId },
      ),
    );
    context.coordination.invitations.push({
      messageId: sent.messageId,
      mailboxActorId: actorId,
      kind,
      state: 'active',
      eligibilityGeneration: ++context.coordination.invitationGeneration,
      ...(kind === 'qa' && context.metadata.reviewedIntegrationTreeSha
        ? { reviewedIntegrationTreeSha: context.metadata.reviewedIntegrationTreeSha }
        : {}),
      ...target,
    });
    this.collaborators.notify(context.scope.scopeId);
  }
  publishWaitingCandidateResumeInvitation(
    credential: SharedCredential,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    wc: Coordination.SharedWaitingCandidateRecord,
    correlationId: string,
    operation: SharedOperation,
  ) {
    const coordination = metadata.coordination!;
    const task = this.store.getTask(this.tenantId, wc.taskId);
    if (!task || task.attempt !== wc.workAttempt) return;
    if (
      coordination.invitations.some(
        (inv) =>
          inv.kind === 'work' &&
          inv.state !== 'retired' &&
          inv.waitingCandidateId === wc.waitingCandidateId,
      )
    ) {
      return;
    }
    const mailbox = () =>
      this.collaborators.authorized(credential, scope.scopeId, operation, () =>
        this.actors.register(this.tenantId, {
          displayName: 'shared worker discovery',
          kind: 'agent',
        }),
      ).id;
    if (!scope.mailboxes?.worker) {
      scope.mailboxes ??= { worker: mailbox(), reviewer: mailbox() };
      this.store.putSharedScope(scope);
    }
    const actorId = scope.mailboxes.worker;
    const label = metadata.taskLabels[task.id];
    const body = {
      scopeId: scope.scopeId,
      runId: metadata.runId,
      kind: 'work_available',
      summary: label?.title ?? 'Resume verified candidate',
      createdAt: this.clock.now().toISOString(),
      taskId: task.id,
      attempt: task.attempt,
      capabilities: label?.capabilities ?? [],
    };
    const sent = this.collaborators.authorized(credential, scope.scopeId, operation, () =>
      this.bus.send(
        { tenantId: this.tenantId, actorId: coordination.coordinatorActorId },
        { destKind: 'actor', dest: actorId, body, type: 'event', correlationId },
      ),
    );
    coordination.invitations.push({
      messageId: sent.messageId,
      mailboxActorId: actorId,
      kind: 'work',
      state: 'active',
      eligibilityGeneration: ++coordination.invitationGeneration,
      taskId: task.id,
      attempt: task.attempt,
      waitingCandidateId: wc.waitingCandidateId,
      originalAssignmentId: wc.originalAssignmentId,
      originalProducerMemberId: wc.originalProducerMemberId,
      originalProducerUserId: wc.originalProducerUserId,
      baseSha: wc.baseSha,
      commitSha: wc.commitSha,
      treeSha: wc.treeSha,
      requiredChecksDigest: wc.requiredChecksDigest,
      workResumeState: wc.resumeState,
    });
  }
  publishRecoveredReviewInvitation(
    credential: SharedCredential,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    target: Coordination.VerificationCandidateIdentity,
    outcome: Coordination.SharedOutcomeRecord,
    requiredChecksDigest: string,
    summary: 'all_passed' | 'assertion_failed',
    matchedJobs: readonly Coordination.SharedVerificationJobRecord[],
    correlationId: string,
    operation: SharedOperation,
    options: { invitationAttempt?: number; allowRecheckTaskStates?: boolean } = {},
  ) {
    const coordination = metadata.coordination!;
    const task = this.store.getTask(this.tenantId, target.taskId);
    const inviteAttempt = options.invitationAttempt ?? target.workAttempt;
    const validState = options.allowRecheckTaskStates
      ? task &&
        task.attempt === inviteAttempt &&
        (task.state === 'blocked' || task.state === 'needs_human')
      : task && task.attempt === target.workAttempt && task.state === 'completed';
    if (!task || !validState) return;
    if (
      coordination.invitations.some(
        (inv) =>
          inv.kind === 'review' &&
          inv.state !== 'retired' &&
          inv.taskId === target.taskId &&
          inv.attempt === inviteAttempt &&
          inv.sourceDigest === target.sourceDigest &&
          inv.checksDigest === outcome.checksDigest &&
          inv.requiredChecksDigest === requiredChecksDigest &&
          inv.stageCheckOutcomeSummary === summary,
      )
    ) {
      return;
    }
    for (const inv of coordination.invitations) {
      if (
        inv.kind === 'review' &&
        inv.state === 'active' &&
        inv.taskId === target.taskId &&
        inv.attempt === inviteAttempt &&
        inv.sourceDigest === target.sourceDigest &&
        inv.checksDigest === outcome.checksDigest &&
        (inv.requiredChecksDigest !== requiredChecksDigest ||
          inv.stageCheckOutcomeSummary !== summary)
      ) {
        inv.state = 'retired';
        inv.retirementReason = 'verification_state_changed';
      }
    }
    const mailbox = () =>
      this.collaborators.authorized(credential, scope.scopeId, operation, () =>
        this.actors.register(this.tenantId, {
          displayName: 'shared reviewer discovery',
          kind: 'agent',
        }),
      ).id;
    if (!scope.mailboxes?.reviewer) {
      scope.mailboxes ??= { worker: mailbox(), reviewer: mailbox() };
      this.store.putSharedScope(scope);
    }
    const actorId = scope.mailboxes.reviewer;
    const label = metadata.taskLabels[task.id];
    const body = {
      scopeId: scope.scopeId,
      runId: metadata.runId,
      kind: 'review_available',
      summary: label?.title ?? 'Independent review ready',
      createdAt: this.clock.now().toISOString(),
      taskId: task.id,
      attempt: task.attempt,
      sourceDigest: target.sourceDigest,
      checksDigest: outcome.checksDigest,
      capabilities: label?.reviewCapabilities ?? [],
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
      kind: 'review',
      state: 'active',
      eligibilityGeneration: ++coordination.invitationGeneration,
      taskId: task.id,
      attempt: task.attempt,
      sourceDigest: target.sourceDigest,
      checksDigest: outcome.checksDigest,
      originalProducerMemberId: target.originalProducerMemberId,
      originalProducerUserId: target.originalProducerUserId,
      baseSha: target.baseSha,
      commitSha: target.commitSha,
      treeSha: target.treeSha,
      requiredChecksDigest,
      stageCheckOutcomeSummary: summary,
      verificationJobIds: matchedJobs.map((entry) => entry.jobId),
      ...(failedJobIds.length > 0 ? { failedJobIds } : {}),
    });
  }
  evaluateReviewRecoveryJobsInTx(
    credential: SharedCredential,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    target: Coordination.VerificationCandidateIdentity,
    policyDigest: string,
    requiredChecksDigest: string,
    correlationId: string,
    operation: SharedOperation,
  ) {
    if (metadata.effectiveVerificationPolicy?.policyDigest !== policyDigest) return;
    const task = this.store.getTask(this.tenantId, target.taskId);
    if (!task) return;
    const activeRecheck = activeRecheckForTask(metadata, task);
    const recheckMatched = Boolean(
      activeRecheck &&
      activeRecheck.sourceAttempt === target.workAttempt &&
      activeRecheck.policyDigest === policyDigest &&
      activeRecheck.requiredChecksDigest === requiredChecksDigest &&
      (task.state === 'blocked' || task.state === 'needs_human'),
    );
    if (!recheckMatched && (task.attempt !== target.workAttempt || task.state !== 'completed')) {
      return;
    }
    const outcome = this.collaborators.outcomeFor(metadata, task);
    if (!outcome || outcome.sourceDigest !== target.sourceDigest) return;
    const matched = (metadata.coordination?.verificationJobs ?? []).filter(
      (entry) =>
        entry.stage === 'review' &&
        entry.state !== 'superseded' &&
        entry.scopeId === scope.scopeId &&
        entry.runId === metadata.runId &&
        entry.policyDigest === policyDigest &&
        entry.requiredChecksDigest === requiredChecksDigest &&
        sameTargetIdentity(entry.target, target),
    );
    if (matched.length === 0) return;
    if (matched.some((entry) => entry.state === 'assertion_failed')) {
      if (recheckMatched && activeRecheck) {
        activeRecheck.state = 'failed';
        activeRecheck.updatedAt = this.clock.now().toISOString();
        return;
      }
      metadata.waitReason = 'waiting_on_reviewer_slot';
      this.publishRecoveredReviewInvitation(
        credential,
        scope,
        metadata,
        target,
        outcome,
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
          stage: 'review',
          profileVersion: entry.profileVersion,
          profileDigest: entry.profileDigest,
        }));
      const recomputedDigest = sha256(canonicalCrewPayload(entries));
      if (recomputedDigest === requiredChecksDigest) {
        if (recheckMatched && activeRecheck) {
          activeRecheck.state = 'review_ready';
          activeRecheck.updatedAt = this.clock.now().toISOString();
        }
        metadata.waitReason = 'waiting_on_reviewer_slot';
        this.publishRecoveredReviewInvitation(
          credential,
          scope,
          metadata,
          target,
          outcome,
          requiredChecksDigest,
          'all_passed',
          matched,
          correlationId,
          operation,
          recheckMatched ? { invitationAttempt: task.attempt, allowRecheckTaskStates: true } : {},
        );
      }
    }
  }
}
