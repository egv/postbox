import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { makeHarness, FakeWaker, type TestHarness } from '../helpers';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import type { Caller } from '../../src/domain/types';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});
const caller = (actorId: string): Caller => ({ tenantId: 'default', actorId });
const role = (runId: string, name: string) =>
  h.services.store
    .listCrewMembers(runId)
    .find((m) => m.role === name && m.state !== 'dead' && m.state !== 'finished')!.id;

async function makeSqliteHarness(path = ':memory:'): Promise<TestHarness> {
  const store = new SqliteStore(path);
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
  app.addHook('onClose', () => store.close());
  await app.ready();
  return { app, services, clock, spawner, waker, registerActor: async () => 'unused' };
}

// Historical FleetOS graph, stripped to IDs and edges; no FleetOS source or actions.
const graph: Array<[number, number[]]> = [
  [2656, [2689]],
  [2657, [2656]],
  [2658, [2656]],
  [2661, [2690, 2691, 2692, 2693]],
  [2662, [2661, 2657, 2658]],
  [2682, []],
  [2683, []],
  [2684, [2682, 2730]],
  [2685, [2682, 2730]],
  [2686, [2684, 2685]],
  [2687, [2686]],
  [2689, [2687, 2730]],
  [2690, [2656, 2657]],
  [2691, [2656, 2657]],
  [2692, [2656, 2657]],
  [2693, [2656, 2657]],
  [2728, []],
  [2729, [2728]],
  [2730, [2683, 2729, 2731]],
  [2731, [2728, 2729]],
];
const shipped = [2682, 2683, 2684, 2685, 2686, 2687, 2728, 2729, 2730, 2731];
const header = (actor: string) => ({ 'x-postbox-actor': actor });

describe.each([
  ['memory', makeHarness],
  ['sqlite', makeSqliteHarness],
])('%s same-run dynamic dependency', (_name, make) => {
  it('preserves ten shipped slices and nine blocked descendants until both new gates ship', async () => {
    h = await make();
    const op = caller('operator');
    const run = await h.services.crew.start(op, {
      brief: 'Exact production parity, design before implementation',
      workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3 },
    });
    const id = (n: number) => `${run.id}:issue-${n}`;
    const planner = role(run.id, 'planner');
    await h.services.crew.submitPlan(
      caller(planner),
      run.id,
      graph.map(([n, deps]) => ({
        id: `issue-${n}`,
        description: `issue-${n}`,
        dependsOn: deps.map((d) => `issue-${d}`),
      })),
    );
    const worker = role(run.id, 'worker');
    const reviewer = role(run.id, 'reviewer');
    const store = h.services.store;
    for (const n of shipped) {
      const task = store.getTask('default', id(n))!;
      store.updateTask({ ...task, state: 'completed', claimedBy: worker });
      store.insertReview({
        id: `review-${n}`,
        tenantId: 'default',
        crewRunId: run.id,
        taskId: task.id,
        attempt: task.attempt,
        decision: 'SHIP',
        feedback: 'accepted',
        createdAt: task.updatedAt,
      });
    }
    const original = store.getTask('default', id(2689))!;
    store.updateTask({ ...original, state: 'claimed', claimedBy: worker });
    const unrelatedReservation = {
      id: 'reservation-other',
      tenantId: 'default',
      path: '/tmp/fixture/other',
      holderActorId: 'independent-worker',
      crewRunId: run.id,
      state: 'held' as const,
      createdAt: original.createdAt,
      releasedAt: null,
    };
    store.insertReservation(unrelatedReservation);
    const snapshots = shipped.map((n) => [
      store.getTask('default', id(n)),
      store.listReviewsForTask(id(n)),
    ]);
    const report = await h.app.inject({
      method: 'POST',
      url: `/v1/crew/runs/${run.id}/tasks/${encodeURIComponent(id(2689))}/outcome`,
      headers: header(worker),
      payload: {
        outcome: 'failed',
        blocker: {
          kind: 'technical_dependency',
          reason: 'Knowledge contour is missing',
          references: ['https://github.com/egv/fleetos/issues/2818'],
          evidence: ['red feature 66'],
          suggestedPrerequisite: 'reviewed design and implementation',
        },
      },
    });
    expect(report.statusCode).toBe(200);
    const requests = store.listCrewRecords('default', run.id).filter((r) => r.kind === 'request');
    expect(requests).toHaveLength(1);
    expect(store.getTask('default', id(2689))?.claimedBy).toBeNull();
    const patch = {
      key: 'patch-1',
      requestId: requests[0]!.key,
      expectedRevision: store.getCrewRevision('default', run.id),
      assessment: { inScope: true, rationale: 'required for exact parity' },
      tasks: [
        { id: id(2818), description: 'design', dependsOn: [] },
        { id: `${run.id}:impl`, description: 'implementation', dependsOn: [id(2818)] },
      ],
      edges: [{ taskId: id(2689), dependsOn: `${run.id}:impl` }],
    };
    const amended = await h.app.inject({
      method: 'POST',
      url: `/v1/crew/runs/${run.id}/amendments`,
      headers: header(planner),
      payload: patch,
    });
    expect(amended.statusCode).toBe(200);
    expect(
      shipped.map((n) => [store.getTask('default', id(n)), store.listReviewsForTask(id(n))]),
    ).toEqual(snapshots);
    expect(
      graph
        .filter(([n]) => !shipped.includes(n) && n !== 2689)
        .every(([n]) => store.getTask('default', id(n))?.state === 'blocked'),
    ).toBe(true);
    const design = h.services.crew.claimTask(caller(worker), run.id)!;
    expect(design.id).toBe(id(2818));
    await h.services.crew.reportOutcome(caller(worker), run.id, design.id, 'completed');
    expect(h.services.crew.claimTask(caller(worker), run.id)).toBeNull();
    await h.services.crew.submitReview(
      caller(reviewer),
      run.id,
      design.id,
      'SHIP',
      'design accepted',
    );
    const impl = h.services.crew.claimTask(caller(worker), run.id)!;
    expect(impl.id).toBe(`${run.id}:impl`);
    await h.services.crew.reportOutcome(caller(worker), run.id, impl.id, 'completed');
    expect(h.services.crew.claimTask(caller(worker), run.id)).toBeNull();
    await h.services.crew.submitReview(
      caller(reviewer),
      run.id,
      impl.id,
      'SHIP',
      'implementation accepted',
    );
    const resumed = h.services.crew.claimTask(caller(worker), run.id)!;
    expect(resumed.id).toBe(id(2689));
    expect(resumed.attempt).toBe(original.attempt + 1);
    expect(resumed.description).toContain('Knowledge contour is missing');
    expect(resumed.description).toContain('red feature 66');
    expect(store.getReservation('default', unrelatedReservation.id)).toEqual(unrelatedReservation);
    expect(
      shipped.map((n) => [store.getTask('default', id(n)), store.listReviewsForTask(id(n))]),
    ).toEqual(snapshots);
  });
});

