import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { FakeWaker } from '../helpers';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';
import { crewRunView } from '../../src/services/crew';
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
    h = await makeHarness({ livenessWindowMs: 3000 });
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

async function sqliteHarness(): Promise<TestHarness> {
  const config = loadConfig({ AUTH_MODE: 'local' });
  const clock = new FakeClock();
  const store = new SqliteStore(':memory:');
  const spawner = new FakeSpawner();
  const waker = new FakeWaker();
  const services = buildServices(
    config,
    store,
    clock,
    spawner,
    waker,
    new FakeThreadResolver(),
    new FakeProjectResolver(),
  );
  const app = buildApp(services);
  await app.ready();
  return { app, services, clock, spawner, waker, registerActor: async () => '' };
}

describe('parked task retry', () => {
  it.each(['memory', 'sqlite'])(
    'recovers a prerequisite and completes its dependent in the same run (%s)',
    async (backend) => {
      h = backend === 'memory' ? await makeHarness() : await sqliteHarness();
      const run = await h.services.crew.start(op, {
        brief: 'retry',
        workingContext: { repoPath: '/tmp/s' },
        config: { mode: 'autonomous', workerConcurrency: 2 },
      });
      await h.services.crew.submitPlan(caller(byRole(run.id, 'planner')[0]!), run.id, [
        { id: 'a', description: 'original' },
        { id: 'b', description: 'dependent', dependsOn: ['a'] },
      ]);
      const worker = byRole(run.id, 'worker')[0]!;
      const originalReviewer = byRole(run.id, 'reviewer')[0]!;
      const task = h.services.crew.claimTask(caller(worker), run.id)!;
      await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed');
      expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('paused');
      h.services.store.insertReview({
        id: 'historical-ship',
        tenantId: DEFAULT_TENANT,
        crewRunId: run.id,
        taskId: task.id,
        attempt: 0,
        decision: 'SHIP',
        feedback: 'historical',
        createdAt: h.clock.now().toISOString(),
      });
      const response = await h.app.inject({
        method: 'POST',
        url: `/v1/crew/runs/${run.id}/tasks/${task.id}/retry`,
        headers: { 'x-postbox-actor': 'operator' },
        payload: { guidance: 'Try again', description: 'revised' },
      });
      expect(response.statusCode).toBe(200);
      expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('executing');
      expect(h.services.crew.getRunDetail(op, run.id).run.summary?.needsHuman).toBe(0);
      expect(h.services.crew.getRunDetail(op, run.id).run.summary?.reason).toBeUndefined();
      expect(h.services.crew.listActivity(op, run.id).at(-1)?.kind).not.toBe('run_paused');
      expect(h.services.crew.listActivity(op, run.id).map((event) => event.kind)).toContain(
        'run_resumed',
      );
      const replacement = byRole(run.id, 'worker').at(-1)!;
      expect(replacement).not.toBe(worker);
      const retried = h.services.crew.claimTask(caller(replacement), run.id)!;
      expect(retried.attempt).toBe(1);
      expect(retried.description).toContain('Try again');
      await h.services.crew.reportOutcome(caller(replacement), run.id, retried.id, 'completed');
      expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('executing');
      expect(h.services.store.getTask(DEFAULT_TENANT, `${run.id}:b`)?.state).toBe('blocked');
      const reviewer = byRole(run.id, 'reviewer').at(-1)!;
      expect(reviewer).not.toBe(originalReviewer);
      await h.services.crew.submitReview(caller(reviewer), run.id, task.id, 'SHIP', 'ok');
      const dependent = h.services.crew.claimTask(caller(replacement), run.id)!;
      expect(dependent.id).toBe(`${run.id}:b`);
      await h.services.crew.reportOutcome(caller(replacement), run.id, dependent.id, 'completed');
      await h.services.crew.submitReview(caller(reviewer), run.id, dependent.id, 'SHIP', 'ok');
      expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('done');
    },
  );
});

describe('rework feedback context', () => {
  it('delivers the latest review correction without changing the stored description', async () => {
    h = await makeHarness();
    const run = await startWithPlan();
    const worker = byRole(run.id, 'worker')[0]!;
    const reviewer = byRole(run.id, 'reviewer')[0]!;
    const task = h.services.crew.claimTask(caller(worker), run.id)!;
    await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'completed');
    await h.services.crew.submitReview(
      caller(reviewer),
      run.id,
      task.id,
      'NEEDS_WORK',
      'unique correction 731',
    );
    const response = await h.app.inject({
      method: 'POST',
      url: `/v1/crew/runs/${run.id}/tasks/claim`,
      headers: { 'x-postbox-actor': worker },
    });
    expect(response.statusCode).toBe(200);
    const reclaimed = response.json() as { id: string; description: string };
    expect(reclaimed.id).toBe(task.id);
    expect(reclaimed.description).toContain('unique correction 731');
    expect(h.services.store.getTask(DEFAULT_TENANT, task.id)!.description).toBe(task.description);
    expect(h.services.store.listReviewsForTask(task.id)).toHaveLength(1);
  });
});

