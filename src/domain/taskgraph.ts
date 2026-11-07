import { PostboxError } from './errors';

export interface PlanTask {
  id: string;
  description: string;
  dependsOn: string[];
}

export type TaskState =
  'blocked' | 'ready' | 'claimed' | 'in_progress' | 'completed' | 'failed' | 'needs_human';

export interface TaskLike {
  id: string;
  dependsOn: string[];
  state: TaskState;
}

/** Validate the planner's task graph is a DAG with no dangling deps (FR-019). */
export function validatePlan(tasks: PlanTask[]): void {
  if (tasks.length === 0) throw new PostboxError('INVALID_PLAN', 'plan has no tasks');
  const ids = new Set<string>();
  for (const t of tasks) {
    if (ids.has(t.id)) throw new PostboxError('INVALID_PLAN', `duplicate task id: ${t.id}`);
    ids.add(t.id);
  }
  for (const t of tasks) {
    for (const dep of t.dependsOn) {
      if (!ids.has(dep)) {
        throw new PostboxError('INVALID_PLAN', `task ${t.id} depends on unknown task ${dep}`);
      }
    }
  }
  // Cycle detection (DFS with colors).
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const color = new Map<string, 'white' | 'gray' | 'black'>();
  for (const t of tasks) color.set(t.id, 'white');
  const visit = (id: string): void => {
    color.set(id, 'gray');
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      const c = color.get(dep);
      if (c === 'gray') throw new PostboxError('INVALID_PLAN', `dependency cycle at ${dep}`);
      if (c === 'white') visit(dep);
    }
    color.set(id, 'black');
  };
  for (const t of tasks) if (color.get(t.id) === 'white') visit(t.id);
}

/** True when a task's dependencies are all satisfied (a dependency is satisfied
 *  only when it has reached terminal success, i.e. `completed`/shipped). */
export function depsSatisfied(task: TaskLike, byId: Map<string, TaskLike>): boolean {
  return task.dependsOn.every((d) => byId.get(d)?.state === 'completed');
}

/** The blocked tasks that should now become ready (all deps completed). */
export function readyTaskIds(tasks: TaskLike[]): string[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return tasks.filter((t) => t.state === 'blocked' && depsSatisfied(t, byId)).map((t) => t.id);
}

/** A task is permanently blocked if any dependency failed or needs a human. */
export function isPermanentlyBlocked(task: TaskLike, byId: Map<string, TaskLike>): boolean {
  return task.dependsOn.some((d) => {
    const s = byId.get(d)?.state;
    return s === 'failed' || s === 'needs_human';
  });
}