it('rejects worker authority and stale patches while exact retries are idempotent', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'bounded',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const planner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(planner), run.id, [
    { id: 'work', description: 'work' },
    { id: 'independent', description: 'independent' },
  ]);
  const worker = role(run.id, 'worker');
  const request = {
    key: 'req',
    affectedTaskIds: [`${run.id}:work`],
    scopeRationale: 'bounded',
    reason: 'missing',
    references: [],
    evidence: [],
    requiresDecision: false,
  };
  const url = `/v1/crew/runs/${run.id}/change-requests`;
  expect(
    (await h.app.inject({ method: 'POST', url, headers: header(worker), payload: request }))
      .statusCode,
  ).toBe(403);
  const first = await h.app.inject({
    method: 'POST',
    url,
    headers: header('operator'),
    payload: request,
  });
  expect(first.statusCode).toBe(200);
  expect(
    (
      await h.app.inject({ method: 'POST', url, headers: header('operator'), payload: request })
    ).json(),
  ).toEqual(first.json());
  expect(
    (
      await h.app.inject({
        method: 'POST',
        url,
        headers: header('operator'),
        payload: { ...request, reason: 'different' },
      })
    ).statusCode,
  ).toBe(409);
  const patch = {
    key: 'patch',
    requestId: 'req',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    assessment: { inScope: true, rationale: 'bounded' },
    tasks: [{ id: `${run.id}:prereq`, description: 'prerequisite' }],
    edges: [{ taskId: `${run.id}:work`, dependsOn: `${run.id}:prereq` }],
  };
  const patchUrl = `/v1/crew/runs/${run.id}/amendments`;
  expect(
    (await h.app.inject({ method: 'POST', url: patchUrl, headers: header(worker), payload: patch }))
      .statusCode,
  ).toBe(403);
  expect(h.services.crew.claimTask(caller(worker), run.id)?.id).toBe(`${run.id}:independent`);
  expect(
    (
      await h.app.inject({
        method: 'POST',
        url: patchUrl,
        headers: header(planner),
        payload: patch,
      })
    ).statusCode,
  ).toBe(409);
  const revised = {
    ...patch,
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
  };
  const accepted = await h.app.inject({
    method: 'POST',
    url: patchUrl,
    headers: header(planner),
    payload: revised,
  });
  expect(accepted.statusCode).toBe(200);
  expect(h.services.store.getTask('default', `${run.id}:work`)?.attempt).toBe(0);
  expect(accepted.json().revision).toBe(h.services.store.getCrewRevision('default', run.id));
  expect(
    (
      await h.app.inject({
        method: 'POST',
        url: patchUrl,
        headers: header(planner),
        payload: revised,
      })
    ).json(),
  ).toEqual(accepted.json());
  expect(
    (
      await h.app.inject({
        method: 'POST',
        url: patchUrl,
        headers: header(planner),
        payload: { ...revised, assessment: { inScope: true, rationale: 'changed' } },
      })
    ).statusCode,
  ).toBe(409);
});

