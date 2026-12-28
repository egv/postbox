import type { SharedRunRecord, SharedScopeRecord } from '../../domain/shared';
import type { Task } from '../../domain/types';
import type { Store } from '../../store/store';

/** Sequence obligations survive accepted work and apply to its downstream consumers. */
export function blockingCrossCrewDependencies(
  store: Pick<Store, 'listCrossCrewDependencies' | 'listTasks'>,
  metadata: SharedRunRecord,
  scope: SharedScopeRecord,
  task?: Task,
  tasks?: Task[],
) {
  const dependencies = store
    .listCrossCrewDependencies(metadata.tenantId, scope.scopeId, {
      dependentRunId: metadata.runId,
    })
    .filter((dependency) => ['waiting', 'upstream_failed'].includes(dependency.state));
  // QA and delivery consume the whole run, independently of work-stage acceptance.
  if (!task || !dependencies.length) return dependencies;

  const runTasks = tasks ?? store.listTasks(metadata.runId);
  const byId = new Map(runTasks.map((entry) => [entry.id, entry]));
  const ancestors = new Set<string>();
  const pending = [task.id];
  while (pending.length) {
    const taskId = pending.pop()!;
    if (ancestors.has(taskId)) continue;
    ancestors.add(taskId);
    const current = byId.get(taskId);
    if (!current) continue;
    pending.push(
      ...(metadata.taskLabels[taskId]?.integration
        ? runTasks.filter((entry) => entry.id !== taskId).map((entry) => entry.id)
        : current.dependsOn),
    );
  }
  return dependencies.filter(
    (dependency) =>
      dependency.dependentTaskId === undefined || ancestors.has(dependency.dependentTaskId),
  );
}
