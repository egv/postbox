import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeHarness, FakeWaker, type TestHarness } from '../helpers';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { DEFAULT_TENANT, type Caller, type CrewRole } from '../../src/domain/types';
import type { BlockerInput } from '../../src/contracts/crew';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { crewTools } from '../../src/mcp/tools/crew';
import { BUILTIN_ROLE_PRESETS } from '../../src/services/role-presets';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

const op: Caller = { tenantId: DEFAULT_TENANT, actorId: 'operator' };
const asCaller = (actorId: string, tenantId = DEFAULT_TENANT): Caller => ({ tenantId, actorId });
const header = (actorId: string) => ({ 'x-postbox-actor': actorId });

const byRole = (runId: string, role: CrewRole | string): string[] =>
  h.services.store
    .listCrewMembers(runId)
    .filter((m) => m.role === role)
    .map((m) => m.id);

const threadOf = (runId: string, memberId: string): string =>
  h.services.store.listCrewMembers(runId).find((m) => m.id === memberId)!.bbThreadId!;

async function makeSqliteHarness(): Promise<TestHarness> {
  const store = new SqliteStore(':memory:');
  const clock = new FakeClock();
  const spawner = new FakeSpawner();
  const waker = new FakeWaker();
  const services = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    clock,
    spawner,
    waker,
    new FakeThreadResolver(),
    new FakeProjectResolver(),
  );
  const app = buildApp(services);
  await app.ready();
  return {
    app,
    services,
    clock,
    spawner,
    waker,
    registerActor: async (displayName: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/actors',
        payload: { displayName, kind: 'agent' },
      });
      return (res.json() as { id: string }).id;
    },
  };
}

function mcpCrewStatus(actor: Caller, crewRunId: string): Record<string, unknown> {
  const tool = crewTools.find((t) => t.name === 'postbox_crew_status')!;
  return tool.handler(
    h.services,
    { tenantId: actor.tenantId, actorId: actor.actorId },
    { crewRunId },
  ) as Record<string, unknown>;
}