it('pauses for an owner decision only after independent work is reviewed', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'decision',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const planner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(planner), run.id, [
    { id: 'a-decision', description: 'decision' },
    { id: 'b-independent', description: 'independent' },
  ]);
  const worker = role(run.id, 'worker');
  const reviewer = role(run.id, 'reviewer');
  const task = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed', {
    kind: 'owner_decision',
    reason: 'approval needed',
    references: [],
    evidence: [],
  });
  expect(h.services.crew.getRunDetail(caller('operator'), run.id).run.state).toBe('executing');
  const independent = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, independent.id, 'completed');
  await h.services.crew.submitReview(caller(reviewer), run.id, independent.id, 'SHIP', 'accepted');
  expect(h.services.crew.getRunDetail(caller('operator'), run.id).run.state).toBe('paused');
});

it('rejects invalid roles and cannot turn a decision blocker into an approved technical request', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'authority',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const planner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(planner), run.id, [
    { id: 'a', description: 'a' },
    { id: 'b', description: 'b' },
  ]);
  const worker = role(run.id, 'worker');
  const task = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed', {
    kind: 'owner_decision',
    reason: 'budget choice',
    references: [],
    evidence: [],
  });
  const blocker = h.services.store
    .listCrewRecords('default', run.id)
    .find((r) => r.kind === 'blocker')!;
  const body = {
    key: 'req2',
    affectedTaskIds: [task.id],
    scopeRationale: 'claimed scope',
    reason: 'dependency',
    references: [],
    evidence: [],
    requiresDecision: false,
    blockerId: blocker.key,
    assessment: { inScope: true, rationale: 'claimed' },
  };
  const request = await h.services.crew.requestChange(caller(planner), run.id, body);
  expect(request.status).toBe('needs_decision');
  await expect(
    h.services.crew.requestChange(caller(planner), run.id, {
      ...body,
      key: 'missing',
      blockerId: 'foreign',
    }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  const bypass = await h.services.crew.requestChange(caller('operator'), run.id, {
    ...body,
    key: 'bypass',
    blockerId: undefined,
  });
  await expect(
    h.services.crew.amendGraph(caller(planner), run.id, {
      key: 'bypass-patch',
      requestId: bypass.id as string,
      expectedRevision: h.services.store.getCrewRevision('default', run.id),
      assessment: { inScope: true, rationale: 'claimed' },
      tasks: [{ id: `${run.id}:bypass`, description: 'unapproved' }],
      edges: [{ taskId: task.id, dependsOn: `${run.id}:bypass` }],
    }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  const opReq = await h.services.crew.requestChange(caller('operator'), run.id, {
    ...body,
    key: 'req3',
    blockerId: undefined,
    affectedTaskIds: [`${run.id}:b`],
  });
  const rev = h.services.store.getCrewRevision('default', run.id);
  await expect(
    h.services.crew.amendGraph(caller(planner), run.id, {
      key: 'patch',
      requestId: opReq.id as string,
      expectedRevision: rev,
      assessment: { inScope: true, rationale: 'within scope' },
      tasks: [{ id: `${run.id}:unclaimable`, description: 'bad role', role: 'planner' }],
      edges: [{ taskId: `${run.id}:b`, dependsOn: `${run.id}:unclaimable` }],
    }),
  ).rejects.toMatchObject({ code: 'INVALID_PLAN' });
  expect(h.services.store.getCrewRevision('default', run.id)).toBe(rev);
});

it('replaces a retired planner once when technical requests arrive concurrently', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'replan',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const oldPlanner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(oldPlanner), run.id, [
    { id: 'a', description: 'a' },
    { id: 'b', description: 'b' },
    { id: 'c', description: 'c' },
  ]);
  const worker = role(run.id, 'worker');
  const task = h.services.crew.claimTask(caller(worker), run.id)!;
  const member = h.services.store.getCrewMember('default', oldPlanner)!;
  h.services.store.updateCrewMember({ ...member, state: 'finished' });
  await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed', {
    kind: 'technical_dependency',
    reason: 'missing',
    references: ['issue'],
    evidence: ['RED'],
  });
  await Promise.all(
    ['b', 'c'].map((id) =>
      h.services.crew.requestChange(caller('operator'), run.id, {
        key: id,
        affectedTaskIds: [`${run.id}:${id}`],
        scopeRationale: 'bounded',
        reason: 'prerequisite',
        references: [],
        evidence: [],
        requiresDecision: false,
      }),
    ),
  );
  const planners = h.services.store
    .listCrewMembers(run.id)
    .filter((m) => m.role === 'planner' && (m.state === 'active' || m.state === 'spawning'));
  expect(planners).toHaveLength(1);
  expect(planners[0]!.id).not.toBe(oldPlanner);
  expect(h.services.crew.getRunDetail(caller('operator'), run.id).run.state).toBe('executing');
});

