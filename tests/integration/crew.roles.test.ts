import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';
import { DEFAULT_TENANT, type Caller, type RoleDefinition } from '../../src/domain/types';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

function caller(actorId: string): Caller {
  return { tenantId: DEFAULT_TENANT, actorId };
}

/** Member actor ids whose role key equals `roleKey` (built-in or custom). */
function membersByRoleKey(runId: string, roleKey: string): string[] {
  return h.services.store
    .listCrewMembers(runId)
    .filter((m) => m.role === roleKey)
    .map((m) => m.id);
}

const customRole = (over: Partial<RoleDefinition>): RoleDefinition => ({
  key: 'doc-writer',
  label: 'Doc Writer',
  kind: 'worker',
  description: 'writes docs',
  prompt: 'do the docs',
  model: null,
  tags: [],
  ...over,
});

describe('role-matched claiming + roster spawning (006 FR-005)', () => {
  it('spawns the configured roster: default worker pool, each requested custom worker, every reviewer-kind role', async () => {
    h = await makeHarness();
    const op = caller('operator');
    h.services.crewRoles.upsert(DEFAULT_TENANT, customRole({ key: 'doc-writer', kind: 'worker' }));
    h.services.crewRoles.upsert(
      DEFAULT_TENANT,
      customRole({ key: 'sec-reviewer', kind: 'reviewer', description: 'audits security' }),
    );

    const run = await h.services.crew.start(op, {
      brief: 'ship it',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3 },
    });
    const planner = membersByRoleKey(run.id, 'planner')[0]!;
    await h.services.crew.submitPlan(caller(planner), run.id, [
      { id: 'code', description: 'write code', dependsOn: [] },
      { id: 'docs', description: 'write docs', dependsOn: [], role: 'doc-writer' },
    ]);

    // Elastic spawn (009 FR-005): one ready untagged task → one built-in worker.
    expect(membersByRoleKey(run.id, 'worker').length).toBe(1);
    // One ready doc-writer task → one member of that custom worker role.
    expect(membersByRoleKey(run.id, 'doc-writer').length).toBe(1);
    // Every reviewer-kind role is spawned, even with no task tagged for it.
    expect(membersByRoleKey(run.id, 'reviewer').length).toBe(1);
    expect(membersByRoleKey(run.id, 'sec-reviewer').length).toBe(1);
  });

  it('a reviewer-kind role is spawned even when no task requests it; an unrequested worker role is not', async () => {
    h = await makeHarness();
    const op = caller('operator');
    h.services.crewRoles.upsert(DEFAULT_TENANT, customRole({ key: 'doc-writer', kind: 'worker' }));
    h.services.crewRoles.upsert(
      DEFAULT_TENANT,
      customRole({ key: 'sec-reviewer', kind: 'reviewer' }),
    );

    const run = await h.services.crew.start(op, {
      brief: 'b',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3 },
    });
    const planner = membersByRoleKey(run.id, 'planner')[0]!;
    await h.services.crew.submitPlan(caller(planner), run.id, [
      { id: 'only', description: 'plain task', dependsOn: [] },
    ]);

    expect(membersByRoleKey(run.id, 'sec-reviewer').length).toBe(1); // reviewer: always
    expect(membersByRoleKey(run.id, 'doc-writer').length).toBe(0); // worker: only if requested
  });

  it('a built-in worker claims only untagged tasks; a custom-role worker claims only its tagged tasks', async () => {
    h = await makeHarness();
    const op = caller('operator');
    h.services.crewRoles.upsert(DEFAULT_TENANT, customRole({ key: 'doc-writer', kind: 'worker' }));

    const run = await h.services.crew.start(op, {
      brief: 'b',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      // High cap so a null claim means "no matching-role task", not "cap reached".
      config: { mode: 'autonomous', workerConcurrency: 3, reviewIterationCap: 3 },
    });
    const planner = membersByRoleKey(run.id, 'planner')[0]!;
    await h.services.crew.submitPlan(caller(planner), run.id, [
      { id: 'code', description: 'write code', dependsOn: [] },
      { id: 'docs', description: 'write docs', dependsOn: [], role: 'doc-writer' },
    ]);

    // Elastic spawn: one ready untagged task → one built-in worker (cap is 3).
    const workers = membersByRoleKey(run.id, 'worker');
    expect(workers.length).toBe(1);
    const docWriter = membersByRoleKey(run.id, 'doc-writer')[0]!;

    // A built-in worker claims the untagged task, never the doc-writer task.
    const code = h.services.crew.claimTask(caller(workers[0]!), run.id)!;
    expect(code.id).toBe(`${run.id}:code`);

    // With only the tagged 'docs' task left, the built-in worker gets nothing
    // (cap is 3, just 1 claimed — so this is role isolation, not the cap).
    expect(h.services.crew.claimTask(caller(workers[0]!), run.id)).toBeNull();

    // The custom-role worker claims its tagged task.
    const docs = h.services.crew.claimTask(caller(docWriter), run.id)!;
    expect(docs.id).toBe(`${run.id}:docs`);
  });

  it('a reviewer reviews any completed task regardless of the worker role that produced it', async () => {
    h = await makeHarness();
    const op = caller('operator');
    h.services.crewRoles.upsert(DEFAULT_TENANT, customRole({ key: 'doc-writer', kind: 'worker' }));

    const run = await h.services.crew.start(op, {
      brief: 'b',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3 },
    });
    const planner = membersByRoleKey(run.id, 'planner')[0]!;
    await h.services.crew.submitPlan(caller(planner), run.id, [
      { id: 'code', description: 'write code', dependsOn: [] },
      { id: 'docs', description: 'write docs', dependsOn: [], role: 'doc-writer' },
    ]);

    const worker = membersByRoleKey(run.id, 'worker')[0]!;
    const docWriter = membersByRoleKey(run.id, 'doc-writer')[0]!;
    const reviewer = membersByRoleKey(run.id, 'reviewer')[0]!;

    const code = h.services.crew.claimTask(caller(worker), run.id)!;
    await h.services.crew.reportOutcome(caller(worker), run.id, code.id, 'completed');
    const docs = h.services.crew.claimTask(caller(docWriter), run.id)!;
    await h.services.crew.reportOutcome(caller(docWriter), run.id, docs.id, 'completed');

    // The built-in reviewer ships both tasks — including the doc-writer's work.
    await h.services.crew.submitReview(caller(reviewer), run.id, code.id, 'SHIP', 'ok');
    await h.services.crew.submitReview(caller(reviewer), run.id, docs.id, 'SHIP', 'ok');

    const final = h.services.crew.getRunDetail(op, run.id);
    expect(final.run.state).toBe('done');
    expect(final.tasks.every((t) => t.state === 'completed')).toBe(true);
  });

  it('an untagged plan is fully backward compatible (built-in worker pool + reviewer only)', async () => {
    h = await makeHarness();
    const op = caller('operator');
    const run = await h.services.crew.start(op, {
      brief: 'b',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3 },
    });
    const planner = membersByRoleKey(run.id, 'planner')[0]!;
    await h.services.crew.submitPlan(caller(planner), run.id, [
      { id: 'a', description: 'first', dependsOn: [] },
    ]);
    // Elastic spawn: one ready untagged task → one built-in worker, no role tag.
    expect(membersByRoleKey(run.id, 'worker').length).toBe(1);
    expect(membersByRoleKey(run.id, 'reviewer').length).toBe(1);
    const task = h.services.crew
      .getRunDetail(op, run.id)
      .tasks.find((t) => t.id === `${run.id}:a`)!;
    expect(h.services.store.getTask(DEFAULT_TENANT, task.id)?.role).toBeUndefined();
  });
});
