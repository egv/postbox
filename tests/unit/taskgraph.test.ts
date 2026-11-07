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

  it('unblocks a task only when all deps are completed', () => {
    const tasks: TaskLike[] = [
      { id: 'a', dependsOn: [], state: 'completed' },
      { id: 'b', dependsOn: [], state: 'claimed' },
      { id: 'c', dependsOn: ['a', 'b'], state: 'blocked' },
      { id: 'd', dependsOn: ['a'], state: 'blocked' },
    ];
    // c still blocked (b not completed); d ready (a completed).
    expect(readyTaskIds(tasks)).toEqual(['d']);

    tasks[1]!.state = 'completed';
    expect(readyTaskIds(tasks)).toEqual(expect.arrayContaining(['c', 'd']));
  });
});
