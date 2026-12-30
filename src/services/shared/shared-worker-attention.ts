import type * as Coordination from '../../domain/shared';
import type { Task } from '../../domain/types';
import { sharedWorkerFailureTransition } from '../../domain/shared-worker-retry';
import type { Store } from '../../store/store';
import type { SharedRunContext } from './shared-context';

export interface TaskChangeBlockerView {
  record: { key: string };
  view: { state: string };
  blocker: Coordination.SharedBlocker;
}

function failureAttention(store: Store, task: Task) {
  const record = store.getCrewRecord(
    task.tenantId,
    task.crewRunId,
    'blocker',
    `shared-worker-failure:${task.id}:${task.attempt}`,
  );
  return record?.payload.sharedWorkerFailure === true ? record : undefined;
}

export function resolveTaskBlocker(
  store: Store,
  tenantId: string,
  task: Task,
  outcome: Coordination.SharedOutcomeRecord | undefined,
  changes: readonly TaskChangeBlockerView[],
): Coordination.SharedBlocker | undefined {
  const attention =
    task.state === 'needs_human'
      ? store.getCrewRecord(
          tenantId,
          task.crewRunId,
          'blocker',
          `shared-worker-failure:${task.id}:${task.attempt}`,
        )
      : undefined;
  const workerAttentionBlocker =
    attention && typeof attention.payload.reason === 'string' && outcome
      ? (outcome.blocker ?? {
          classification: 'execution_failure' as const,
          reason: attention.payload.reason,
          affectedTaskIds: [task.id],
          evidenceDigest: outcome.evidenceDigest,
        })
      : undefined;
  let declinedChanges = changes.filter((change) => change.view.state === 'declined');
  if (attention && declinedChanges.length) {
    // Only requests recorded after this failure may supersede its attention reason.
    // A retry can reuse evidence from an earlier attempt with a declined request.
    const records = store.listCrewRecords(tenantId, task.crewRunId);
    const failureIndex = records.findIndex(
      (record) => record.kind === attention.kind && record.key === attention.key,
    );
    const currentRequestIds = new Set(
      records
        .slice(failureIndex + 1)
        .filter((record) => record.kind === 'request')
        .map((record) => record.key),
    );
    declinedChanges = declinedChanges.filter((change) => currentRequestIds.has(change.record.key));
  }
  return (
    changes.find((change) => change.view.state === 'pending' || change.view.state === 'approved')
      ?.blocker ??
    (task.state === 'needs_human' ? declinedChanges.at(-1)?.blocker : undefined) ??
    workerAttentionBlocker ??
    (outcome?.outcome === 'failed' ? outcome.blocker : undefined)
  );
}

export function applyWorkerOutcomeTaskTransition(
  store: Store,
  tenantId: string,
  context: SharedRunContext & {
    assignment: Coordination.SharedAssignmentRecord;
    coordination: Coordination.SharedCoordinationState;
  },
  task: Task,
  record: Coordination.SharedOutcomeRecord,
  input: Pick<Coordination.SharedOutcomeInput, 'outcome' | 'note' | 'blocker'>,
  now: string,
  retireInvitation: (invitation: Coordination.SharedInvitationRecord, reason: string) => void,
): void {
  context.coordination.outcomes.push(record);
  context.assignment.state = 'completed';
  context.assignment.updatedAt = now;
  const failureTransition =
    input.outcome === 'failed'
      ? sharedWorkerFailureTransition({
          attempt: task.attempt,
          reviewIterationCap: context.run.config.reviewIterationCap,
          note: input.note ?? '',
          blocker: input.blocker,
        })
      : undefined;
  store.updateTask({
    ...task,
    state: !failureTransition
      ? 'completed'
      : failureTransition.kind === 'retry'
        ? 'blocked'
        : 'needs_human',
    attempt: failureTransition?.attempt ?? task.attempt,
    claimedBy: failureTransition ? null : task.claimedBy,
    updatedAt: now,
  });
  const member = store.getCrewMember(tenantId, context.assignment.memberId)!;
  store.updateCrewMember({ ...member, state: 'finished', currentActivity: input.outcome });
  if (!failureTransition) return;
  // Retain the original outcome and Git/rescue coordinates on their old
  // attempt. Readiness alone decides whether the new attempt can be offered.
  for (const invitation of context.coordination.invitations) {
    if (invitation.taskId === task.id && invitation.state !== 'retired')
      retireInvitation(invitation, 'worker outcome failed');
  }
  if (failureTransition.kind !== 'retry') {
    store.putCrewRecord({
      tenantId,
      crewRunId: task.crewRunId,
      kind: 'blocker',
      key: `shared-worker-failure:${task.id}:${task.attempt}`,
      payload: {
        sharedWorkerFailure: true,
        taskId: task.id,
        attempt: task.attempt,
        assignmentId: context.assignment.assignmentId,
        reason: failureTransition.reason,
        ownsOperatorTriage: workerFailureOwnsTriage(store, context),
      },
      result: { state: 'needs_human' },
    });
    context.metadata.waitReason = 'waiting_on_operator_triage';
  }
}

/** Preserve an unrelated wait that was already present when the worker failed. */
export function workerFailureOwnsTriage(store: Store, context: SharedRunContext): boolean {
  return (
    context.metadata.waitReason !== 'waiting_on_operator_triage' ||
    store
      .listTasks(context.run.id)
      .some((task) => failureAttention(store, task)?.payload.ownsOperatorTriage === true)
  );
}

/** Called only in the amendment transaction, with the affected pre-amendment attempts. */
export function clearAmendedWorkerTriage(
  store: Store,
  context: SharedRunContext,
  previousTasks: Task[],
): void {
  const { metadata, run, scope } = context;
  if (
    metadata.waitReason !== 'waiting_on_operator_triage' ||
    !previousTasks.some(
      (task) =>
        store.getTask(task.tenantId, task.id)?.attempt !== task.attempt &&
        failureAttention(store, task)?.payload.ownsOperatorTriage === true,
    )
  )
    return;

  const prClaim = metadata.deliveryWriteClaimMetadata?.[`pull-request:postbox/run-${run.id}`];
  if (
    run.state === 'paused' ||
    run.summary?.manualPause === true ||
    metadata.ownerNeeded ||
    metadata.reconciliation?.blocked ||
    Object.keys(metadata.reconciliation?.decisions ?? {}).length > 0 ||
    store
      .listTasks(run.id)
      .some(
        (task) =>
          task.state === 'failed' || task.state === 'needs_human' || failureAttention(store, task),
      ) ||
    store
      .listCrossCrewDependencies(run.tenantId, scope.scopeId, { dependentRunId: run.id })
      .some((dependency) => dependency.state === 'upstream_failed') ||
    (!metadata.deliveryPr && !prClaim?.verifiedAt && (prClaim?.attempts ?? 0) >= 3)
  )
    return;

  // Readiness immediately follows and recomputes any remaining peer/delivery waits.
  // Historical records remain immutable and cannot clear a later unrelated wait.
  metadata.waitReason = 'none';
}