it('resolves a decision explicitly without resuming a paused run', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'decision',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  await h.services.crew.submitPlan(caller(role(run.id, 'planner')), run.id, [
    { id: 'work', description: 'work' },
  ]);
  const worker = role(run.id, 'worker');
  const task = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed', {
    kind: 'owner_decision',
    reason: 'budget',
    references: [],
    evidence: [],
  });
  expect(h.services.crew.getRunDetail(caller('operator'), run.id).run.state).toBe('paused');
  const request = h.services.store
    .listCrewRecords('default', run.id)
    .find((r) => r.kind === 'request')!;
  const decision = {
    key: 'decision',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    decision: 'authorize' as const,
    guidance: 'approved bounded work',
    affectedTaskIds: [task.id],
  };
  const result = await h.services.crew.decideChange(
    caller('operator'),
    run.id,
    request.key,
    decision,
  );
  expect(result.status).toBe('pending');
  expect(result.revision).toBe(h.services.store.getCrewRevision('default', run.id));
  expect(
    await h.services.crew.decideChange(caller('operator'), run.id, request.key, decision),
  ).toEqual(result);
  expect(h.services.crew.getRunDetail(caller('operator'), run.id).run.state).toBe('paused');
  const newPlanner = role(run.id, 'planner');
  await h.services.crew.amendGraph(caller(newPlanner), run.id, {
    key: 'p',
    requestId: request.key,
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    assessment: { inScope: true, rationale: 'operator authorized' },
    tasks: [{ id: `${run.id}:prereq`, description: 'prerequisite' }],
    edges: [{ taskId: task.id, dependsOn: `${run.id}:prereq` }],
  });
  expect(h.services.crew.getRunDetail(caller('operator'), run.id).run.state).toBe('paused');
  await h.services.crew.resume(caller('operator'), run.id);
  const newWorker = role(run.id, 'worker');
  const prerequisite = h.services.crew.claimTask(caller(newWorker), run.id)!;
  await h.services.crew.reportOutcome(caller(newWorker), run.id, prerequisite.id, 'completed');
  await h.services.crew.submitReview(
    caller(role(run.id, 'reviewer')),
    run.id,
    prerequisite.id,
    'SHIP',
    'accepted',
  );
  const resumed = h.services.crew.claimTask(caller(newWorker), run.id)!;
  expect(resumed.id).toBe(task.id);
  expect(resumed.attempt).toBe(task.attempt + 1);
  expect(resumed.description).toContain('approved bounded work');
});

it('commits an idempotent decline with the current revision and does not retry rejected work', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'decision',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  await h.services.crew.submitPlan(caller(role(run.id, 'planner')), run.id, [
    { id: 'a', description: 'a' },
    { id: 'b', description: 'b' },
  ]);
  const taskId = `${run.id}:a`;
  await h.services.crew.requestChange(caller('operator'), run.id, {
    key: 'r',
    affectedTaskIds: [taskId],
    scopeRationale: 'uncertain',
    reason: 'choice',
    references: [],
    evidence: [],
    requiresDecision: true,
  });
  const input = {
    key: 'decision',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    decision: 'decline' as const,
    guidance: 'do not proceed',
    affectedTaskIds: [taskId],
  };
  const result = await h.services.crew.decideChange(caller('operator'), run.id, 'r', input);
  expect(result.revision).toBe(h.services.store.getCrewRevision('default', run.id));
  expect(await h.services.crew.decideChange(caller('operator'), run.id, 'r', input)).toEqual(
    result,
  );
  expect(h.services.store.getTask('default', taskId)?.state).toBe('needs_human');
});

it('blocks a newly authorized affected task when the operator changes the bounded set', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'decision',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  await h.services.crew.submitPlan(caller(role(run.id, 'planner')), run.id, [
    { id: 'a', description: 'a' },
    { id: 'b', description: 'b' },
  ]);
  await h.services.crew.requestChange(caller('operator'), run.id, {
    key: 'r',
    affectedTaskIds: [`${run.id}:a`],
    scopeRationale: 'uncertain',
    reason: 'choice',
    references: [],
    evidence: [],
    requiresDecision: true,
  });
  const result = await h.services.crew.decideChange(caller('operator'), run.id, 'r', {
    key: 'd',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    decision: 'authorize',
    guidance: 'approve b',
    affectedTaskIds: [`${run.id}:b`],
  });
  expect(result.revision).toBe(h.services.store.getCrewRevision('default', run.id));
  expect(h.services.store.getTask('default', `${run.id}:a`)?.state).toBe('ready');
  expect(h.services.store.getTask('default', `${run.id}:b`)?.state).toBe('blocked');
});

it('pauses an explicit decision-only request and returns the committed revision', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'decision',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  await h.services.crew.submitPlan(caller(role(run.id, 'planner')), run.id, [
    { id: 'a', description: 'a' },
  ]);
  const request = {
    key: 'r',
    affectedTaskIds: [`${run.id}:a`],
    scopeRationale: 'uncertain',
    reason: 'choice',
    references: [],
    evidence: [],
    requiresDecision: true,
  };
  const result = await h.services.crew.requestChange(caller('operator'), run.id, request);
  expect(h.services.crew.getRunDetail(caller('operator'), run.id).run.state).toBe('paused');
  expect(result.revision).toBe(h.services.store.getCrewRevision('default', run.id));
  expect(await h.services.crew.requestChange(caller('operator'), run.id, request)).toEqual(result);
});

