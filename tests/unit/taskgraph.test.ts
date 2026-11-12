import { describe, it, expect } from 'vitest';
import {
  validatePlan,
  readyTaskIds,
  type PlanTask,
  type TaskLike,
} from '../../src/domain/taskgraph';
import { PostboxError } from '../../src/domain/errors';

describe('taskgraph (T039)', () => {
  it('accepts a valid DAG', () => {
    const tasks: PlanTask[] = [
      { id: 'a', description: '', dependsOn: [] },
      { id: 'b', description: '', dependsOn: ['a'] },
      { id: 'c', description: '', dependsOn: ['a'] },
      { id: 'd', description: '', dependsOn: ['b', 'c'] },
    ];
    expect(() => validatePlan(tasks)).not.toThrow();
  });

  it('rejects a dangling dependency and a cycle with INVALID_PLAN', () => {
    expect(() => validatePlan([{ id: 'a', description: '', dependsOn: ['ghost'] }])).toThrowError(
      PostboxError,
    );
    const cyclic: PlanTask[] = [
      { id: 'a', description: '', dependsOn: ['b'] },
      { id: 'b', description: '', dependsOn: ['a'] },
    ];
    try {
      validatePlan(cyclic);
      expect.unreachable();
    } catch (e) {
      expect((e as PostboxError).code).toBe('INVALID_PLAN');
    }
  });

  it('unblocks a task only when all deps are shipped', () => {
    const tasks: TaskLike[] = [
      { id: 'a', dependsOn: [], state: 'completed' },
      { id: 'b', dependsOn: [], state: 'claimed' },
      { id: 'c', dependsOn: ['a', 'b'], state: 'blocked' },
      { id: 'd', dependsOn: ['a'], state: 'blocked' },
    ];
    const reviews = new Map([['a', [{ attempt: 0, decision: 'SHIP' }]]]);
    expect(readyTaskIds(tasks, reviews)).toEqual(['d']);

    tasks[1]!.state = 'completed';
    expect(readyTaskIds(tasks, reviews)).toEqual(['d']);
    reviews.set('b', [{ attempt: 0, decision: 'SHIP' }]);
    expect(readyTaskIds(tasks, reviews)).toEqual(expect.arrayContaining(['c', 'd']));
  });
});

describe('current-attempt acceptance', () => {
  it('does not unblock on completion or an older SHIP', async () => {
    const { isCurrentAttemptShipped } = await import('../../src/domain/taskgraph');
    const task = { state: 'completed' as const, attempt: 1 };
    expect(isCurrentAttemptShipped(task, [{ attempt: 0, decision: 'SHIP' }])).toBe(false);
    expect(isCurrentAttemptShipped(task, [])).toBe(false);
    expect(isCurrentAttemptShipped(task, [{ attempt: 1, decision: 'SHIP' }])).toBe(true);
  });
});

it('keeps a dependent blocked when its completed prerequisite is awaiting review', () => {
  const tasks = [
    { id: 'a', dependsOn: [], state: 'completed' as const, attempt: 0 },
    { id: 'b', dependsOn: ['a'], state: 'blocked' as const, attempt: 0 },
  ];
  expect(readyTaskIds(tasks, new Map())).toEqual([]);
});

describe('additive amendment validation', () => {
  it('rejects cycles, missing dependencies, claimed rewrites and unrelated targets', async () => {
    const { amendTaskGraph } = await import('../../src/domain/taskgraph');
    const existing = [
      { id: 'r:a', description: 'A', dependsOn: [], state: 'ready' as const },
      { id: 'r:b', description: 'B', dependsOn: ['r:a'], state: 'claimed' as const },
    ];
    const base = { runId: 'r', existing, affectedTaskIds: ['r:a'], tasks: [], edges: [] };
    expect(() =>
      amendTaskGraph({ ...base, edges: [{ taskId: 'r:a', dependsOn: 'r:b' }] }),
    ).toThrow();
    expect(() =>
      amendTaskGraph({ ...base, edges: [{ taskId: 'r:a', dependsOn: 'other:x' }] }),
    ).toThrow();
    expect(() =>
      amendTaskGraph({
        ...base,
        affectedTaskIds: ['r:b'],
        edges: [{ taskId: 'r:b', dependsOn: 'r:a' }],
      }),
    ).toThrow();
    expect(() =>
      amendTaskGraph({
        ...base,
        affectedTaskIds: [],
        edges: [{ taskId: 'r:a', dependsOn: 'r:b' }],
      }),
    ).toThrow();
    const amended = amendTaskGraph({
      ...base,
      tasks: [{ id: 'r:c', description: 'C', dependsOn: [] }],
      edges: [{ taskId: 'r:a', dependsOn: 'r:c' }],
    });
    expect(amended.find((t) => t.id === 'r:a')?.dependsOn).toEqual(['r:c']);
    expect(existing[0]?.dependsOn).toEqual([]);
  });
});

it('rejects disconnected added work but permits a transitive prerequisite chain', async () => {
  const { amendTaskGraph } = await import('../../src/domain/taskgraph');
  const existing = [
    { id: 'r:original', description: 'original', dependsOn: [], state: 'needs_human' as const },
  ];
  const base = {
    runId: 'r',
    existing,
    affectedTaskIds: ['r:original'],
    tasks: [
      { id: 'r:design', description: 'design', dependsOn: [] },
      { id: 'r:impl', description: 'implementation', dependsOn: ['r:design'] },
    ],
    edges: [],
  };
  expect(() => amendTaskGraph(base)).toThrow(/prerequisite|connected/i);
  expect(() =>
    amendTaskGraph({ ...base, edges: [{ taskId: 'r:original', dependsOn: 'r:design' }] }),
  ).toThrow(/prerequisite|connected/i);
  expect(
    amendTaskGraph({ ...base, edges: [{ taskId: 'r:original', dependsOn: 'r:impl' }] }),
  ).toHaveLength(3);
});
