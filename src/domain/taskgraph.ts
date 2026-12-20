import { PostboxError } from './errors';
import type { SharedPlanTask } from './shared';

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

/** The runner preflights this same invariant; the coordinator remains authoritative. */
export function sharedInitialPlan(input: SharedPlanTask[]): SharedPlanTask[] {
  const tasks = input.map((task) =>
    input.length === 1
      ? {
          ...task,
          integration: true,
          substantial: task.substantial && Boolean(task.existingIssueId),
        }
      : task,
  );
  validatePlan(
    tasks.map((t) => ({ id: t.key, description: t.description, dependsOn: t.dependsOn })),
  );
  // In a DAG a unique terminal task is transitively dependent on every other task.
  const dependencies = new Set(tasks.flatMap((t) => t.dependsOn));
  const integration = tasks.filter((t) => t.integration);
  if (integration.length !== 1)
    throw new PostboxError('INVALID_PLAN', 'exactly one integration task required');
  if (dependencies.size !== tasks.length - 1 || dependencies.has(integration[0]!.key))
    throw new PostboxError('INVALID_PLAN', 'integration must depend on all tasks');
  if (tasks.some((t) => t.existingIssueId && !t.substantial))
    throw new PostboxError('INVALID_PLAN', 'small tasks remain checklists');
  return tasks;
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

type StepbackGraphAmendment =
  { kind: 'split'; taskId: string; description: string } | { kind: 'followup'; taskId: string };

/** Validate a graph patch without mutating any input. The caller persists the result atomically. */
export function amendTaskGraph(input: {
  runId: string;
  existing: Array<PlanTask & { state: TaskState }>;
  affectedTaskIds: string[];
  tasks: PlanTask[];
  edges: Array<{ taskId: string; dependsOn: string }>;
  stepback?: StepbackGraphAmendment;
}): PlanTask[] {
  const prefix = `${input.runId}:`;
  const existingById = new Map(input.existing.map((task) => [task.id, task]));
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
    const original = existingById.get(edge.taskId);
    if (original) {
      if (
        !affected.has(edge.taskId) ||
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
  for (const id of affected) {
    if (!existingById.has(id)) throw new PostboxError('INVALID_PLAN', 'unknown affected task');
  }
  if (input.stepback) {
    const stepback = input.stepback;
    const original = existingById.get(stepback.taskId);
    if (stepback.kind === 'split') {
      if (original?.state !== 'needs_human')
        throw new PostboxError('CONFLICT', 'Step-Back split requires a parked task');
      const description = stepback.description.trim();
      if (!description)
        throw new PostboxError('INVALID_PLAN', 'Step-Back split requires task scope');
      return tasks.map((task) => (task.id === stepback.taskId ? { ...task, description } : task));
    }
    if (original?.state !== 'completed')
      throw new PostboxError('CONFLICT', 'Step-Back follow-ups require a completed task');
    if (input.tasks.some(({ id }) => !byId.get(id)?.dependsOn.includes(stepback.taskId)))
      throw new PostboxError(
        'INVALID_PLAN',
        'Step-Back follow-ups must depend on their parent task',
      );
    return tasks;
  }
  const reachable = new Set<string>();
  const visit = (id: string): void => {
    if (reachable.has(id)) return;
    reachable.add(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) visit(dep);
  };
  for (const id of affected) visit(id);
  if (input.tasks.some((task) => !reachable.has(task.id)))
    throw new PostboxError('INVALID_PLAN', 'new task is not a prerequisite of an affected task');
  return tasks;
}
