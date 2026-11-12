import { afterEach, expect, it } from 'vitest';
import { crewTools } from '../../src/mcp/tools/crew';
import { makeHarness, type TestHarness } from '../helpers';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});
const operator = { tenantId: 'default', actorId: 'operator' };
async function prepare() {
  h = await makeHarness();
  const run = await h.services.crew.start(operator, {
    brief: 'transport',
    workingContext: { repoPath: '/tmp/transport-024' },
  });
  const member = (role: string) =>
    h.services.store.listCrewMembers(run.id).find((m) => m.role === role)!;
  await h.services.crew.submitPlan({ ...operator, actorId: member('planner').id }, run.id, [
    { id: 'a', description: 'a' },
    { id: 'b', description: 'b', dependsOn: ['a'] },
  ]);
  const task = h.services.crew.claimTask({ ...operator, actorId: member('worker').id }, run.id)!;
  return { run, member, task };
}

it('MCP preserves explicit outcome/review attempt identity through the same service', async () => {
  const { run, member, task } = await prepare();
  const outcome = crewTools.find((t) => t.name === 'postbox_crew_report_outcome')!;
  const worker = { ...operator, actorId: member('worker').id };
  await expect(
    outcome.handler(h.services, worker, {
      crewRunId: run.id,
      taskId: task.id,
      outcome: 'completed',
      expectedAttempt: 99,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(h.services.store.getTask('default', task.id)!.state).toBe('claimed');
  await outcome.handler(h.services, worker, {
    crewRunId: run.id,
    taskId: task.id,
    outcome: 'completed',
    expectedAttempt: task.attempt,
  });
  const review = crewTools.find((t) => t.name === 'postbox_crew_submit_review')!;
  await expect(
    Promise.resolve().then(() =>
      review.handler(
        h.services,
        { ...operator, actorId: member('reviewer').id },
        {
          crewRunId: run.id,
          taskId: task.id,
          decision: 'SHIP',
          feedback: 'review',
          expectedAttempt: 99,
        },
      ),
    ),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(h.services.store.listReviewsForTask(task.id)).toHaveLength(0);
});

it('MCP retains retry identity and replays an uncertain response without another attempt', async () => {
  const { run, member, task } = await prepare();
  await h.services.crew.reportOutcome(
    { ...operator, actorId: member('worker').id },
    run.id,
    task.id,
    'failed',
  );
  const tool = crewTools.find((t) => t.name === 'postbox_crew_retry_task')!;
  const body = {
    crewRunId: run.id,
    taskId: task.id,
    guidance: 'retry',
    key: 'one',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
  };
  const first = await tool.handler(h.services, operator, body);
  const second = await tool.handler(h.services, operator, body);
  expect(second).toEqual(first);
  expect(h.services.store.getTask('default', task.id)!.attempt).toBe(task.attempt + 1);
});