it('rolls back a retry when the activity write fails', async () => {
  h = await makeHarness();
  const run = await startWithPlan();
  const worker = byRole(run.id, 'worker')[0]!;
  const task = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed');
  const before = structuredClone(h.services.store.getTask(DEFAULT_TENANT, task.id));
  const failure = vi.spyOn(h.services.store, 'insertCrewActivity').mockImplementation(() => {
    throw new Error('write failure');
  });
  await expect(h.services.crew.retryTask(op, run.id, task.id, 'retry')).rejects.toThrow(
    'write failure',
  );
  failure.mockRestore();
  expect(h.services.store.getTask(DEFAULT_TENANT, task.id)).toEqual(before);
});

describe.each(['memory', 'sqlite'])('retry validation and atomicity (%s)', (backend) => {
  it('rejects invalid, wrong-run and wrong-tenant calls without mutation', async () => {
    h = backend === 'memory' ? await makeHarness() : await sqliteHarness();
    const run = await startWithPlan();
    const other = await startWithPlan();
    const worker = byRole(run.id, 'worker')[0]!;
    const task = h.services.crew.claimTask(caller(worker), run.id)!;
    await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed');
    const before = structuredClone(h.services.crew.getRunDetail(op, run.id));
    const activity = structuredClone(h.services.crew.listActivity(op, run.id));
    for (const [who, id, taskId, guidance, description] of [
      [op, run.id, task.id, ' ', undefined],
      [op, run.id, task.id, 'ok', ' '],
      [op, other.id, task.id, 'ok', undefined],
      [{ tenantId: 'other', actorId: 'operator' }, run.id, task.id, 'ok', undefined],
      [op, run.id, `${run.id}:b`, 'ok', undefined],
    ] as Array<[Caller, string, string, string, string | undefined]>) {
      await expect(
        h.services.crew.retryTask(who, id, taskId, guidance, description),
      ).rejects.toThrow();
    }
    expect(h.services.crew.getRunDetail(op, run.id)).toEqual(before);
    expect(h.services.crew.listActivity(op, run.id)).toEqual(activity);
    const failure = vi.spyOn(h.services.store, 'insertCrewActivity').mockImplementation(() => {
      throw new Error('write failure');
    });
    await expect(h.services.crew.retryTask(op, run.id, task.id, 'retry')).rejects.toThrow(
      'write failure',
    );
    failure.mockRestore();
    expect(h.services.crew.getRunDetail(op, run.id)).toEqual(before);
  });

  it('keeps a recovered task blocked when its prerequisite is unshipped and refuses terminal runs', async () => {
    h = backend === 'memory' ? await makeHarness() : await sqliteHarness();
    const run = await h.services.crew.start(op, {
      brief: 'dependencies',
      workingContext: { repoPath: '/tmp/s' },
    });
    await h.services.crew.submitPlan(caller(byRole(run.id, 'planner')[0]!), run.id, [
      { id: 'a', description: 'prerequisite' },
      { id: 'b', description: 'dependent', dependsOn: ['a'] },
    ]);
    const dependent = h.services.store.getTask(DEFAULT_TENANT, `${run.id}:b`)!;
    h.services.store.updateTask({ ...dependent, state: 'needs_human' });
    const result = await h.services.crew.retryTask(op, run.id, dependent.id, 'wait for a');
    expect(result.state).toBe('blocked');
    h.services.store.updateTask({ ...result, state: 'needs_human' });
    h.services.crew.cancel(op, run.id);
    const before = structuredClone(h.services.crew.getRunDetail(op, run.id));
    await expect(h.services.crew.retryTask(op, run.id, dependent.id, 'again')).rejects.toThrow();
    expect(h.services.crew.getRunDetail(op, run.id)).toEqual(before);
  });

  it('schedules a retry while executing and ignores an old-attempt SHIP', async () => {
    h = backend === 'memory' ? await makeHarness() : await sqliteHarness();
    const run = await startWithPlan();
    const worker = byRole(run.id, 'worker')[0]!;
    const task = h.services.crew.claimTask(caller(worker), run.id)!;
    await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed');
    h.services.store.insertReview({
      id: 'old-review',
      tenantId: DEFAULT_TENANT,
      crewRunId: run.id,
      taskId: task.id,
      attempt: 0,
      decision: 'SHIP',
      feedback: 'old',
      createdAt: h.clock.now().toISOString(),
    });
    await h.services.crew.retryTask(op, run.id, task.id, 'try again');
    expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('executing');
    const retry = h.services.crew.claimTask(caller(worker), run.id)!;
    expect(retry.id).toBe(task.id);
    await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'completed');
    expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('executing');
    const reviewer = byRole(run.id, 'reviewer').at(-1)!;
    await h.services.crew.submitReview(caller(reviewer), run.id, task.id, 'SHIP', 'fresh');
    expect(h.services.store.listReviewsForTask(task.id)).toHaveLength(2);
  });
});

