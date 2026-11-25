import { afterEach, expect, it } from 'vitest';
import { buildServices } from '../../src/services/container';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { FakeSpawner, SpawnFailure, type SpawnRequest } from '../../src/services/spawner';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tenantId = 'default';
const op = { tenantId, actorId: 'operator' };
const input = (brief: string) => ({
  brief,
  workingContext: { repoPath: '/tmp', isolation: 'shared' as const, bbProject: 'proj_fixture' },
});
const plan = [{ id: 'task', description: 'synthetic' }];
function setup(
  maxWorkers: number,
  spawner = new FakeSpawner(),
  store: MemoryStore | SqliteStore = new MemoryStore(),
) {
  const config = { ...loadConfig({}), embeddedAdmission: true, maxWorkers };
  const { crew } = buildServices(
    config,
    store,
    new FakeClock(),
    spawner,
    undefined,
    undefined,
    new FakeProjectResolver(),
  );
  cleanups.push(() => crew.stopReviewRecoveryLoop());
  const member = (run: string, role: string) => ({
    tenantId,
    actorId: store.listCrewMembers(run).find((m) => m.role === role)!.id,
  });
  return { crew, store, spawner, member, config };
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

it('counts spawning planner reservations, rejects embedded start without writing a run, then admits after release', async () => {
  const { crew, store, spawner } = setup(1);
  const run = await crew.start(op, input('first'));
  expect(store.listCrewMembers(run.id)[0]?.state).toBe('spawning');
  await expect(crew.start(op, input('refused'))).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(store.listCrewRuns(tenantId).map((item) => item.id)).toEqual([run.id]);
  expect(spawner.requests).toHaveLength(1);
  crew.cancel(op, run.id);
  await expect(crew.start(op, input('now admitted'))).resolves.toMatchObject({ state: 'planning' });
});

it('defers first roster admissions at cap and automatically places only still eligible work', async () => {
  const { crew, store, spawner, member } = setup(2);
  const full = await crew.start(op, input('other'));
  const run = await crew.start(op, input('test'));
  await crew.submitPlan(member(run.id, 'planner'), run.id, plan);
  expect(store.listCrewMembers(run.id).map((m) => m.role)).toEqual(['planner']);
  crew.cancel(op, full.id);
  await crew.reconcileEmbeddedCapacity();
  await crew.reconcileEmbeddedCapacity();
  expect(spawner.requests.filter((r) => r.crewRunId === run.id).map((r) => r.role)).toEqual([
    'planner',
    'worker',
  ]);
});

function stores(backend: string) {
  if (backend === 'memory') {
    const store = new MemoryStore();
    return () => store;
  }
  const dir = mkdtempSync(join(tmpdir(), 'postbox-capacity-restart-'));
  const path = join(dir, 'postbox.db');
  cleanups.push(async () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    const attempt = new SqliteStore(path);
    let closed = false;
    const close = () => {
      if (!closed) {
        closed = true;
        attempt.close();
      }
    };
    cleanups.push(async () => close());
    return { attempt, close };
  };
}

it.each([
  ['memory', false],
  ['memory', true],
  ['sqlite', false],
  ['sqlite', true],
] as const)(
  '%s recovers only proven cross-run coordination headroom after an epoch replacement (prior UNKNOWN: %s)',
  async (backend, unknown) => {
    class PlannerFake extends FakeSpawner {
      rejectPlanner = false;
      override spawn(request: SpawnRequest) {
        if (!this.rejectPlanner || request.role !== 'planner') return super.spawn(request);
        this.requests.push(request);
        return Promise.reject(new SpawnFailure('unknown', 'synthetic discarded planner identity'));
      }
    }
    const spawner = new PlannerFake();
    const open = stores(backend);
    let storage = open();
    const start = (cap: number) =>
      setup(cap, spawner, storage instanceof MemoryStore ? storage : storage.attempt);
    let { crew, store, member } = start(4);
    const restart = async () => {
      await crew.stopReviewRecoveryLoop();
      if (!(storage instanceof MemoryStore)) storage.close();
      storage = open();
      ({ crew, store, member } = start(1));
    };
    const parked = await crew.start(op, input('parked'));
    await crew.submitPlan(member(parked.id, 'planner'), parked.id, plan);
    const task = crew.claimTask(member(parked.id, 'worker'), parked.id)!;
    await crew.reportOutcome(member(parked.id, 'worker'), parked.id, task.id, 'failed');
    expect(store.getCrewRun(tenantId, parked.id)?.state).toBe('paused');
    await crew.setEmbeddedMemberLimit(1);
    const request = {
      key: 'request',
      affectedTaskIds: [task.id],
      scopeRationale: 'synthetic scope',
      reason: 'synthetic graph change',
      references: [],
      evidence: [],
      requiresDecision: false,
    };
    if (unknown) {
      spawner.rejectPlanner = true;
      expect((await crew.requestChange(op, parked.id, request)).status).toBe('pending');
      await restart();
      spawner.rejectPlanner = false;
    }
    const full = await crew.start(op, input('occupies cap'));
    const before = spawner.requests.length;
    expect((await crew.requestChange(op, parked.id, request)).status).toBe('pending');
    expect(spawner.requests).toHaveLength(before);
    await restart();
    crew.cancel(op, full.id);
    await crew.reconcileEmbeddedCapacity();
    await crew.reconcileEmbeddedCapacity();
    expect(spawner.requests.slice(before).map((r) => [r.crewRunId, r.role])).toEqual(
      unknown ? [] : [[parked.id, 'planner']],
    );
    expect(
      store.listCrewRecords(tenantId, parked.id).filter((r) => r.kind === 'request'),
    ).toHaveLength(1);
  },
);

it('admits the exact deferred planner after authorizing a structured blocker despite the retained needs_decision summary', async () => {
  const h = setup(4);
  const run = await h.crew.start(op, input('decision-blocked'));
  await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, plan);
  const worker = h.member(run.id, 'worker');
  const task = h.crew.claimTask(worker, run.id)!;
  await h.crew.reportOutcome(worker, run.id, task.id, 'failed', {
    kind: 'owner_decision',
    reason: 'owner approval',
    references: [],
    evidence: [],
  });
  expect(h.store.getCrewRun(tenantId, run.id)).toMatchObject({
    state: 'paused',
    summary: { reason: 'needs_decision' },
  });
  const request = h.store.listCrewRecords(tenantId, run.id).find((r) => r.kind === 'request')!;
  await h.crew.setEmbeddedMemberLimit(1);
  const full = await h.crew.start(op, input('capacity holder'));
  const before = h.spawner.requests.length;
  await h.crew.decideChange(op, run.id, request.key, {
    key: 'authorize',
    decision: 'authorize',
    expectedRevision: h.store.getCrewRevision(tenantId, run.id),
    guidance: 'one scoped graph change',
    affectedTaskIds: [task.id],
  });
  expect(
    h.store.getCrewRecord(tenantId, run.id, 'embedded_capacity', `deferred:request:${request.key}`),
  ).toBeDefined();
  expect(h.spawner.requests).toHaveLength(before);
  h.crew.cancel(op, full.id);
  await h.crew.reconcileEmbeddedCapacity();
  await h.crew.reconcileEmbeddedCapacity();
  expect(h.spawner.requests.slice(before).map((r) => [r.crewRunId, r.role])).toEqual([
    [run.id, 'planner'],
  ]);
});

