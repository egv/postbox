import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';
import { startLogCapture, stopLogCapture } from '../../src/obs/logger';
import { DEFAULT_TENANT, type Caller, type CrewRole } from '../../src/domain/types';

let h: TestHarness;
afterEach(async () => {
  stopLogCapture();
  await h?.app.close();
});

describe('Observability: lifecycle reconstructable from logs (T073, SC-009)', () => {
  it('threads a correlationId through accepted → delivered → acknowledged', async () => {
    h = await makeHarness();
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');
    const logs = startLogCapture();

    const caller: Caller = { tenantId: DEFAULT_TENANT, actorId: a };
    const sent = h.services.bus.send(caller, { destKind: 'actor', dest: b, body: { x: 1 } });
    h.services.bus.ack({ tenantId: DEFAULT_TENANT, actorId: b }, [sent.messageId]);

    const forCorrelation = logs.filter((l) => l.correlationId === sent.correlationId);
    const messages = forCorrelation.map((l) => l.msg);
    expect(messages).toEqual(
      expect.arrayContaining(['message accepted', 'message delivered to inbox']),
    );
    // Ack is logged under the message id as its correlation handle.
    const ackLogs = logs.filter((l) => l.msg === 'message acknowledged');
    expect(ackLogs.length).toBe(1);
  });

  it('logs a crew run lifecycle (started → complete) under its run id', async () => {
    h = await makeHarness();
    const op: Caller = { tenantId: DEFAULT_TENANT, actorId: 'operator' };
    const logs = startLogCapture();

    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { workerConcurrency: 1, reviewIterationCap: 3 },
    });
    const ids = (r: CrewRole) =>
      h.services.store
        .listCrewMembers(run.id)
        .filter((m) => m.role === r)
        .map((m) => m.id);
    const planner = ids('planner')[0]!;
    await h.services.crew.submitPlan({ tenantId: DEFAULT_TENANT, actorId: planner }, run.id, [
      { id: 'a', description: 'only', dependsOn: [] },
    ]);
    const worker = ids('worker')[0]!;
    const reviewer = ids('reviewer')[0]!;
    const task = h.services.crew.claimTask({ tenantId: DEFAULT_TENANT, actorId: worker }, run.id)!;
    await h.services.crew.reportOutcome(
      { tenantId: DEFAULT_TENANT, actorId: worker },
      run.id,
      task.id,
      'completed',
    );
    await h.services.crew.submitReview(
      { tenantId: DEFAULT_TENANT, actorId: reviewer },
      run.id,
      task.id,
      'SHIP',
      'ok',
    );

    const forRun = logs.filter((l) => l.crewRunId === run.id).map((l) => l.msg);
    expect(forRun).toEqual(
      expect.arrayContaining(['crew run started; spawning planner', 'crew run complete']),
    );
  });
});
