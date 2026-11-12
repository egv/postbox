import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';
import type { Caller, CrewRole } from '../../src/domain/types';
import { DEFAULT_TENANT } from '../../src/domain/types';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

function caller(actorId: string): Caller {
  return { tenantId: DEFAULT_TENANT, actorId };
}

function membersByRole(runId: string, role: CrewRole): string[] {
  return h.services.store
    .listCrewMembers(runId)
    .filter((m) => m.role === role)
    .map((m) => m.id);
}

describe('US1: crew run end-to-end (FakeSpawner)', () => {
  it('plans, executes in dependency order within the concurrency cap, reviews to done', async () => {
    h = await makeHarness();
    const op = caller('operator');

    const run = await h.services.crew.start(op, {
      brief: 'Add a /health endpoint with a test',
      workingContext: { repoPath: '/tmp/sample', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3 },
    });

    // Planner spawned.
    const [planner] = membersByRole(run.id, 'planner');
    expect(planner).toBeTruthy();

    // Planner submits a diamond DAG: a -> {b,c} -> d.
    await h.services.crew.submitPlan(caller(planner!), run.id, [
      { id: 'a', description: 'scaffold', dependsOn: [] },
      { id: 'b', description: 'impl', dependsOn: ['a'] },
      { id: 'c', description: 'test', dependsOn: ['a'] },
      { id: 'd', description: 'wire', dependsOn: ['b', 'c'] },
    ]);

    // Elastic spawn (009 FR-005): the diamond's only ready task is 'a', so one
    // worker starts; more spawn as SHIPs unblock 'b'/'c' (see the loop below).
    expect(membersByRole(run.id, 'worker').length).toBe(1);
    expect(membersByRole(run.id, 'reviewer').length).toBe(1);
    const reviewer = membersByRole(run.id, 'reviewer')[0]!;

    // Drive the crew: claim ready tasks, complete, review SHIP, until done.
    // Asserts the concurrency cap and dependency ordering as it goes.
    const seenOrder: string[] = [];
    const reviewed = new Set<string>();
    for (let guard = 0; guard < 50; guard += 1) {
      const detail = h.services.crew.getRunDetail(op, run.id);
      if (detail.run.state === 'done') break;

      // Concurrency cap: never more than 2 claimed at once.
      const claimed = detail.tasks.filter((t) => t.state === 'claimed');
      expect(claimed.length).toBeLessThanOrEqual(2);

      // Try to claim with each worker (respects the cap internally). Re-read the
      // roster each pass so elastically-spawned workers join the drive.
      for (const w of membersByRole(run.id, 'worker')) {
        const task = h.services.crew.claimTask(caller(w), run.id);
        if (task) {
          seenOrder.push(task.id);
          await h.services.crew.reportOutcome(caller(w), run.id, task.id, 'completed');
        }
      }
      // Reviewer ships everything awaiting review.
      for (const t of h.services.crew.getRunDetail(op, run.id).tasks) {
        if (t.state === 'completed' && !reviewed.has(t.id)) {
          await h.services.crew.submitReview(caller(reviewer), run.id, t.id, 'SHIP', 'lgtm');
          reviewed.add(t.id);
        }
      }
    }

    const final = h.services.crew.getRunDetail(op, run.id);
    expect(final.run.state).toBe('done');
    expect(final.tasks.every((t) => t.state === 'completed')).toBe(true);
    // 'd' depends on b and c, so it must be claimed after both.
    expect(seenOrder.indexOf(`${run.id}:d`)).toBeGreaterThan(seenOrder.indexOf(`${run.id}:b`));
    expect(seenOrder.indexOf(`${run.id}:d`)).toBeGreaterThan(seenOrder.indexOf(`${run.id}:c`));
    expect((final.run.summary as { shipped: number }).shipped).toBe(4);
  });

  it('single_wave mode runs one wave then stops without unblocking dependents', async () => {
    h = await makeHarness();
    const op = caller('operator');
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { mode: 'single_wave', workerConcurrency: 3, reviewIterationCap: 3 },
    });
    const planner = membersByRole(run.id, 'planner')[0]!;
    await h.services.crew.submitPlan(caller(planner), run.id, [
      { id: 'a', description: 'first', dependsOn: [] },
      { id: 'b', description: 'second', dependsOn: ['a'] },
    ]);
    const worker = membersByRole(run.id, 'worker')[0]!;
    const reviewer = membersByRole(run.id, 'reviewer')[0]!;

    const t = h.services.crew.claimTask(caller(worker), run.id)!;
    expect(t.id).toBe(`${run.id}:a`);
    await h.services.crew.reportOutcome(caller(worker), run.id, t.id, 'completed');
    await h.services.crew.submitReview(caller(reviewer), run.id, t.id, 'SHIP', 'ok');

    const detail = h.services.crew.getRunDetail(op, run.id);
    expect(detail.run.state).toBe('done');
    // 'b' never unblocked (single wave).
    expect(detail.tasks.find((x) => x.id === `${run.id}:b`)?.state).toBe('blocked');
  });

  it('rejects an invalid plan (cycle) with INVALID_PLAN and fails the run', async () => {
    h = await makeHarness();
    const op = caller('operator');
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
    });
    const planner = membersByRole(run.id, 'planner')[0]!;
    await expect(
      h.services.crew.submitPlan(caller(planner), run.id, [
        { id: 'a', description: '', dependsOn: ['b'] },
        { id: 'b', description: '', dependsOn: ['a'] },
      ]),
    ).rejects.toMatchObject({ code: 'INVALID_PLAN' });
    expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('failed');
  });
});

it('does not release a dependent when only one of two completed prerequisites ships', async () => {
  h = await makeHarness();
  const op = caller('operator');
  const run = await h.services.crew.start(op, {
    brief: 'two gates',
    workingContext: { repoPath: '/tmp/test', isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3 },
  });
  await h.services.crew.submitPlan(caller(membersByRole(run.id, 'planner')[0]!), run.id, [
    { id: 'a', description: 'a' },
    { id: 'b', description: 'b' },
    { id: 'dependent', description: 'dependent', dependsOn: ['a', 'b'] },
  ]);
  const workers = membersByRole(run.id, 'worker');
  const first = h.services.crew.claimTask(caller(workers[0]!), run.id)!;
  const second = h.services.crew.claimTask(caller(workers[1]!), run.id)!;
  await h.services.crew.reportOutcome(caller(workers[0]!), run.id, first.id, 'completed');
  await h.services.crew.reportOutcome(caller(workers[1]!), run.id, second.id, 'completed');
  await h.services.crew.submitReview(
    caller(membersByRole(run.id, 'reviewer')[0]!),
    run.id,
    first.id,
    'SHIP',
    'accepted',
  );
  expect(
    h.services.crew.getRunDetail(op, run.id).tasks.find((t) => t.id.endsWith(':dependent'))?.state,
  ).toBe('blocked');
});
