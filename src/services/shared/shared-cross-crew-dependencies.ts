import type { CrossCrewDependency } from '../../domain/cross-crew';
import type { SharedRunRecord, SharedScopeRecord } from '../../domain/shared';
import type { Task } from '../../domain/types';
import type { Store } from '../../store/store';

function taskAncestors(metadata: SharedRunRecord, taskId: string, tasks: Task[]) {
  const byId = new Map(tasks.map((entry) => [entry.id, entry]));
  const ancestors = new Set<string>();
  const pending = [taskId];
  while (pending.length) {
    const id = pending.pop()!;
    if (ancestors.has(id)) continue;
    ancestors.add(id);
    const current = byId.get(id);
    if (!current) continue;
    pending.push(
      ...(metadata.taskLabels[id]?.integration
        ? tasks.filter((entry) => entry.id !== id).map((entry) => entry.id)
        : current.dependsOn),
    );
  }
  return ancestors;
}

/** Preparation and ordinary dependency waits consume exactly the same task ancestry. */
export function dependencyAffectsTask(
  dependency: CrossCrewDependency,
  metadata: SharedRunRecord,
  task: Task,
  tasks: Task[],
) {
  return (
    dependency.dependentTaskId === undefined ||
    taskAncestors(metadata, task.id, tasks).has(dependency.dependentTaskId)
  );
}

/** Sequence obligations survive accepted work and apply to its downstream consumers. */
export function blockingCrossCrewDependencies(
  store: Pick<Store, 'listCrossCrewDependencies' | 'listTasks'> &
    Partial<Pick<Store, 'getRunGitState'>>,
  metadata: SharedRunRecord,
  scope: SharedScopeRecord,
  task?: Task,
  tasks?: Task[],
  includePreparation = true,
) {
  const runTasks = task ? (tasks ?? store.listTasks(metadata.runId)) : [];
  return store
    .listCrossCrewDependencies(metadata.tenantId, scope.scopeId, {
      dependentRunId: metadata.runId,
    })
    .filter((dependency) => {
      const preparations = (metadata.gitPreparations ?? []).filter(
        (entry) => entry.dependencyId === dependency.depId,
      );
      const recoveryEntries = task
        ? preparations.filter(
            (entry) => entry.recoveryTaskId === task.id || entry.recoveryTaskIds?.includes(task.id),
          )
        : [];
      const recovery =
        recoveryEntries.find(
          (entry) =>
            entry.satisfiedSha === dependency.satisfiedSha &&
            entry.expectedIntegrationSha ===
              store.getRunGitState?.(metadata.tenantId, metadata.runId)?.integrationSha,
        ) ?? recoveryEntries[0];
      if (task && !recovery && !dependencyAffectsTask(dependency, metadata, task, runTasks))
        return false;
      if (['waiting', 'upstream_failed'].includes(dependency.state)) return true;
      if (
        !includePreparation ||
        dependency.state !== 'satisfied' ||
        dependency.gitMode !== 'rebase_onto_peer'
      )
        return false;
      if (
        preparations.some(
          (entry) =>
            entry.state === 'confirmed' &&
            entry.satisfiedSha === dependency.satisfiedSha &&
            entry.preparedSha,
        )
      )
        return false;
      // Only the conflict's additive repair graph may run before preparation.
      // A changed peer revision or downstream tip revokes this narrow exception.
      if (
        recovery?.state === 'conflict' &&
        recovery.satisfiedSha === dependency.satisfiedSha &&
        recovery.expectedIntegrationSha ===
          store.getRunGitState?.(metadata.tenantId, metadata.runId)?.integrationSha
      )
        return false;
      return true;
    });
}
