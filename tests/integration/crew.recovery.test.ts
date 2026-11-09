import { describe, it, expect, afterEach } from 'vitest';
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

async function startWithPlan() {
  const run = await h.services.crew.start(op, {
    brief: 'x',
    workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
    config: { workerConcurrency: 2, reviewIterationCap: 3 },
  });
  const planner = byRole(run.id, 'planner')[0]!;
  await h.services.crew.submitPlan(caller(planner), run.id, [
    { id: 'a', description: 'one', dependsOn: [] },
    { id: 'b', description: 'two', dependsOn: [] },
  ]);
  return run;
}

describe('US1: crew recovery, cancel, pause (FR-018/024/025, SC-010)', () => {
  it('cancel brings in-flight work to a safe stop (0 claimed, 0 held reservations)', async () => {
    h = await makeHarness();
    const run = await startWithPlan();
    const worker = byRole(run.id, 'worker')[0]!;
    const task = h.services.crew.claimTask(caller(worker), run.id)!;
    // Worker holds a reservation while working.
    h.services.reservations.reserve(caller(worker), 'src/a.ts', run.id);
    expect(task.state).toBe('claimed');

    h.services.crew.cancel(op, run.id);

    const detail = h.services.crew.getRunDetail(op, run.id);
    expect(detail.run.state).toBe('stopped');
    expect(detail.tasks.filter((t) => t.state === 'claimed')).toHaveLength(0);
    expect(h.services.store.listHeldReservations(DEFAULT_TENANT)).toHaveLength(0);
  });

  it("re-queues a dead worker's claimed task via the reaper (FR-025)", async () => {
    h = await makeHarness({ heartbeatIntervalMs: 1000, missedHeartbeatsThreshold: 3 });
    const run = await startWithPlan();
    const worker = byRole(run.id, 'worker')[0]!;
    // Worker joins (heartbeat) and claims a task.
    h.services.presence.heartbeat(caller(worker), 'working');
    const task = h.services.crew.claimTask(caller(worker), run.id)!;
    expect(task.state).toBe('claimed');

    // Worker dies: advance past liveness window and reap.
    h.clock.advanceMs(5000);
    h.services.reaper.sweep();

    const reclaimed = h.services.store.getTask(DEFAULT_TENANT, task.id)!;
    expect(reclaimed.state).toBe('ready');
    expect(reclaimed.claimedBy).toBeNull();
  });

  it('reports a crew member that never joins within the spawn timeout (FR-018)', async () => {
    h = await makeHarness({ spawnJoinTimeoutMs: 1000 });
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
    });
    // Planner never submits a plan; advance past the spawn-join timeout.
    h.clock.advanceMs(2000);
    const { deadMembers } = h.services.crew.checkSpawnTimeouts(op, run.id);
    expect(deadMembers.length).toBe(1);
    expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('failed');
  });

  it('pause stops new-wave dispatch; resume continues (FR-024)', async () => {
    h = await makeHarness();
    const run = await startWithPlan();
    const worker = byRole(run.id, 'worker')[0]!;

    h.services.crew.pause(op, run.id);
    expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('paused');
    expect(h.services.crew.claimTask(caller(worker), run.id)).toBeNull();

    await h.services.crew.resume(op, run.id);
    expect(h.services.crew.claimTask(caller(worker), run.id)).not.toBeNull();
  });
});
