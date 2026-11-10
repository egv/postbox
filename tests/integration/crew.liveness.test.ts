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

async function startAndPlan(
  tasks: Array<{ id: string; description: string; dependsOn: string[] }>,
): Promise<{ id: string }> {
  const run = await h.services.crew.start(op, {
    brief: 'x',
    workingContext: { repoPath: '/tmp/live', isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 3, reviewIterationCap: 3 },
  });
  await h.services.crew.submitPlan(caller(member(run.id, 'planner').id), run.id, tasks);
  return run;
}

// The liveness reaper must not kill a crew member that is silently doing real
// work (reading a repo, running tests) within the minutes-scale window — the bug
// that made every working member get reaped ~15s after its last heartbeat.
describe('crew liveness window (reaper does not kill working members)', () => {
  it('does not reap a worker silent for 20s under the default (minutes) window', async () => {
    h = await makeHarness(); // default livenessWindowMs is minutes, not 15s
    const run = await startAndPlan([{ id: 'a', description: 'a', dependsOn: [] }]);
    const worker = member(run.id, 'worker');
    h.services.crew.claimTask(caller(worker.id), run.id); // refreshes presence

    h.clock.advanceMs(20_000); // 20s of silent work — reaped under the old ~15s window
    const { deadActors } = h.services.reaper.sweep();

    expect(deadActors).not.toContain(worker.id);
    expect(member(run.id, 'worker').state).not.toBe('dead');
  });

  it('refreshes presence on each crew tool call, extending liveness past the window', async () => {
    h = await makeHarness({ livenessWindowMs: 10_000 });
    const run = await startAndPlan([
      { id: 'a', description: 'a', dependsOn: [] },
      { id: 'b', description: 'b', dependsOn: [] },
    ]);
    const worker = member(run.id, 'worker');

    h.services.crew.claimTask(caller(worker.id), run.id); // touch @ t0
    h.clock.advanceMs(8_000);
    expect(h.services.reaper.sweep().deadActors).not.toContain(worker.id); // 8s < 10s

    h.services.crew.claimTask(caller(worker.id), run.id); // touch @ t8000 refreshes
    h.clock.advanceMs(8_000); // 16s since t0, but only 8s since the refresh
    expect(h.services.reaper.sweep().deadActors).not.toContain(worker.id);
  });

  it('still reaps a member that is genuinely silent past the window', async () => {
    h = await makeHarness({ livenessWindowMs: 10_000 });
    const run = await startAndPlan([{ id: 'a', description: 'a', dependsOn: [] }]);
    const worker = member(run.id, 'worker');
    h.services.crew.claimTask(caller(worker.id), run.id);

    h.clock.advanceMs(11_000); // past the window with no further activity
    expect(h.services.reaper.sweep().deadActors).toContain(worker.id);
  });
});
