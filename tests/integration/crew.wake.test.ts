import { describe, it, expect, afterEach, vi } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';
import { DEFAULT_TENANT, type Caller, type CrewRole } from '../../src/domain/types';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

const op: Caller = { tenantId: DEFAULT_TENANT, actorId: 'operator' };
const caller = (actorId: string): Caller => ({ tenantId: DEFAULT_TENANT, actorId });
const byRole = (runId: string, role: CrewRole): string[] =>
  h.services.store
    .listCrewMembers(runId)
    .filter((m) => m.role === role)
    .map((m) => m.id);
const threadOf = (runId: string, memberId: string): string =>
  h.services.store.listCrewMembers(runId).find((m) => m.id === memberId)!.bbThreadId!;

// T018 / research D8: because bb agents are turn-based, the engine wakes the
// relevant idle member the instant its work becomes available, so the pipeline
// does not stall for a member's poll cadence.
describe('message-wake: the engine wakes the right member at each transition', () => {
  it('wakes the reviewer on a completed task and a worker when a task becomes ready', async () => {
    h = await makeHarness();
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { workerConcurrency: 1, reviewIterationCap: 3 },
    });
    const planner = byRole(run.id, 'planner')[0]!;
    await h.services.crew.submitPlan(caller(planner), run.id, [
      { id: 'a', description: 'impl', dependsOn: [] },
      { id: 'b', description: 'test', dependsOn: ['a'] },
    ]);

    const worker = byRole(run.id, 'worker')[0]!;
    const reviewer = byRole(run.id, 'reviewer')[0]!;
    const reviewerThread = threadOf(run.id, reviewer);
    const workerThread = threadOf(run.id, worker);

    // Worker completes task `a` → the reviewer must be woken to review it.
    const taskA = h.services.crew.claimTask(caller(worker), run.id)!;
    h.waker.wakes.length = 0;
    await h.services.crew.reportOutcome(caller(worker), run.id, taskA.id, 'completed');
    expect(h.waker.wakes.map((w) => w.bbThreadId)).toContain(reviewerThread);

    // Reviewer SHIPs `a` → dependent `b` becomes ready → a worker must be woken.
    h.waker.wakes.length = 0;
    await h.services.crew.submitReview(caller(reviewer), run.id, taskA.id, 'SHIP', 'lgtm');
    expect(h.waker.wakes.map((w) => w.bbThreadId)).toContain(workerThread);
  });

  it('queues completion cues so a second review survives the first reviewer turn', async () => {
    h = await makeHarness();
    const { crew } = h.services;
    const run = await crew.start(op, {
      brief: 'parallel tasks',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { workerConcurrency: 2, reviewIterationCap: 3 },
    });
    await crew.submitPlan(caller(byRole(run.id, 'planner')[0]!), run.id, [
      { id: 'a', description: 'first' },
      { id: 'b', description: 'second' },
    ]);
    const reviewer = byRole(run.id, 'reviewer')[0]!;
    const thread = threadOf(run.id, reviewer);
    const wake = vi.spyOn(h.waker, 'wake');
    const tasks = byRole(run.id, 'worker').map((id) => crew.claimTask(caller(id), run.id)!);
    expect(tasks).toHaveLength(2);
    for (const task of tasks)
      await crew.reportOutcome(caller(task.claimedBy!), run.id, task.id, 'completed');
    const cues = () => wake.mock.calls.filter(([target]) => target === thread);
    expect(cues()).toEqual([
      [thread, expect.stringContaining('crew_status'), 'queue'],
      [thread, expect.stringContaining('crew_status'), 'queue'],
    ]);
    await crew.submitReview(caller(reviewer), run.id, tasks[0]!.id, 'SHIP', 'first reviewed', 0);
    expect(
      crew
        .getRunDetail(op, run.id)
        .tasks.filter((t) => t.awaitingReview)
        .map((t) => t.id),
    ).toEqual([tasks[1]!.id]);
    await crew.submitReview(caller(reviewer), run.id, tasks[1]!.id, 'SHIP', 'second reviewed', 0);
    expect(crew.getRunDetail(op, run.id).run.state).toBe('done');
    expect(cues()).toHaveLength(2);
  });

  it('does not wake anyone for a non-autonomous run', async () => {
    h = await makeHarness();
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { mode: 'single_wave', workerConcurrency: 1 },
    });
    const planner = byRole(run.id, 'planner')[0]!;
    await h.services.crew.submitPlan(caller(planner), run.id, [
      { id: 'a', description: 'impl', dependsOn: [] },
    ]);
    const worker = byRole(run.id, 'worker')[0]!;
    const taskA = h.services.crew.claimTask(caller(worker), run.id)!;
    h.waker.wakes.length = 0;
    await h.services.crew.reportOutcome(caller(worker), run.id, taskA.id, 'completed');
    expect(h.waker.wakes).toHaveLength(0);
  });
});