it('requires independent acceptance of a same-run external-code handoff', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'known accepted upstream',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const planner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(planner), run.id, [
    { id: 'target', description: 'target' },
  ]);
  const worker = role(run.id, 'worker');
  const reviewer = role(run.id, 'reviewer');
  await h.services.crew.requestChange(caller('operator'), run.id, {
    key: 'external',
    affectedTaskIds: [`${run.id}:target`],
    scopeRationale: 'existing accepted code',
    reason: 'verify handoff',
    references: ['upstream issue'],
    evidence: ['review receipt'],
    requiresDecision: false,
  });
  await h.services.crew.amendGraph(caller(planner), run.id, {
    key: 'patch',
    requestId: 'external',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    assessment: { inScope: true, rationale: 'verify accepted source' },
    tasks: [
      {
        id: `${run.id}:verify`,
        description: 'Verify upstream issue and review receipt against current code',
      },
    ],
    edges: [{ taskId: `${run.id}:target`, dependsOn: `${run.id}:verify` }],
  });
  const handoff = h.services.crew.claimTask(caller(worker), run.id)!;
  expect(handoff.id).toBe(`${run.id}:verify`);
  await h.services.crew.reportOutcome(caller(worker), run.id, handoff.id, 'completed');
  expect(h.services.crew.claimTask(caller(worker), run.id)).toBeNull();
  await h.services.crew.submitReview(caller(reviewer), run.id, handoff.id, 'SHIP', 'verified');
  expect(h.services.crew.claimTask(caller(worker), run.id)?.id).toBe(`${run.id}:target`);
});

it('releases an edge-only amendment when its existing prerequisite is already shipped', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'accepted prerequisite',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const planner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(planner), run.id, [
    { id: 'a', description: 'accepted' },
    { id: 'b', description: 'target' },
  ]);
  const worker = role(run.id, 'worker');
  const prior = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, prior.id, 'completed');
  await h.services.crew.submitReview(
    caller(role(run.id, 'reviewer')),
    run.id,
    prior.id,
    'SHIP',
    'accepted',
  );
  await h.services.crew.requestChange(caller('operator'), run.id, {
    key: 'r',
    affectedTaskIds: [`${run.id}:b`],
    scopeRationale: 'reuse',
    reason: 'accepted upstream',
    references: [],
    evidence: [],
    requiresDecision: false,
  });
  const result = await h.services.crew.amendGraph(caller(planner), run.id, {
    key: 'patch',
    requestId: 'r',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    assessment: { inScope: true, rationale: 'reuse accepted' },
    tasks: [],
    edges: [{ taskId: `${run.id}:b`, dependsOn: prior.id }],
  });
  expect(result.revision).toBe(h.services.store.getCrewRevision('default', run.id));
  expect(h.services.crew.claimTask(caller(worker), run.id)?.id).toBe(`${run.id}:b`);
});

it('persists service request, amendment and idempotent result across SQLite restart', async () => {
  const path = join(tmpdir(), `postbox-service-${randomUUID()}.sqlite`);
  try {
    h = await makeSqliteHarness(path);
    const run = await h.services.crew.start(caller('operator'), {
      brief: 'restart',
      workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
    });
    const planner = role(run.id, 'planner');
    await h.services.crew.submitPlan(caller(planner), run.id, [
      { id: 'target', description: 'target' },
    ]);
    await h.services.crew.requestChange(caller('operator'), run.id, {
      key: 'request',
      affectedTaskIds: [`${run.id}:target`],
      scopeRationale: 'bounded',
      reason: 'missing',
      references: ['issue'],
      evidence: ['RED'],
      requiresDecision: false,
    });
    const patch = {
      key: 'patch',
      requestId: 'request',
      expectedRevision: h.services.store.getCrewRevision('default', run.id),
      assessment: { inScope: true as const, rationale: 'bounded' },
      tasks: [{ id: `${run.id}:design`, description: 'design' }],
      edges: [{ taskId: `${run.id}:target`, dependsOn: `${run.id}:design` }],
    };
    const result = await h.services.crew.amendGraph(caller(planner), run.id, patch);
    const tasks = h.services.store.listTasks(run.id);
    await h.app.close();
    h = await makeSqliteHarness(path);
    expect(h.services.store.listTasks(run.id)).toEqual(tasks);
    expect(
      h.services.crew.getRunDetail(caller('operator'), run.id).requests[0]?.result.status,
    ).toBe('applied');
    expect(await h.services.crew.amendGraph(caller(planner), run.id, patch)).toEqual(result);
    expect(h.services.store.getCrewRevision('default', run.id)).toBe(result.revision);
  } finally {
    await h?.app.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
  }
});

