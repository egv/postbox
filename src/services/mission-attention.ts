import { effectiveChangeRequests } from '../domain/change-requests';
import { exhausted } from '../domain/crew-input';
import type { SharedBlocker, SharedRunRecord } from '../domain/shared';
import type { CrewChangeRecord, CrewRun, Task } from '../domain/types';
import type { BoardAttention } from '../domain/wave1-types';
import type { Store } from '../store/store';

const priority = { needsAuthor: 0, overdue: 1, needsSupervisor: 2, deferred: 3 };
const approval: BoardAttention = { kind: 'needsAuthor', reason: 'approval' };

/** A bounded summary, even for many parked tasks. Do not copy private input or routing fields. */
function add(list: BoardAttention[], item: BoardAttention) {
  const index = list.findIndex((x) => x.kind === item.kind && x.reason === item.reason);
  if (index < 0) {
    list.push(item);
    list.sort((a, b) => priority[a.kind] - priority[b.kind]);
  } else if (item.deferredUntil && item.deferredUntil < (list[index]?.deferredUntil ?? '')) {
    list[index] = item;
  }
}

export function projectAttention(
  store: Store,
  run: CrewRun,
  shared: SharedRunRecord | undefined,
  tasks: Task[],
  shipped: ReadonlySet<string>,
  records: CrewChangeRecord[],
  now: number,
) {
  const indicators: BoardAttention[] = [];
  const byTask = new Map<string, BoardAttention[]>();
  const result = { indicators, byTask };
  if (['done', 'stopped', 'failed'].includes(run.state)) return result;
  const current = new Map(tasks.filter((t) => !shipped.has(t.id)).map((t) => [t.id, t]));
  function record(item: BoardAttention, taskId?: string) {
    if (taskId !== undefined) {
      if (!current.has(taskId)) return;
      const list = byTask.get(taskId) ?? [];
      add(list, item);
      byTask.set(taskId, list);
    }
    add(indicators, item);
  }
  const scope = { tenantId: run.tenantId, runId: run.id };
  const holds = store
    .listInput('question', scope)
    .map((row) => row.value)
    .filter(
      ({ question: q }) => q.state === 'waiting_owner' && q.holdActive && q.recipient === 'current',
    );
  if (holds.length) {
    // The question holds a reference captured before sends. Only the durable duty tracks exhaustion/rearm.
    const keys = holds.flatMap(({ duties }) => (duties.question ? [duties.question.eventId] : []));
    const duties = new Map(
      store.listInput('duty', { ...scope, keys }).map((row) => [row.key, row.value]),
    );
    for (const { question: q, duties: refs, completionActor } of holds) {
      let taskId: string | undefined;
      if (q.scope.phase === 'planning') {
        if (run.state !== 'planning' || tasks.length) continue;
      } else {
        taskId = q.scope.taskId;
        const task = current.get(taskId);
        if (!task || task.attempt !== q.scope.attempt) continue;
        if (
          q.scope.phase === 'worker'
            ? task.state !== 'claimed' || task.claimedBy !== q.askerActorId
            : task.state !== 'completed' || task.claimedBy !== completionActor
        )
          continue;
      }
      const duty = refs.question && (duties.get(refs.question.eventId) ?? refs.question);
      if (duty && (duty.closed || duty.kind !== 'question' || duty.itemId !== q.itemId)) continue;
      const until = duty?.deferredUntil ?? (duty?.rearmed ? 0 : Date.parse(q.deferredUntil ?? ''));
      const reason = q.category;
      if (until > now)
        record({ kind: 'deferred', reason, deferredUntil: new Date(until).toISOString() }, taskId);
      else if (duty && exhausted(duty)) record({ kind: 'overdue', reason }, taskId);
      else
        record(
          { kind: reason === 'technical' ? 'needsSupervisor' : 'needsAuthor', reason },
          taskId,
        );
    }
  }

  const explicit = run.summary?.ownerNeeded;
  const requests = effectiveChangeRequests(records);
  const blockers = new Map(
    records.filter((r) => r.kind === 'blocker').map((r) => [r.key, r.payload]),
  );
  // Shared pending prerequisites can be integrated by the coordinator without human approval.
  for (const { payload, result } of requests) {
    const blocker =
      typeof payload.blockerId === 'string' ? blockers.get(payload.blockerId) : undefined;
    if (
      typeof blocker?.taskId === 'string' &&
      current.get(blocker.taskId)?.attempt !== blocker.attempt
    )
      continue;
    const sharedBlocker = payload.shared === true ? (payload.blocker as SharedBlocker) : undefined;
    const affected =
      sharedBlocker?.affectedTaskIds ?? payload.affectedTaskIds ?? result.affectedTaskIds;
    const ids = Array.isArray(affected)
      ? affected.filter((id): id is string => typeof id === 'string')
      : [];
    if (payload.shared === true ? result.state !== 'pending' : result.status !== 'needs_decision')
      continue;
    if (
      blocker?.kind === 'execution_failure' ||
      sharedBlocker?.classification === 'execution_failure'
    )
      continue;
    const item: BoardAttention =
      sharedBlocker?.classification === 'in_scope_prerequisite'
        ? { kind: 'needsSupervisor', reason: 'technical' }
        : approval;
    if (explicit === false && item.kind === 'needsAuthor') continue;
    if (!ids.length) record(item);
    for (const id of ids) record(item, id);
  }
  if (explicit !== false) {
    for (const { taskId, attempt, blocker } of shared?.coordination?.outcomes ?? []) {
      if (
        current.get(taskId)?.state === 'failed' &&
        current.get(taskId)?.attempt === attempt &&
        (blocker?.classification === 'owner_decision' ||
          blocker?.classification === 'authority_decision')
      )
        record(approval, taskId);
    }
    const reason = run.summary?.reason;
    if (
      explicit === true ||
      (shared?.ownerNeeded && shared.waitReason === 'waiting_on_github_author') ||
      reason === 'owner_decision' ||
      reason === 'intake_gate' ||
      (reason === 'needs_decision' && !requests.length && !holds.length)
    ) {
      if (!indicators.length)
        for (const task of current.values())
          if (task.state === 'needs_human') record(approval, task.id);
      record(approval);
    }
  }
  return result;
}