it('deferred coordination waits for the 029 duty of the authorized task set, not the original task set', async () => {
  const h = setup(4);
  const run = await h.crew.start(op, input('authorized scope'));
  await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, [
    { id: 'a', description: 'synthetic A' },
    { id: 'b', description: 'synthetic B' },
  ]);
  const worker = h.member(run.id, 'worker');
  const a = h.crew.claimTask(worker, run.id)!;
  await h.crew.reportOutcome(worker, run.id, a.id, 'failed');
  const b = h.crew.claimTask(worker, run.id)!;
  await h.crew.reportOutcome(worker, run.id, b.id, 'failed');
  expect(h.store.getCrewRun(tenantId, run.id)).toMatchObject({
    state: 'paused',
    summary: { reason: 'needs_human' },
  });
  await h.crew.setEmbeddedMemberLimit(1);
  const full = await h.crew.start(op, input('capacity holder'));
  await h.crew.requestChange(op, run.id, {
    key: 'change',
    affectedTaskIds: [a.id],
    scopeRationale: 'start with A',
    reason: 'scope',
    references: [],
    evidence: [],
    requiresDecision: true,
  });
  const before = h.spawner.requests.length;
  await h.crew.decideChange(op, run.id, 'change', {
    key: 'authorize',
    decision: 'authorize',
    expectedRevision: h.store.getCrewRevision(tenantId, run.id),
    guidance: 'B only',
    affectedTaskIds: [b.id],
  });
  expect(
    h.store.getCrewRecord(tenantId, run.id, 'embedded_capacity', 'deferred:request:change'),
  ).toBeDefined();
  const origin = {
    tenantId,
    actorId: op.actorId,
    threadId: 'thr_owner',
    projectId: 'proj_fixture',
  };
  const event = {
    id: 'duty-B',
    runId: run.id,
    taskId: b.id,
    attempt: 0,
    kind: 'failed' as const,
    triggerId: 'failure-B',
    nextDuty: 'verify B',
    evidence: [],
    createdAt: run.createdAt,
  };
  h.store.appendSupervisionRecord({ kind: 'event', key: event.id, runId: run.id, origin, event });
  h.crew.cancel(op, full.id);
  await h.crew.reconcileEmbeddedCapacity();
  expect(h.spawner.requests).toHaveLength(before);
  expect(
    h.store.getCrewRecord(tenantId, run.id, 'embedded_capacity', 'covered:request:change'),
  ).toBeUndefined();
  const resolution = {
    key: 'resolve-B',
    runId: run.id,
    eventId: event.id,
    expectedVersion: 1,
    disposition: 'handled' as const,
    reason: 'B verified',
    evidence: [],
  };
  h.store.appendSupervisionRecord({
    kind: 'command',
    operation: 'resolve',
    key: resolution.key,
    runId: run.id,
    origin,
    input: resolution,
    result: { ...event, version: 2, status: 'handled' },
  });
  await h.crew.reconcileEmbeddedCapacity();
  await h.crew.reconcileEmbeddedCapacity();
  expect(h.spawner.requests.slice(before).map((r) => [r.crewRunId, r.role])).toEqual([
    [run.id, 'planner'],
  ]);
});