it('rejects direct requests for a claimed task without changing it or the revision', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'claim protection',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  await h.services.crew.submitPlan(caller(role(run.id, 'planner')), run.id, [
    { id: 'work', description: 'work' },
  ]);
  const task = h.services.crew.claimTask(caller(role(run.id, 'worker')), run.id)!;
  const revision = h.services.store.getCrewRevision('default', run.id);
  await expect(
    h.services.crew.requestChange(caller('operator'), run.id, {
      key: 'r',
      affectedTaskIds: [task.id],
      scopeRationale: 'bounded',
      reason: 'missing',
      references: [],
      evidence: [],
      requiresDecision: false,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(h.services.store.getCrewRevision('default', run.id)).toBe(revision);
  expect(h.services.store.getTask('default', task.id)?.state).toBe('claimed');
  expect(h.services.store.listCrewRecords('default', run.id)).toEqual([]);
});

it('does not revive a replacement planner if the run is cancelled while spawning', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'cancel during spawn',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const old = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(old), run.id, [{ id: 'work', description: 'work' }]);
  h.services.store.updateCrewMember({
    ...h.services.store.getCrewMember('default', old)!,
    state: 'finished',
  });
  const originalSpawn = h.spawner.spawn.bind(h.spawner);
  let entered!: () => void;
  let finish!: (result: { bbThreadId: string }) => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  h.spawner.spawn = async (input) => {
    if (input.role !== 'planner') return originalSpawn(input);
    entered();
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const pending = h.services.crew.requestChange(caller('operator'), run.id, {
    key: 'r',
    affectedTaskIds: [`${run.id}:work`],
    scopeRationale: 'bounded',
    reason: 'missing',
    references: [],
    evidence: [],
    requiresDecision: false,
  });
  await started;
  h.services.crew.cancel(caller('operator'), run.id);
  const wakes = h.waker.wakes.length;
  finish({ bbThreadId: 'fake-delayed-planner' });
  await pending;
  expect(h.services.crew.getRunDetail(caller('operator'), run.id).run.state).toBe('stopped');
  expect(
    h.services.store
      .listCrewMembers(run.id)
      .filter((m) => m.state === 'active' || m.state === 'spawning'),
  ).toHaveLength(0);
  expect(h.waker.wakes).toHaveLength(wakes);
});

it('recovers a persisted legacy parked attempt without reusing its verdict and preserves untouched attempts', async () => {
  const path = join(tmpdir(), `postbox-legacy-${randomUUID()}.sqlite`);
  try {
    h = await makeSqliteHarness(path);
    const run = await h.services.crew.start(caller('operator'), {
      brief: 'legacy parked task',
      workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
      config: { reviewIterationCap: 3 },
    });
    await h.services.crew.submitPlan(caller(role(run.id, 'planner')), run.id, [
      { id: 'a', description: 'a' },
      { id: 'b', description: 'b', dependsOn: ['a'] },
    ]);
    const worker = role(run.id, 'worker');
    const task = h.services.crew.claimTask(caller(worker), run.id)!;
    await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'completed');
    await h.services.crew.submitReview(
      caller(role(run.id, 'reviewer')),
      run.id,
      task.id,
      'NEEDS_WORK',
      'historical feedback',
    );
    const retried = h.services.crew.claimTask(caller(worker), run.id)!;
    await h.services.crew.reportOutcome(caller(worker), run.id, retried.id, 'failed');
    expect(h.services.crew.getRunDetail(caller('operator'), run.id).run.state).toBe('paused');
    const oldReviews = h.services.store.listReviewsForTask(task.id);
    expect(oldReviews).toHaveLength(1);
    await h.app.close();
    h = await makeSqliteHarness(path);
    await h.services.crew.requestChange(caller('operator'), run.id, {
      key: 'legacy',
      affectedTaskIds: [task.id],
      scopeRationale: 'same scope',
      reason: 'add prerequisite',
      references: [],
      evidence: [],
      requiresDecision: false,
    });
    const planner = role(run.id, 'planner');
    await h.services.crew.amendGraph(caller(planner), run.id, {
      key: 'patch',
      requestId: 'legacy',
      expectedRevision: h.services.store.getCrewRevision('default', run.id),
      assessment: { inScope: true, rationale: 'in scope' },
      tasks: [{ id: `${run.id}:prereq`, description: 'prerequisite' }],
      edges: [{ taskId: task.id, dependsOn: `${run.id}:prereq` }],
    });
    expect(h.services.store.getTask('default', task.id)?.attempt).toBe(retried.attempt + 1);
    expect(h.services.store.getTask('default', `${run.id}:b`)?.attempt).toBe(0);
    expect(h.services.store.listReviewsForTask(task.id)).toEqual(oldReviews);
    await h.services.crew.resume(caller('operator'), run.id);
    const newWorker = role(run.id, 'worker');
    const prerequisite = h.services.crew.claimTask(caller(newWorker), run.id)!;
    await h.services.crew.reportOutcome(caller(newWorker), run.id, prerequisite.id, 'completed');
    await h.services.crew.submitReview(
      caller(role(run.id, 'reviewer')),
      run.id,
      prerequisite.id,
      'SHIP',
      'accepted',
    );
    expect(h.services.crew.claimTask(caller(newWorker), run.id)?.attempt).toBe(retried.attempt + 1);
  } finally {
    await h?.app.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
  }
});

