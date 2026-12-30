import type { SharedRunRecord, SharedScopeRecord } from '../../domain/shared';
import type { Task } from '../../domain/types';
import type { Store } from '../../store/store';

/** Completed planning needs explicit operator recovery after a preparation conflict. */
export function peerPreparationNeedsOperator(metadata: SharedRunRecord): boolean {
  return (
    metadata.ownerNeeded === true &&
    metadata.waitReason === 'waiting_on_operator_triage' &&
    Object.keys(metadata.reconciliation?.decisions ?? {}).some(
      (key) => key.startsWith('git-preparation:') || key.startsWith('git-preparation-rework:'),
    )
  );
}

/** Sequence obligations survive accepted work and apply to its downstream consumers. */
export function affectedCrossCrewDependencies(
  store: Pick<Store, 'listCrossCrewDependencies' | 'listTasks'>,
  metadata: SharedRunRecord,
  scope: SharedScopeRecord,
  task?: Task,
  tasks?: Task[],
) {
  const dependencies = store.listCrossCrewDependencies(metadata.tenantId, scope.scopeId, {
    dependentRunId: metadata.runId,
  });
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

/** A satisfied peer is usable only after its exact revision has been verified remotely. */
export function pendingPeerPreparations(
  store: Pick<Store, 'listCrossCrewDependencies' | 'listTasks' | 'getRunGitState'>,
  metadata: SharedRunRecord,
  scope: SharedScopeRecord,
  task?: Task,
  tasks?: Task[],
) {
  const preparations = store.getRunGitState(metadata.tenantId, metadata.runId)?.peerPreparations;
  return affectedCrossCrewDependencies(store, metadata, scope, task, tasks).filter(
    (dependency) =>
      dependency.state === 'satisfied' &&
      dependency.gitMode === 'rebase_onto_peer' &&
      (!dependency.satisfiedSha ||
        !preparations?.some(
          (preparation) =>
            preparation.depId === dependency.depId &&
            preparation.satisfiedSha === dependency.satisfiedSha &&
            preparation.state === 'confirmed' &&
            Boolean(preparation.integratedSha),
        )),
  );
}

export function blockingCrossCrewDependencies(
  store: Pick<Store, 'listCrossCrewDependencies' | 'listTasks' | 'getRunGitState'>,
  metadata: SharedRunRecord,
  scope: SharedScopeRecord,
  task?: Task,
  tasks?: Task[],
  allowUnpreparedPeers = false,
) {
  const blocking = affectedCrossCrewDependencies(store, metadata, scope, task, tasks).filter(
    (dependency) => ['waiting', 'upstream_failed'].includes(dependency.state),
  );
  return allowUnpreparedPeers
    ? blocking
    : [...blocking, ...pendingPeerPreparations(store, metadata, scope, task, tasks)];
}