it.each(['before', 'after'] as const)(
  'an overlapping open PR14 decision blocks a capacity deferral (%s original request)',
  async (when) => {
    const h = setup(4);
    const run = await h.crew.start(op, input('overlapping decisions'));
    await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, plan);
    const worker = h.member(run.id, 'worker');
    const task = h.crew.claimTask(worker, run.id)!;
    await h.crew.reportOutcome(worker, run.id, task.id, 'failed');
    expect(h.store.getCrewRun(tenantId, run.id)).toMatchObject({
      state: 'paused',
      summary: { reason: 'needs_human' },
    });
    await h.crew.setEmbeddedMemberLimit(1);
    const full = await h.crew.start(op, input('capacity holder'));
    const before = h.spawner.requests.length;
    const request = (key: string, requiresDecision: boolean) =>
      h.crew.requestChange(op, run.id, {
        key,
        scopeRationale: 'shared task scope',
        reason: 'fixture',
        affectedTaskIds: [task.id],
        references: [],
        evidence: [],
        requiresDecision,
      });
    const record = (kind: string) =>
      h.store.getCrewRecord(tenantId, run.id, 'embedded_capacity', `${kind}:request:A`);
    if (when === 'before') await request('B', true);
    expect((await request('A', false)).status).toBe('pending');
    expect(Boolean(record('deferred'))).toBe(when === 'after');
    if (when === 'after') await request('B', true);
    expect(h.spawner.requests).toHaveLength(before);
    h.crew.cancel(op, full.id);
    await h.crew.reconcileEmbeddedCapacity();
    expect(h.spawner.requests).toHaveLength(before);
    expect(record('covered')).toBeUndefined();
    await h.crew.decideChange(op, run.id, 'B', {
      key: 'decline-B',
      decision: 'decline',
      expectedRevision: h.store.getCrewRevision(tenantId, run.id),
      affectedTaskIds: [task.id],
      guidance: 'B declined; only A remains',
    });
    await h.crew.reconcileEmbeddedCapacity();
    await h.crew.reconcileEmbeddedCapacity();
    expect(h.spawner.requests.slice(before).map((r) => [r.crewRunId, r.role])).toEqual(
      when === 'after' ? [[run.id, 'planner']] : [],
    );
  },
);

