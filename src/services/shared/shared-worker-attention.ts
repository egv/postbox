import type { Task } from '../../domain/types';
import type { Store } from '../../store/store';
import type { SharedRunContext } from './shared-context';

function failureAttention(store: Store, task: Task) {
  const record = store.getCrewRecord(
    task.tenantId,
    task.crewRunId,
    'blocker',
    `shared-worker-failure:${task.id}:${task.attempt}`,
  );
  return record?.payload.sharedWorkerFailure === true ? record : undefined;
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
