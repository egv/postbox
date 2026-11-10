import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';
import { DEFAULT_TENANT, type Caller, type CrewMember } from '../../src/domain/types';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

const op: Caller = { tenantId: DEFAULT_TENANT, actorId: 'operator' };
const caller = (actorId: string): Caller => ({ tenantId: DEFAULT_TENANT, actorId });

const member = (runId: string, role: string): CrewMember =>
  h.services.store.listCrewMembers(runId).find((m) => m.role === role)!;
const liveOfRole = (runId: string, role: string): number =>
  h.services.store
    .listCrewMembers(runId)
    .filter((m) => m.role === role && (m.state === 'spawning' || m.state === 'active')).length;
const flush = () => new Promise((r) => setImmediate(r));

async function startAndPlan(
  tasks: Array<{ id: string; description: string; dependsOn: string[] }>,
): Promise<{ id: string }> {
  const run = await h.services.crew.start(op, {
    brief: 'x',
    workingContext: { repoPath: '/tmp/heal', isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 3, reviewIterationCap: 3 },
  });
  await h.services.crew.submitPlan(caller(member(run.id, 'planner').id), run.id, tasks);
  return run;
}

// Feature 011: the crew self-heals — reviewer/worker members that were idle-reaped
// are re-spawned the moment there is pending work for their role.
describe('self-healing roster (011)', () => {
  it('re-spawns a dead reviewer when a task is completed', async () => {
    h = await makeHarness();
    const run = await startAndPlan([{ id: 'a', description: 'a', dependsOn: [] }]);
    // The reviewer is idle-reaped before any task completes.
    h.services.store.updateCrewMember({ ...member(run.id, 'reviewer'), state: 'dead' });
    expect(liveOfRole(run.id, 'reviewer')).toBe(0);

    // A worker completes its task → there is now review work → heal re-spawns a reviewer.
    const worker = member(run.id, 'worker');
    const task = h.services.crew.claimTask(caller(worker.id), run.id)!;
    await h.services.crew.reportOutcome(caller(worker.id), run.id, task.id, 'completed');

    expect(liveOfRole(run.id, 'reviewer')).toBe(1);
  });

  it('does not spawn a second reviewer when one is already live (idempotent)', async () => {
    h = await makeHarness();
    const run = await startAndPlan([{ id: 'a', description: 'a', dependsOn: [] }]);
    const worker = member(run.id, 'worker');
    const task = h.services.crew.claimTask(caller(worker.id), run.id)!;
    await h.services.crew.reportOutcome(caller(worker.id), run.id, task.id, 'completed');
    // The reviewer spawned at plan time is still live → no duplicate.
    expect(liveOfRole(run.id, 'reviewer')).toBe(1);
  });

  it('re-spawns a dead reviewer from the reaper when there is review work', async () => {
    h = await makeHarness();
    const run = await startAndPlan([{ id: 'a', description: 'a', dependsOn: [] }]);
    const worker = member(run.id, 'worker');
    const task = h.services.crew.claimTask(caller(worker.id), run.id)!;
    await h.services.crew.reportOutcome(caller(worker.id), run.id, task.id, 'completed');

    // The live reviewer dies; the reaper hook must re-spawn one (review work remains).
    h.services.crew.handleActorDead(member(run.id, 'reviewer').id, DEFAULT_TENANT);
    await flush(); // the reaper heal is fire-and-forget
    expect(liveOfRole(run.id, 'reviewer')).toBe(1);
  });

  it('re-spawns a worker via the reaper when its claimed task is re-queued', async () => {
    h = await makeHarness();
    const run = await startAndPlan([{ id: 'a', description: 'a', dependsOn: [] }]);
    const worker = member(run.id, 'worker');
    const task = h.services.crew.claimTask(caller(worker.id), run.id)!;

    // The worker dies mid-task: the reaper re-queues the task and heals the roster.
    h.services.crew.handleActorDead(worker.id, DEFAULT_TENANT);
    await flush();
    expect(h.services.store.getTask(DEFAULT_TENANT, task.id)!.state).toBe('ready');
    expect(liveOfRole(run.id, 'worker')).toBeGreaterThanOrEqual(1);
  });

  it("releases a dead member's file reservations so a replacement isn't blocked", async () => {
    h = await makeHarness();
    const run = await startAndPlan([{ id: 'a', description: 'a', dependsOn: [] }]);
    const worker = member(run.id, 'worker');
    h.services.crew.claimTask(caller(worker.id), run.id);
    h.services.reservations.reserve(caller(worker.id), 'src/a.ts', run.id);
    expect(
      h.services.store.getHeldReservationByPath(DEFAULT_TENANT, 'src/a.ts', run.id),
    ).toBeDefined();

    // The worker dies: the reaper frees its reservation (no lingering
    // RESERVATION_CONFLICT for the worker that re-claims the re-queued task).
    h.services.crew.handleActorDead(worker.id, DEFAULT_TENANT);
    expect(
      h.services.store.getHeldReservationByPath(DEFAULT_TENANT, 'src/a.ts', run.id),
    ).toBeUndefined();
  });

  it('a healthy run spawns nothing extra on report', async () => {
    h = await makeHarness();
    const run = await startAndPlan([{ id: 'a', description: 'a', dependsOn: [] }]);
    const before = liveOfRole(run.id, 'reviewer') + liveOfRole(run.id, 'worker');
    const worker = member(run.id, 'worker');
    const task = h.services.crew.claimTask(caller(worker.id), run.id)!;
    await h.services.crew.reportOutcome(caller(worker.id), run.id, task.id, 'completed');
    // One reviewer, workers unchanged — nothing spurious.
    expect(liveOfRole(run.id, 'reviewer')).toBe(1);
    expect(liveOfRole(run.id, 'worker')).toBeLessThanOrEqual(before);
  });
});
