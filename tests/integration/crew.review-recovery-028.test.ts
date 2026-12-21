import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import type { Caller } from '../../src/domain/types';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import { FakeSpawner, SpawnFailure } from '../../src/services/spawner';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { FakeWaker } from '../helpers';
import { createMcpServer } from '../../src/mcp/server';
import { registerCrewTools } from '../../bb-plugin-postbox/crew-tools';

const operator: Caller = { tenantId: 'default', actorId: 'operator' };
const caller = (actorId: string): Caller => ({ tenantId: 'default', actorId });
const cleanup: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

interface Recovery {
  reviewId: string;
  taskId: string;
  attempt: number;
  feedback: string;
  status: string;
}

async function setup(backend: string, transport: string, extraTask = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-review-028-')));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const store = backend === 'memory' ? new MemoryStore() : new SqliteStore(join(root, 'test.db'));
  cleanup.push(() => store.close());
  const clock = new FakeClock();
  const waker = new FakeWaker();
  const spawner = new FakeSpawner();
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
  await app.listen({ host: '127.0.0.1', port: 0 });
  cleanup.push(() => app.close());
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback address');
  const base = `http://127.0.0.1:${address.port}/v1`;
  const run = await services.crew.start(operator, {
    brief: 'Correct a specific rejected registration without losing accepted work',
    workingContext: { repoPath: root },
    config: { workerConcurrency: 1, reviewIterationCap: 2 },
  });
  const member = (role: string) =>
    store
      .listCrewMembers(run.id)
      .find((m) => m.role === role && ['active', 'spawning'].includes(m.state))!;
  await services.crew.submitPlan(caller(member('planner').id), run.id, [
    { id: 'kept', description: 'Already accepted' },
    {
      id: 'registration',
      description: 'Return existing registration before timezone lookup',
      dependsOn: ['kept'],
    },
    { id: 'dependent', description: 'Integration', dependsOn: ['registration'] },
    ...(extraTask
      ? [{ id: 'zzz', description: 'Independent second correction', dependsOn: ['kept'] }]
      : []),
  ]);
  const clients = new Map<string, Client>();
  async function wire(
    actorId: string,
    name: string,
    path: string,
    body?: Record<string, unknown>,
    method = 'POST',
  ) {
    if (transport === 'http') {
      const response = await fetch(base + path, {
        method,
        headers: {
          'x-postbox-actor': actorId,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return {
        status: response.status,
        body: response.status === 204 ? null : ((await response.json()) as Record<string, unknown>),
      };
    }
    let client = clients.get(actorId);
    if (!client) {
      const server = createMcpServer(services, caller(actorId));
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(b);
      client = new Client({ name: 'review-recovery-028', version: '1' });
      await client.connect(a);
      clients.set(actorId, client);
      cleanup.push(() => client!.close());
    }
    const taskId = path.match(/\/tasks\/([^/]+)/)?.[1];
    const result = await client.callTool({
      name: `postbox_crew_${name}`,
      arguments: {
        crewRunId: run.id,
        ...(taskId && taskId !== 'claim' ? { taskId: decodeURIComponent(taskId) } : {}),
        ...body,
      },
    });
    const data = JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<
      string,
      unknown
    > | null;
    const code = data?.code;
    return {
      status: result.isError
        ? ({ FORBIDDEN: 403, CONFLICT: 409, NOT_FOUND: 404, INVALID_BODY: 400 }[String(code)] ??
          500)
        : 200,
      body: data,
    };
  }
  const taskPath = (taskId: string) => `/crew/runs/${run.id}/tasks/${encodeURIComponent(taskId)}`;
  const claim = async () =>
    (await wire(member('worker').id, 'claim_task', `/crew/runs/${run.id}/tasks/claim`)).body;
  const finish = async (
    task: Record<string, unknown>,
    decision: 'SHIP' | 'NEEDS_WORK' | 'MAJOR_RETHINK' = 'NEEDS_WORK',
    feedback = 'Move existing-park lookup before timezone validation; prove replay keeps the same park.',
  ) => {
    const out = await wire(
      member('worker').id,
      'report_outcome',
      taskPath(String(task.id)) + '/outcome',
      { outcome: 'completed', expectedAttempt: task.attempt },
    );
    expect(out.status).toBeLessThan(300);
    const reviewed = await wire(
      member('reviewer').id,
      'submit_review',
      taskPath(String(task.id)) + '/reviews',
      { decision, feedback, expectedAttempt: task.attempt },
    );
    expect(reviewed.status).toBeLessThan(300);
  };
  const kept = await claim();
  await finish(kept!, 'SHIP', 'accepted');
  const accepted = structuredClone(store.getTask('default', String(kept!.id)));
  const status = async () =>
    (await wire(operator.actorId, 'status', `/crew/runs/${run.id}`, undefined, 'GET')).body!;
  async function cap(feedback?: string) {
    await finish((await claim())!, 'NEEDS_WORK', feedback);
    await finish((await claim())!, 'NEEDS_WORK', feedback);
    return (await status()).reviewRecoveries as Recovery[];
  }
  const command = (reviewId: string, action = 'retry', key = 'recover-once') => ({
    reviewId,
    action,
    key,
    expectedRevision: store.getCrewRevision('default', run.id),
    guidance:
      'Diagnosed missing prior feedback. Correct lookup ordering and run replay regression.',
  });
  const recover = (
    body: Record<string, unknown>,
    actorId = member('planner')?.id ?? 'no-planner',
  ) =>
    wire(actorId, 'recover_review', taskPath(`${run.id}:registration`) + '/recover-review', body);
  const snapshot = () =>
    structuredClone({
      run: store.getCrewRun('default', run.id),
      revision: store.getCrewRevision('default', run.id),
      tasks: store.listTasks(run.id),
      activity: store.listCrewActivity(run.id),
      records: store.listCrewRecords('default', run.id),
      members: store.listCrewMembers(run.id),
      wakes: waker.wakes,
    });
  return {
    store,
    services,
    run,
    member,
    claim,
    finish,
    cap,
    status,
    command,
    recover,
    accepted,
    snapshot,
    waker,
    wire,
    taskPath,
    spawner,
    clock,
    base,
  };
}

describe.each(['memory', 'sqlite'])('review recovery 028 (%s)', (backend) => {
  describe.each(['http', 'mcp'])('%s', (transport) => {
    it('delivers the exact rejecting review in a rework claim without changing stored source', async () => {
      const h = await setup(backend, transport);
      const first = (await h.claim())!;
      const original = h.store.getTask('default', String(first.id))!.description;
      await h.finish(first);
      const review = h.store.listReviewsForTask(String(first.id))[0]!;
      const second = await h.claim();
      expect(second).toMatchObject({
        attempt: 1,
        reviewFeedback: {
          id: review.id,
          attempt: 0,
          decision: 'NEEDS_WORK',
          feedback: review.feedback,
        },
      });
      expect(second!.description).toContain(review.feedback);
      expect(h.store.getTask('default', String(first.id))!.description).toBe(original);
    });

    it('recovers the capped task once, replays a lost response, then releases dependents only after SHIP', async () => {
      const h = await setup(backend, transport);
      const pending = await h.cap();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ status: 'pending', attempt: 2 });
      expect(h.store.getCrewRun('default', h.run.id)!.state).toBe('executing');
      const planner = h.member('planner');
      const inbox = await h.services.bus.fetch(caller(planner.id), 0, 100);
      expect(inbox.map((i) => i.message.body)).toContainEqual({
        type: 'crew_review_recovery',
        runId: h.run.id,
        taskId: `${h.run.id}:registration`,
        reviewId: pending[0]!.reviewId,
        attempt: 2,
      });
      h.services.bus.ack(
        caller(planner.id),
        inbox.map((i) => i.message.id),
      );
      const request = h.command(pending[0]!.reviewId);
      const response = await h.recover(request);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ attempt: 3, state: 'ready' });
      const beforeReplay = h.snapshot();
      expect(await h.recover(request)).toEqual(response);
      expect(h.snapshot()).toEqual(beforeReplay);
      expect(h.store.getTask('default', `${h.run.id}:dependent`)!.state).toBe('blocked');
      const corrected = (await h.claim())!;
      expect(corrected.description).toContain(request.guidance);
      expect(corrected).toMatchObject({ reviewFeedback: { id: pending[0]!.reviewId } });
      await h.finish(corrected, 'SHIP', 'Replay regression passed');
      expect(h.store.getTask('default', `${h.run.id}:kept`)).toEqual(h.accepted);
      expect((await h.claim())!.id).toBe(`${h.run.id}:dependent`);
    });

    it('denies other roles, stale/new/changed keys, pause and owner blockers without effects', async () => {
      const h = await setup(backend, transport);
      const pending = (await h.cap())[0]!;
      const request = h.command(pending.reviewId);
      for (const actor of [h.member('worker').id, h.member('reviewer').id, operator.actorId]) {
        const before = h.snapshot();
        expect((await h.recover(request, actor)).status).toBe(403);
        expect(h.snapshot()).toEqual(before);
      }
      const beforeStale = h.snapshot();
      expect((await h.recover({ ...request, expectedRevision: 0 })).status).toBe(409);
      expect(h.snapshot()).toEqual(beforeStale);
      const planner = h.member('planner').id;
      h.services.crew.pause(operator, h.run.id);
      const paused = h.snapshot();
      expect((await h.recover(h.command(pending.reviewId), planner)).status).toBe(409);
      expect(h.snapshot()).toEqual(paused);
      await h.services.crew.resume(operator, h.run.id);
      await h.services.crew.requestChange(operator, h.run.id, {
        key: 'owner',
        affectedTaskIds: [pending.taskId],
        scopeRationale: 'Needs owner choice',
        reason: 'Approve changing business behavior',
        references: [],
        evidence: [],
        requiresDecision: true,
      });
      const blocked = h.snapshot();
      expect((await h.recover(h.command(pending.reviewId), planner)).status).toBe(403);
      expect(h.snapshot()).toEqual(blocked);
    });

    it('does not mint another recovery after the extra attempt fails', async () => {
      const h = await setup(backend, transport);
      const pending = (await h.cap())[0]!;
      expect((await h.recover(h.command(pending.reviewId))).status).toBe(200);
      await h.finish((await h.claim())!);
      const detail = await h.status();
      expect(detail.state).toBe('paused');
      const requests = detail.reviewRecoveries as Recovery[];
      expect(requests.some((r) => r.status === 'pending')).toBe(false);
      const latest = requests.at(-1)!;
      const before = h.snapshot();
      expect(
        (
          await h.recover(
            h.command(latest.reviewId, 'retry', 'again'),
            h.store.listCrewMembers(h.run.id).find((m) => m.role === 'planner')!.id,
          )
        ).status,
      ).toBeGreaterThanOrEqual(400);
      expect(h.snapshot()).toEqual(before);
    });

    it('keeps blank feedback on a capped review parked for an operator', async () => {
      const h = await setup(backend, transport);
      const recoveries = await h.cap('   ');
      expect(recoveries).toEqual([expect.objectContaining({ status: 'needs_operator' })]);
      expect((await h.status()).state).toBe('paused');
    });

    it('routes substantive MAJOR_RETHINK to the coordinator on attempt zero', async () => {
      const h = await setup(backend, transport);
      const task = (await h.claim())!;
      expect(task.attempt).toBe(0);
      await h.finish(task, 'MAJOR_RETHINK', 'Requires a new owner decision');
      expect(h.store.getTask('default', String(task.id))).toMatchObject({
        state: 'needs_human',
        attempt: 1,
      });
      const detail = await h.status();
      expect(detail.state).toBe('executing');
      const [pending] = detail.reviewRecoveries as Recovery[];
      expect(pending).toMatchObject({ taskId: task.id, attempt: 1, status: 'pending' });
      expect(await h.claim()).toBeNull();
      expect((await h.recover(h.command(pending!.reviewId, 'escalate'))).status).toBe(200);
      expect(await h.status()).toMatchObject({
        state: 'paused',
        reviewRecoveries: [
          expect.objectContaining({ reviewId: pending!.reviewId, status: 'escalated' }),
        ],
      });
    });

    it('fences late unversioned results on a recovered attempt', async () => {
      const h = await setup(backend, transport);
      const pending = (await h.cap())[0]!;
      expect((await h.recover(h.command(pending.reviewId))).status).toBe(200);
      const task = (await h.claim())!;
      const before = h.snapshot();
      const path = h.taskPath(String(task.id));
      for (const body of [{ outcome: 'completed' }, { outcome: 'completed', expectedAttempt: 1 }]) {
        expect(
          (await h.wire(h.member('worker').id, 'report_outcome', path + '/outcome', body)).status,
        ).toBe(409);
        expect(h.snapshot()).toEqual(before);
      }
      expect(
        (
          await h.wire(h.member('worker').id, 'report_outcome', path + '/outcome', {
            outcome: 'completed',
            expectedAttempt: task.attempt,
          })
        ).status,
      ).toBeLessThan(300);
      const awaiting = h.snapshot();
      expect(
        (
          await h.wire(h.member('reviewer').id, 'submit_review', path + '/reviews', {
            decision: 'SHIP',
            feedback: 'late old result',
          })
        ).status,
      ).toBe(409);
      expect(h.snapshot()).toEqual(awaiting);
    });

    it('escalates explicitly and does not let a planner reopen the task with a graph amendment or resume', async () => {
      const h = await setup(backend, transport);
      const pending = (await h.cap())[0]!;
      const plannerId = h.member('planner').id;
      expect((await h.recover(h.command(pending.reviewId, 'escalate'), plannerId)).status).toBe(
        200,
      );
      expect((await h.status()).state).toBe('paused');
      const before = h.snapshot();
      expect((await h.wire(plannerId, 'resume', `/crew/runs/${h.run.id}/resume`)).status).toBe(403);
      expect(h.snapshot()).toEqual(before);
      await h.services.crew.resume(operator, h.run.id);
      // A new live planner may diagnose dependency repairs but cannot bypass this cap.
      const request = {
        key: 'bypass-cap',
        affectedTaskIds: [pending.taskId],
        scopeRationale: 'Technical',
        reason: 'Repair',
        references: [],
        evidence: [],
        requiresDecision: false,
        assessment: { inScope: true, rationale: 'Technical' },
      };
      const blocked = h.snapshot();
      await expect(
        h.services.crew.requestChange(operator, h.run.id, request),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(h.snapshot()).toEqual(blocked);
    });

    it('replays by the original planner without waking or accepts no changed envelope', async () => {
      const h = await setup(backend, transport);
      const pending = (await h.cap())[0]!;
      const request = h.command(pending.reviewId);
      expect((await h.recover(request)).status).toBe(200);
      const before = h.snapshot();
      expect((await h.recover({ ...request, guidance: 'Different' })).status).toBe(409);
      expect(h.snapshot()).toEqual(before);
      expect((await h.recover({ ...request, key: 'fresh-stale' })).status).toBe(409);
      expect(h.snapshot()).toEqual(before);
      expect((await h.recover(request, h.member('worker').id)).status).toBe(403);
      expect(h.snapshot()).toEqual(before);
    });
  });

  it('redelivers one durable notice to a replacement planner and retries a swallowed wake', async () => {
    const h = await setup(backend, 'http');
    const [pending] = await h.cap();
    expect(pending).toBeDefined();
    const original = h.member('planner');
    h.services.crew.handleActorDead(original.id, 'default');
    await h.services.crew.reconcileReviewRecoveries();
    const replacement = h.member('planner');
    expect(replacement.id).not.toBe(original.id);
    const first = await h.services.bus.fetch(caller(replacement.id), 0, 100);
    expect(first).toHaveLength(1);
    const wakeCount = h.waker.wakes.length;
    await h.services.crew.reconcileReviewRecoveries();
    expect(await h.services.bus.fetch(caller(replacement.id), 0, 100)).toEqual(first);
    expect(h.waker.wakes).toHaveLength(wakeCount);
    h.clock.advanceMs(120_000);
    await h.services.crew.reconcileReviewRecoveries();
    expect(h.waker.wakes).toHaveLength(wakeCount + 1);
    expect(h.waker.wakes.at(-1)?.bbThreadId).toBe(replacement.bbThreadId);
    expect((await h.recover(h.command(pending!.reviewId))).status).toBe(200);
  });

  it('bounds silent Step-Back wakes across service restarts and escalates without resolving', async () => {
    const h = await setup(backend, 'http');
    const [pending] = await h.cap();
    const planner = h.member('planner');
    const wakes = () => h.waker.wakes.filter((w) => w.reason.includes('A review needs Step-Back'));
    expect(wakes()).toHaveLength(1);
    const revision = h.store.getCrewRevision('default', h.run.id);
    const replacement = buildServices(
      loadConfig({ AUTH_MODE: 'local' }),
      h.store,
      h.clock,
      h.spawner,
      h.waker,
    );
    const times: number[] = [];
    for (let minute = 1; minute <= 110; minute++) {
      h.clock.advanceMs(60_000);
      // A polling bridge is live but has not reported progress on the review.
      h.services.presence.touch(caller(planner.id));
      const before = wakes().length;
      await Promise.all([
        h.services.crew.reconcileReviewRecoveries(),
        replacement.crew.reconcileReviewRecoveries(),
      ]);
      if (wakes().length !== before) times.push(minute);
    }
    expect(times).toEqual([2, 7]);
    expect(wakes()).toHaveLength(3);
    expect(h.member('planner').id).toBe(planner.id);
    expect(h.store.getCrewRevision('default', h.run.id)).toBe(revision);
    const detail = replacement.crew.getRunDetail(operator, h.run.id);
    expect(detail.reviewRecoveries[0]?.status).toBe('pending');
    expect(detail.inputSupervision.diagnoses).toContainEqual({
      cause: 'stepback_unresponsive',
      nextAction: 'inspect_planner',
    });
    for (let i = 0; i < 3; i++) replacement.crew.input.changed(h.run);
    expect(
      h.store
        .listInput('notice', { tenantId: 'default', runId: h.run.id })
        .filter((row) => row.value.diagnosis.cause === 'stepback_unresponsive'),
    ).toHaveLength(1);
    expect(h.store.getTask('default', pending!.taskId)?.attempt).toBe(pending!.attempt);
    expect((await h.recover(h.command(pending!.reviewId))).status).toBe(200);
    expect(
      h.services.crew.getRunDetail(operator, h.run.id).inputSupervision.diagnoses,
    ).not.toContainEqual(expect.objectContaining({ cause: 'stepback_unresponsive' }));
  });

  it('defers reminders on real progress without resetting the wake budget or treating heartbeats as progress', async () => {
    const h = await setup(backend, 'http');
    await h.cap();
    const planner = h.member('planner');
    const wakes = () => h.waker.wakes.filter((w) => w.reason.includes('A review needs Step-Back'));
    h.clock.advanceMs(90_000);
    h.services.presence.heartbeat(caller(planner.id), 'Reviewing the diff');
    h.clock.advanceMs(30_000);
    await h.services.crew.reconcileReviewRecoveries();
    expect(wakes()).toHaveLength(1);
    h.clock.advanceMs(90_000);
    h.services.presence.heartbeat(caller(planner.id), 'Reviewing the diff');
    await h.services.crew.reconcileReviewRecoveries();
    expect(wakes()).toHaveLength(2);
    h.services.crew.pause(operator, h.run.id);
    h.clock.advanceMs(600_000);
    await h.services.crew.reconcileReviewRecoveries();
    expect(wakes()).toHaveLength(2);
    await h.services.crew.resume(operator, h.run.id);
    expect(wakes()).toHaveLength(3);
    h.clock.advanceMs(600_000);
    await h.services.crew.reconcileReviewRecoveries();
    expect(wakes()).toHaveLength(3);
  });

  it.each(['touch', 'heartbeat then restart'])(
    'does not count an empty heartbeat after %s as Step-Back progress',
    async (mode) => {
      const h = await setup(backend, 'http');
      await h.cap();
      const actor = caller(h.member('planner').id);
      let services = h.services;
      h.clock.advanceMs(90_000);
      if (mode === 'touch') services.presence.touch(actor);
      else {
        services.presence.heartbeat(actor);
        services = buildServices(
          loadConfig({ AUTH_MODE: 'local' }),
          h.store,
          h.clock,
          h.spawner,
          h.waker,
        );
      }
      h.clock.advanceMs(30_000);
      services.presence.heartbeat(actor);
      await services.crew.reconcileReviewRecoveries();
      expect(
        h.waker.wakes.filter((w) => w.reason.includes('A review needs Step-Back')),
      ).toHaveLength(2);
      expect(services.presence.reportedProgressAt(actor.tenantId, actor.actorId)).toBeNull();
      expect(
        services.presence.getPulse(actor.tenantId, actor.actorId, h.clock.now().getTime())
          .silentSeconds,
      ).toBe(30);
    },
  );

  it('coalesces due reviews for a single planner without dropping either notice', async () => {
    const h = await setup(backend, 'http', true);
    await h.cap();
    await h.finish((await h.claim())!);
    await h.finish((await h.claim())!);
    const planner = h.member('planner');
    const notices = await h.services.bus.fetch(caller(planner.id), 0, 100);
    expect(notices).toHaveLength(2);
    h.waker.wakes.length = 0;
    h.clock.advanceMs(120_000);
    await h.services.crew.reconcileReviewRecoveries();
    await h.services.crew.reconcileReviewRecoveries();
    expect(h.waker.wakes).toHaveLength(1);
    expect(h.waker.wakes[0]?.bbThreadId).toBe(planner.bbThreadId);
    expect(await h.services.bus.fetch(caller(planner.id), 0, 100)).toEqual(notices);
  });

  it('bounds settled planner spawn failures durably and keeps review history', async () => {
    const h = await setup(backend, 'http');
    await h.cap();
    const old = h.member('planner');
    const spawn = vi
      .spyOn(h.spawner, 'spawn')
      .mockRejectedValue(new SpawnFailure('not_started', 'Synthetic settled spawn failure'));
    h.services.crew.handleActorDead(old.id, 'default');
    for (let i = 0; i < 6; i++) await h.services.crew.reconcileReviewRecoveries();
    expect(spawn).toHaveBeenCalledTimes(3);
    expect((await h.status()).state).toBe('paused');
    expect(
      h.store
        .listCrewRecords('default', h.run.id)
        .filter((r) => r.kind === 'review_recovery_dispatch' && r.payload.type === 'intent'),
    ).toHaveLength(3);
    expect(h.store.listReviewsForTask(`${h.run.id}:registration`)).toHaveLength(2);
  });

  it('native tool resolves the actual planner thread and preserves the recovered claim context', async () => {
    const h = await setup(backend, 'http');
    const pending = (await h.cap())[0]!;
    type Tool = {
      name: string;
      execute(params: unknown, ctx: { threadId: string }): Promise<unknown>;
    };
    const tools = new Map<string, Tool>();
    registerCrewTools(
      {
        agents: { registerTool: (tool: Tool) => tools.set(tool.name, tool) },
        log: { info() {} },
      } as unknown as Parameters<typeof registerCrewTools>[0],
      { baseUrl: h.base.slice(0, -3), token: '' },
    );
    const result = await tools
      .get('crew_recover_review')!
      .execute(
        { taskId: pending.taskId, ...h.command(pending.reviewId) },
        { threadId: h.member('planner').bbThreadId! },
      );
    expect(typeof result).toBe('string');
    expect(JSON.parse(result as string)).toMatchObject({ state: 'ready', attempt: 3 });
    const claim = await tools
      .get('crew_claim_task')!
      .execute({}, { threadId: h.member('worker').bbThreadId! });
    expect(JSON.parse(claim as string)).toMatchObject({ reviewFeedback: { id: pending.reviewId } });
  });

  it('treats an expired dispatch after restart as unknown without another launch', async () => {
    const h = await setup(backend, 'http');
    const pending = (await h.cap())[0]!;
    const planner = h.member('planner');
    // A persisted dispatch before process exit: no terminal result and no native join.
    h.store.withCrewTransaction('default', h.run.id, null, () => {
      h.store.updateCrewMember({ ...planner, state: 'spawning', bbThreadId: null });
      h.store.putCrewRecord({
        tenantId: 'default',
        crewRunId: h.run.id,
        kind: 'review_recovery_dispatch',
        key: 'pre-crash-dispatch',
        payload: {
          type: 'intent',
          reviewId: pending.reviewId,
          memberId: planner.id,
          deadline: h.clock.now().toISOString(),
        },
        result: {},
      });
    });
    const replacement = buildServices(
      loadConfig({ AUTH_MODE: 'local' }),
      h.store,
      h.clock,
      h.spawner,
      h.waker,
      new FakeThreadResolver(),
      new FakeProjectResolver(),
    );
    const spawn = vi.spyOn(h.spawner, 'spawn');
    await replacement.crew.reconcileReviewRecoveries();
    expect(spawn).not.toHaveBeenCalled();
    expect(replacement.crew.getRunDetail(operator, h.run.id).reviewRecoveries).toMatchObject([
      { status: 'needs_operator' },
    ]);
    expect(h.store.getCrewRun('default', h.run.id)!.state).toBe('paused');
  });

  it('requires an operator decision for a technical failure of the extra attempt', async () => {
    const h = await setup(backend, 'http');
    const pending = (await h.cap())[0]!;
    await h.recover(h.command(pending.reviewId));
    const task = (await h.claim())!;
    await h.services.crew.reportOutcome(
      caller(h.member('worker').id),
      h.run.id,
      String(task.id),
      'failed',
      {
        kind: 'technical_dependency',
        reason: 'Missing authorization',
        references: [],
        evidence: ['synthetic refusal'],
      },
      undefined,
      task.attempt as number,
    );
    expect(h.store.getTask('default', String(task.id))!.state).toBe('needs_human');
    expect(h.services.crew.getRunDetail(operator, h.run.id).requests).toMatchObject([
      { result: { status: 'needs_decision' } },
    ]);
  });

  it('rolls back a failed notice delivery and then retries it without losing the committed review', async () => {
    const h = await setup(backend, 'http');
    await h.finish((await h.claim())!);
    const task = (await h.claim())!;
    const write = vi.spyOn(h.store, 'insertDelivery').mockImplementationOnce(() => {
      throw new Error('Synthetic inbox failure');
    });
    await h.finish(task);
    expect((await h.status()).reviewRecoveries).toMatchObject([{ status: 'pending' }]);
    const planner = h.member('planner');
    expect(await h.services.bus.fetch(caller(planner.id), 0, 100)).toHaveLength(0);
    write.mockRestore();
    await h.services.crew.reconcileReviewRecoveries();
    expect(await h.services.bus.fetch(caller(planner.id), 0, 100)).toHaveLength(1);
    expect(h.store.listReviewsForTask(`${h.run.id}:registration`)).toHaveLength(2);
  });

  it('bounds an unresolved dispatch, forbids replacement, and ignores late settlement after shutdown', async () => {
    const h = await setup(backend, 'http');
    await h.cap();
    let complete!: (result: { bbThreadId: string }) => void;
    const spawn = vi.spyOn(h.spawner, 'spawn').mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    vi.useFakeTimers();
    try {
      h.services.crew.handleActorDead(h.member('planner').id, 'default');
      const pass = h.services.crew.reconcileReviewRecoveries();
      await vi.advanceTimersByTimeAsync(30_001);
      await pass;
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(h.services.crew.getRunDetail(operator, h.run.id).reviewRecoveries).toMatchObject([
        { status: 'needs_operator' },
      ]);
      await h.services.crew.reconcileReviewRecoveries();
      expect(spawn).toHaveBeenCalledTimes(1);
      await h.services.crew.stopReviewRecoveryLoop();
      const before = h.snapshot();
      complete({ bbThreadId: 'synthetic-late-planner' });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.snapshot()).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fences unknown dispatches across a different pending dependency request', async () => {
    const h = await setup(backend, 'http');
    const pending = (await h.cap())[0]!;
    const planner = h.member('planner');
    h.store.withCrewTransaction('default', h.run.id, null, () => {
      h.store.updateCrewMember({ ...planner, state: 'dead' });
      h.store.putCrewRecord({
        tenantId: 'default',
        crewRunId: h.run.id,
        kind: 'review_recovery_dispatch',
        key: 'unknown-intent',
        payload: {
          type: 'intent',
          reviewId: pending.reviewId,
          memberId: planner.id,
          deadline: h.clock.now().toISOString(),
        },
        result: {},
      });
      h.store.putCrewRecord({
        tenantId: 'default',
        crewRunId: h.run.id,
        kind: 'review_recovery_dispatch',
        key: 'unknown-intent:settled',
        payload: { type: 'settlement', reviewId: pending.reviewId, memberId: planner.id },
        result: { status: 'unknown' },
      });
    });
    const spawn = vi.spyOn(h.spawner, 'spawn');
    await h.services.crew.requestChange(operator, h.run.id, {
      key: 'other-dependency',
      affectedTaskIds: [`${h.run.id}:dependent`],
      requiresDecision: false,
      reason: 'Missing test helper',
      scopeRationale: 'Existing scope',
      references: [],
      evidence: [],
    });
    await h.services.crew.reconcileReviewRecoveries();
    expect(spawn).not.toHaveBeenCalled();
    expect(h.store.getCrewRun('default', h.run.id)!.state).toBe('paused');
  });

  it('does not treat an ambiguous spawner rejection as proof no planner exists', async () => {
    const h = await setup(backend, 'http');
    await h.cap();
    const planner = h.member('planner');
    const spawn = vi
      .spyOn(h.spawner, 'spawn')
      .mockRejectedValue(new Error('Synthetic response lost after native acceptance'));
    h.services.crew.handleActorDead(planner.id, 'default');
    for (let i = 0; i < 4; i++) await h.services.crew.reconcileReviewRecoveries();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(h.services.crew.getRunDetail(operator, h.run.id).reviewRecoveries).toMatchObject([
      { status: 'needs_operator' },
    ]);
  });

  it('one unknown launch fences two current recovery requests in the same run', async () => {
    const h = await setup(backend, 'http', true);
    const first = (await h.cap())[0]!;
    await h.finish((await h.claim())!);
    await h.finish((await h.claim())!);
    expect((await h.status()).reviewRecoveries).toHaveLength(2);
    const planner = h.member('planner');
    h.store.withCrewTransaction('default', h.run.id, null, () => {
      h.store.updateCrewMember({ ...planner, state: 'dead' });
      h.store.putCrewRecord({
        tenantId: 'default',
        crewRunId: h.run.id,
        kind: 'review_recovery_dispatch',
        key: 'shared-unknown',
        payload: {
          type: 'intent',
          reviewId: first.reviewId,
          role: 'planner',
          memberId: planner.id,
          deadline: h.clock.now().toISOString(),
        },
        result: {},
      });
      h.store.putCrewRecord({
        tenantId: 'default',
        crewRunId: h.run.id,
        kind: 'review_recovery_dispatch',
        key: 'shared-unknown:settled',
        payload: { type: 'settlement', reviewId: first.reviewId, memberId: planner.id },
        result: { status: 'unknown' },
      });
    });
    const spawn = vi.spyOn(h.spawner, 'spawn');
    await h.services.crew.reconcileReviewRecoveries();
    expect(spawn).not.toHaveBeenCalled();
    expect(h.store.getCrewRun('default', h.run.id)!.state).toBe('paused');
    expect(
      h.services.crew
        .getRunDetail(operator, h.run.id)
        .reviewRecoveries.every((r) => r.status === 'needs_operator'),
    ).toBe(true);
  });

  it('bounds worker healing after a committed recovery and safely observes the late return', async () => {
    const h = await setup(backend, 'http');
    const pending = (await h.cap())[0]!;
    h.services.crew.handleActorDead(h.member('worker').id, 'default');
    let complete!: (result: { bbThreadId: string }) => void;
    vi.spyOn(h.spawner, 'spawn').mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    vi.useFakeTimers();
    let settled = false;
    const input = { ...h.command(pending.reviewId), action: 'retry' as const };
    const recovery = h.services.crew
      .recoverReview(caller(h.member('planner').id), h.run.id, pending.taskId, input)
      .then(() => {
        settled = true;
      });
    try {
      await vi.advanceTimersByTimeAsync(30_001);
      expect(settled).toBe(true);
      expect(h.store.getCrewRun('default', h.run.id)!.state).toBe('paused');
    } finally {
      complete({ bbThreadId: 'synthetic-delayed-worker' });
      await recovery;
      await h.services.crew.stopReviewRecoveryLoop();
      vi.useRealTimers();
    }
  });

  it('recognizes a legacy cap park from its review history without a new recovery record', async () => {
    const h = await setup(backend, 'http');
    const original = h.store.putCrewRecord.bind(h.store);
    const writes = vi
      .spyOn(h.store, 'putCrewRecord')
      .mockImplementation((record) =>
        record.kind === 'review_recovery' ? record : original(record),
      );
    await h.cap();
    writes.mockRestore();
    const task = h.store.getTask('default', `${h.run.id}:registration`)!;
    expect(task.state).toBe('needs_human');
    const before = h.snapshot();
    await expect(
      h.services.crew.requestChange(operator, h.run.id, {
        key: 'legacy-bypass',
        affectedTaskIds: [task.id],
        requiresDecision: false,
        reason: 'Bypass',
        scopeRationale: 'Technical',
        references: [],
        evidence: [],
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(h.snapshot()).toEqual(before);
  });

  it('atomically denies generic resume and claims while a dispatch is unknown', async () => {
    const h = await setup(backend, 'http', true);
    const pending = (await h.cap())[0]!;
    h.store.putCrewRecord({
      tenantId: 'default',
      crewRunId: h.run.id,
      kind: 'review_recovery_dispatch',
      key: 'resume-fence',
      payload: {
        type: 'intent',
        reviewId: pending.reviewId,
        memberId: h.member('planner').id,
        deadline: h.clock.now().toISOString(),
      },
      result: {},
    });
    const beforeClaim = h.snapshot();
    expect(() => h.services.crew.claimTask(caller(h.member('worker').id), h.run.id)).toThrowError(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(h.snapshot()).toEqual(beforeClaim);
    h.services.crew.pause(operator, h.run.id);
    const beforeResume = h.snapshot();
    await expect(h.services.crew.resume(operator, h.run.id)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(h.snapshot()).toEqual(beforeResume);
  });

  it('publishes generic recovery dispatch identity atomically with joined settlement', async () => {
    const h = await setup(backend, 'http');
    const pending = (await h.cap())[0]!;
    h.services.crew.handleActorDead(h.member('worker').id, 'default');
    const original = h.store.putCrewRecord.bind(h.store);
    const observed: unknown[] = [];
    vi.spyOn(h.store, 'putCrewRecord').mockImplementation((record) => {
      const result = original(record);
      if (record.kind === 'review_recovery_dispatch' && record.result.status === 'joined')
        observed.push({
          receipt: record.result.bbThreadId,
          member: h.store.getCrewMember('default', record.payload.memberId as string)?.bbThreadId,
        });
      return result;
    });
    await h.recover(h.command(pending.reviewId));
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ receipt: expect.any(String), member: expect.any(String) });
    expect((observed[0] as { receipt: string; member: string }).receipt).toBe(
      (observed[0] as { member: string }).member,
    );
  });

  it('does not read the closed store from an independently triggered planner heal', async () => {
    const h = await setup(backend, 'http');
    const pending = (await h.cap())[0]!;
    await h.recover(h.command(pending.reviewId));
    await h.services.crew.requestChange(operator, h.run.id, {
      key: 'background-heal',
      affectedTaskIds: [`${h.run.id}:dependent`],
      requiresDecision: false,
      reason: 'In-scope helper',
      scopeRationale: 'Existing scope',
      references: [],
      evidence: [],
    });
    let complete!: (result: { bbThreadId: string }) => void;
    vi.spyOn(h.spawner, 'spawn').mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    vi.useFakeTimers();
    try {
      h.services.crew.handleActorDead(h.member('planner').id, 'default');
      await Promise.resolve();
      await Promise.resolve();
      await h.services.crew.stopReviewRecoveryLoop();
      const reads = vi.spyOn(h.store, 'getCrewRun').mockImplementation(() => {
        throw new Error('Synthetic closed store');
      });
      try {
        complete({ bbThreadId: 'synthetic-background-planner' });
        await vi.advanceTimersByTimeAsync(30_001);
        expect(reads).not.toHaveBeenCalled();
      } finally {
        reads.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
