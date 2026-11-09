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

// Feature 004: the run activity timeline — the data behind the panel's
// conversation view. It must read like a group chat, in order.
describe('crew activity timeline records each transition in order', () => {
  it('captures start → plan → claim → completed → review as human-readable entries', async () => {
    h = await makeHarness();
    const run = await h.services.crew.start(op, {
      brief: 'add two numbers',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { workerConcurrency: 1, reviewIterationCap: 3 },
    });
    const planner = byRole(run.id, 'planner')[0]!;
    await h.services.crew.submitPlan(caller(planner), run.id, [
      { id: 'impl', description: 'write add.js', dependsOn: [] },
    ]);
    const worker = byRole(run.id, 'worker')[0]!;
    const reviewer = byRole(run.id, 'reviewer')[0]!;
    const task = h.services.crew.claimTask(caller(worker), run.id)!;
    await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'completed');
    await h.services.crew.submitReview(caller(reviewer), run.id, task.id, 'SHIP', 'looks good');

    const feed = h.services.crew.listActivity(op, run.id);
    const kinds = feed.map((e) => e.kind);
    // Order preserved: run started first, plan before claim, review last.
    expect(kinds[0]).toBe('run_started');
    expect(kinds.indexOf('plan_submitted')).toBeLessThan(kinds.indexOf('task_claimed'));
    expect(kinds.indexOf('task_claimed')).toBeLessThan(kinds.indexOf('task_completed'));
    expect(kinds.indexOf('task_completed')).toBeLessThan(kinds.indexOf('review'));

    // Entries carry who + a readable sentence + detail where relevant.
    const plan = feed.find((e) => e.kind === 'plan_submitted')!;
    expect(plan.role).toBe('planner');
    expect(plan.summary).toContain('plan of 1 task');
    expect(plan.detail).toContain('write add.js');

    const claim = feed.find((e) => e.kind === 'task_claimed')!;
    expect(claim.role).toBe('worker');
    expect(claim.actorId).toBe(worker);
    expect(claim.summary).toContain('claimed task impl');

    const review = feed.find((e) => e.kind === 'review')!;
    expect(review.role).toBe('reviewer');
    expect(review.summary).toContain('SHIP');
    expect(review.detail).toBe('looks good');

    // Members (planner + worker + reviewer) each recorded a join event.
    expect(feed.filter((e) => e.kind === 'member_joined')).toHaveLength(3);
  });

  it('serves the timeline over HTTP in order', async () => {
    h = await makeHarness();
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
    });
    const res = await h.app.inject({
      method: 'GET',
      url: `/v1/crew/runs/${run.id}/activity`,
      headers: { 'x-postbox-actor': 'operator' },
    });
    expect(res.statusCode).toBe(200);
    const feed = res.json() as Array<{ kind: string; summary: string }>;
    expect(feed[0]?.kind).toBe('run_started');
    expect(feed.some((e) => e.kind === 'member_joined')).toBe(true);
  });
});
