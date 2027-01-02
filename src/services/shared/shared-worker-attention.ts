import { effectiveChangeRequests } from '../../domain/change-requests';
import {
  requiresLeaseRecovery,
  type SharedBlocker,
  type SharedRunRecord,
} from '../../domain/shared';
import type { CrewChangeRecord, CrewRun, Task } from '../../domain/types';
import type { Store } from '../../store/store';

interface WorkerHold {
  taskId: string;
  attempt: number;
}

/** Durable ownership of the wait, separate from the immutable retry/blocker receipts. */
export type SharedRunWithWorkerAttention = SharedRunRecord & {
  workerAttention?: {
    holds: WorkerHold[];
    previousWaitReason?: SharedRunRecord['waitReason'];
  };
};

interface WorkerAttentionRun {
  tenantId: string;
  runId: string;
  now: string;
}

export interface SharedWorkerFailure extends WorkerAttentionRun, WorkerHold {
  /** Eligibility is classified by the caller; a structured blocker always vetoes a retry. */
  eligible: boolean;
  category: string;
  blocker?: SharedBlocker;
}

export interface SharedWorkerFailureTransition {
  action: 'retry' | 'attention' | 'failed' | 'ignored';
  task?: Task;
}

const retrySource = 'shared_worker_retry';
const attentionSource = 'shared_worker_attention';
const triage = 'waiting_on_operator_triage';
const author = 'waiting_on_github_author';
const key = (source: string, taskId: string, attempt: number) =>
  `${source}:${JSON.stringify([taskId, attempt])}`;

function automaticRetry(retry: CrewChangeRecord | undefined, taskId: string) {
  return (
    retry?.payload.source === retrySource &&
    retry.payload.automatic === true &&
    retry.payload.taskId === taskId &&
    retry.payload.attempt === 0 &&
    retry.result.attempt === 1
  );
}

/** Only the committed failure that triggered automatic advancement can supply rescue edits. */
export function automaticRetryProducer(
  store: Pick<Store, 'getCrewRecord'>,
  metadata: SharedRunRecord,
  taskId: string,
) {
  const { tenantId, runId, coordination } = metadata;
  const receipt = store.getCrewRecord(tenantId, runId, 'retry', key(retrySource, taskId, 0));
  if (!automaticRetry(receipt, taskId)) return;
  const outcome = coordination?.outcomes.find(
    (o) => o.taskId === taskId && o.attempt === 0 && o.outcome === 'failed',
  );
  return coordination?.assignments.find(
    (a) =>
      a.assignmentId === outcome?.assignmentId &&
      a.kind === 'work' &&
      a.runId === runId &&
      a.taskId === taskId &&
      a.attempt === 0 &&
      a.state === 'completed',
  );
}

/**
 * Apply a classified failure after the failed task has been stored. Reads, receipts and
 * state changes share a transaction (or the caller's enclosing savepoint). Callers must
 * reload metadata before further writes; this helper does not publish or fence work.
 */
export function applySharedWorkerFailure(
  store: Store,
  input: SharedWorkerFailure,
): SharedWorkerFailureTransition {
  const { tenantId, runId, taskId, attempt, now } = input;
  return store.withCrewTransaction(tenantId, runId, null, () => {
    const run = store.getCrewRun(tenantId, runId);
    const metadata = store.getSharedRun(tenantId, runId) as
      SharedRunWithWorkerAttention | undefined;
    const task = store.getTask(tenantId, taskId);
    if (
      !run ||
      !metadata ||
      !task ||
      task.crewRunId !== runId ||
      task.attempt !== attempt ||
      task.state !== 'failed' ||
      ['done', 'stopped', 'failed'].includes(run.state)
    )
      return { action: 'ignored' };

    const blockerKey = key(attentionSource, taskId, attempt);
    // A replay cannot reclassify a previously handled failure or recreate a resolved hold.
    const previous = store.getCrewRecord(tenantId, runId, 'blocker', blockerKey);
    if (previous) return { action: 'failed', task };

    const retryKey = key(retrySource, taskId, 0);
    const retry = store.getCrewRecord(tenantId, runId, 'retry', retryKey);
    const automatic = attempt === 1 && automaticRetry(retry, taskId);
    const blocker =
      metadata.coordination?.outcomes.find(
        (outcome) =>
          outcome.taskId === taskId && outcome.attempt === attempt && outcome.outcome === 'failed',
      )?.blocker ?? input.blocker;
    const eligible = attempt === 0 && input.eligible && !blocker;

    if (eligible && run.config.reviewIterationCap > 1 && !retry) {
      const updated: Task = {
        ...task,
        attempt: 1,
        state: 'ready',
        claimedBy: null,
        updatedAt: now,
      };
      store.putCrewRecord({
        tenantId,
        crewRunId: runId,
        kind: 'retry',
        key: retryKey,
        payload: {
          source: retrySource,
          taskId,
          attempt,
          automatic: true,
          category: input.category,
        },
        result: { attempt: updated.attempt, state: updated.state, at: now },
      });
      store.updateTask(updated);
      return { action: 'retry', task: updated };
    }

    const attention = automatic || (eligible && run.config.reviewIterationCap <= 1);
    // A structured failure stays failed until the released worker requests its change.
    const updated: Task = attention
      ? { ...task, state: blocker ? 'failed' : 'needs_human', claimedBy: null, updatedAt: now }
      : task;
    store.putCrewRecord({
      tenantId,
      crewRunId: runId,
      kind: 'blocker',
      key: blockerKey,
      payload: {
        source: attentionSource,
        taskId,
        attempt,
        category: input.category,
        ...(blocker ? { blocker } : {}),
      },
      result: { state: updated.state, at: now },
    });
    if (!attention) return { action: 'failed', task };

    store.updateTask(updated);
    // Only the first worker hold captures the previous wait. Later failures share ownership.
    const ownership = (metadata.workerAttention ??= {
      holds: [],
      previousWaitReason: metadata.waitReason,
    });
    if (!ownership.holds.some((hold) => hold.taskId === taskId && hold.attempt === attempt))
      ownership.holds.push({ taskId, attempt });
    metadata.waitReason = triage;
    store.putSharedRun(metadata);
    return { action: 'attention', task: updated };
  });
}

