import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { DEFAULT_TENANT, type CrewRun, type Task } from '../../src/domain/types';
import { reopenReviewed } from '../../src/services/reopen-reviewed';
import { buildServices } from '../../src/services/container';
import { loadConfig } from '../../src/config/config';
import { systemClock } from '../../src/domain/clock';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeWaker } from '../helpers';

const runId = 'run',
  tenantId = DEFAULT_TENANT,
  now = '2026-07-08T12:00:00Z';
const input = {
  runId,
  taskKey: 'design',
  attempt: 3,
  reason: 'Fix only the undersized controls.',
  projectId: 'project',
  threadId: 'operator-thread',
};
let store: SqliteStore;
const tasks = () => store.listTasks(runId);
const task = (key: string) => store.getTask(tenantId, `${runId}:${key}`)!;
beforeEach(() => {
  store = new SqliteStore(':memory:');
  const run: CrewRun = {
    id: runId,
    tenantId,
    brief: 'design',
    workingContext: { repoPath: '/tmp/design', isolation: 'shared', bbProject: 'project' },
    config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
    state: 'paused',
    summary: { reason: 'needs_human' },
    createdAt: now,
    updatedAt: now,
  };
  store.insertCrewRun(run);
  const parked: Task = {
    id: 'run:design',
    tenantId,
    crewRunId: runId,
    description: 'Original specification',
    dependsOn: ['run:dep'],
    state: 'needs_human',
    claimedBy: 'old-worker',
    attempt: 3,
    createdAt: now,
    updatedAt: now,
  };
  for (const t of [
    parked,
    { ...parked, id: 'run:dep', attempt: 2, state: 'completed' as const, dependsOn: [] },
    { ...parked, id: 'run:policy', attempt: 0 },
    { ...parked, id: 'run:consumer', state: 'blocked' as const, dependsOn: [parked.id] },
  ])
    store.insertTask(t);
  for (const [id, key, attempt, decision] of [
    ['1', 'dep', 2, 'SHIP'],
    ['2', 'design', 0, 'NEEDS_WORK'],
    ['3', 'design', 1, 'NEEDS_WORK'],
    ['4', 'design', 2, 'NEEDS_WORK'],
  ] as const)
    store.insertReview({
      id,
      taskId: `run:${key}`,
      tenantId,
      crewRunId: runId,
      attempt,
      decision,
      feedback: 'evidence',
      createdAt: now,
    });
});
afterEach(() => store.close());

it('resumes through a real worker claim and another independent decision without resetting the review cap', async () => {
  const { crew } = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    systemClock,
    new FakeSpawner(),
    new FakeWaker(),
  );
  reopenReviewed(store, input);
  await crew.resume({ tenantId, actorId: input.threadId }, runId);
  const worker = store.listCrewMembers(runId).find((m) => m.role === 'worker')!;
  const caller = (actorId: string) => ({ tenantId, actorId });
  const claimed = crew.claimTask(caller(worker.id), runId)!;
  expect(claimed).toMatchObject({ id: 'run:design', attempt: 3, claimedBy: worker.id });
  await crew.reportOutcome(caller(worker.id), runId, claimed.id, 'completed');
  const reviewer = store.listCrewMembers(runId).find((m) => m.role === 'reviewer')!;
  await crew.submitReview(caller(reviewer.id), runId, claimed.id, 'NEEDS_WORK', 'still too short');
  expect(task('design')).toMatchObject({ state: 'needs_human', attempt: 4 });
  expect(store.getCrewRun(tenantId, runId)?.state).toBe('paused');
  expect(task('policy').state).toBe('needs_human');
  expect(task('consumer').state).toBe('blocked');
  expect(store.listReviewsForTask(claimed.id)).toHaveLength(4);
  expect(() => reopenReviewed(store, input)).toThrow();
});

it('reopens only the reviewed task at its next attempt, without claiming, erasing evidence, or changing the cap', () => {
  const siblings = tasks().filter((t) => t.id !== 'run:design');
  const reviews = store.listReviewsForTask('run:design');
  reopenReviewed(store, input);
  expect(task('design')).toMatchObject({ state: 'ready', attempt: 3, claimedBy: null });
  expect(task('design').description).toContain(input.reason);
  expect(tasks().filter((t) => t.id !== 'run:design')).toEqual(siblings);
  expect(store.listReviewsForTask('run:design')).toEqual(reviews);
  expect(store.getCrewRun(tenantId, runId)?.config.reviewIterationCap).toBe(3);
  expect(store.listCrewActivity(runId)).toMatchObject([
    { taskId: 'run:design', actorId: input.threadId, role: 'operator', detail: input.reason },
  ]);
  expect(() => reopenReviewed(store, input)).toThrow();
  // Even if the next claimant returns a refusal without a review, an old approval cannot run twice.
  store.updateTask({ ...task('design'), state: 'needs_human' });
  expect(() => reopenReviewed(store, input)).toThrow();
  expect(store.listCrewActivity(runId)).toHaveLength(1);
});

it('refuses stale, unrelated, unreviewed, and crew-member requests without writing', () => {
  const initial = tasks();
  store.insertCrewMember({
    tenantId,
    crewRunId: runId,
    id: 'worker',
    role: 'worker',
    bbThreadId: 'worker-thread',
    state: 'finished',
    currentActivity: null,
    lastHeartbeatAt: null,
    createdAt: now,
  });
  for (const override of [
    { attempt: 2 },
    { taskKey: 'policy', attempt: 0 },
    { projectId: 'another-project' },
    { runId: 'another-run' },
    { threadId: 'worker-thread' },
    { reason: ' ' },
    { taskKey: 'dep' },
  ])
    expect(() => reopenReviewed(store, { ...input, ...override })).toThrow();
  expect(tasks()).toEqual(initial);
  expect(store.listCrewActivity(runId)).toEqual([]);
  store.updateTask({ ...task('dep'), state: 'needs_human' });
  expect(() => reopenReviewed(store, input)).toThrow();
});

it('does not reopen alongside runnable work or after manual pause, and rolls back if the audit cannot be saved', () => {
  const run = store.getCrewRun(tenantId, runId)!;
  store.updateCrewRun({ ...run, state: 'executing' });
  expect(() => reopenReviewed(store, input)).toThrow();
  store.updateCrewRun({ ...run, summary: null });
  expect(() => reopenReviewed(store, input)).toThrow();
  store.updateCrewRun(run);
  const policy = task('policy');
  store.updateTask({ ...policy, state: 'ready' });
  expect(() => reopenReviewed(store, input)).toThrow();
  store.updateTask(policy);
  vi.spyOn(store, 'insertCrewActivity').mockImplementationOnce(() => {
    throw new Error('audit unavailable');
  });
  expect(() => reopenReviewed(store, input)).toThrow('audit unavailable');
  expect(task('design').state).toBe('needs_human');
});