describe.each(['finished', 'dead'] as const)('retired %s worker after recovery', (state) => {
  it('cannot claim, while the replacement can', async () => {
    h = await makeHarness();
    const run = await h.services.crew.start(op, {
      brief: 'retired',
      workingContext: { repoPath: '/tmp/s' },
    });
    await h.services.crew.submitPlan(caller(byRole(run.id, 'planner')[0]!), run.id, [
      { id: 'a', description: 'work' },
    ]);
    const worker = byRole(run.id, 'worker')[0]!;
    const task = h.services.crew.claimTask(caller(worker), run.id)!;
    await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed');
    const member = h.services.store.getCrewMember(DEFAULT_TENANT, worker)!;
    h.services.store.updateCrewMember({ ...member, state });
    await h.services.crew.retryTask(op, run.id, task.id, 'retry');
    await h.services.crew.resume(op, run.id);
    const before = structuredClone(h.services.store.getTask(DEFAULT_TENANT, task.id));
    expect(() => h.services.crew.claimTask(caller(worker), run.id)).toThrow();
    expect(h.services.store.getTask(DEFAULT_TENANT, task.id)).toEqual(before);
    const replacement = byRole(run.id, 'worker').at(-1)!;
    expect(replacement).not.toBe(worker);
    expect(h.services.crew.claimTask(caller(replacement), run.id)?.id).toBe(task.id);
  });
});

describe.each(['finished', 'dead'] as const)('retired %s reviewer after recovery', (state) => {
  it('cannot review the retry, while the replacement can', async () => {
    h = await makeHarness();
    const run = await h.services.crew.start(op, {
      brief: 'retired reviewer',
      workingContext: { repoPath: '/tmp/s' },
    });
    await h.services.crew.submitPlan(caller(byRole(run.id, 'planner')[0]!), run.id, [
      { id: 'a', description: 'work' },
    ]);
    const oldReviewer = byRole(run.id, 'reviewer')[0]!;
    const oldWorker = byRole(run.id, 'worker')[0]!;
    const task = h.services.crew.claimTask(caller(oldWorker), run.id)!;
    await h.services.crew.reportOutcome(caller(oldWorker), run.id, task.id, 'failed');
    const member = h.services.store.getCrewMember(DEFAULT_TENANT, oldReviewer)!;
    h.services.store.updateCrewMember({ ...member, state });
    await h.services.crew.retryTask(op, run.id, task.id, 'retry');
    await h.services.crew.resume(op, run.id);
    const replacement = byRole(run.id, 'worker').at(-1)!;
    h.services.crew.claimTask(caller(replacement), run.id);
    await h.services.crew.reportOutcome(caller(replacement), run.id, task.id, 'completed');
    const before = structuredClone(h.services.crew.getRunDetail(op, run.id));
    const activity = structuredClone(h.services.crew.listActivity(op, run.id));
    await expect(
      h.services.crew.submitReview(caller(oldReviewer), run.id, task.id, 'SHIP', 'old'),
    ).rejects.toThrow();
    expect(h.services.crew.getRunDetail(op, run.id)).toEqual(before);
    expect(h.services.crew.listActivity(op, run.id)).toEqual(activity);
    expect(h.services.store.listReviewsForTask(task.id)).toHaveLength(0);
    const reviewer = byRole(run.id, 'reviewer').at(-1)!;
    expect(reviewer).not.toBe(oldReviewer);
    await h.services.crew.submitReview(caller(reviewer), run.id, task.id, 'SHIP', 'fresh');
    expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('done');
  });
});