function hasOpenAuthorHold(store: Store, run: CrewRun, metadata: SharedRunRecord): boolean {
  return Boolean(
    metadata.questions?.some((question) => question.status === 'open') ||
    Object.keys(metadata.pactQuestions ?? {}).some(
      (pactId) =>
        store.getCrossCrewPact(run.tenantId, metadata.scopeId, pactId)?.state === 'escalated',
    ),
  );
}

/** Current independent holds may have appeared while worker attention owned the scalar wait. */
function otherTriageHold(
  store: Store,
  run: CrewRun,
  metadata: SharedRunWithWorkerAttention,
  tasks: Task[],
): boolean {
  const restoringAuthor = metadata.workerAttention?.previousWaitReason === author;
  if (
    run.summary?.manualPause === true ||
    (run.state === 'paused' && !(restoringAuthor && metadata.pausedByQuestionId)) ||
    (run.summary?.reason && !(restoringAuthor && run.summary.reason === 'needs_decision')) ||
    (!restoringAuthor && metadata.ownerNeeded) ||
    metadata.reconciliation?.blocked ||
    Object.keys(metadata.reconciliation?.decisions ?? {}).length ||
    tasks.some((task) => task.state === 'failed' || task.state === 'needs_human') ||
    requiresLeaseRecovery(metadata) ||
    ['uncertain', 'blocked'].includes(metadata.projectionState)
  )
    return true;

  if (
    (!restoringAuthor && hasOpenAuthorHold(store, run, metadata)) ||
    effectiveChangeRequests(store.listCrewRecords(run.tenantId, run.id)).some((request) =>
      request.payload.shared === true
        ? ['pending', 'approved', 'queued'].includes(String(request.result.state))
        : ['pending', 'needs_decision'].includes(String(request.result.status)),
    )
  )
    return true;

  if (
    store
      .listCrossCrewDependencies(run.tenantId, metadata.scopeId, { dependentRunId: run.id })
      .some((dependency) => dependency.state === 'upstream_failed') ||
    store.listInput('memberHealth', {
      tenantId: run.tenantId,
      runId: run.id,
      index: 'blocked',
      limit: 1,
    })[0]?.value.failure
  )
    return true;

  // Completed or superseded checks can retain their old escalation timestamps.
  if (
    metadata.coordination?.verificationJobs?.some((job) => {
      if (
        ['passed', 'superseded'].includes(job.state) ||
        job.policyDigest !== metadata.effectiveVerificationPolicy?.policyDigest ||
        !(
          job.state === 'escalated' ||
          job.recovery.waitEscalatedAt ||
          job.recovery.exhaustedEscalatedAt
        )
      )
        return false;
      const target = job.target;
      return target.kind === 'candidate'
        ? tasks.some((task) => task.id === target.taskId && task.attempt === target.workAttempt)
        : target.qaAttempt === (metadata.qaAttempt ?? 0);
    })
  )
    return true;

  return (
    !metadata.deliveryPr &&
    Object.values(metadata.deliveryWriteClaimMetadata ?? {}).some(
      (claim) => !claim.verifiedAt && claim.attempts >= 3,
    )
  );
}

/** Reconcile after an operator retry/amendment; immutable failure history is never removed. */
export function reconcileSharedWorkerAttention(store: Store, input: WorkerAttentionRun): void {
  store.withCrewTransaction(input.tenantId, input.runId, null, () => {
    const run = store.getCrewRun(input.tenantId, input.runId);
    const metadata = store.getSharedRun(input.tenantId, input.runId) as
      SharedRunWithWorkerAttention | undefined;
    const ownership = metadata?.workerAttention;
    if (!run || !metadata || !ownership) return;

    const tasks = store.listTasks(run.id).filter((task) => task.tenantId === input.tenantId);
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const holds = ownership.holds.filter((hold) => {
      const task = byId.get(hold.taskId);
      return (
        task?.attempt === hold.attempt && (task.state === 'failed' || task.state === 'needs_human')
      );
    });
    const changed = holds.length !== ownership.holds.length;
    if (holds.length) {
      // An intervening wait can clear without changing any of the worker holds.
      if ((metadata.waitReason ?? 'none') === 'none') metadata.waitReason = triage;
      else if (!changed) return;
      ownership.holds = holds;
    } else {
      const ownsWait = metadata.waitReason === triage && ownership.previousWaitReason !== triage;
      if (ownsWait && otherTriageHold(store, run, metadata, tasks)) {
        // Keep ownership even with no worker holds: a later operator action can resolve
        // the independent hold without writing a new wait reason of its own.
        if (!changed) return;
        ownership.holds = [];
      } else {
        if (ownsWait) {
          if (ownership.previousWaitReason === author && !hasOpenAuthorHold(store, run, metadata)) {
            // Answer recovery leaves author flags untouched while worker triage owns the wait.
            // Only clear them after both the author hold and independent triage holds resolve.
            metadata.waitReason = 'none';
            metadata.ownerNeeded = false;
          } else {
            metadata.waitReason = ownership.previousWaitReason ?? 'none';
          }
        }
        delete metadata.workerAttention;
      }
    }
    store.putSharedRun(metadata);
  });
}
