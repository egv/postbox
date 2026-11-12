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
  attempt?: number;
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
export function isCurrentAttemptShipped(
  task: { state: TaskState; attempt: number },
  reviews: ReadonlyArray<{ attempt: number; decision: string }>,
): boolean {
  return (
    task.state === 'completed' &&
    reviews.some((r) => r.attempt === task.attempt && r.decision === 'SHIP')
  );
}

export function depsSatisfied(
  task: TaskLike,
  byId: Map<string, TaskLike>,
  reviews: ReadonlyMap<string, ReadonlyArray<{ attempt: number; decision: string }>>,
): boolean {
  return task.dependsOn.every((d) => {
    const dependency = byId.get(d);
    if (!dependency) return false;
    return isCurrentAttemptShipped(
      { state: dependency.state, attempt: dependency.attempt ?? 0 },
      reviews.get(d) ?? [],
    );
  });
}

/** The blocked tasks whose prerequisites have current-attempt SHIP. */
export function readyTaskIds(
  tasks: TaskLike[],
  reviews: ReadonlyMap<string, ReadonlyArray<{ attempt: number; decision: string }>>,
): string[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return tasks
    .filter((t) => t.state === 'blocked' && depsSatisfied(t, byId, reviews))
    .map((t) => t.id);
}

/** A task is permanently blocked if any dependency failed or needs a human. */
export function isPermanentlyBlocked(task: TaskLike, byId: Map<string, TaskLike>): boolean {
  return task.dependsOn.some((d) => {
    const s = byId.get(d)?.state;
    return s === 'failed' || s === 'needs_human';
  });
}

/** Validate an additive patch without mutating any input. */
export function amendTaskGraph(input: {
  runId: string;
  existing: Array<PlanTask & { state: TaskState }>;
  affectedTaskIds: string[];
  tasks: PlanTask[];
  edges: Array<{ taskId: string; dependsOn: string }>;
}): PlanTask[] {
  const prefix = `${input.runId}:`;
  const existingIds = new Set(input.existing.map((task) => task.id));
  const affected = new Set(input.affectedTaskIds);
  const tasks = [...input.existing, ...input.tasks].map((t) => ({
    id: t.id,
    description: t.description,
    dependsOn: [...t.dependsOn],
  }));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  if (tasks.some((t) => !t.id.startsWith(prefix)))
    throw new PostboxError('INVALID_PLAN', 'cross-run task');
  for (const edge of input.edges) {
    const target = byId.get(edge.taskId);
    if (!target || !byId.has(edge.dependsOn))
      throw new PostboxError('INVALID_PLAN', 'unknown dependency');
    if (existingIds.has(edge.taskId)) {
      const original = input.existing.find((t) => t.id === edge.taskId);
      if (
        !affected.has(edge.taskId) ||
        !original ||
        original.state === 'claimed' ||
        original.state === 'in_progress' ||
        original.state === 'completed'
      )
        throw new PostboxError('CONFLICT', 'ineligible amendment target');
    }
    if (target.dependsOn.includes(edge.dependsOn))
      throw new PostboxError('INVALID_PLAN', 'duplicate dependency');
    target.dependsOn.push(edge.dependsOn);
  }
  for (const task of tasks) {
    if (new Set(task.dependsOn).size !== task.dependsOn.length)
      throw new PostboxError('INVALID_PLAN', 'duplicate dependency');
  }
  validatePlan(tasks);
  const reachable = new Set<string>();
  const visit = (id: string): void => {
    if (reachable.has(id)) return;
    reachable.add(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) visit(dep);
  };
  for (const id of affected) {
    if (!existingIds.has(id)) throw new PostboxError('INVALID_PLAN', 'unknown affected task');
    visit(id);
  }
  if (input.tasks.some((task) => !reachable.has(task.id)))
    throw new PostboxError('INVALID_PLAN', 'new task is not a prerequisite of an affected task');
  return tasks;
}