it('delivers final review feedback and guidance after recovery crosses the review cap', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(op, {
    brief: 'review cap',
    workingContext: { repoPath: '/tmp/s' },
    config: { reviewIterationCap: 3 },
  });
  await h.services.crew.submitPlan(caller(byRole(run.id, 'planner')[0]!), run.id, [
    { id: 'a', description: 'original' },
  ]);
  const worker = byRole(run.id, 'worker')[0]!;
  const reviewer = byRole(run.id, 'reviewer')[0]!;
  const taskId = `${run.id}:a`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    expect(h.services.crew.claimTask(caller(worker), run.id)?.id).toBe(taskId);
    await h.services.crew.reportOutcome(caller(worker), run.id, taskId, 'completed');
    await h.services.crew.submitReview(
      caller(reviewer),
      run.id,
      taskId,
      'NEEDS_WORK',
      `correction ${attempt}`,
    );
  }
  // 028 now offers bounded coordinator recovery. An operator can still pause
  // and explicitly use the original recovery operation instead.
  h.services.crew.pause(op, run.id);
  expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('paused');
  await h.services.crew.retryTask(op, run.id, taskId, 'operator guidance');
  await h.services.crew.resume(op, run.id);
  const replacement = byRole(run.id, 'worker').at(-1)!;
  const claimed = h.services.crew.claimTask(caller(replacement), run.id)!;
  expect(claimed.attempt).toBe(4);
  expect(claimed.description).toContain('correction 2');
  expect(claimed.description).toContain('operator guidance');
  expect(h.services.store.getTask(DEFAULT_TENANT, taskId)?.description).toBe('original');
  expect(h.services.store.listReviewsForTask(taskId)).toHaveLength(3);
});

describe.each(['memory', 'sqlite'])('replacement reviewer status (%s)', (backend) => {
  it('identifies the pending retry and cannot review a shipped sibling twice', async () => {
    h = backend === 'memory' ? await makeHarness() : await sqliteHarness();
    const run = await startWithPlan();
    const worker = byRole(run.id, 'worker')[0]!;
    const reviewer = byRole(run.id, 'reviewer')[0]!;
    const shipped = h.services.crew.claimTask(caller(worker), run.id)!;
    await h.services.crew.reportOutcome(caller(worker), run.id, shipped.id, 'completed');
    await h.services.crew.submitReview(caller(reviewer), run.id, shipped.id, 'SHIP', 'done');
    const parked = h.services.crew.claimTask(caller(worker), run.id)!;
    await h.services.crew.reportOutcome(caller(worker), run.id, parked.id, 'failed');
    h.services.crew.pause(op, run.id);
    const retired = h.services.store.getCrewMember(DEFAULT_TENANT, reviewer)!;
    h.services.store.updateCrewMember({ ...retired, state: 'finished' });
    await h.services.crew.retryTask(op, run.id, parked.id, 'retry');
    await h.services.crew.resume(op, run.id);
    const replacementWorker = byRole(run.id, 'worker').at(-1)!;
    h.services.crew.claimTask(caller(replacementWorker), run.id);
    await h.services.crew.reportOutcome(caller(replacementWorker), run.id, parked.id, 'completed');
    const replacementReviewer = byRole(run.id, 'reviewer').at(-1)!;
    expect(replacementReviewer).not.toBe(reviewer);
    const status = crewRunView(h.services.crew.getRunDetail(caller(replacementReviewer), run.id));
    expect(status.tasks.find((t) => t.id === shipped.id)).toMatchObject({ awaitingReview: false });
    expect(status.tasks.find((t) => t.id === parked.id)).toMatchObject({ awaitingReview: true });
    const before = structuredClone(h.services.crew.getRunDetail(op, run.id));
    const activity = structuredClone(h.services.crew.listActivity(op, run.id));
    const reviews = structuredClone(h.services.store.listReviewsForTask(shipped.id));
    await expect(
      h.services.crew.submitReview(
        caller(replacementReviewer),
        run.id,
        shipped.id,
        'NEEDS_WORK',
        'duplicate',
      ),
    ).rejects.toThrow();
    expect(h.services.crew.getRunDetail(op, run.id)).toEqual(before);
    expect(h.services.crew.listActivity(op, run.id)).toEqual(activity);
    expect(h.services.store.listReviewsForTask(shipped.id)).toEqual(reviews);
    await h.services.crew.submitReview(
      caller(replacementReviewer),
      run.id,
      parked.id,
      'SHIP',
      'done',
    );
    expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('done');
  });
});