it('does not duplicate a reviewer whose deferred reservation wins while event-driven healing awaits another role', async () => {
  let settle: ((result: { bbThreadId: string }) => void) | undefined;
  class StalledReviewer extends FakeSpawner {
    override spawn(request: SpawnRequest) {
      if (request.role !== 'reviewer') return super.spawn(request);
      this.requests.push(request);
      return new Promise<{ bbThreadId: string }>((resolve) => {
        settle = resolve;
      });
    }
  }
  const h = setup(2, new StalledReviewer());
  const reviewer = h.store.getRoleDefinition(tenantId, 'reviewer')!;
  h.store.upsertRoleDefinition(tenantId, {
    ...reviewer,
    key: 'second_reviewer',
    description: 'Second reviewer',
  });
  const occupant = await h.crew.start(op, input('other'));
  const run = await h.crew.start(op, input('two reviewers'));
  await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, plan);
  expect(h.store.listCrewMembers(run.id).map((m) => m.role)).toEqual(['planner']);
  h.crew.cancel(op, occupant.id);
  await h.crew.reconcileEmbeddedCapacity();
  const worker = h.member(run.id, 'worker');
  const task = h.crew.claimTask(worker, run.id)!;
  // Expose headroom without running the increase pass; drive that pass only after A starts.
  h.config.maxWorkers = 10;
  const outcome = h.crew.reportOutcome(worker, run.id, task.id, 'completed');
  await expect.poll(() => Boolean(settle)).toBe(true);
  try {
    await h.crew.reconcileEmbeddedCapacity();
    expect(h.spawner.requests.filter((r) => r.role === 'second_reviewer')).toHaveLength(1);
  } finally {
    settle!({ bbThreadId: 'fixture-reviewer' });
    await outcome;
  }
  expect(h.spawner.requests.filter((r) => r.role === 'second_reviewer')).toHaveLength(1);
  expect(h.store.listCrewMembers(run.id).filter((m) => m.role === 'second_reviewer')).toHaveLength(
    1,
  );
});

it.each(['memory', 'sqlite'] as const)(
  '%s capacity triggers cannot admit first placement across a real unresolved 028 recovery',
  async (backend) => {
    const storage = stores(backend)();
    const h = setup(
      4,
      new FakeSpawner(),
      storage instanceof MemoryStore ? storage : storage.attempt,
    );
    h.store.upsertRoleDefinition(tenantId, {
      ...h.store.getRoleDefinition(tenantId, 'worker')!,
      key: 'specialist',
    });
    const full = await h.crew.start(op, input('capacity holder'));
    const run = await h.crew.start(op, {
      ...input('recovery blocks deferral'),
      config: { workerConcurrency: 1, reviewIterationCap: 1 },
    });
    await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, [
      { id: 'regular', description: 'first task' },
      { id: 'second', role: 'specialist', description: 'deferred work' },
    ]);
    expect(
      h.store.getCrewRecord(tenantId, run.id, 'embedded_capacity', 'deferred:role:specialist'),
    ).toBeDefined();
    const worker = h.member(run.id, 'worker'),
      task = h.crew.claimTask(worker, run.id)!;
    await h.crew.reportOutcome(worker, run.id, task.id, 'completed');
    await h.crew.submitReview(
      h.member(run.id, 'reviewer'),
      run.id,
      task.id,
      'MAJOR_RETHINK',
      'real capped rethink',
    );
    expect(h.crew.getRunDetail(op, run.id).reviewRecoveries).toEqual([
      expect.objectContaining({ status: 'needs_operator' }),
    ]);
    expect(h.store.getCrewRun(tenantId, run.id)?.state).toBe('executing');
    const before = h.spawner.requests.length;
    h.crew.cancel(op, full.id);
    await h.crew.reconcileEmbeddedCapacity();
    await h.crew.setEmbeddedMemberLimit(5);
    expect(h.spawner.requests).toHaveLength(before);
    expect(h.store.listCrewMembers(run.id).filter((m) => m.role === 'specialist')).toHaveLength(0);
    expect(
      h.store.getCrewRecord(tenantId, run.id, 'embedded_capacity', 'covered:role:specialist'),
    ).toBeUndefined();
  },
);

