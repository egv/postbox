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
    workingContext: { repoPath: '/tmp/robust', isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 3, reviewIterationCap: 3 },
  });
  await h.services.crew.submitPlan(caller(member(run.id, 'planner').id), run.id, tasks);
  return run;
}

// Feature 016: a failed task must not kill the run; it parks as needs_human and
// the run keeps independent work going (or pauses for a human), and a reported
// task releases its files so a successor isn't blocked.
describe('crew run robustness (016)', () => {
  it('parks a failed task as needs_human and keeps the run alive for siblings', async () => {
    h = await makeHarness();
    const run = await startAndPlan([
      { id: 'a', description: 'a', dependsOn: [] },
      { id: 'b', description: 'b', dependsOn: [] },
    ]);
    const worker = member(run.id, 'worker');
    const t = h.services.crew.claimTask(caller(worker.id), run.id)!;
    await h.services.crew.reportOutcome(caller(worker.id), run.id, t.id, 'failed');

    expect(h.services.store.getTask(DEFAULT_TENANT, t.id)!.state).toBe('needs_human');
    // The sibling is still runnable, so the run keeps executing — it did not die.
    expect(h.services.store.getCrewRun(DEFAULT_TENANT, run.id)!.state).toBe('executing');
  });

  it('pauses (not done) when the only remaining work needs a human', async () => {
    h = await makeHarness();
    const run = await startAndPlan([{ id: 'a', description: 'a', dependsOn: [] }]);
    const worker = member(run.id, 'worker');
    const t = h.services.crew.claimTask(caller(worker.id), run.id)!;
    await h.services.crew.reportOutcome(caller(worker.id), run.id, t.id, 'failed');

    const run2 = h.services.store.getCrewRun(DEFAULT_TENANT, run.id)!;
    expect(run2.state).toBe('paused'); // resumable, not silently "done"
    expect(
      h.services.store
        .listCrewMembers(run.id)
        .every((m) => m.state === 'finished' || m.state === 'dead'),
    ).toBe(true); // members freed from the worker cap
  });

  it("releases the reporting member's reservations so a successor can reserve them", async () => {
    h = await makeHarness();
    const run = await startAndPlan([
      { id: 'a', description: 'a', dependsOn: [] },
      { id: 'b', description: 'b', dependsOn: [] },
    ]);
    const worker = member(run.id, 'worker');
    const t = h.services.crew.claimTask(caller(worker.id), run.id)!;
    h.services.reservations.reserve(caller(worker.id), 'src/x.ts', run.id);
    expect(
      h.services.store.getHeldReservationByPath(DEFAULT_TENANT, 'src/x.ts', run.id),
    ).toBeDefined();

    await h.services.crew.reportOutcome(caller(worker.id), run.id, t.id, 'completed');
    expect(
      h.services.store.getHeldReservationByPath(DEFAULT_TENANT, 'src/x.ts', run.id),
    ).toBeUndefined();
  });
});