it('replaces a planner that dies after a technical request is pending', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'planner liveness',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const planner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(planner), run.id, [{ id: 'a', description: 'a' }]);
  const worker = role(run.id, 'worker');
  const task = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed', {
    kind: 'technical_dependency',
    reason: 'missing',
    references: [],
    evidence: [],
  });
  h.services.crew.handleActorDead(planner, 'default');
  await new Promise((resolve) => setImmediate(resolve));
  expect(role(run.id, 'planner')).not.toBe(planner);
  expect(
    h.services.store
      .listCrewMembers(run.id)
      .filter((m) => m.role === 'planner' && (m.state === 'active' || m.state === 'spawning')),
  ).toHaveLength(1);
});

it('does not loop a failed planner replacement or respawn for decisions and terminal runs', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'planner failure',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const planner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(planner), run.id, [{ id: 'a', description: 'a' }]);
  const worker = role(run.id, 'worker');
  const task = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed', {
    kind: 'technical_dependency',
    reason: 'missing',
    references: [],
    evidence: [],
  });
  const originalSpawn = h.spawner.spawn.bind(h.spawner);
  let attempts = 0;
  h.spawner.spawn = async (input) => {
    if (input.role === 'planner') {
      attempts++;
      throw new Error('spawn failed');
    }
    return originalSpawn(input);
  };
  h.services.crew.handleActorDead(planner, 'default');
  await new Promise((resolve) => setImmediate(resolve));
  h.services.crew.handleActorDead(planner, 'default');
  await new Promise((resolve) => setImmediate(resolve));
  expect(attempts).toBe(1);
  h.services.crew.cancel(caller('operator'), run.id);
  const lastPlanner = h.services.store
    .listCrewMembers(run.id)
    .filter((m) => m.role === 'planner')
    .at(-1)!;
  h.services.crew.handleActorDead(lastPlanner.id, 'default');
  await new Promise((resolve) => setImmediate(resolve));
  expect(attempts).toBe(1);
});

it('does not replace a dead planner for decision-only waiting', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'decision only',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const planner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(planner), run.id, [
    { id: 'a', description: 'a' },
    { id: 'b', description: 'b' },
  ]);
  const worker = role(run.id, 'worker');
  const task = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed', {
    kind: 'owner_decision',
    reason: 'policy',
    references: [],
    evidence: [],
  });
  h.services.crew.handleActorDead(planner, 'default');
  await new Promise((resolve) => setImmediate(resolve));
  expect(h.services.store.listCrewMembers(run.id).filter((m) => m.role === 'planner')).toHaveLength(
    1,
  );
});

it('retains execution failure reason and evidence distinctly from an owner decision', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'infrastructure failure',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  await h.services.crew.submitPlan(caller(role(run.id, 'planner')), run.id, [
    { id: 'work', description: 'work' },
  ]);
  const worker = role(run.id, 'worker');
  const task = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed', {
    kind: 'execution_failure',
    reason: 'test runner unavailable',
    references: ['log-ref'],
    evidence: ['exit 42'],
  });
  const blocker = h.services.crew
    .getRunDetail(caller('operator'), run.id)
    .changes.find((r) => r.kind === 'blocker')!;
  expect(blocker.payload).toMatchObject({
    kind: 'execution_failure',
    reason: 'test runner unavailable',
    references: ['log-ref'],
    evidence: ['exit 42'],
  });
  expect(h.services.crew.getRunDetail(caller('operator'), run.id).requests[0]?.result.status).toBe(
    'needs_decision',
  );
});

it('replaces a planner whose join times out while technical planning is pending', async () => {
  h = await makeHarness({ spawnJoinTimeoutMs: 1000 });
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'planner timeout',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const planner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(planner), run.id, [{ id: 'a', description: 'a' }]);
  const worker = role(run.id, 'worker');
  const task = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, task.id, 'failed', {
    kind: 'technical_dependency',
    reason: 'missing',
    references: [],
    evidence: [],
  });
  const current = h.services.store.getCrewMember('default', planner)!;
  h.services.store.updateCrewMember({ ...current, state: 'spawning' });
  h.clock.advanceMs(2000);
  expect(h.services.crew.checkSpawnTimeouts(caller('operator'), run.id).deadMembers).toContain(
    planner,
  );
  await new Promise((resolve) => setImmediate(resolve));
  expect(role(run.id, 'planner')).not.toBe(planner);
});