it('continues a bounded capacity pass past a stalled launch without reopening its reservation', async () => {
  let oldest = '';
  let release: ((value: { bbThreadId: string }) => void) | undefined;
  class StalledWorker extends FakeSpawner {
    override spawn(request: SpawnRequest) {
      if (request.crewRunId !== oldest || request.role !== 'worker') return super.spawn(request);
      this.requests.push(request);
      return new Promise<{ bbThreadId: string }>((resolve) => {
        release = resolve;
      });
    }
  }
  const h = setup(2, new StalledWorker());
  const a = await h.crew.start(op, input('A')),
    b = await h.crew.start(op, input('B'));
  const [first, second] = [a, b].sort((x, y) => x.id.localeCompare(y.id));
  oldest = first!.id;
  for (const run of [first!, second!])
    await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, plan);
  const increase = h.crew.setEmbeddedMemberLimit(4);
  try {
    await expect.poll(() => Boolean(release)).toBe(true);
    await expect
      .poll(() => h.spawner.requests.filter((r) => r.role === 'worker').map((r) => r.crewRunId), {
        timeout: 2400,
      })
      .toEqual([oldest, second!.id]);
    await increase;
    await h.crew.reconcileEmbeddedCapacity();
    expect(h.spawner.requests.filter((r) => r.role === 'worker')).toHaveLength(2);
    expect(h.store.listCrewMembers(oldest).find((m) => m.role === 'worker')).toMatchObject({
      state: 'spawning',
      bbThreadId: null,
    });
    expect(
      h.store.getCrewRecord(tenantId, oldest, 'embedded_capacity', 'covered:role:worker'),
    ).toBeDefined();
  } finally {
    release?.({ bbThreadId: 'thr_stalled_worker' });
    await increase;
  }
});

it.each(['manual pause', 'pending 028', 'unknown 028', 'unsettled 029', 'limit decrease'] as const)(
  'rechecks deferred admission after awaiting a first reviewer: %s',
  async (guard) => {
    let settle: ((result: { bbThreadId: string }) => void) | undefined;
    class StalledReviewer extends FakeSpawner {
      override spawn(request: SpawnRequest) {
        if (request.role !== 'reviewer') return super.spawn(request);
        this.requests.push(request);
        return new Promise<{ bbThreadId: string }>((resolve) => {
          settle = resolve;
        });
      }
    }
    const h = setup(2, new StalledReviewer());
    h.store.upsertRoleDefinition(tenantId, {
      ...h.store.getRoleDefinition(tenantId, 'reviewer')!,
      key: 'second_reviewer',
      description: 'Second reviewer',
    });
    const occupant = await h.crew.start(op, input('other'));
    const run = await h.crew.start(op, input('deferred review'));
    await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, plan);
    h.crew.cancel(op, occupant.id);
    await h.crew.reconcileEmbeddedCapacity();
    const task = h.crew.claimTask(h.member(run.id, 'worker'), run.id)!;
    // A persisted completion without event-driven follow-up (e.g. a closed former owner).
    h.store.updateTask({ ...h.store.getTask(tenantId, task.id)!, state: 'completed' });
    const increase = h.crew.setEmbeddedMemberLimit(10);
    await expect.poll(() => Boolean(settle)).toBe(true);
    try {
      switch (guard) {
        case 'manual pause':
          h.crew.pause(op, run.id);
          break;
        case 'limit decrease':
          await h.crew.setEmbeddedMemberLimit(3);
          break;
        case 'unknown 028':
          h.store.putCrewRecord({
            tenantId,
            crewRunId: run.id,
            kind: 'review_recovery_dispatch',
            key: 'existing',
            payload: { type: 'intent', memberId: 'fixture', deadline: '2099-01-01T00:00:00.000Z' },
            result: {},
          });
          h.store.putCrewRecord({
            tenantId,
            crewRunId: run.id,
            kind: 'review_recovery_dispatch',
            key: 'existing:settled',
            payload: { type: 'settlement' },
            result: { status: 'unknown' },
          });
          break;
        case 'pending 028': {
          const sibling = {
            ...h.store.getTask(tenantId, task.id)!,
            id: `${run.id}:sibling`,
            state: 'needs_human' as const,
            attempt: 1,
          };
          h.store.insertTask(sibling);
          h.store.insertReview({
            id: 'review-fixture',
            tenantId,
            crewRunId: run.id,
            taskId: sibling.id,
            attempt: 0,
            decision: 'NEEDS_WORK',
            feedback: 'synthetic',
            createdAt: run.createdAt,
          });
          h.store.putCrewRecord({
            tenantId,
            crewRunId: run.id,
            kind: 'review_recovery',
            key: 'review-fixture',
            payload: { taskId: sibling.id, attempt: 1, reviewer: 'fixture' },
            result: {},
          });
          break;
        }
        case 'unsettled 029': {
          const origin = {
            tenantId,
            actorId: op.actorId,
            threadId: 'thr_op',
            projectId: 'proj_fixture',
            mode: 'auto' as const,
          };
          h.store.appendSupervisionRecord({
            kind: 'event',
            key: 'duty',
            runId: run.id,
            origin,
            event: {
              id: 'duty',
              runId: run.id,
              taskId: task.id,
              attempt: 0,
              kind: 'failed',
              triggerId: 'failure',
              nextDuty: 'Inspect',
              evidence: [],
              createdAt: run.createdAt,
            },
          });
          break;
        }
      }
    } finally {
      settle!({ bbThreadId: 'fixture-reviewer' });
      await increase;
    }
    expect(h.spawner.requests.filter((r) => r.role === 'second_reviewer')).toHaveLength(0);
    expect(
      h.store.listCrewMembers(run.id).filter((m) => m.role === 'second_reviewer'),
    ).toHaveLength(0);
  },
);