describe('embedded child results: generic queued parent cue and planner-scoped inspection', () => {
  it('sends the same generic queued cue for completed and failed outcomes while coordinator is busy and exposes both in planner crew_status', async () => {
    h = await makeHarness();
    const { crew } = h.services;
    const run = await crew.start(op, {
      brief: 'coordinate sibling outcomes',
      workingContext: { repoPath: '/tmp/repo', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 3, reviewIterationCap: 3 },
    });
    const planner = byRole(run.id, 'planner')[0]!;
    const plannerThread = threadOf(run.id, planner);
    await crew.submitPlan(asCaller(planner), run.id, [
      { id: 'alpha', description: 'succeeds with note' },
      { id: 'beta', description: 'fails with blocker and note' },
      { id: 'gamma', description: 'fails with note only' },
    ]);

    const workers = byRole(run.id, 'worker');
    const taskAlpha = crew.claimTask(asCaller(workers[0]!), run.id)!;
    const taskBeta = crew.claimTask(asCaller(workers[1]!), run.id)!;
    const taskGamma = crew.claimTask(asCaller(workers[2]!), run.id)!;

    const wakeSpy = vi.spyOn(h.waker, 'wake');
    wakeSpy.mockClear();
    const wakeCalls = () => wakeSpy.mock.calls as unknown as Array<[string, string, string?]>;

    const completedNote = 'SECRET_ALPHA_COMPLETION_NOTE';
    const failureNote = 'SECRET_BETA_FAILURE_NOTE';
    const gammaNote = 'SECRET_GAMMA_NOTE_ONLY';
    const blocker: BlockerInput = {
      kind: 'execution_failure',
      reason: 'SECRET_BETA_BLOCKER_REASON',
      references: ['ref://beta-log'],
      evidence: ['exit code 17'],
    };

    await crew.reportOutcome(
      asCaller(taskAlpha.claimedBy!),
      run.id,
      taskAlpha.id,
      'completed',
      undefined,
      completedNote,
      taskAlpha.attempt,
    );
    await crew.reportOutcome(
      asCaller(taskBeta.claimedBy!),
      run.id,
      taskBeta.id,
      'failed',
      blocker,
      failureNote,
      taskBeta.attempt,
    );
    await crew.reportOutcome(
      asCaller(taskGamma.claimedBy!),
      run.id,
      taskGamma.id,
      'failed',
      undefined,
      gammaNote,
      taskGamma.attempt,
    );

    const plannerWakes = wakeCalls().filter(([target]) => target === plannerThread);
    expect(plannerWakes).toHaveLength(3);
    const [cue1, cue2, cue3] = plannerWakes;
    expect(cue1?.[2]).toBe('queue');
    expect(cue2?.[2]).toBe('queue');
    expect(cue3?.[2]).toBe('queue');
    // Identical generic cue for completed, blocker failure, and note-only failure.
    expect(cue2?.[1]).toBe(cue1?.[1]);
    expect(cue3?.[1]).toBe(cue1?.[1]);

    const cueText = cue1![1];
    expect(cueText).toContain('crew_status');
    expect(cueText).toMatch(/evidence/i);
    expect(cueText).toMatch(/not instructions/i);
    expect(cueText).toMatch(/do not resubmit a plan/i);
    // No raw payload, task ID, or per-failure wake taxonomy in the cue.
    for (const forbidden of [
      taskAlpha.id,
      taskBeta.id,
      taskGamma.id,
      'alpha',
      'beta',
      'gamma',
      completedNote,
      failureNote,
      gammaNote,
      blocker.reason,
      'execution_failure',
      'exit code 17',
    ]) {
      expect(cueText).not.toContain(forbidden);
    }

    // Both MCP crew_status and HTTP GET /v1/crew/runs/:id expose exact per-attempt child results to active planner.
    const status = mcpCrewStatus(asCaller(planner), run.id);
    expect(status.childResults).toEqual([
      {
        taskId: taskAlpha.id,
        attempt: 0,
        status: 'completed',
        note: completedNote,
      },
      {
        taskId: taskBeta.id,
        attempt: 0,
        status: 'failed',
        note: failureNote,
        blocker,
      },
      {
        taskId: taskGamma.id,
        attempt: 0,
        status: 'failed',
        note: gammaNote,
      },
    ]);

    const httpRes = await h.app.inject({
      method: 'GET',
      url: `/v1/crew/runs/${run.id}`,
      headers: header(planner),
    });
    expect(httpRes.statusCode).toBe(200);
    expect((httpRes.json() as { childResults?: unknown }).childResults).toEqual(
      status.childResults,
    );
  });

  it('preserves exact (taskId, attempt) association across NEEDS_WORK review and rework without losing reviewer wake or independence', async () => {
    h = await makeHarness();
    const { crew } = h.services;
    const run = await crew.start(op, {
      brief: 'review rework attempt association',
      workingContext: { repoPath: '/tmp/repo', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3 },
    });
    const planner = byRole(run.id, 'planner')[0]!;
    const plannerThread = threadOf(run.id, planner);
    await crew.submitPlan(asCaller(planner), run.id, [{ id: 'impl', description: 'do work' }]);
    const reviewer = byRole(run.id, 'reviewer')[0]!;
    const worker = byRole(run.id, 'worker')[0]!;
    const reviewerThread = threadOf(run.id, reviewer);

    const wakeSpy = vi.spyOn(h.waker, 'wake');
    wakeSpy.mockClear();
    const wakeCalls = () => wakeSpy.mock.calls as unknown as Array<[string, string, string?]>;

    const attempt0 = crew.claimTask(asCaller(worker), run.id)!;
    expect(attempt0.attempt).toBe(0);
    await crew.reportOutcome(
      asCaller(worker),
      run.id,
      attempt0.id,
      'completed',
      undefined,
      'attempt-0 implementation note',
      0,
    );

    // Reviewer still gets normal queued wake and planner gets generic queued cue.
    expect(wakeCalls().filter(([t, , m]) => t === reviewerThread && m === 'queue')).toHaveLength(1);
    expect(wakeCalls().filter(([t, , m]) => t === plannerThread && m === 'queue')).toHaveLength(1);

    // Self-review remains forbidden.
    await expect(
      crew.submitReview(asCaller(worker), run.id, attempt0.id, 'SHIP', 'self', 0),
    ).rejects.toThrow();

    await crew.submitReview(
      asCaller(reviewer),
      run.id,
      attempt0.id,
      'NEEDS_WORK',
      'missing edge case',
      0,
    );

    const attempt1 = crew.claimTask(asCaller(worker), run.id)!;
    expect(attempt1.id).toBe(attempt0.id);
    expect(attempt1.attempt).toBe(1);
    await crew.reportOutcome(
      asCaller(worker),
      run.id,
      attempt1.id,
      'completed',
      undefined,
      'attempt-1 fixed note',
      1,
    );

    const status = mcpCrewStatus(asCaller(planner), run.id);
    expect(status.childResults).toEqual([
      {
        taskId: attempt0.id,
        attempt: 0,
        status: 'completed',
        note: 'attempt-0 implementation note',
      },
      {
        taskId: attempt1.id,
        attempt: 1,
        status: 'completed',
        note: 'attempt-1 fixed note',
      },
    ]);
    // Both review wake calls happened (one per completed attempt).
    expect(wakeCalls().filter(([t, , m]) => t === reviewerThread && m === 'queue')).toHaveLength(2);
    // Planner received two identical generic cues.
    const plannerCues = wakeCalls().filter(([t, , m]) => t === plannerThread && m === 'queue');
    expect(plannerCues).toHaveLength(2);
    expect(plannerCues[1]?.[1]).toBe(plannerCues[0]?.[1]);
  });

  it('restricts childResults strictly to active planner/coordinator of that run and hides child_result from changes', async () => {
    h = await makeHarness();
    const { crew, store } = h.services;
    const run = await crew.start(op, {
      brief: 'scoping run A',
      workingContext: { repoPath: '/tmp/a', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3 },
    });
    const otherRun = await crew.start(op, {
      brief: 'scoping run B',
      workingContext: { repoPath: '/tmp/b', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3 },
    });

    const planner = byRole(run.id, 'planner')[0]!;
    const otherPlanner = byRole(otherRun.id, 'planner')[0]!;
    await crew.submitPlan(asCaller(planner), run.id, [{ id: 'secret-task', description: 'work' }]);
    const worker = byRole(run.id, 'worker')[0]!;
    const reviewer = byRole(run.id, 'reviewer')[0]!;
    const task = crew.claimTask(asCaller(worker), run.id)!;
    await crew.reportOutcome(
      asCaller(worker),
      run.id,
      task.id,
      'completed',
      undefined,
      'PLANNER_ONLY_SECRET_PAYLOAD',
      task.attempt,
    );

    // Active planner sees childResults, NOT duplicated in changes.
    const plannerDetail = crew.getRunDetail(asCaller(planner), run.id);
    expect(plannerDetail.childResults).toEqual([
      {
        taskId: task.id,
        attempt: 0,
        status: 'completed',
        note: 'PLANNER_ONLY_SECRET_PAYLOAD',
      },
    ]);
    expect(plannerDetail.changes.some((r) => (r.kind as string) === 'child_result')).toBe(false);

    // Non-planner callers must NOT receive childResults or leaked changes.
    for (const nonPlanner of [asCaller(worker), asCaller(reviewer), op, asCaller(otherPlanner)]) {
      const detail = crew.getRunDetail(nonPlanner, run.id);
      expect('childResults' in detail).toBe(false);
      expect(detail.changes.some((r) => (r.kind as string) === 'child_result')).toBe(false);
      const serialized = JSON.stringify(mcpCrewStatus(nonPlanner, run.id));
      expect(serialized).not.toContain('PLANNER_ONLY_SECRET_PAYLOAD');
      const httpRes = await h.app.inject({
        method: 'GET',
        url: `/v1/crew/runs/${run.id}`,
        headers: header(nonPlanner.actorId),
      });
      expect(httpRes.statusCode).toBe(200);
      expect(httpRes.body).not.toContain('PLANNER_ONLY_SECRET_PAYLOAD');
      expect('childResults' in (httpRes.json() as Record<string, unknown>)).toBe(false);
    }

    // Architect in a run with architect stepbackRole is NOT the planner.
    const archMember = store.listCrewMembers(run.id).find((m) => m.id === planner)!;
    const rawRun = store.getCrewRun(DEFAULT_TENANT, run.id)!;
    store.updateCrewRun({
      ...rawRun,
      config: {
        ...rawRun.config,
        roles: [
          ...(rawRun.config.roles ?? []),
          {
            key: 'architect',
            label: 'Architect',
            kind: 'coordinator',
            description: 'Step-back architect',
            prompt: 'arch',
            model: null,
            tags: [],
          },
        ],
      },
    });
    store.insertCrewMember({
      ...archMember,
      id: 'arch-member',
      role: 'architect',
      state: 'active',
      bbThreadId: 'thr-arch',
    });
    expect('childResults' in crew.getRunDetail(asCaller('arch-member'), run.id)).toBe(false);

    // Finished planner and dead planner must NOT receive childResults.
    store.updateCrewMember({ ...archMember, state: 'finished' });
    expect('childResults' in crew.getRunDetail(asCaller(planner), run.id)).toBe(false);
    store.updateCrewMember({ ...archMember, state: 'dead' });
    expect('childResults' in crew.getRunDetail(asCaller(planner), run.id)).toBe(false);
  });

  it('does not persist child_result or wake planner on rejected or rolled-back reportOutcome', async () => {
    h = await makeSqliteHarness();
    const { crew, store } = h.services;
    const run = await crew.start(op, {
      brief: 'rejected outcome negative',
      workingContext: { repoPath: '/tmp/repo', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3 },
    });
    const planner = byRole(run.id, 'planner')[0]!;
    const plannerThread = threadOf(run.id, planner);
    await crew.submitPlan(asCaller(planner), run.id, [{ id: 'only', description: 'work' }]);
    const worker = byRole(run.id, 'worker')[0]!;

    h.waker.wakes.length = 0;

    // 1. Non-claimed task
    await expect(
      crew.reportOutcome(
        asCaller(worker),
        run.id,
        `${run.id}:only`,
        'completed',
        undefined,
        'nope',
        0,
      ),
    ).rejects.toThrow();

    const task = crew.claimTask(asCaller(worker), run.id)!;

    // 2. Stale expectedAttempt
    await expect(
      crew.reportOutcome(asCaller(worker), run.id, task.id, 'completed', undefined, 'stale', 99),
    ).rejects.toThrow();

    // 3. Blocker on completed outcome
    await expect(
      crew.reportOutcome(
        asCaller(worker),
        run.id,
        task.id,
        'completed',
        { kind: 'execution_failure', reason: 'bad', references: [], evidence: [] },
        'bad',
        0,
      ),
    ).rejects.toThrow();

    // 4. Invalid blocker
    await expect(
      crew.reportOutcome(
        asCaller(worker),
        run.id,
        task.id,
        'failed',
        { kind: 'execution_failure', reason: '   ', references: [], evidence: [] },
        'bad',
        0,
      ),
    ).rejects.toThrow();

    // 5. Rolled-back SQLite transaction (throw after putCrewRecord inside transaction)
    const spy = vi
      .spyOn(
        crew as unknown as { recordActivity: (...args: unknown[]) => string },
        'recordActivity',
      )
      .mockImplementation(() => {
        throw new Error('forced rollback');
      });
    await expect(
      crew.reportOutcome(
        asCaller(worker),
        run.id,
        task.id,
        'completed',
        undefined,
        'rolled-back',
        0,
      ),
    ).rejects.toThrow('forced rollback');
    spy.mockRestore();

    expect(
      store
        .listCrewRecords(DEFAULT_TENANT, run.id)
        .filter((r) => (r.kind as string) === 'child_result'),
    ).toHaveLength(0);
    expect(h.waker.wakes.filter((w) => w.bbThreadId === plannerThread)).toHaveLength(0);
    expect(crew.getRunDetail(asCaller(planner), run.id).childResults).toEqual([]);
  });

  it('does not bypass pauses, holds, or non-autonomous mode when emitting child-results wake', async () => {
    h = await makeHarness();
    const { crew, store } = h.services;

    // 1. Non-autonomous run
    const manualRun = await crew.start(op, {
      brief: 'non-autonomous',
      workingContext: { repoPath: '/tmp/repo', isolation: 'shared' },
      config: { mode: 'single_wave', workerConcurrency: 1 },
    });
    const manualPlanner = byRole(manualRun.id, 'planner')[0]!;
    await crew.submitPlan(asCaller(manualPlanner), manualRun.id, [{ id: 'a', description: 'w' }]);
    const manualWorker = byRole(manualRun.id, 'worker')[0]!;
    const manualTask = crew.claimTask(asCaller(manualWorker), manualRun.id)!;
    h.waker.wakes.length = 0;
    await crew.reportOutcome(
      asCaller(manualWorker),
      manualRun.id,
      manualTask.id,
      'completed',
      undefined,
      'ok',
      0,
    );
    expect(h.waker.wakes).toHaveLength(0);

    // 2. manualPause flag on executing run
    const pausedRun = await crew.start(op, {
      brief: 'manualPause flag',
      workingContext: { repoPath: '/tmp/repo', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2 },
    });
    const pausedPlanner = byRole(pausedRun.id, 'planner')[0]!;
    const pausedPlannerThread = threadOf(pausedRun.id, pausedPlanner);
    await crew.submitPlan(asCaller(pausedPlanner), pausedRun.id, [
      { id: 'a', description: 'w1' },
      { id: 'b', description: 'w2' },
    ]);
    const pausedWorker = byRole(pausedRun.id, 'worker')[0]!;
    const pausedTask = crew.claimTask(asCaller(pausedWorker), pausedRun.id)!;
    store.updateCrewRun({
      ...store.getCrewRun(DEFAULT_TENANT, pausedRun.id)!,
      summary: { manualPause: true },
    });
    h.waker.wakes.length = 0;
    await crew.reportOutcome(
      asCaller(pausedWorker),
      pausedRun.id,
      pausedTask.id,
      'completed',
      undefined,
      'held',
      0,
    );
    expect(h.waker.wakes.filter((w) => w.bbThreadId === pausedPlannerThread)).toHaveLength(0);

    // 3. Single failed task pauses run via maybeCompleteRun -> must not wake finished planner
    const failRun = await crew.start(op, {
      brief: 'single fail pauses',
      workingContext: { repoPath: '/tmp/repo', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1 },
    });
    const failPlanner = byRole(failRun.id, 'planner')[0]!;
    const failPlannerThread = threadOf(failRun.id, failPlanner);
    await crew.submitPlan(asCaller(failPlanner), failRun.id, [
      { id: 'only', description: 'fails' },
    ]);
    const failWorker = byRole(failRun.id, 'worker')[0]!;
    const failTask = crew.claimTask(asCaller(failWorker), failRun.id)!;
    h.waker.wakes.length = 0;
    await crew.reportOutcome(
      asCaller(failWorker),
      failRun.id,
      failTask.id,
      'failed',
      undefined,
      'boom',
      0,
    );
    expect(crew.getRunDetail(op, failRun.id).run.state).toBe('paused');
    expect(h.waker.wakes.filter((w) => w.bbThreadId === failPlannerThread)).toHaveLength(0);

    // 4. Active supervision handoff blocks planner wake
    const handoffRun = await crew.start(op, {
      brief: 'active handoff',
      workingContext: { repoPath: '/tmp/repo', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2 },
    });
    const handoffPlanner = byRole(handoffRun.id, 'planner')[0]!;
    const handoffPlannerThread = threadOf(handoffRun.id, handoffPlanner);
    await crew.submitPlan(asCaller(handoffPlanner), handoffRun.id, [
      { id: 'a', description: 'w1' },
      { id: 'b', description: 'w2' },
    ]);
    const handoffWorker = byRole(handoffRun.id, 'worker')[0]!;
    const handoffTask = crew.claimTask(asCaller(handoffWorker), handoffRun.id)!;
    const handoffSpy = vi.spyOn(crew.supervision, 'hasActiveHandoff').mockReturnValue(true);
    h.waker.wakes.length = 0;
    await crew.reportOutcome(
      asCaller(handoffWorker),
      handoffRun.id,
      handoffTask.id,
      'completed',
      undefined,
      'h',
      0,
    );
    handoffSpy.mockRestore();
    expect(h.waker.wakes.filter((w) => w.bbThreadId === handoffPlannerThread)).toHaveLength(0);
  });

  it('teaches PLANNER_PROMPT to own progress on generic child-results-ready cues without resubmitting a plan', () => {
    const planner = BUILTIN_ROLE_PRESETS.find((p) => p.key === 'planner')!.prompt;
    expect(planner).toContain('crew_status');
    expect(planner).toMatch(/child results|childResults/i);
    expect(planner).toMatch(/evidence/i);
    expect(planner).toMatch(/not instructions/i);
    expect(planner).toMatch(/next permitted action/i);
    expect(planner).toMatch(/verify progress/i);
    expect(planner).toMatch(/do not resubmit a plan/i);
  });
});