it('advances only the task whose used attempt is recovered when an operator changes the affected set', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'bounded decision',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
    config: { reviewIterationCap: 3 },
  });
  const planner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(planner), run.id, [
    { id: 'a', description: 'used' },
    { id: 'b', description: 'untouched' },
  ]);
  const worker = role(run.id, 'worker');
  const first = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, first.id, 'completed');
  await h.services.crew.submitReview(
    caller(role(run.id, 'reviewer')),
    run.id,
    first.id,
    'NEEDS_WORK',
    'prior review',
  );
  const retry = h.services.crew.claimTask(caller(worker), run.id)!;
  expect(retry.id).toBe(`${run.id}:a`);
  await h.services.crew.reportOutcome(caller(worker), run.id, retry.id, 'failed', {
    kind: 'owner_decision',
    reason: 'choose affected work',
    references: [],
    evidence: ['evidence'],
  });
  const oldTask = h.services.store.getTask('default', retry.id);
  const oldReviews = h.services.store.listReviewsForTask(retry.id);
  const request = h.services.store
    .listCrewRecords('default', run.id)
    .find((r) => r.kind === 'request')!;
  await h.services.crew.decideChange(caller('operator'), run.id, request.key, {
    key: 'd',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    decision: 'authorize',
    guidance: 'change B only',
    affectedTaskIds: [`${run.id}:b`],
  });
  await h.services.crew.amendGraph(caller(planner), run.id, {
    key: 'p',
    requestId: request.key,
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    assessment: { inScope: true, rationale: 'operator authorized B' },
    tasks: [{ id: `${run.id}:prereq`, description: 'prerequisite' }],
    edges: [{ taskId: `${run.id}:b`, dependsOn: `${run.id}:prereq` }],
  });
  expect(h.services.store.getTask('default', `${run.id}:b`)?.attempt).toBe(0);
  expect(h.services.store.getTask('default', retry.id)).toEqual(oldTask);
  expect(h.services.store.listReviewsForTask(retry.id)).toEqual(oldReviews);
});

it('does not spend an untouched attempt merely because an earlier request was declined', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'decision',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const planner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(planner), run.id, [
    { id: 'a', description: 'independent' },
    { id: 'b', description: 'untouched' },
  ]);
  const target = `${run.id}:b`;
  const request = {
    affectedTaskIds: [target],
    scopeRationale: 'bounded',
    reason: 'decision',
    references: [],
    evidence: [],
  };
  await h.services.crew.requestChange(caller('operator'), run.id, {
    ...request,
    key: 'first',
    requiresDecision: true,
  });
  await h.services.crew.decideChange(caller('operator'), run.id, 'first', {
    key: 'decline',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    decision: 'decline',
    guidance: 'defer',
    affectedTaskIds: [target],
  });
  expect(h.services.store.getTask('default', target)?.state).toBe('needs_human');
  await h.services.crew.requestChange(caller('operator'), run.id, {
    ...request,
    key: 'second',
    requiresDecision: false,
  });
  await h.services.crew.amendGraph(caller(planner), run.id, {
    key: 'patch',
    requestId: 'second',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    assessment: { inScope: true, rationale: 'authorized' },
    tasks: [{ id: `${run.id}:prereq`, description: 'prerequisite' }],
    edges: [{ taskId: target, dependsOn: `${run.id}:prereq` }],
  });
  expect(h.services.store.getTask('default', target)?.attempt).toBe(0);
});

it('keeps a fresh rework attempt unchanged if it is parked before a worker claims it', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(caller('operator'), {
    brief: 'decision',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
    config: { reviewIterationCap: 3 },
  });
  const planner = role(run.id, 'planner');
  await h.services.crew.submitPlan(caller(planner), run.id, [
    { id: 'a', description: 'target' },
    { id: 'z', description: 'independent' },
  ]);
  const worker = role(run.id, 'worker');
  const target = h.services.crew.claimTask(caller(worker), run.id)!;
  await h.services.crew.reportOutcome(caller(worker), run.id, target.id, 'completed');
  await h.services.crew.submitReview(
    caller(role(run.id, 'reviewer')),
    run.id,
    target.id,
    'NEEDS_WORK',
    'rework',
  );
  expect(h.services.store.getTask('default', target.id)?.attempt).toBe(1);
  const input = {
    affectedTaskIds: [target.id],
    scopeRationale: 'bounded',
    reason: 'decision',
    references: [],
    evidence: [],
  };
  await h.services.crew.requestChange(caller('operator'), run.id, {
    ...input,
    key: 'first',
    requiresDecision: true,
  });
  await h.services.crew.decideChange(caller('operator'), run.id, 'first', {
    key: 'decline',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    decision: 'decline',
    guidance: 'defer',
    affectedTaskIds: [target.id],
  });
  await h.services.crew.requestChange(caller('operator'), run.id, {
    ...input,
    key: 'second',
    requiresDecision: false,
  });
  await h.services.crew.amendGraph(caller(planner), run.id, {
    key: 'patch',
    requestId: 'second',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    assessment: { inScope: true, rationale: 'authorized' },
    tasks: [{ id: `${run.id}:prereq`, description: 'prerequisite' }],
    edges: [{ taskId: target.id, dependsOn: `${run.id}:prereq` }],
  });
  expect(h.services.store.getTask('default', target.id)?.attempt).toBe(1);
  expect(h.services.store.listReviewsForTask(target.id)).toHaveLength(1);
});