it.each(['memory', 'sqlite'] as const)(
  '%s releases a stopped epoch without waiting for an unsettled capacity dispatch',
  async (backend) => {
    let settle!: (result: { bbThreadId: string }) => void;
    class Stalled extends FakeSpawner {
      override spawn(request: SpawnRequest) {
        if (request.role !== 'worker') return super.spawn(request);
        this.requests.push(request);
        return new Promise<{ bbThreadId: string }>((resolve) => {
          settle = resolve;
        });
      }
    }
    const open = stores(backend);
    const first = open();
    const h = setup(1, new Stalled(), first instanceof MemoryStore ? first : first.attempt);
    const run = await h.crew.start(op, input('deferred worker'));
    await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, plan);
    expect(h.spawner.requests.map((r) => r.role)).toEqual(['planner']);
    const increase = h.crew.setEmbeddedMemberLimit(3);
    while (!settle) await Promise.resolve();
    const stop = h.crew.stopReviewRecoveryLoop();
    let alarm: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        stop,
        new Promise<never>((_, reject) => {
          alarm = setTimeout(() => reject(new Error('teardown blocked by old launch')), 200);
        }),
      ]);
      const before = h.store.listCrewMembers(run.id);
      if (!(first instanceof MemoryStore)) first.close();
      const next = open();
      const successor = setup(3, h.spawner, next instanceof MemoryStore ? next : next.attempt);
      await successor.crew.reconcileEmbeddedCapacity();
      settle({ bbThreadId: 'thr_late' });
      await increase;
      await successor.crew.reconcileEmbeddedCapacity();
      expect(successor.store.listCrewMembers(run.id)).toEqual(before);
      expect(h.spawner.requests.filter((r) => r.role === 'worker')).toHaveLength(1);
    } finally {
      clearTimeout(alarm);
      settle({ bbThreadId: 'thr_late' });
      await Promise.all([stop, increase]);
    }
  },
);

it.each([
  ['memory', false],
  ['memory', true],
  ['sqlite', false],
  ['sqlite', true],
] as const)(
  '%s roster admits only proven deferred first placements after close/reopen (prior UNKNOWN: %s)',
  async (backend, unknown) => {
    class UnknownSpawner extends FakeSpawner {
      override spawn(request: SpawnRequest) {
        if (request.role === 'planner') return super.spawn(request);
        this.requests.push(request);
        return Promise.reject(new SpawnFailure('unknown', 'synthetic lost identity'));
      }
    }
    const open = stores(backend);
    const first = open();
    const h = setup(
      unknown ? 16 : 1,
      unknown ? new UnknownSpawner() : new FakeSpawner(),
      first instanceof MemoryStore ? first : first.attempt,
    );
    const run = await h.crew.start(op, input('worker and reviewer'));
    await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, plan);
    const before = h.spawner.requests.length;
    expect(h.spawner.requests.map((r) => r.role)).toEqual(
      unknown ? ['planner', 'reviewer', 'worker'] : ['planner'],
    );
    await h.crew.stopReviewRecoveryLoop();
    if (!(first instanceof MemoryStore)) first.close();
    const next = open();
    const successor = setup(16, h.spawner, next instanceof MemoryStore ? next : next.attempt);
    await successor.crew.reconcileEmbeddedCapacity();
    expect(h.spawner.requests.slice(before).map((r) => r.role)).toEqual(unknown ? [] : ['worker']);
    // Review work becomes available without a task-outcome event in this epoch.
    const [task] = successor.store.listTasks(run.id);
    successor.store.updateTask({ ...task!, state: 'completed' });
    await successor.crew.reconcileEmbeddedCapacity();
    await successor.crew.reconcileEmbeddedCapacity();
    expect(h.spawner.requests.slice(before).map((r) => r.role)).toEqual(
      unknown ? [] : ['worker', 'reviewer'],
    );
  },
);
