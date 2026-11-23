import { newId } from '../domain/ids';
import { DEFAULT_TENANT } from '../domain/types';
import type { SqliteStore } from '../store/sqlite/sqlite-store';

export interface ReviewReopen {
  projectId: string;
  threadId: string;
  runId: string;
  taskKey: string;
  attempt: number;
  reason: string;
}

/** Private embedded operator path, not a crew tool or a local-header HTTP route. */
export function reopenReviewed(store: SqliteStore, request: ReviewReopen): void {
  reopenParkedTask(store, request, null);
}

export interface WorkerDecision extends ReviewReopen {
  failureId: string;
}

/** Separate operator action for a first, unreviewed worker refusal after a human decision. */
export function resolveWorkerDecision(store: SqliteStore, request: WorkerDecision): void {
  if (request.attempt !== 0 || !/^[A-Z0-9]{26}$/.test(request.failureId))
    throw new Error('Requires a first-attempt worker failure event');
  reopenParkedTask(store, request, request.failureId);
}

function reopenParkedTask(
  store: SqliteStore,
  request: ReviewReopen,
  failureId: string | null,
): void {
  const { projectId, threadId, runId, taskKey, attempt } = request;
  const reason = request.reason.trim();
  if (
    !threadId ||
    !projectId ||
    !reason ||
    reason.length > 2000 ||
    !Number.isSafeInteger(attempt) ||
    attempt < (failureId === null ? 1 : 0)
  )
    throw new Error('Invalid operator context, attempt or reason');
  store.withImmediateTransaction(() => {
    const run = store.getCrewRun(DEFAULT_TENANT, runId);
    if (
      !run ||
      run.workingContext.bbProject !== projectId ||
      store.getCrewMemberByThreadId(DEFAULT_TENANT, threadId)
    )
      throw new Error('Requires a non-member operator thread in the run project');
    if (
      run.state !== 'paused' ||
      run.summary?.reason !== 'needs_human' ||
      run.config.mode !== 'autonomous'
    )
      throw new Error('Run is not paused for a human decision');
    const tasks = store.listTasks(runId);
    const task = tasks.find((t) => t.id === `${runId}:${taskKey}`);
    if (
      !task ||
      task.state !== 'needs_human' ||
      task.attempt !== attempt ||
      (failureId === null && attempt < run.config.reviewIterationCap)
    )
      throw new Error('Task is not parked at the expected attempt');
    const reviews = store.listReviewsForTask(task.id);
    const history = store.listCrewActivity(runId);
    if (failureId !== null) {
      const last = history.filter((e) => e.taskId === task.id).at(-1);
      if (
        reviews.length ||
        !last ||
        last.kind !== 'task_failed' ||
        last.id !== failureId ||
        last.role !== 'worker' ||
        !last.actorId ||
        last.actorId !== task.claimedBy
      )
        throw new Error('No matching unreviewed worker refusal');
    } else if (
      !reviews.some((r) => r.attempt === attempt - 1 && r.decision === 'NEEDS_WORK') ||
      reviews.some((r) => r.attempt >= attempt || r.decision === 'SHIP')
    )
      throw new Error('No qualifying independent review');
    const shipped = new Set(
      tasks
        .filter(
          (t) =>
            t.state === 'completed' &&
            store
              .listReviewsForTask(t.id)
              .some((r) => r.attempt === t.attempt && r.decision === 'SHIP'),
        )
        .map((t) => t.id),
    );
    if (
      tasks.some(
        (t) =>
          ['ready', 'claimed', 'in_progress'].includes(t.state) ||
          (t.state === 'completed' && !shipped.has(t.id)),
      ) ||
      task.dependsOn.some((id) => !shipped.has(id))
    )
      throw new Error('Other work is runnable or a prerequisite is unshipped');
    const summary =
      failureId === null
        ? `reopened ${taskKey} for attempt ${attempt}`
        : `resolved worker refusal ${failureId} for ${taskKey}`;
    if (
      history.some(
        (e) => e.kind === 'task_reopened' && e.taskId === task.id && e.summary === summary,
      )
    )
      throw new Error('This authorization was already consumed');
    const now = new Date().toISOString();
    store.updateTask({
      ...task,
      state: 'ready',
      claimedBy: null,
      updatedAt: now,
      description: `${task.description}\n\nOperator scope for attempt ${attempt}: ${reason}`,
    });
    store.insertCrewActivity({
      id: newId(),
      tenantId: DEFAULT_TENANT,
      crewRunId: runId,
      kind: 'task_reopened',
      role: 'operator',
      actorId: threadId,
      taskId: task.id,
      summary,
      detail: reason,
      createdAt: now,
    });
  });
}
