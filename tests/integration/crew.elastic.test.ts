import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';
import { DEFAULT_TENANT, type Caller } from '../../src/domain/types';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

const op: Caller = { tenantId: DEFAULT_TENANT, actorId: 'operator' };
const caller = (actorId: string): Caller => ({ tenantId: DEFAULT_TENANT, actorId });

/** Live (spawning/active) built-in worker members of a run. */
function liveWorkers(runId: string): number {
  return h.services.store
    .listCrewMembers(runId)
    .filter((m) => m.role === 'worker' && (m.state === 'spawning' || m.state === 'active')).length;
}

/** N independent ready tasks (no deps). */
function independentTasks(
  n: number,
): Array<{ id: string; description: string; dependsOn: never[] }> {
  return Array.from({ length: n }, (_, i) => ({
    id: `t${i}`,
    description: `task ${i}`,
    dependsOn: [],
  }));
}

describe('elastic worker spawn (009 FR-005/FR-006/FR-007)', () => {
  it('fans out to min(ready, effective max) for N independent ready tasks', async () => {
    h = await makeHarness();
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/a', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 3, reviewIterationCap: 3 },
    });
    const planner = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!.id;
    // 5 independent ready tasks, cap 3 → exactly 3 workers.
    await h.services.crew.submitPlan(caller(planner), run.id, independentTasks(5));
    expect(liveWorkers(run.id)).toBe(3);
  });

  it('a fully chained plan stays sequential (one worker)', async () => {
    h = await makeHarness();
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/b', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 5, reviewIterationCap: 3 },
    });
    const planner = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!.id;
    // a → b → c: only 'a' is ready, so a single worker starts despite cap 5.
    await h.services.crew.submitPlan(caller(planner), run.id, [
      { id: 'a', description: 'a', dependsOn: [] },
      { id: 'b', description: 'b', dependsOn: ['a'] },
      { id: 'c', description: 'c', dependsOn: ['b'] },
    ]);
    expect(liveWorkers(run.id)).toBe(1);
  });

  // Note: the per-project worker cap now comes from the repo's `.postbox/crew.yaml`
  // (feature 010 FR-005), not the DB per-project store — see
  // crew.file-config.test.ts for the file-driven cap + precedence cases. The run
  // override and global-cap behavior below are orthogonal and unchanged.

  it('a run with no project overrides behaves exactly as today (default cap 4)', async () => {
    h = await makeHarness(); // POSTBOX_PROJECT_MAX_WORKERS default 4
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/default', isolation: 'shared' },
      config: { mode: 'autonomous', reviewIterationCap: 3 },
    });
    expect(run.config.workerConcurrency).toBe(4);
    const planner = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!.id;
    await h.services.crew.submitPlan(caller(planner), run.id, independentTasks(10));
    expect(liveWorkers(run.id)).toBe(4);
  });

  it('the global hard cap bounds total live workers across TWO concurrent runs', async () => {
    // POSTBOX_MAX_WORKERS = 5 across the whole engine; per-run caps are generous
    // so only the global cap can bite. Both runs have ample independent work.
    h = await makeHarness({ maxWorkers: 5 });
    const runA = await h.services.crew.start(op, {
      brief: 'A',
      workingContext: { repoPath: '/tmp/runA', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 10, reviewIterationCap: 3 },
    });
    const runB = await h.services.crew.start(op, {
      brief: 'B',
      workingContext: { repoPath: '/tmp/runB', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 10, reviewIterationCap: 3 },
    });
    const plannerA = h.services.store
      .listCrewMembers(runA.id)
      .find((m) => m.role === 'planner')!.id;
    const plannerB = h.services.store
      .listCrewMembers(runB.id)
      .find((m) => m.role === 'planner')!.id;

    await h.services.crew.submitPlan(caller(plannerA), runA.id, independentTasks(8));
    await h.services.crew.submitPlan(caller(plannerB), runB.id, independentTasks(8));

    // FR-007: total live WORKERS across BOTH runs never exceeds the global cap.
    // (Reviewers/planners are not worker-capped, but worker fan-out stops the
    // moment the global live-crew headroom is exhausted, so workers stay bounded.)
    const totalWorkers = liveWorkers(runA.id) + liveWorkers(runB.id);
    expect(totalWorkers).toBeLessThanOrEqual(5);
    // Without the global cap each run would have spawned 8; the cap bit hard.
    expect(totalWorkers).toBeLessThan(16);
    // The first run that reached submitPlan got to fan out within the headroom.
    expect(liveWorkers(runA.id)).toBeGreaterThan(0);
  });

  it('a completed run finishes its members so they free the global cap (FR-007)', async () => {
    h = await makeHarness();
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/done', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 4, reviewIterationCap: 3 },
    });
    const member = (role: string) =>
      h.services.store.listCrewMembers(run.id).find((m) => m.role === role)!.id;
    await h.services.crew.submitPlan(caller(member('planner')), run.id, independentTasks(1));
    const task = h.services.crew.claimTask(caller(member('worker')), run.id)!;
    await h.services.crew.reportOutcome(caller(member('worker')), run.id, task.id, 'completed');
    await h.services.crew.submitReview(caller(member('reviewer')), run.id, task.id, 'SHIP', 'ok');

    // The run is done, and every member is finished — none still counts as live,
    // so stale members of past runs cannot exhaust POSTBOX_MAX_WORKERS.
    expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('done');
    expect(liveWorkers(run.id)).toBe(0);
    expect(h.services.store.listCrewMembers(run.id).every((m) => m.state === 'finished')).toBe(
      true,
    );
  });

  it('elastically spawns more workers as a SHIP unblocks dependents', async () => {
    h = await makeHarness();
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/unblock', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 3, reviewIterationCap: 3 },
    });
    const planner = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!.id;
    // a → {b, c}: only 'a' ready at first → 1 worker.
    await h.services.crew.submitPlan(caller(planner), run.id, [
      { id: 'a', description: 'a', dependsOn: [] },
      { id: 'b', description: 'b', dependsOn: ['a'] },
      { id: 'c', description: 'c', dependsOn: ['a'] },
    ]);
    expect(liveWorkers(run.id)).toBe(1);

    const worker = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'worker')!.id;
    const reviewer = h.services.store
      .listCrewMembers(run.id)
      .find((m) => m.role === 'reviewer')!.id;
    const a = h.services.crew.claimTask(caller(worker), run.id)!;
    await h.services.crew.reportOutcome(caller(worker), run.id, a.id, 'completed');
    // SHIP 'a' frees b and c (two ready) → a second worker spawns (cap 3).
    await h.services.crew.submitReview(caller(reviewer), run.id, a.id, 'SHIP', 'ok');
    expect(liveWorkers(run.id)).toBe(2);
  });
});

describe('live global member limit', () => {
  it('starts waiting workers after raising the cap and rejects an invalid limit', async () => {
    h = await makeHarness({ maxWorkers: 2 });
    const run = await h.services.crew.start(op, {
      brief: 'live-cap',
      workingContext: { repoPath: '/tmp/live-cap', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 3, reviewIterationCap: 3 },
    });
    const planner = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!.id;
    await h.services.crew.submitPlan(caller(planner), run.id, independentTasks(3));
    expect(liveWorkers(run.id)).toBe(0);
    await expect(h.services.crew.setGlobalMemberLimit(DEFAULT_TENANT, 0)).rejects.toThrow();
    expect(liveWorkers(run.id)).toBe(0);
    await h.services.crew.setGlobalMemberLimit(DEFAULT_TENANT, 4);
    expect(liveWorkers(run.id)).toBe(2);
    expect(h.services.store.countLiveCrewWorkers(DEFAULT_TENANT)).toBe(4);
  });
});
