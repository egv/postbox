import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import Ajv from 'ajv';
import publicCatalog from '../../specs/030-crew-input-supervision/openapi.json';
import type { PlanSubmissionInput } from '../../src/contracts/crew';
import type { Store } from '../../src/store/store';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createFakePluginHost,
  makeThreadResponse,
  makeTurnFailedEvent,
} from '@get-bb/plugin-sdk/testing';
import { createMemberMonitor } from '../lib/member-monitor';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import type { CrewMember, CrewRun, Task } from '../../src/domain/types';
import type { InputAudience, LaunchRecord, NativeOperation } from '../../src/domain/crew-input';
import { FakeClock } from '../../src/domain/clock';
import { buildApp } from '../../src/http/app';
import { createMcpServer } from '../../src/mcp/server';
import { buildServices } from '../../src/services/container';
import type { CrewRunView } from '../../src/services/crew';
import { createInputAuthority, type AdoptionCheck } from '../../src/services/input-authority';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeSpawner, SpawnFailure } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { MemoryStore } from '../../src/store/memory';
import { SCHEMA_SQL } from '../../src/store/sqlite/schema';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { FakeWaker } from '../../tests/helpers';
import { buildRoleBrief } from '../../src/services/role-briefs';
import { registerCrewTools } from '../crew-tools';
import plugin from '../server';
import { startFakeCommittedService } from './committed-service';
import { logger, startLogCapture, stopLogCapture } from '../../src/obs/logger';

const caller = { tenantId: 'default', actorId: 'fixture-operator' };
const headers = { 'x-postbox-actor': caller.actorId };
const projectId = 'prj_fixture';

async function fixture(
  backend: 'memory' | 'sqlite',
  run: (ctx: Fixture) => Promise<void>,
  options: {
    native?: boolean;
    store?: MemoryStore;
    grant?: AdoptionCheck;
    spawner?: FakeSpawner;
    directory?: string;
    clock?: FakeClock;
    seed?: (store: Store, directory: string) => void;
    wake?: (threadId: string, text: string, signal?: AbortSignal) => Promise<void>;
  } = {},
) {
  const dir = options.directory ?? mkdtempSync(join(tmpdir(), 'postbox-030-'));
  const store =
    backend === 'memory'
      ? (options.store ?? new MemoryStore())
      : new SqliteStore(join(dir, 'crew.db'));
  options.seed?.(store, dir);
  const clock = options.clock ?? new FakeClock();
  const spawner = options.spawner ?? new FakeSpawner();
  const waker = new FakeWaker();
  const wakes: Array<{ threadId: string; text: string }> = [];
  const authority = options.native
    ? createInputAuthority(
        store,
        clock,
        async (threadId, text, signal) => {
          wakes.push({ threadId, text });
          await options.wake?.(threadId, text, signal);
        },
        options.grant,
      )
    : undefined;
  const services = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    clock,
    spawner,
    waker,
    new FakeThreadResolver({ thr_operator: dir }, [], false, { thr_operator: projectId }),
    new FakeProjectResolver(),
    authority?.bridge,
  );
  const app = buildApp(services);
  const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  const host = createFakePluginHost({ pluginId: 'postbox', dataDir: join(dir, 'host') });
  host.harness.sdk.stub('threads.get', ({ threadId }: { threadId: string }) =>
    makeThreadResponse({ id: threadId, projectId }),
  );
  registerCrewTools(host.bb, {
    baseUrl,
    token: '',
    registerNativeInput: authority?.register,
    resolveConventionalOutput: authority ? services.crew.conventionalNativeOutput : undefined,
  });
  const mcpServer = createMcpServer(services, caller);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverSide);
  const mcp = new Client({ name: 'offline-input-fixture', version: '1.0.0' });
  await mcp.connect(clientSide);
  try {
    await run({ app, baseUrl, clock, services, mcp, host, spawner, dir, wakes, waker, authority });
  } finally {
    authority?.close();
    await mcp.close();
    await mcpServer.close();
    await host.harness.lifecycle.dispose();
    services.crew.supervision.stopMaintenance();
    await services.crew.stopReviewRecoveryLoop();
    await app.close();
    if (store instanceof SqliteStore && store !== options.store) store.close();
    if (!options.directory) rmSync(dir, { recursive: true, force: true });
  }
}

type Fixture = {
  app: ReturnType<typeof buildApp>;
  baseUrl: string;
  clock: FakeClock;
  services: ReturnType<typeof buildServices>;
  mcp: Client;
  host: ReturnType<typeof createFakePluginHost>;
  spawner: FakeSpawner;
  dir: string;
  wakes: Array<{ threadId: string; text: string }>;
  waker: FakeWaker;
  authority?: ReturnType<typeof createInputAuthority>;
};

async function start(h: Fixture): Promise<string> {
  const response = await h.app.inject({
    method: 'POST',
    url: '/v1/crew/runs',
    headers,
    payload: {
      brief: 'offline fixture',
      workingContext: { repoPath: h.dir, bbProject: projectId },
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>().id;
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: P1 rejects unproved private asks on HTTP and service MCP without a write`, () =>
    fixture(backend, async (h) => {
      const runId = await start(h);
      const planner = h.services.store.listCrewMembers(runId)[0]!;
      const expectedRevision = h.services.store.getCrewRevision(caller.tenantId, runId);
      const payload = {
        runId,
        key: 'ask',
        expectedRevision,
        scope: { phase: 'planning' },
        category: 'technical',
        question: 'private question',
        references: [],
      };
      const response = await h.app.inject({
        method: 'POST',
        url: '/v1/crew/input/ask',
        headers: { 'x-postbox-actor': planner.id },
        payload,
      });
      const mcp = await h.mcp.callTool({ name: 'postbox_crew_input_ask', arguments: payload });
      expect.soft(response.statusCode, response.body).toBe(403);
      expect.soft(response.json()).toMatchObject({ code: 'FORBIDDEN' });
      expect.soft(mcp.isError).toBe(true);
      expect
        .soft(mcp.content)
        .toEqual([expect.objectContaining({ text: expect.stringContaining('FORBIDDEN') })]);
      expect(h.services.store.getCrewRevision(caller.tenantId, runId)).toBe(expectedRevision);
      expect(h.services.store.listTasks(runId)).toEqual([]);
    }));

  it(`${backend}: P2 reports an actual zero-task orphan after liveness sweep`, () =>
    fixture(backend, async (h) => {
      const runId = await start(h);
      const planner = h.services.store.listCrewMembers(runId)[0]!;
      h.services.presence.heartbeat({ ...caller, actorId: planner.id }, 'planning');
      h.clock.advanceMs(3_600_000);
      expect(h.services.reaper.sweep().deadActors).toEqual([planner.id]);
      const response = await h.app.inject({ url: `/v1/crew/runs/${runId}`, headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        state: 'planning',
        inputSupervision: {
          diagnoses: [{ cause: 'planning_orphan', nextAction: 'inspect_planner' }],
        },
        tasks: [],
      });
      expect(h.spawner.requests).toHaveLength(1);
    }));

  it(`${backend}: P3 native adoption defaults to denial without a host grant`, () =>
    fixture(backend, async (h) => {
      const runId = await start(h);
      const expectedRevision = h.services.store.getCrewRevision(caller.tenantId, runId);
      const result = await h.host.harness.behavior.callAgentTool(
        'postbox_input_adopt',
        {
          runId,
          key: 'adopt',
          expectedRevision,
          reason: 'review legacy work',
          evidence: ['offline fixture'],
          attestation: 'authorized_supervisor',
        },
        { threadId: 'thr_operator', projectId },
      );
      expect(result).toMatchObject({
        isError: true,
        content: [expect.objectContaining({ text: expect.stringContaining('FORBIDDEN') })],
      });
      expect(h.services.store.getCrewRevision(caller.tenantId, runId)).toBe(expectedRevision);
      expect(h.spawner.requests).toHaveLength(1);
    }));

  it(`${backend}: R9 real native outcome and review accept a decoded 200-character task ID`, () =>
    fixture(backend, async (h) => {
      const runId = await start(h);
      const local = 'x'.repeat(173);
      const taskId = `${runId}:${local}`;
      expect(taskId).toHaveLength(200);
      const planner = h.services.store.listCrewMembers(runId)[0]!;
      const plan = await h.app.inject({
        method: 'PUT',
        url: `/v1/crew/runs/${runId}/plan`,
        headers: { 'x-postbox-actor': planner.id },
        payload: { tasks: [{ id: local, description: 'offline work' }] },
      });
      expect(plan.statusCode, plan.body).toBe(200);
      const worker = h.services.store
        .listCrewMembers(runId)
        .find((member) => member.role === 'worker')!;
      expect(h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)?.id).toBe(taskId);
      const outcome = await h.host.harness.behavior.callAgentTool(
        'crew_report_outcome',
        { taskId, outcome: 'completed', expectedAttempt: 0 },
        { threadId: worker.bbThreadId!, projectId },
      );
      expect(outcome).toEqual(expect.stringContaining('reported completed'));
      expect(h.services.store.getTask(caller.tenantId, taskId)?.state).toBe('completed');
      const reviewer = h.services.store
        .listCrewMembers(runId)
        .find((member) => member.role === 'reviewer')!;
      const review = await h.host.harness.behavior.callAgentTool(
        'crew_submit_review',
        { taskId, decision: 'SHIP', feedback: 'fixture inspected', expectedAttempt: 0 },
        { threadId: reviewer.bbThreadId!, projectId },
      );
      expect(JSON.parse(review as string)).toMatchObject({ id: taskId, attempt: 0 });
      expect(h.services.store.getCrewRun(caller.tenantId, runId)?.state).toBe('done');
    }));
}

class ResourcePressureSpawner extends FakeSpawner {
  override spawn(request: Parameters<FakeSpawner['spawn']>[0]) {
    if (this.requests.length) return super.spawn(request);
    this.requests.push(request);
    return Promise.reject(new SpawnFailure('not_started', 'offline resource pressure', 'EAGAIN'));
  }
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: qualified no-start returns native retry receipt and invokes the same placement only at due time`, () =>
    fixture(
      backend,
      async (h) => {
        const out = await h.host.harness.behavior.callAgentTool(
          'postbox_start_crew',
          { brief: 'resource pressure fixture', supervision: 'required' },
          { threadId: 'thr_operator', projectId },
        );
        const runs = h.services.store.listCrewRuns(caller.tenantId);
        expect(runs).toHaveLength(1);
        expect(out).toEqual(expect.stringContaining('retry scheduled'));
        expect(runs[0]?.state).toBe('planning');
        expect(h.spawner.requests).toHaveLength(1);
        h.clock.advanceMs(59_999);
        h.services.crew.input.delivery.tick();
        await new Promise(setImmediate);
        expect(h.spawner.requests).toHaveLength(1);
        h.clock.advanceMs(1);
        h.services.crew.input.delivery.tick();
        await new Promise(setImmediate);
        expect(h.spawner.requests).toHaveLength(2);
        expect(h.spawner.requests[1]).toMatchObject({ crewRunId: runs[0]?.id, role: 'planner' });
        expect(
          h.services.store.listCrewMembers(runs[0]!.id).filter((member) => member.bbThreadId),
        ).toHaveLength(1);
      },
      { native: true, spawner: new ResourcePressureSpawner() },
    ));
}

type Receipt = {
  revision: number;
  item: {
    itemId: string;
    version: number;
    state: string;
    holdActive: boolean;
    question: string;
    reply?: { replyId: string };
    ackId?: string;
    continuationId?: string;
    delivery: Record<string, { state: string; attempts: number; nextDue: string | null }>;
  };
};

const ownerContext = { threadId: 'thr_operator', projectId };
type NativeArgs = Parameters<Fixture['host']['harness']['behavior']['callAgentTool']>[1];

function native(h: Fixture, tool: string, body: NativeArgs, threadId = ownerContext.threadId) {
  return h.host.harness.behavior.callAgentTool(tool, body, { ...ownerContext, threadId });
}
function json<T>(result: unknown): T {
  expect(typeof result, JSON.stringify(result)).toBe('string');
  return JSON.parse(result as string) as T;
}
function denied(result: unknown, code: string) {
  expect(result).toMatchObject({
    isError: true,
    content: [expect.objectContaining({ text: expect.stringContaining(code) })],
  });
}
function revision(h: Fixture, runId: string) {
  return h.services.store.getCrewRevision(caller.tenantId, runId);
}
function member(h: Fixture, runId: string, role: string) {
  const found = h.services.store.listCrewMembers(runId).find((item) => item.role === role);
  expect(found?.bbThreadId).toBeTruthy();
  return found!;
}
async function ownerStart(h: Fixture) {
  const started = await native(h, 'postbox_start_crew', {
    brief: 'native offline planning',
    supervision: 'required',
    workers: 2,
  });
  expect(started).toEqual(expect.stringContaining('supervision=supervised'));
  return h.services.store.listCrewRuns(caller.tenantId)[0]!.id;
}
function pin(receipt: Receipt, key: string, runId: string, expectedRevision = receipt.revision) {
  return {
    runId,
    itemId: receipt.item.itemId,
    expectedVersion: receipt.item.version,
    expectedRevision,
    key,
  };
}
async function guidance(h: Fixture, runId: string, asked: Receipt) {
  return json<Receipt>(
    await native(h, 'postbox_input_reply', {
      ...pin(asked, 'reply-' + asked.item.itemId, runId, revision(h, runId)),
      text: 'PRIVATE_REPLY_CANARY',
      disposition: 'guidance',
      evidence: ['PRIVATE_EVIDENCE_CANARY'],
    }),
  );
}
async function memberAck(h: Fixture, runId: string, threadId: string, replied: Receipt) {
  return json<Receipt>(
    await native(
      h,
      'crew_input_ack_reply',
      {
        ...pin(replied, 'ack-' + replied.item.itemId, runId, revision(h, runId)),
        replyId: replied.item.reply?.replyId,
      },
      threadId,
    ),
  );
}
function continuation(h: Fixture, runId: string, threadId: string, acked: Receipt) {
  return native(
    h,
    'crew_input_continue',
    {
      ...pin(acked, 'continue-' + acked.item.itemId, runId, revision(h, runId)),
      replyId: acked.item.reply?.replyId,
      ackId: acked.item.ackId,
    },
    threadId,
  );
}
function askPayload(runId: string, expectedRevision: number, scope: object) {
  return {
    runId,
    key: 'ask-' + expectedRevision,
    expectedRevision,
    scope,
    category: 'technical',
    question: 'PRIVATE_QUESTION_CANARY',
    references: ['PRIVATE_REFERENCE_CANARY'],
  };
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: exact planner scope survives reaper, pause, reply and ack; native continuation commits only its original plan`, () =>
    fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        const planner = member(h, runId, 'planner');
        const plannerThread = planner.bbThreadId!;
        const plannerCaller = { ...caller, actorId: planner.id };
        const attemptPlan = (id: string, inputContinuationId?: string) =>
          native(
            h,
            'crew_submit_plan',
            { tasks: [{ id, description: 'offline test work' }], inputContinuationId },
            plannerThread,
          );
        const before = revision(h, runId);
        denied(await attemptPlan('x'.repeat(174)), 'task_identity_unsupported');
        expect(revision(h, runId)).toBe(before);
        const normalPlan = await h.app.inject({
          method: 'PUT',
          url: `/v1/crew/runs/${runId}/plan`,
          headers: { 'x-postbox-actor': planner.id },
          payload: { tasks: [{ id: 'fake', description: 'unproved' }] },
        });
        expect(normalPlan.json()).toEqual({
          code: 'FORBIDDEN',
          message: 'Current native authority is required',
        });

        h.services.presence.heartbeat(plannerCaller);
        const reservation = h.services.reservations.reserve(
          plannerCaller,
          join(h.dir, 'reserved'),
          runId,
        );
        const payload = askPayload(runId, before, { phase: 'planning' });
        const asked = json<Receipt>(await native(h, 'crew_input_ask', payload, plannerThread));
        expect(asked.item).toMatchObject({ state: 'waiting_owner', holdActive: true });
        expect(asked.revision).toBe(before + 1);

        const registration = h.authority!.register(
          { threadId: plannerThread, projectId, signal: new AbortController().signal },
          'member',
          'ask',
        );
        const server = createMcpServer(h.services, {
          ...plannerCaller,
          memberProof: registration.proof,
        });
        const [c, s] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'private-replay', version: '1' });
        try {
          await server.connect(s);
          await client.connect(c);
          const replay = await client.callTool({
            name: 'postbox_crew_input_ask',
            arguments: payload,
          });
          expect(replay.isError).not.toBe(true);
          expect(replay.content).toEqual([{ type: 'text', text: JSON.stringify(asked) }]);
        } finally {
          registration.close();
          await client.close();
          await server.close();
        }

        const inspected = json<{ items: Receipt[] }>(
          await native(h, 'postbox_input_query', { runId, itemId: asked.item.itemId }),
        );
        expect(inspected.items[0]?.item.question).toBe('PRIVATE_QUESTION_CANARY');
        const binding = h.services.store.input('binding', caller.tenantId, runId, 'owner')!.value;
        const publicActor = await h.app.inject({ url: '/v1/actors', headers });
        expect(publicActor.body).not.toContain('postbox-supervisor:thr_operator');
        expect(publicActor.body).not.toContain(binding.alias);
        const fromBus = await h.services.bus.fetch({ ...caller, actorId: binding.alias }, 0, 20);
        expect(fromBus).toEqual([
          expect.objectContaining({
            message: expect.objectContaining({
              senderActorId: 'postbox-input-hint',
              type: 'event',
              body: {
                type: 'crew_input_question',
                eventId: expect.any(String),
                runId,
                itemId: asked.item.itemId,
              },
            }),
          }),
        ]);
        h.services.bus.ack({ ...caller, actorId: binding.alias }, [fromBus[0]!.message.id]);

        h.clock.advanceMs(7_200_000);
        expect(h.services.reaper.sweep().deadActors).not.toContain(planner.id);
        expect(h.services.crew.checkSpawnTimeouts(caller, runId).deadMembers).not.toContain(
          planner.id,
        );
        expect(h.services.presence.list('default')).not.toContainEqual(
          expect.objectContaining({ actorId: planner.id }),
        );
        expect(h.services.store.getReservation(caller.tenantId, reservation.id)?.state).toBe(
          'held',
        );
        expect(h.services.store.getCrewMember(caller.tenantId, planner.id)?.bbThreadId).toBe(
          plannerThread,
        );
        denied(await attemptPlan('allowed-identity'), 'existing_hold');
        expect(json(await native(h, 'postbox_pause_crew', { crewRunId: runId }))).toEqual({
          ok: true,
        });
        const answered = await guidance(h, runId, asked);
        const acked = await memberAck(h, runId, plannerThread, answered);
        expect(acked.item.delivery.continuation).toMatchObject({
          state: 'blocked',
          attempts: 0,
          nextDue: null,
        });
        denied(await continuation(h, runId, plannerThread, acked), 'manual_pause');
        const preview = (await h.app.inject({ url: `/v1/crew/runs/${runId}`, headers })).json();
        expect(preview).toMatchObject({
          state: 'planning',
          tasks: [],
          inputSupervision: { phase: 'planning_blocked' },
        });
        const activity = h.services.crew.listActivity(caller, runId);
        for (const entry of activity.filter(({ kind }) =>
          ['run_started', 'run_paused'].includes(kind),
        ))
          expect(entry.actorId).toBe('postbox-input-hint');
        expect(
          JSON.stringify({ preview, activity, fromBus, wakeText: h.wakes.map(({ text }) => text) }),
        ).not.toMatch(/PRIVATE_|thr_operator|postbox-supervisor:|pbx-input-/);

        expect(json(await native(h, 'postbox_resume_crew', { crewRunId: runId }))).toEqual({
          ok: true,
        });
        const continued = json<Receipt>(await continuation(h, runId, plannerThread, acked));
        expect(continued.item).toMatchObject({ state: 'continued', holdActive: false });
        expect(h.services.store.listTasks(runId)).toEqual([]);
        denied(await attemptPlan('allowed-identity'), 'continuation_required');
        const key = 'z'.repeat(173);
        expect(await attemptPlan(key, continued.item.continuationId)).toEqual(
          expect.stringContaining('Plan submitted'),
        );
        expect(h.services.store.listTasks(runId).map((task) => task.id)).toEqual([
          `${runId}:${key}`,
        ]);
        denied(await attemptPlan('duplicate', continued.item.continuationId), 'FORBIDDEN');
        denied(
          await native(h, 'crew_input_query', { runId, itemId: asked.item.itemId }, plannerThread),
          'NOT_FOUND',
        );
        expect(
          json<{ items: Receipt[] }>(
            await native(h, 'postbox_input_query', { runId, itemId: asked.item.itemId }),
          ).items[0]?.item.state,
        ).toBe('settled');
      },
      { native: true },
    ));

  it(`${backend}: host failure is actionable despite healthy workers; reconcile lost events and fence delayed events`, () =>
    fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        await nativePlan(h, runId, [
          { id: 'one', description: 'one' },
          { id: 'two', description: 'two' },
        ]);
        const [writer, healthy] = h.services.store
          .listCrewMembers(runId)
          .filter((m) => m.role === 'worker');
        const claim = json<Task>(await native(h, 'crew_claim_task', {}, writer!.bbThreadId!));
        const threadId = writer!.bbThreadId!;
        const health = h.services.crew.input.health;
        const { bb, harness } = h.host;
        const event = makeTurnFailedEvent({
          threadId,
          requestId: 'creq_failed',
          turnId: 'turn_1',
          inputAccepted: true,
        });
        let failed = true;
        const thread = (id: string) =>
          makeThreadResponse({
            id,
            projectId,
            status: id === threadId && failed ? 'error' : 'idle',
          });
        harness.sdk.stub('threads.get', async ({ threadId }: { threadId: string }) =>
          thread(threadId),
        );
        harness.sdk.stub('threads.list', async () => [
          thread(threadId),
          thread(healthy!.bbThreadId!),
        ]);
        harness.sdk.stub('threads.events.list', async () => [
          {
            threadId,
            seq: failed ? 523 : 528,
            scope: { kind: 'turn', turnId: failed ? 'turn_1' : 'turn_2' },
            type: 'turn/completed',
            data: { status: failed ? 'failed' : 'completed' },
          },
          {
            threadId,
            seq: 522,
            scope: { kind: 'thread' },
            type: 'provider/error',
            data: {
              message: '429 monthly Google AI Ultra third-party allowance exhausted PRIVATE_DETAIL',
            },
          },
          { threadId, seq: 510, type: 'client/turn/requested', data: { requestId: 'creq_failed' } },
        ]);
        const monitor = createMemberMonitor(bb);
        const signal = new AbortController().signal;
        // Startup readback must recover even if the notification was lost while the engine was offline.
        let stop = monitor(health, signal);
        try {
          await vi.waitFor(() => expect(health.blocked(writer!)).toBe(true));
          stop();
          stop = monitor(health, signal);
          await harness.behavior.emitThreadEvent('turn.failed', event);
          const other = json<Task>(await native(h, 'crew_claim_task', {}, healthy!.bbThreadId!));
          expect(other.id).not.toBe(claim.id);
          const result = await native(h, 'postbox_supervision', {});
          expect(result).not.toContain('PRIVATE_DETAIL');
          expect(json(result)).toMatchObject({
            runs: [
              {
                state: 'executing',
                blockedMembers: [
                  {
                    cause: 'quota_exhausted',
                    threadId,
                    requestId: 'creq_failed',
                    tasks: [{ taskId: claim.id, attempt: claim.attempt }],
                  },
                ],
              },
            ],
          });
          expect(h.wakes.filter((w) => w.threadId === ownerContext.threadId)).toHaveLength(1);
          failed = false;
          await harness.behavior.emitThreadEvent('thread.idle', {
            thread: thread(threadId),
            lastAssistantText: null,
          });
          await vi.waitFor(() => expect(health.blocked(writer!)).toBe(false));
          await harness.behavior.emitThreadEvent('turn.failed', event);
          await new Promise(setImmediate);
          expect(health.blocked(writer!)).toBe(false);
          expect(h.services.store.getTask('default', claim.id)).toMatchObject({
            state: 'claimed',
            claimedBy: writer!.id,
            attempt: claim.attempt,
          });
          // A new rejection before turn/started is a second incident, not another quota retry.
          failed = true;
          harness.sdk.stub('threads.events.list', async () => [
            {
              threadId,
              seq: 535,
              type: 'client/turn/rejected',
              data: {
                requestId: 'creq_rejected',
                reason: 'rate-limit',
                message: '429 retry in 30 seconds',
              },
            },
          ]);
          await harness.behavior.emitThreadEvent(
            'turn.failed',
            makeTurnFailedEvent({
              threadId,
              requestId: 'creq_rejected',
              turnId: null,
              inputAccepted: false,
            }),
          );
          await vi.waitFor(() => expect(health.blocked(writer!)).toBe(true));
          expect(json(await native(h, 'postbox_supervision', {}))).toMatchObject({
            runs: [{ blockedMembers: [{ cause: 'throttled', requestId: 'creq_rejected' }] }],
          });
          expect(harness.inspection.sdk.callsTo('threads.retry')).toHaveLength(0);
        } finally {
          stop();
        }
      },
      { native: true },
    ));

  it(`${backend}: first-turn quota rejection before the spawn receipt prevents even the join nudge`, () =>
    fixture(
      backend,
      async (h) => {
        const { bb, harness } = h.host;
        const health = h.services.crew.input.health;
        harness.sdk.stub('threads.get', async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            projectId,
            status: threadId === ownerContext.threadId ? 'idle' : 'error',
          }),
        );
        harness.sdk.stub('threads.events.list', async ({ threadId }: { threadId: string }) => [
          {
            threadId,
            seq: 3,
            type: 'client/turn/rejected',
            data: {
              requestId: 'creq_initial',
              reason: 'rate-limit',
              message: '429: exhausted monthly allowance',
            },
          },
        ]);
        const stop = createMemberMonitor(bb)(health, new AbortController().signal);
        try {
          const runId = await ownerStart(h);
          const planner = member(h, runId, 'planner');
          await vi.waitFor(() => expect(health.blocked(planner)).toBe(true));
          expect(h.wakes.map((wake) => wake.threadId)).toEqual([ownerContext.threadId]);
          expect(h.services.store.listCrewMembers(runId)).toHaveLength(1);
        } finally {
          stop();
        }
      },
      { native: true },
    ));

  it(`${backend}: first-turn failure holds native membership and wakes the supervisor once`, () =>
    fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        const planner = member(h, runId, 'planner');
        const health = h.services.crew.input.health;
        const threadId = planner.bbThreadId!;
        const failure = {
          threadId,
          projectId,
          seq: 5,
          requestId: 'creq_first',
          queued: false,
          cause: 'quota_exhausted',
        } as const;
        expect(health.page('', 5)).toContain(threadId);
        health.observe({ ...failure, projectId: 'prj_foreign' });
        expect(health.blocked(planner)).toBe(false);
        const joins = h.wakes.filter((w) => w.threadId === threadId).length;
        health.observe(failure);
        health.observe(failure);
        health.observe({ ...failure, seq: 8, requestId: 'creq_repeat' });
        await maintenance(h, 3 * 60 * 60_000);
        expect(h.services.crew.checkSpawnTimeouts(caller, runId).deadMembers).toEqual([]);
        expect(h.services.reaper.sweep().deadActors).not.toContain(planner.id);
        expect(h.wakes.filter((w) => w.threadId === threadId)).toHaveLength(joins);
        expect(h.wakes.filter((w) => w.threadId === ownerContext.threadId)).toEqual([
          expect.objectContaining({ text: expect.stringContaining('blockedMembers') }),
        ]);
        expect(json(await native(h, 'postbox_supervision', {}))).toMatchObject({
          runs: [
            {
              state: 'planning',
              unknownDispatch: false,
              blockedMembers: [
                {
                  memberId: planner.id,
                  threadId,
                  role: 'planner',
                  cause: 'quota_exhausted',
                  requestId: 'creq_repeat',
                },
              ],
            },
          ],
        });
        health.observe({ threadId, projectId, seq: 7 });
        expect(health.blocked(planner)).toBe(true);
        health.observe({ threadId, projectId, seq: 10 });
        health.observe(failure);
        expect(health.blocked(planner)).toBe(false);
        await nativePlan(h, runId, [{ id: 'one', description: 'continue original plan' }]);
        expect(h.services.store.listTasks(runId)).toHaveLength(1);
      },
      { native: true },
    ));

  it(`${backend}: protected worker and reviewer ask and commit the 200-character target through native HTTP`, () =>
    fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        const local = 'r'.repeat(173);
        expect(
          await native(
            h,
            'crew_submit_plan',
            { tasks: [{ id: local, description: 'inspect exact target' }] },
            member(h, runId, 'planner').bbThreadId!,
          ),
        ).toEqual(expect.stringContaining('Plan submitted'));
        const worker = member(h, runId, 'worker');
        const reviewer = member(h, runId, 'reviewer');
        const task = json<{ id: string; attempt: number }>(
          await native(h, 'crew_claim_task', {}, worker.bbThreadId!),
        );
        expect(task.id).toHaveLength(200);
        const continueRole = async (role: 'worker' | 'reviewer', threadId: string) => {
          const asked = json<Receipt>(
            await native(
              h,
              'crew_input_ask',
              askPayload(runId, revision(h, runId), {
                phase: role,
                taskId: task.id,
                attempt: task.attempt,
              }),
              threadId,
            ),
          );
          const replied = await guidance(h, runId, asked);
          const acked = await memberAck(h, runId, threadId, replied);
          const admitted = json<Receipt>(await continuation(h, runId, threadId, acked));
          return admitted.item.continuationId!;
        };
        const workerReceipt = await continueRole('worker', worker.bbThreadId!);
        expect(
          await native(
            h,
            'crew_report_outcome',
            {
              taskId: task.id,
              expectedAttempt: task.attempt,
              outcome: 'completed',
              inputContinuationId: workerReceipt,
            },
            worker.bbThreadId!,
          ),
        ).toEqual(expect.stringContaining('reported completed'));
        const reviewReceipt = await continueRole('reviewer', reviewer.bbThreadId!);
        const failure = {
          threadId: reviewer.bbThreadId!,
          projectId,
          seq: 523,
          requestId: 'creq_mid',
          queued: false,
          cause: 'throttled',
        } as const;
        const health = h.services.crew.input.health;
        const artifact = h.services.store.getTask('default', task.id);
        health.observe(failure);
        expect(json(await native(h, 'postbox_supervision', {}))).toMatchObject({
          runs: [
            {
              state: 'executing',
              unknownDispatch: false,
              blockedMembers: [
                {
                  memberId: reviewer.id,
                  role: 'reviewer',
                  cause: 'throttled',
                  tasks: [{ taskId: task.id, attempt: task.attempt }],
                },
              ],
            },
          ],
        });
        expect(h.services.store.getTask('default', task.id)).toEqual(artifact);
        expect(h.services.store.listReviewsForTask(task.id)).toHaveLength(0);
        expect(h.services.missionControl.getBoard('default', runId).bucket).toBe('needs_attention');
        expect(
          json(
            await native(
              h,
              'crew_submit_review',
              {
                taskId: task.id,
                expectedAttempt: task.attempt,
                decision: 'SHIP',
                feedback: 'reviewed exact fixture',
                inputContinuationId: reviewReceipt,
              },
              reviewer.bbThreadId!,
            ),
          ),
        ).toEqual({ id: task.id, state: 'completed', attempt: task.attempt });
        health.observe(failure);
        denied(
          await native(
            h,
            'crew_submit_review',
            {
              taskId: task.id,
              expectedAttempt: task.attempt,
              decision: 'SHIP',
              feedback: 'delayed duplicate',
              inputContinuationId: reviewReceipt,
            },
            reviewer.bbThreadId!,
          ),
          'FORBIDDEN',
        );
        expect(health.blocked(reviewer)).toBe(false);
        expect(h.services.store.listReviewsForTask(task.id)).toHaveLength(1);
        expect(h.services.store.getCrewRun(caller.tenantId, runId)?.state).toBe('done');
      },
      { native: true },
    ));

  it(`${backend}: P3 rechecks the exact host grant after SDK readback and again on replay`, () => {
    let allowed = false;
    let target = '';
    return fixture(
      backend,
      async (h) => {
        target = await start(h);
        const args = {
          runId: target,
          key: 'legacy-link',
          expectedRevision: revision(h, target),
          reason: 'inspect exact legacy work',
          evidence: ['fixture evidence'],
          attestation: 'authorized_supervisor',
        };
        denied(await native(h, 'postbox_input_adopt', args), 'FORBIDDEN');
        allowed = true;
        const adopted = json<{ runId: string; revision: number; binding: string }>(
          await native(h, 'postbox_input_adopt', args),
        );
        expect(adopted).toEqual({
          runId: target,
          revision: args.expectedRevision + 1,
          binding: 'adopted',
        });
        expect(json(await native(h, 'postbox_input_adopt', args))).toEqual(adopted);
        const oldQuery = json<{ runs: unknown[] }>(await native(h, 'postbox_supervision', {}));
        expect(oldQuery.runs).toEqual([]);
        h.host.harness.sdk.stub('threads.get', ({ threadId }: { threadId: string }) => {
          allowed = false;
          return makeThreadResponse({ id: threadId, projectId });
        });
        denied(await native(h, 'postbox_input_adopt', args), 'FORBIDDEN');
        expect(revision(h, target)).toBe(adopted.revision);
        expect(h.spawner.requests).toHaveLength(1);
      },
      {
        native: true,
        grant: (scope) =>
          allowed &&
          scope.runId === target &&
          scope.tenantId === caller.tenantId &&
          scope.threadId === ownerContext.threadId &&
          scope.projectId === projectId,
      },
    );
  });
}

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class GatedFirstPlacement extends FakeSpawner {
  readonly invoked = gate<void>();
  readonly response = gate<{ bbThreadId: string }>();

  override spawn(request: Parameters<FakeSpawner['spawn']>[0]) {
    if (this.requests.length) return super.spawn(request);
    this.requests.push(request);
    this.invoked.resolve();
    return this.response.promise;
  }
}

class ParallelFailures extends FakeSpawner {
  readonly early: Array<{
    memberActorId: string;
    response: ReturnType<typeof gate<{ bbThreadId: string }>>;
  }> = [];
  readonly admitted = gate<void>();
  readonly fail = gate<void>();
  private count = 0;

  override spawn(request: Parameters<FakeSpawner['spawn']>[0]) {
    if (request.role !== 'worker' || this.count >= 2) return super.spawn(request);
    this.count += 1;
    this.requests.push(request);
    const response = gate<{ bbThreadId: string }>();
    this.early.push({ memberActorId: request.memberActorId, response });
    if (this.count === 2) this.admitted.resolve();
    return Promise.race([
      response.promise,
      this.fail.promise.then(() => {
        throw new SpawnFailure('not_started', 'resource pressure fixture', 'ENOMEM');
      }),
    ]);
  }
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: pending native launch rejects child authority and quarantines a late cancelled mapping`, () => {
    const spawner = new GatedFirstPlacement();
    return fixture(
      backend,
      async (h) => {
        const pending = native(h, 'postbox_start_crew', {
          brief: 'pending offline start',
          supervision: 'required',
        });
        try {
          await spawner.invoked.promise;
          const runId = h.services.store.listCrewRuns(caller.tenantId)[0]!.id;
          const possibleChild = 'thr_possible_child';
          denied(await native(h, 'postbox_input_query', { runId }, possibleChild), 'FORBIDDEN');
          denied(
            await native(
              h,
              'postbox_start_crew',
              { brief: 'forged replacement', supervision: 'off' },
              possibleChild,
            ),
            'FORBIDDEN',
          );
          denied(
            await native(
              h,
              'crew_submit_plan',
              { tasks: [{ id: 'premature', description: 'invalid' }] },
              possibleChild,
            ),
            'FORBIDDEN',
          );
          denied(
            await native(
              h,
              'crew_input_ask',
              askPayload(runId, revision(h, runId), { phase: 'planning' }),
              possibleChild,
            ),
            'FORBIDDEN',
          );
          denied(await native(h, 'postbox_pause_crew', { crewRunId: runId }), 'FORBIDDEN');
          const prior = json<{ runs: { id: string }[] }>(
            await native(h, 'postbox_supervision', {}),
          );
          expect(prior.runs.map(({ id }) => id)).toEqual([runId]);
          const stopped = await h.app.inject({
            method: 'POST',
            url: `/v1/crew/runs/${runId}/cancel`,
            headers,
          });
          expect(stopped.statusCode).toBe(202);
          spawner.response.resolve({ bbThreadId: possibleChild });
          denied(await pending, 'dispatch_unknown');
          expect(h.services.store.getCrewRun(caller.tenantId, runId)?.state).toBe('stopped');
          expect(
            h.services.store.getCrewMemberByThreadId(caller.tenantId, possibleChild),
          ).toBeUndefined();
          expect(h.wakes.every(({ threadId }) => threadId !== possibleChild)).toBe(true);
          denied(await native(h, 'postbox_input_query', { runId }, possibleChild), 'FORBIDDEN');
        } finally {
          spawner.response.resolve({ bbThreadId: 'thr_possible_child' });
          await pending;
        }
      },
      { native: true, spawner },
    );
  });

  it(`${backend}: parallel same-role initial lanes share two lifetime no-start recovery credits`, () => {
    const spawner = new ParallelFailures();
    return fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        const planner = member(h, runId, 'planner');
        const plan = native(
          h,
          'crew_submit_plan',
          {
            tasks: [
              { id: 'slot-one', description: 'first uncovered task' },
              { id: 'slot-two', description: 'second uncovered task' },
            ],
          },
          planner.bbThreadId!,
        );
        try {
          await Promise.race([
            spawner.admitted.promise,
            plan.then(() => {
              throw new Error('plan returned before parallel admissions');
            }),
          ]);
          expect(spawner.early.map((entry) => entry.memberActorId)).toHaveLength(2);
          const initial = h.services.store
            .listInput('launch', { tenantId: caller.tenantId, runId })
            .filter((row) => row.value.role === 'worker');
          expect(initial.map((row) => row.value.lane)).toEqual([0, 1]);
          expect(new Set(initial.map((row) => row.value.token)).size).toBe(2);
          spawner.fail.resolve();
          expect(await plan).toEqual(expect.stringContaining('Plan submitted'));
          const count = () => spawner.requests.filter((entry) => entry.role === 'worker').length;
          const tick = async (ms: number) => {
            h.clock.advanceMs(ms);
            h.services.crew.input.delivery.tick();
            await new Promise(setImmediate);
          };
          await tick(60_000);
          expect(count()).toBe(3);
          await tick(239_999);
          expect(count()).toBe(3);
          await tick(1);
          expect(count()).toBe(4);
          await tick(9_999_999);
          expect(count()).toBe(4);
          expect(
            h.services.store.input('retryBudget', caller.tenantId, runId, 'worker')?.value.used,
          ).toBe(2);
        } finally {
          spawner.fail.resolve();
          await plan;
        }
      },
      { native: true, spawner },
    );
  });
}

it('SQLite retains a failed turn, its reservation and single wake across restart and seven quota failures', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'postbox-member-reopen-'));
  const options = { directory, clock: new FakeClock(), spawner: new FakeSpawner(), native: true };
  let runId: string;
  let reservation: string;
  const failure = { projectId, cause: 'quota_exhausted', queued: false } as const;
  try {
    await fixture(
      'sqlite',
      async (h) => {
        runId = await ownerStart(h);
        const planner = member(h, runId, 'planner');
        const actor = { ...caller, actorId: planner.id };
        h.services.presence.heartbeat(actor);
        reservation = h.services.reservations.reserve(actor, join(directory, 'owned'), runId).id;
        h.services.crew.input.health.observe({
          ...failure,
          threadId: planner.bbThreadId!,
          seq: 26,
        });
        await new Promise(setImmediate);
        expect(h.wakes.filter((w) => w.threadId === ownerContext.threadId)).toHaveLength(1);
      },
      options,
    );
    options.clock.advanceMs(3 * 60 * 60_000);
    await fixture(
      'sqlite',
      async (h) => {
        const planner = member(h, runId, 'planner');
        const threadId = planner.bbThreadId!;
        expect(h.services.reaper.sweep().deadActors).not.toContain(planner.id);
        expect(h.services.store.getReservation('default', reservation)?.state).toBe('held');
        for (const seq of [26, 28, 30, 36, 42, 48, 56])
          h.services.crew.input.health.observe({ ...failure, threadId, seq });
        await maintenance(h);
        expect(h.wakes).toHaveLength(0);
        expect(h.spawner.requests).toHaveLength(1);
        expect(h.services.crew.input.health.blocked(planner)).toBe(true);
        await nativePlan(h, runId, [{ id: 'one', description: 'same planner recovered' }]);
        expect(h.services.crew.input.health.blocked(planner)).toBe(false);
      },
      options,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('SQLite reopens paused acknowledgement and restores the original expected wait before a sweep', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'postbox-030-reopen-'));
  const clock = new FakeClock();
  const spawner = new FakeSpawner();
  let saved!: {
    runId: string;
    plannerId: string;
    threadId: string;
    reservation: string;
    receipt: Receipt;
    cursor: string;
  };
  try {
    await fixture(
      'sqlite',
      async (h) => {
        const runId = await ownerStart(h);
        const planner = member(h, runId, 'planner');
        const plannerCaller = { ...caller, actorId: planner.id };
        h.services.presence.heartbeat(plannerCaller);
        const reservation = h.services.reservations.reserve(
          plannerCaller,
          join(h.dir, 'reopen-reservation'),
          runId,
        );
        const asked = json<Receipt>(
          await native(
            h,
            'crew_input_ask',
            askPayload(runId, revision(h, runId), { phase: 'planning' }),
            planner.bbThreadId!,
          ),
        );
        json(await native(h, 'postbox_pause_crew', { crewRunId: runId }));
        const response = await guidance(h, runId, asked);
        const receipt = await memberAck(h, runId, planner.bbThreadId!, response);
        const page = json<{ items: Receipt[]; nextCursor: string }>(
          await native(h, 'postbox_input_query', { runId, limit: 1 }),
        );
        expect(page.items).toHaveLength(1);
        expect(page.nextCursor).toEqual(expect.any(String));
        saved = {
          runId,
          plannerId: planner.id,
          threadId: planner.bbThreadId!,
          reservation: reservation.id,
          receipt,
          cursor: page.nextCursor,
        };
      },
      { directory, clock, spawner, native: true },
    );

    clock.advanceMs(8_000_000);
    await fixture(
      'sqlite',
      async (h) => {
        const { runId, plannerId, threadId, reservation, receipt, cursor } = saved;
        h.services.crew.input.delivery.tick();
        expect(h.services.reaper.sweep().deadActors).not.toContain(plannerId);
        expect(h.services.store.getReservation(caller.tenantId, reservation)?.state).toBe('held');
        expect(h.spawner.requests).toHaveLength(1);
        expect(h.wakes.every((wake) => wake.threadId !== threadId)).toBe(true);
        const following = json<{
          items: Array<{ item: { kind: string } }>;
          nextCursor: string | null;
        }>(await native(h, 'postbox_input_query', { runId, cursor, limit: 1 }));
        expect(following).toMatchObject({
          items: [{ item: { kind: 'notice' } }],
          nextCursor: null,
        });
        const inspected = json<{ items: Receipt[] }>(
          await native(h, 'crew_input_query', { runId, itemId: receipt.item.itemId }, threadId),
        );
        expect(inspected.items[0]?.item.delivery.continuation).toMatchObject({
          state: 'blocked',
          attempts: 0,
          nextDue: null,
        });
        json(await native(h, 'postbox_resume_crew', { crewRunId: runId }));
        expect(h.wakes).toContainEqual(expect.objectContaining({ threadId }));
        const continued = json<Receipt>(await continuation(h, runId, threadId, receipt));
        expect(
          await native(
            h,
            'crew_submit_plan',
            {
              tasks: [{ id: 'reopened', description: 'continue original plan' }],
              inputContinuationId: continued.item.continuationId,
            },
            threadId,
          ),
        ).toEqual(expect.stringContaining('Plan submitted'));
      },
      { directory, clock, spawner, native: true },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('SQLite reaper rechecks the expected-wait record after obtaining the snapshot from a second connection', () =>
  fixture(
    'sqlite',
    async (h) => {
      const runId = await ownerStart(h);
      const planner = member(h, runId, 'planner');
      const plannerCaller = { ...caller, actorId: planner.id };
      const reservation = h.services.reservations.reserve(
        plannerCaller,
        join(h.dir, 'race-reservation'),
        runId,
      );
      h.services.presence.heartbeat(plannerCaller);
      h.clock.advanceMs(7_200_000);

      const other = new SqliteStore(join(h.dir, 'crew.db'));
      const authority = createInputAuthority(other, h.clock, async () => {});
      const otherServices = buildServices(
        loadConfig({ AUTH_MODE: 'local' }),
        other,
        h.clock,
        new FakeSpawner(),
        new FakeWaker(),
        new FakeThreadResolver(),
        new FakeProjectResolver(),
        authority.bridge,
      );
      const proof = authority.register(
        { threadId: planner.bbThreadId!, projectId, signal: new AbortController().signal },
        'member',
        'ask',
      );
      const original = h.services.store.listOnlinePresenceAllTenants.bind(h.services.store);
      const snapshot = vi
        .spyOn(h.services.store, 'listOnlinePresenceAllTenants')
        .mockImplementationOnce(() => {
          const stale = original();
          otherServices.crew.input.call(
            'ask',
            plannerCaller,
            { member: proof.proof },
            askPayload(runId, revision(h, runId), { phase: 'planning' }),
          );
          return stale;
        });
      try {
        expect(h.services.reaper.sweep().deadActors).not.toContain(planner.id);
        expect(h.services.store.getReservation(caller.tenantId, reservation.id)?.state).toBe(
          'held',
        );
        expect(h.services.store.getCrewMember(caller.tenantId, planner.id)?.state).toBe('spawning');
      } finally {
        snapshot.mockRestore();
        proof.close();
        authority.close();
        otherServices.crew.supervision.stopMaintenance();
        await otherServices.crew.stopReviewRecoveryLoop();
        other.close();
      }
    },
    { native: true },
  ));

function seedInherited(store: Store, directory: string) {
  const runId = 'legacy-before-030';
  store.insertTenant({
    id: caller.tenantId,
    name: 'Default',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  store.insertCrewRun({
    id: runId,
    tenantId: caller.tenantId,
    brief: 'legacy terminal planner',
    territory: [],
    territoryUpdated: false,
    workingContext: { repoPath: directory, bbProject: projectId, isolation: 'shared' },
    config: {
      mode: 'autonomous',
      workerConcurrency: 1,
      reviewIterationCap: 3,
      models: {},
    },
    state: 'stopped',
    summary: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  store.insertCrewMember({
    id: 'legacy-unmapped',
    tenantId: caller.tenantId,
    crewRunId: runId,
    bbThreadId: null,
    role: 'planner',
    state: 'finished',
    lastHeartbeatAt: null,
    currentActivity: null,
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  store.putCrewRecord({
    kind: 'review_recovery_dispatch',
    tenantId: caller.tenantId,
    crewRunId: runId,
    key: 'legacy-intent',
    payload: {
      type: 'intent',
      memberId: 'unmatched-history',
      role: 'planner',
      deadline: '2025-12-31T23:59:00.000Z',
    },
    result: {},
  });
  store.appendSupervisionRecord({
    kind: 'origin',
    key: runId,
    runId,
    origin: {
      tenantId: caller.tenantId,
      ...ownerContext,
      actorId: 'postbox-supervisor:' + ownerContext.threadId,
    },
  });
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: terminal unclassified legacy identity still restricts native authority, with exact prior-owner query only`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'postbox-030-legacy-'));
    try {
      if (backend === 'sqlite') {
        const path = join(directory, 'crew.db');
        const old = new SqliteStore(path);
        seedInherited(old, directory);
        old.close();
        // Restore the inherited schema shape on this disposable image before
        // its first native 030 open. No lineage marker can be inferred.
        const raw = new Database(path);
        try {
          raw.exec(
            'DROP TABLE crew_input_record; DROP TABLE crew_input_lineage; DROP INDEX ix_crew_input_run_page; DROP INDEX ix_input_legacy_origin_thread',
          );
        } finally {
          raw.close();
        }
      }
      const runId = 'legacy-before-030';
      const check = async (h: Fixture) => {
        denied(await native(h, 'postbox_input_query', { runId }, 'thr_unclassified'), 'FORBIDDEN');
        denied(
          await native(h, 'postbox_start_crew', {
            brief: 'legacy uncertain attempt',
            supervision: 'required',
          }),
          'FORBIDDEN',
        );
        denied(await native(h, 'postbox_pause_crew', { crewRunId: runId }), 'FORBIDDEN');
        expect(json(await native(h, 'postbox_input_query', { runId }))).toEqual({
          items: [],
          nextCursor: null,
        });
        expect(
          json<{ runs: { id: string }[] }>(await native(h, 'postbox_supervision', {})).runs.map(
            ({ id }) => id,
          ),
        ).toEqual([runId]);
        denied(await native(h, 'postbox_input_query', {}), 'FORBIDDEN');
        expect(h.spawner.requests).toEqual([]);
      };
      await fixture(backend, check, {
        directory,
        native: true,
        ...(backend === 'memory' ? { seed: seedInherited } : {}),
      });
      if (backend === 'sqlite') await fixture(backend, check, { directory, native: true });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it(`${backend}: loss after native private and output commit is inspected before exact replay or progress reporting`, () =>
    fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        const planner = member(h, runId, 'planner');
        const original = globalThis.fetch;
        const loseResponse = () =>
          vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (input, init) => {
            const actual = await original(input, init);
            expect(actual.status).toBe(200);
            await actual.text();
            return new Response('{}', {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          });
        const ask = askPayload(runId, revision(h, runId), { phase: 'planning' });
        let loss = loseResponse();
        try {
          denied(
            await native(h, 'crew_input_ask', ask, planner.bbThreadId!),
            'receipt is missing or invalid',
          );
        } finally {
          loss.mockRestore();
        }
        const visible = json<{ items: Receipt[] }>(
          await native(h, 'postbox_input_query', { runId }),
        );
        expect(visible.items).toHaveLength(1);
        const replay = json<Receipt>(await native(h, 'crew_input_ask', ask, planner.bbThreadId!));
        expect(replay.item.itemId).toBe(visible.items[0]?.item.itemId);
        expect(replay.revision).toBe(revision(h, runId));
        const answered = await guidance(h, runId, replay);
        const acked = await memberAck(h, runId, planner.bbThreadId!, answered);
        const continued = json<Receipt>(await continuation(h, runId, planner.bbThreadId!, acked));
        const unsubscribe = h.services.crew.onActivity(() => {
          throw new Error('offline observer failure');
        });
        loss = loseResponse();
        try {
          denied(
            await native(
              h,
              'crew_submit_plan',
              {
                tasks: [
                  { id: 'committed-once', description: 'verify commit after malformed receipt' },
                ],
                inputContinuationId: continued.item.continuationId,
              },
              planner.bbThreadId!,
            ),
            'Output response is missing or invalid',
          );
        } finally {
          loss.mockRestore();
          unsubscribe();
        }
        expect(h.services.store.getCrewRun(caller.tenantId, runId)?.state).toBe('executing');
        expect(h.services.store.listTasks(runId).map(({ id }) => id)).toEqual([
          `${runId}:committed-once`,
        ]);
      },
      { native: true },
    ));
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: first planner cap veto is durably deferred and reuses its generation-fenced reservation`, () =>
    fixture(
      backend,
      async (h) => {
        const original = h.services.store.insertCrewActivity.bind(h.services.store);
        const cap = h.services.config.maxWorkers;
        const hook = vi
          .spyOn(h.services.store, 'insertCrewActivity')
          .mockImplementation((event) => {
            original(event);
            if (event.kind === 'run_started') h.services.config.maxWorkers = 0;
          });
        try {
          const started = await native(h, 'postbox_start_crew', {
            brief: 'deferred cap fixture',
            supervision: 'required',
          });
          expect(started).toEqual(expect.stringContaining('placement deferred'));
          const run = h.services.store.listCrewRuns(caller.tenantId)[0]!;
          expect(run.state).toBe('planning');
          const launch = h.services.store.listInput('launch', {
            tenantId: caller.tenantId,
            runId: run.id,
          })[0]!.value;
          expect(launch).toMatchObject({ generation: 1, recovery: 0, state: 'deferred' });
          expect(h.spawner.requests).toEqual([]);
          expect(h.wakes.every((wake) => !wake.text.includes('membership'))).toBe(true);

          h.services.config.maxWorkers = cap;
          h.services.crew.input.delivery.tick();
          await new Promise(setImmediate);
          expect(h.spawner.requests).toEqual([
            expect.objectContaining({ memberActorId: launch.memberId }),
          ]);
          const admitted = h.services.store.listInput('launch', {
            tenantId: caller.tenantId,
            runId: run.id,
          })[0]!.value;
          expect(admitted).toMatchObject({
            token: launch.token,
            due: launch.due,
            generation: 2,
            recovery: 0,
            state: 'started',
          });
        } finally {
          hook.mockRestore();
          h.services.config.maxWorkers = cap;
        }
      },
      { native: true },
    ));

  it(`${backend}: a failed bus delivery insert rolls back the question, hold and receipt`, () =>
    fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        const planner = member(h, runId, 'planner');
        const expectedRevision = revision(h, runId);
        const original = vi.spyOn(h.services.store, 'insertDelivery').mockImplementationOnce(() => {
          throw new Error('offline delivery fixture failure');
        });
        const input = askPayload(runId, expectedRevision, { phase: 'planning' });
        try {
          denied(await native(h, 'crew_input_ask', input, planner.bbThreadId!), 'INTERNAL');
        } finally {
          original.mockRestore();
        }
        expect(revision(h, runId)).toBe(expectedRevision);
        expect(json(await native(h, 'postbox_input_query', { runId }))).toEqual({
          items: [],
          nextCursor: null,
        });
        const binding = h.services.store.input('binding', caller.tenantId, runId, 'owner')!.value;
        expect(await h.services.bus.fetch({ ...caller, actorId: binding.alias }, 0, 10)).toEqual(
          [],
        );
        const retry = json<Receipt>(await native(h, 'crew_input_ask', input, planner.bbThreadId!));
        expect(retry.item).toMatchObject({ state: 'waiting_owner', holdActive: true });
        expect(retry.revision).toBe(expectedRevision + 1);
      },
      { native: true },
    ));
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: conventional role keys outside the private receipt grammar fail before taking a hold`, () =>
    fixture(
      backend,
      async (h) => {
        const role = 'offline/worker';
        h.services.crewRoles.upsert(caller.tenantId, {
          key: role,
          kind: 'worker',
          label: 'Fixture worker',
          description: 'Isolated worker',
          prompt: 'Perform only the offline fixture work.',
          model: null,
          tags: [],
        });
        const runId = await ownerStart(h);
        expect(
          await native(
            h,
            'crew_submit_plan',
            {
              tasks: [{ id: 'legacy-role', description: 'exercise inherited role identity', role }],
            },
            member(h, runId, 'planner').bbThreadId!,
          ),
        ).toEqual(expect.stringContaining('Plan submitted'));
        const worker = member(h, runId, role);
        const task = json<{ id: string; attempt: number }>(
          await native(h, 'crew_claim_task', {}, worker.bbThreadId!),
        );
        const before = revision(h, runId);
        const payload = askPayload(runId, before, {
          phase: 'worker',
          taskId: task.id,
          attempt: task.attempt,
        });
        const result = await native(h, 'crew_input_ask', payload, worker.bbThreadId!);
        expect.soft(JSON.stringify(result)).toContain('INVALID_BODY');
        expect(revision(h, runId)).toBe(before);
        expect(json(await native(h, 'postbox_input_query', { runId }))).toEqual({
          items: [],
          nextCursor: null,
        });
        expect(h.services.store.getTask(caller.tenantId, task.id)?.claimedBy).toBe(worker.id);
      },
      { native: true },
    ));
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: failed hints exhaust, one rearm preserves counts, and an unsettled send fences another invocation`, () => {
    const hung = gate<void>();
    let hold = false;
    return fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        const planner = member(h, runId, 'planner');
        const asked = json<Receipt>(
          await native(
            h,
            'crew_input_ask',
            askPayload(runId, revision(h, runId), { phase: 'planning' }),
            planner.bbThreadId!,
          ),
        );
        const deliveries = () =>
          h.wakes.filter(({ threadId }) => threadId === ownerContext.threadId);
        const tick = async (ms: number) => {
          h.clock.advanceMs(ms);
          h.services.crew.input.delivery.tick();
          await new Promise(setImmediate);
        };
        const query = async () =>
          json<{ items: Receipt[] }>(
            await native(h, 'postbox_input_query', { runId, itemId: asked.item.itemId }),
          ).items[0]!;
        try {
          expect(deliveries()).toHaveLength(1);
          for (const minutes of [1, 4, 25, 90]) await tick(minutes * 60_000);
          expect(deliveries()).toHaveLength(5);
          const exhausted = await query();
          expect(exhausted.item.delivery.question).toMatchObject({
            state: 'exhausted',
            attempts: 5,
            nextDue: null,
          });

          hold = true;
          const rearmed = json<Receipt>(
            await native(h, 'postbox_input_defer', {
              ...pin(exhausted, 'deliberate-rearm', runId),
              reason: 'retry the question hint',
              action: 'rearm',
            }),
          );
          expect(rearmed.item.delivery.question).toMatchObject({
            state: 'pending',
            attempts: 5,
            rearmed: true,
          });
          await tick(60_000);
          expect(deliveries()).toHaveLength(6);
          await tick(7_200_000);
          expect(deliveries()).toHaveLength(6);
          const interrupted = await query();
          expect(interrupted.item.delivery.question).toMatchObject({
            state: 'blocked',
            attempts: 6,
            nextDue: null,
          });
          denied(
            await native(h, 'postbox_input_defer', {
              ...pin(interrupted, 'try-a-second-rearm', runId),
              reason: 'another rearm',
              action: 'rearm',
            }),
            'delivery_not_rearmable',
          );
          h.services.crew.input.delivery.stop();
          hung.resolve();
          await tick(7_200_000);
          expect(deliveries()).toHaveLength(6);
        } finally {
          hung.resolve();
        }
      },
      {
        native: true,
        wake: async (threadId) => {
          if (threadId !== ownerContext.threadId) return;
          if (hold) return hung.promise;
          throw new Error('offline SDK send failed after attempt was charged');
        },
      },
    );
  });

  it(`${backend}: native Start needs the exact resolved project and an active callback after resolver await`, () =>
    fixture(
      backend,
      async (h) => {
        for (const wrong of [undefined, 'prj_wrong']) {
          h.services.threadResolver = {
            async resolve() {
              return { repoPath: h.dir, projectId: wrong };
            },
          };
          denied(
            await native(h, 'postbox_start_crew', {
              brief: 'verify exact project',
              supervision: 'required',
            }),
            'project_unverified',
          );
          expect(h.spawner.requests).toEqual([]);
        }

        const arrived = gate<AbortSignal | undefined>();
        const resolver = gate<{ repoPath: string; projectId: string }>();
        h.services.threadResolver = {
          resolve(_id, signal) {
            arrived.resolve(signal);
            return resolver.promise;
          },
        };
        const invocation = new AbortController();
        const pending = h.host.harness.behavior.callAgentTool(
          'postbox_start_crew',
          { brief: 'cancelled native start', supervision: 'required' },
          { ...ownerContext, signal: invocation.signal },
        );
        try {
          expect(await arrived.promise).toBe(invocation.signal);
          invocation.abort();
          resolver.resolve({ repoPath: h.dir, projectId });
          expect(await pending).toMatchObject({ isError: true });
          await new Promise(setImmediate);
          expect(h.services.store.listCrewRuns(caller.tenantId)).toEqual([]);
          expect(h.spawner.requests).toEqual([]);
        } finally {
          resolver.resolve({ repoPath: h.dir, projectId });
          await pending;
        }
      },
      { native: true },
    ));
}

function runSnapshot(h: Fixture, runId: string) {
  const { store } = h.services;
  const tenantId = caller.tenantId;
  return {
    run: store.getCrewRun(tenantId, runId),
    revision: revision(h, runId),
    tasks: store.listTasks(runId),
    members: store.listCrewMembers(runId),
    activity: store.listCrewActivity(runId),
    changes: store.listCrewRecords(tenantId, runId),
    supervision: store.listSupervisionRecords(tenantId, { runId }),
    questions: store.listInput('question', { tenantId, runId }),
    notices: store.listInput('notice', { tenantId, runId }),
    receipts: store.listInput('command', { tenantId, runId }),
    delivery: store.listInput('duty', { tenantId, runId }),
    spawned: structuredClone(h.spawner.requests),
    wakes: structuredClone(h.wakes),
  };
}

for (const backend of ['memory', 'sqlite'] as const) {
  for (const surface of ['core', 'http', 'mcp'] as const) {
    for (const carrier of ['proof', 'continuation'] as const) {
      it(`${backend}: IR0-01 ${surface} ${carrier} denies invalid DAG without writes`, () =>
        fixture(backend, async (h) => {
          const runId = await start(h);
          const tasks = [{ id: 'unit', description: 'work', dependsOn: ['unresolved'] }];
          const proof = carrier === 'proof' ? 'PRIVATE_FORGED_CANARY' : undefined;
          const continuationId =
            carrier === 'continuation' ? 'PRIVATE_CONTINUATION_CANARY' : undefined;
          const expected = {
            code: proof ? 'FORBIDDEN' : 'CONFLICT',
            ...(continuationId ? { detail: 'continuation_invalid' } : {}),
          };
          const before = runSnapshot(h, runId);
          const bus = vi.spyOn(h.services.store, 'insertMessage');
          const payload = {
            tasks,
            ...(continuationId ? { inputContinuationId: continuationId } : {}),
          };
          if (surface === 'core') {
            await expect
              .soft(h.services.crew.submitPlan(caller, runId, tasks, proof, continuationId))
              .rejects.toMatchObject(expected);
          } else if (surface === 'http') {
            const response = await h.app.inject({
              method: 'PUT',
              url: `/v1/crew/runs/${runId}/plan`,
              payload,
              headers: { ...headers, ...(proof ? { 'x-postbox-member-proof': proof } : {}) },
            });
            expect.soft(response.statusCode).toBe(proof ? 403 : 409);
            expect.soft(response.json()).toMatchObject(expected);
            expect(response.body).not.toMatch(/PRIVATE_|correlationId|unresolved/);
          } else {
            const server = createMcpServer(h.services, { ...caller, memberProof: proof });
            const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
            const client = new Client({ name: 'plan-carrier', version: '1' });
            await server.connect(serverSide);
            await client.connect(clientSide);
            try {
              const result = await client.callTool({
                name: 'postbox_crew_submit_plan',
                arguments: { crewRunId: runId, ...payload },
              });
              expect.soft(result.isError).toBe(true);
              expect.soft(result.content).toEqual([
                {
                  type: 'text',
                  text: expect.stringContaining(`"code":"${expected.code}"`),
                },
              ]);
              expect(JSON.stringify(result.content)).not.toMatch(
                /PRIVATE_|correlationId|unresolved/,
              );
            } finally {
              await client.close();
              await server.close();
            }
          }
          expect.soft(runSnapshot(h, runId)).toEqual(before);
          expect(bus).not.toHaveBeenCalled();
          bus.mockRestore();
        }));
    }
  }

  it(`${backend}: IR0-01 admitted conventional planner keeps invalid-DAG failure semantics`, () =>
    fixture(backend, async (h) => {
      const runId = await start(h);
      const planner = member(h, runId, 'planner');
      const response = await h.app.inject({
        method: 'PUT',
        url: `/v1/crew/runs/${runId}/plan`,
        headers: { 'x-postbox-actor': planner.id },
        payload: { tasks: [{ id: 'unit', description: 'work', dependsOn: ['unresolved'] }] },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        code: 'INVALID_PLAN',
        correlationId: expect.any(String),
      });
      expect(h.services.store.getCrewRun(caller.tenantId, runId)?.state).toBe('failed');
      expect(h.services.store.listTasks(runId)).toEqual([]);
    }));
}

function createPr14File(path: string, seed?: (db: Database.Database) => void) {
  // 030 appends these declarations to the PR14 DDL. Open that inherited schema
  // before the 030 store has a chance to mark the file as pristine.
  const legacy = SCHEMA_SQL.replace(
    /CREATE TABLE IF NOT EXISTS crew_input_lineage[\s\S]*?(?=CREATE TABLE IF NOT EXISTS crew_supervision_record)/,
    '',
  )
    .replace(
      /CREATE INDEX IF NOT EXISTS ix_crew_input_run_page[\s\S]*?(?=CREATE UNIQUE INDEX IF NOT EXISTS ux_supervision_run_record)/,
      '',
    )
    .replace(/CREATE INDEX IF NOT EXISTS ix_input_legacy_origin_thread\n[^;]+;\n/, '');
  const raw = new Database(path);
  try {
    raw.exec(legacy);
    seed?.(raw);
    expect(
      raw.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'crew_input_%'").all(),
    ).toEqual([]);
  } finally {
    raw.close();
  }
}

function seedPr14Outputs(directory: string, memory?: MemoryStore) {
  const tenantId = caller.tenantId;
  const timestamp = new FakeClock().now().toISOString();
  const tenant = { id: tenantId, name: 'Fixture', createdAt: timestamp };
  memory?.insertTenant(tenant);
  const scopes = (['plan', 'outcome', 'review'] as const).map((operation) => {
    const runId = `pr14-${operation}`;
    const run: CrewRun = {
      id: runId,
      tenantId,
      state: operation === 'plan' ? 'planning' : 'executing',
      brief: 'historical conventional crew',
      summary: null,
      workingContext: { repoPath: directory, bbProject: projectId, isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3, models: {} },
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const makeMember = (role: string): CrewMember => ({
      id: `${runId}-${role}`,
      tenantId,
      crewRunId: runId,
      role,
      bbThreadId: `thr_${runId}_${role}`,
      state: 'active',
      lastHeartbeatAt: timestamp,
      currentActivity: null,
      createdAt: timestamp,
    });
    const planner = makeMember('planner');
    const worker = makeMember('worker');
    const reviewer = makeMember('reviewer');
    const members = operation === 'plan' ? [planner] : [planner, worker, reviewer];
    const task: Task | undefined =
      operation === 'plan'
        ? undefined
        : {
            id: `${runId}:legacy`,
            tenantId,
            crewRunId: runId,
            description: 'legacy work',
            dependsOn: [],
            state: operation === 'outcome' ? 'claimed' : 'completed',
            claimedBy: worker.id,
            attempt: 0,
            createdAt: timestamp,
            updatedAt: timestamp,
          };
    memory?.insertCrewRun(run);
    for (const member of members) memory?.insertCrewMember(member);
    if (task) memory?.insertTask(task);
    return { run, members, task, planner, worker, reviewer };
  });
  if (!memory)
    createPr14File(join(directory, 'crew.db'), (db) => {
      db.prepare('INSERT INTO tenant (id, name, created_at) VALUES (?, ?, ?)').run(
        tenant.id,
        tenant.name,
        tenant.createdAt,
      );
      for (const { run, members, task } of scopes) {
        db.prepare(
          `INSERT INTO crew_run (id, tenant_id, brief, working_context, config, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          run.id,
          tenantId,
          run.brief,
          JSON.stringify(run.workingContext),
          JSON.stringify(run.config),
          run.state,
          timestamp,
          timestamp,
        );
        for (const member of members)
          db.prepare(
            `INSERT INTO crew_member (id, tenant_id, crew_run_id, role, bb_thread_id, state, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            member.id,
            tenantId,
            run.id,
            member.role,
            member.bbThreadId,
            member.state,
            timestamp,
          );
        if (task)
          db.prepare(
            `INSERT INTO task (id, tenant_id, crew_run_id, description, state, claimed_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            task.id,
            tenantId,
            run.id,
            task.description,
            task.state,
            task.claimedBy,
            timestamp,
            timestamp,
          );
      }
    });
  return scopes;
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: IR0-02 registered native conventional outputs keep inherited authority across open`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'postbox-030-conventional-'));
    const store = backend === 'memory' ? new MemoryStore() : undefined;
    try {
      const [planning, execution, review] = seedPr14Outputs(directory, store);
      await fixture(
        backend,
        async (h) => {
          if (backend === 'sqlite') expect(h.services.store.attributableCrewIdentity).toBe(false);
          const { planner, run } = planning!;
          const plan = { tasks: [{ id: 'legacy', description: 'legacy work' }] };
          const fetch = vi.spyOn(globalThis, 'fetch');
          try {
            denied(await native(h, 'crew_submit_plan', plan, 'thr_unknown'), 'FORBIDDEN');
            denied(
              await h.host.harness.behavior.callAgentTool('crew_submit_plan', plan, {
                threadId: planner.bbThreadId!,
                projectId: 'prj_wrong',
              }),
              'FORBIDDEN',
            );
            const before = runSnapshot(h, run.id);
            denied(
              await native(
                h,
                'crew_submit_plan',
                { ...plan, inputContinuationId: 'cannot-downgrade' },
                planner.bbThreadId!,
              ),
              'FORBIDDEN',
            );
            expect(runSnapshot(h, run.id)).toEqual(before);

            expect
              .soft(await native(h, 'crew_submit_plan', plan, planner.bbThreadId!))
              .toEqual(expect.stringContaining('Plan submitted'));
            expect
              .soft(h.services.store.listTasks(run.id).map(({ id }) => id))
              .toEqual([`${run.id}:legacy`]);

            const { worker, task } = execution!;
            const outcome = { taskId: task!.id, outcome: 'completed', expectedAttempt: 0 };
            const stale = await native(
              h,
              'crew_report_outcome',
              { ...outcome, expectedAttempt: 1 },
              worker.bbThreadId!,
            );
            expect.soft(stale).toMatchObject({
              isError: true,
              content: [
                expect.objectContaining({
                  text: expect.stringMatching(/"code":"CONFLICT".*"correlationId":/),
                }),
              ],
            });
            h.services.store.updateCrewMember({ ...worker, state: 'dead' });
            denied(
              await native(h, 'crew_report_outcome', outcome, worker.bbThreadId!),
              'FORBIDDEN',
            );
            h.services.store.updateCrewMember(worker);
            expect
              .soft(await native(h, 'crew_report_outcome', outcome, worker.bbThreadId!))
              .toEqual(expect.stringContaining('reported completed'));
            expect
              .soft(h.services.store.getTask(caller.tenantId, task!.id)?.state)
              .toBe('completed');

            const taskId = review!.task!.id;
            const reviewed = await native(
              h,
              'crew_submit_review',
              { taskId, decision: 'SHIP', feedback: 'checked', expectedAttempt: 0 },
              review!.reviewer.bbThreadId!,
            );
            expect
              .soft(reviewed)
              .toBe(JSON.stringify({ id: taskId, state: 'completed', attempt: 0 }));
            expect
              .soft(h.services.store.getCrewRun(caller.tenantId, review!.run.id)?.state)
              .toBe('done');
            const writes = fetch.mock.calls.filter(
              ([, options]) => options?.method && options.method !== 'GET',
            );
            expect.soft(writes).toHaveLength(4);
            for (const [, options] of writes)
              expect(new Headers(options?.headers).has('x-postbox-member-proof')).toBe(false);
            expect(h.services.store.listInput('binding', { tenantId: caller.tenantId })).toEqual(
              [],
            );
          } finally {
            fetch.mockRestore();
          }
        },
        { directory, store, native: true },
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: IR0-03 retired reviewer leaves room for a new settled admission and durable history`, () =>
    fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        const planner = member(h, runId, 'planner');
        expect(
          await native(
            h,
            'crew_submit_plan',
            {
              tasks: [{ id: 'later-review', description: 'work' }],
            },
            planner.bbThreadId!,
          ),
        ).toEqual(expect.stringContaining('Plan submitted'));
        const old = member(h, runId, 'reviewer');
        // No task was accepted or claimed by this idle reviewer.
        h.services.crew.handleActorDead(old.id, caller.tenantId);
        const worker = member(h, runId, 'worker');
        const task = h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)!;
        expect(
          await native(
            h,
            'crew_report_outcome',
            { taskId: task.id, outcome: 'completed', expectedAttempt: task.attempt },
            worker.bbThreadId!,
          ),
        ).toEqual(expect.stringContaining('reported completed'));
        const reviewers = h.services.store
          .listCrewMembers(runId)
          .filter(({ role }) => role === 'reviewer');
        expect.soft(reviewers).toHaveLength(2);
        expect.soft(h.spawner.requests.filter(({ role }) => role === 'reviewer')).toHaveLength(2);
        expect.soft(h.services.store.listCrewRecords(caller.tenantId, runId)).toContainEqual(
          expect.objectContaining({
            kind: 'review_recovery_dispatch',
            payload: expect.objectContaining({ memberId: old.id, type: 'settlement' }),
            result: expect.objectContaining({ status: 'joined' }),
          }),
        );
        expect(h.services.store.getCrewMember(caller.tenantId, old.id)?.state).toBe('dead');
        expect(
          h.services.store.listInput('launchHistory', { tenantId: caller.tenantId, runId }),
        ).toContainEqual(
          expect.objectContaining({
            value: expect.objectContaining({
              memberId: old.id,
              role: 'reviewer',
              state: 'started',
            }),
          }),
        );
      },
      { native: true },
    ));

  it.each([false, true])(
    `${backend}: a native Step-Back starts without competing steers (pending change: %s)`,
    (withChange) =>
      fixture(
        backend,
        async (h) => {
          const runId = await ownerStart(h);
          const { store, crew } = h.services;
          const run = store.getCrewRun(caller.tenantId, runId)!;
          store.updateCrewRun({ ...run, config: { ...run.config, reviewIterationCap: 1 } });
          const original = member(h, runId, 'planner');
          await native(
            h,
            'crew_submit_plan',
            {
              tasks: [
                { id: 'cap', description: 'work' },
                { id: 'later', description: 'dependent', dependsOn: ['cap'] },
                { id: 'sibling', description: 'sibling', dependsOn: ['cap'] },
              ],
            },
            original.bbThreadId!,
          );
          crew.handleActorDead(original.id, caller.tenantId);
          let concurrentChange: Promise<unknown> | undefined;
          if (withChange) {
            const spawn = h.spawner.spawn.bind(h.spawner);
            vi.spyOn(h.spawner, 'spawn').mockImplementationOnce(async (request) => {
              concurrentChange = crew.requestChange(
                caller,
                runId,
                graphRequest('independent', `${runId}:later`),
              );
              return spawn(request);
            });
          }
          const worker = member(h, runId, 'worker');
          const reviewer = member(h, runId, 'reviewer');
          const task = crew.claimTask({ ...caller, actorId: worker.id }, runId)!;
          await native(
            h,
            'crew_report_outcome',
            { taskId: task.id, outcome: 'completed', expectedAttempt: 0 },
            worker.bbThreadId!,
          );
          await native(
            h,
            'crew_submit_review',
            {
              taskId: task.id,
              decision: 'NEEDS_WORK',
              feedback: 'missing check',
              expectedAttempt: 0,
            },
            reviewer.bbThreadId!,
          );
          await crew.reconcileReviewRecoveries();
          await concurrentChange;
          await new Promise(setImmediate);
          const planner = store
            .listCrewMembers(runId)
            .find((m) => m.role === 'planner' && m.id !== original.id)!;
          const initial = h.spawner.requests.find((r) => r.memberActorId === planner.id)!;
          expect.soft(initial.promptTemplate).toContain('The plan already exists');
          expect
            .soft(initial.promptTemplate)
            .toContain('A review needs Step-Back. Call crew_status');
          const joins = () => h.wakes.filter((w) => w.threadId === planner.bbThreadId);
          const reminders = () => h.waker.wakes.filter((w) => w.bbThreadId === planner.bbThreadId);
          const tick = async (ms: number) => {
            h.clock.advanceMs(ms);
            crew.input.delivery.tick();
            await new Promise(setImmediate);
            await crew.reconcileReviewRecoveries();
          };
          await tick(59_999);
          expect.soft(joins()).toHaveLength(0);
          expect.soft(reminders()).toHaveLength(0);
          expect(
            await h.services.bus.fetch({ ...caller, actorId: planner.id }, 0, 100),
          ).toHaveLength(1);
          await tick(1);
          if (withChange) {
            expect(reminders()).toHaveLength(1);
            expect(reminders()[0]?.reason).toContain('A dependency change request is pending');
            expect(joins()).toHaveLength(0);
            await tick(60_000);
            expect(joins()).toHaveLength(1);
            expect(reminders()).toHaveLength(1);
            return;
          }
          expect(joins()).toHaveLength(1);
          expect(joins()[0]?.text).toContain('membership');
          expect(reminders()).toHaveLength(0);
          await tick(60_000);
          expect(joins()).toHaveLength(2);
          expect(reminders()).toHaveLength(0);
          await tick(60_000);
          expect(reminders()).toHaveLength(1);
          expect(reminders()[0]?.reason).toContain('A review needs Step-Back');
          expect(h.spawner.requests.filter((r) => r.role === 'planner')).toHaveLength(2);
          const recovery = store
            .listCrewRecords(caller.tenantId, runId)
            .find((row) => row.kind === 'review_recovery')!;
          expect(
            json(
              await native(
                h,
                'crew_recover_review',
                {
                  taskId: task.id,
                  key: 'resolve-cap',
                  expectedRevision: revision(h, runId),
                  reviewId: recovery.key,
                  action: 'retry',
                  guidance: 'add the missing check',
                },
                planner.bbThreadId!,
              ),
            ),
          ).toMatchObject({ state: 'ready', attempt: 2 });
          // A and B arrive during the cooldown. Resolving A must not discard B's cue.
          const later = `${runId}:later`;
          await crew.requestChange(caller, runId, graphRequest('a', later));
          await crew.requestChange(caller, runId, graphRequest('b', `${runId}:sibling`));
          await crew.amendGraph(
            { ...caller, actorId: planner.id },
            runId,
            graphAmendment('resolve-a', 'a', revision(h, runId), later, `${runId}:extra`),
          );
          expect(reminders()).toHaveLength(1);
          await tick(60_000);
          expect(reminders()).toHaveLength(2);
          expect(reminders()[1]?.reason).toContain('A dependency change request is pending');
          // Another change call is deferred too, but no cue is due if all are resolved.
          await crew.requestChange(caller, runId, graphRequest('c', `${runId}:extra`));
          for (const [key, affected] of [
            ['b', 'sibling'],
            ['c', 'extra'],
          ] as const) {
            await crew.amendGraph(
              { ...caller, actorId: planner.id },
              runId,
              graphAmendment(
                `resolve-${key}`,
                key,
                revision(h, runId),
                `${runId}:${affected}`,
                `${runId}:extra-${key}`,
              ),
            );
          }
          await tick(300_000);
          expect(joins()).toHaveLength(2);
          expect(reminders()).toHaveLength(2);
        },
        { native: true },
      ),
  );

  it(`${backend}: IR0-03 native capped review keeps bounded per-review dispatch after planner retirement`, () =>
    fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        const run = h.services.store.getCrewRun(caller.tenantId, runId)!;
        h.services.store.updateCrewRun({
          ...run,
          config: { ...run.config, reviewIterationCap: 1 },
        });
        const planner = member(h, runId, 'planner');
        expect(
          await native(
            h,
            'crew_submit_plan',
            {
              tasks: [{ id: 'cap', description: 'work' }],
            },
            planner.bbThreadId!,
          ),
        ).toEqual(expect.stringContaining('Plan submitted'));
        h.services.crew.handleActorDead(planner.id, caller.tenantId);
        const worker = member(h, runId, 'worker');
        const reviewer = member(h, runId, 'reviewer');
        const task = h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)!;
        await native(
          h,
          'crew_report_outcome',
          { taskId: task.id, outcome: 'completed', expectedAttempt: 0 },
          worker.bbThreadId!,
        );
        const spawn = h.spawner.spawn.bind(h.spawner);
        const rejectPlanner = vi.spyOn(h.spawner, 'spawn').mockImplementation(async (request) => {
          if (request.role !== 'planner') return spawn(request);
          h.spawner.requests.push(request);
          throw new SpawnFailure('not_started', 'offline pressure', 'EAGAIN');
        });
        try {
          expect(
            json(
              await native(
                h,
                'crew_submit_review',
                {
                  taskId: task.id,
                  decision: 'NEEDS_WORK',
                  feedback: 'missing check',
                  expectedAttempt: 0,
                },
                reviewer.bbThreadId!,
              ),
            ),
          ).toMatchObject({ state: 'needs_human', attempt: 1 });
          await h.services.crew.reconcileReviewRecoveries();
          expect.soft(h.spawner.requests.filter(({ role }) => role === 'planner')).toHaveLength(2);
          for (const delay of [60_000, 300_000, 600_000]) {
            h.clock.advanceMs(delay);
            h.services.crew.input.delivery.tick();
            await new Promise(setImmediate);
            await h.services.crew.reconcileReviewRecoveries();
          }
          const records = h.services.store.listCrewRecords(caller.tenantId, runId);
          const reviewId = records.find(({ kind }) => kind === 'review_recovery')?.key;
          expect(reviewId).toBeTruthy();
          expect
            .soft(
              records.filter(
                ({ kind, payload }) =>
                  kind === 'review_recovery_dispatch' &&
                  payload.type === 'intent' &&
                  payload.reviewId === reviewId,
              ),
            )
            .toHaveLength(3);
          expect.soft(h.spawner.requests.filter(({ role }) => role === 'planner')).toHaveLength(4);
          const view = await h.app.inject({ url: `/v1/crew/runs/${runId}`, headers });
          expect(view.json()).toMatchObject({
            reviewRecoveries: [{ reviewId, status: 'needs_operator' }],
          });
        } finally {
          rejectPlanner.mockRestore();
        }
      },
      { native: true },
    ));

  it(`${backend}: IR0-04 inherited owner can inspect only its own provenance after routing and reopen`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'postbox-030-owner-overlay-'));
    const store = backend === 'memory' ? new MemoryStore() : undefined;
    const runId = 'legacy-before-030';
    try {
      if (backend === 'sqlite') {
        createPr14File(join(directory, 'crew.db'));
        const old = new SqliteStore(join(directory, 'crew.db'));
        try {
          seedInherited(old, directory);
        } finally {
          old.close();
        }
      } else {
        seedInherited(store!, directory);
      }
      const inspect = async (h: Fixture, routed: boolean) => {
        const out = json<{ runs: { id: string; unknownDispatch: boolean }[] }>(
          await native(h, 'postbox_supervision', {}),
        );
        expect
          .soft(out.runs)
          .toEqual([expect.objectContaining({ id: runId, unknownDispatch: true })]);
        const current = json<{ items: unknown[] }>(
          await native(h, 'postbox_input_query', { runId }),
        );
        if (routed) expect(current.items.length).toBeGreaterThan(0);
        else expect(current.items).toEqual([]);
        denied(await native(h, 'postbox_input_query', {}), 'FORBIDDEN');
        denied(await native(h, 'postbox_input_query', { runId }, 'thr_arbitrary'), 'FORBIDDEN');
        denied(await native(h, 'postbox_pause_crew', { crewRunId: runId }), 'FORBIDDEN');
      };
      await fixture(
        backend,
        async (h) => {
          await inspect(h, false);
          h.services.crew.input.delivery.tick();
          expect(
            h.services.store.input('binding', caller.tenantId, runId, 'owner')?.value.alias,
          ).toMatch(/^pbx-input-/);
          await inspect(h, true);
        },
        { directory, store, native: true },
      );
      await fixture(backend, (h) => inspect(h, true), { directory, store, native: true });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

const graphRequest = (key: string, taskId: string) => ({
  key,
  affectedTaskIds: [taskId],
  scopeRationale: 'bounded task coordination',
  reason: 'add prerequisite',
  references: [],
  evidence: [],
  requiresDecision: false,
});
const graphAmendment = (
  key: string,
  requestId: string,
  expectedRevision: number,
  taskId: string,
  newId: string,
) => ({
  key,
  requestId,
  expectedRevision,
  assessment: { inScope: true as const, rationale: 'bounded' },
  tasks: [{ id: newId, description: 'prerequisite' }],
  edges: [{ taskId, dependsOn: newId }],
});

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: IR0-05 dispositions close only their notice episodes and persist across reopen`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'postbox-030-disposition-'));
    const store = backend === 'memory' ? new MemoryStore() : undefined;
    const clock = new FakeClock();
    let runId!: string;
    let closed!: string[];
    let sibling!: string;
    const notices = (h: Fixture, cause: string) =>
      h.services.store
        .listInput('notice', { tenantId: caller.tenantId, runId })
        .map(({ value }) => value)
        .filter(({ diagnosis }) => diagnosis.cause === cause);
    try {
      await fixture(
        backend,
        async (h) => {
          runId = await ownerStart(h);
          const planner = member(h, runId, 'planner');
          const submit = await native(
            h,
            'crew_submit_plan',
            {
              tasks: ['a-worker', 'b-change', 'c-sibling'].map((id) => ({
                id,
                description: 'work',
              })),
            },
            planner.bbThreadId!,
          );
          expect(submit).toEqual(expect.stringContaining('Plan submitted'));
          const worker = member(h, runId, 'worker');
          const task = h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)!;
          expect(task.id).toBe(`${runId}:a-worker`);
          expect(
            await native(
              h,
              'crew_report_outcome',
              {
                taskId: task.id,
                outcome: 'failed',
                expectedAttempt: 0,
                blocker: {
                  kind: 'owner_decision',
                  reason: 'explicit decision',
                  evidence: [],
                  references: [],
                },
              },
              worker.bbThreadId!,
            ),
          ).toEqual(expect.stringContaining('reported failed'));
          const original = h.services.store
            .listCrewRecords(caller.tenantId, runId)
            .find(({ kind, payload }) => kind === 'request' && payload.source === 'worker')!;
          const decision = notices(h, 'worker_decision_required')[0]!;
          expect(decision).toMatchObject({ version: 1 });
          await h.services.crew.decideChange(caller, runId, original.key, {
            key: 'decline-original',
            expectedRevision: revision(h, runId),
            decision: 'decline',
            affectedTaskIds: [task.id],
            guidance: 'declined',
          });
          expect.soft(notices(h, 'worker_decision_required')).toEqual([
            expect.objectContaining({
              id: decision.id,
              version: 2,
              closedAt: expect.any(String),
            }),
          ]);
          expect.soft(notices(h, 'worker_failed')).toHaveLength(1);
          const a = `${runId}:b-change`;
          const b = `${runId}:c-sibling`;
          await h.services.crew.requestChange(caller, runId, graphRequest('apply', a));
          await h.services.crew.requestChange(caller, runId, graphRequest('leave-pending', b));
          const [applied, remaining] = notices(h, 'coordination_pending');
          expect(applied && remaining).toBeTruthy();
          sibling = remaining!.id;
          await h.services.crew.amendGraph(
            { ...caller, actorId: planner.id },
            runId,
            graphAmendment('apply-graph', 'apply', revision(h, runId), a, `${runId}:prereq`),
          );
          closed = [decision.id, applied!.id];
        },
        { directory, store, clock, native: true },
      );
      await fixture(
        backend,
        async (h) => {
          h.services.crew.input.delivery.tick();
          const rows = h.services.store.listInput('notice', { tenantId: caller.tenantId, runId });
          for (const id of closed)
            expect
              .soft(rows.find(({ key }) => key === id)?.value)
              .toMatchObject({ version: 2, closedAt: expect.any(String) });
          const stillPending = rows.find(({ key }) => key === sibling)?.value;
          expect(stillPending?.closedAt).toBeUndefined();
          expect(stillPending?.version).toBe(1);
          const response = await h.app.inject({ url: `/v1/crew/runs/${runId}`, headers });
          expect(
            response.json().inputSupervision.diagnoses.map(({ cause }: { cause: string }) => cause),
          ).toContain('coordination_pending');
          expect(
            response.json().inputSupervision.diagnoses.map(({ cause }: { cause: string }) => cause),
          ).not.toContain('worker_decision_required');
        },
        { directory, store, clock, native: true },
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const surface of ['http', 'mcp'] as const)
    it(`${backend}: IR0-06 worker history fences affected graph identities through ${surface}`, () =>
      fixture(
        backend,
        async (h) => {
          const runId = await start(h);
          const planner = member(h, runId, 'planner');
          const plan = await h.app.inject({
            method: 'PUT',
            url: `/v1/crew/runs/${runId}/plan`,
            headers: { 'x-postbox-actor': planner.id },
            payload: {
              tasks: [
                { id: 'a-work', description: 'work' },
                { id: 'untouched legacy', description: 'legacy' },
              ],
            },
          });
          expect(plan.statusCode, plan.body).toBe(200);
          expect(
            json(
              await native(h, 'postbox_input_adopt', {
                runId,
                key: 'adopt-graph',
                expectedRevision: revision(h, runId),
                reason: 'authorized fixture',
                evidence: ['fixture'],
                attestation: 'authorized_supervisor',
              }),
            ),
          ).toMatchObject({ binding: 'adopted' });
          const worker = member(h, runId, 'worker');
          const task = h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)!;
          expect(task.id).toBe(`${runId}:a-work`);
          const asked = json<Receipt>(
            await native(
              h,
              'crew_input_ask',
              askPayload(runId, revision(h, runId), {
                phase: 'worker',
                taskId: task.id,
                attempt: 0,
              }),
              worker.bbThreadId!,
            ),
          );
          const replied = await guidance(h, runId, asked);
          const acked = await memberAck(h, runId, worker.bbThreadId!, replied);
          const continued = json<Receipt>(await continuation(h, runId, worker.bbThreadId!, acked));
          expect(
            await native(
              h,
              'crew_report_outcome',
              {
                taskId: task.id,
                expectedAttempt: 0,
                outcome: 'failed',
                inputContinuationId: continued.item.continuationId,
                blocker: {
                  kind: 'technical_dependency',
                  reason: 'requires prerequisite',
                  evidence: [],
                  references: [],
                },
              },
              worker.bbThreadId!,
            ),
          ).toEqual(expect.stringContaining('reported failed'));
          const requestId = h.services.store
            .listCrewRecords(caller.tenantId, runId)
            .find(({ kind }) => kind === 'request')!.key;
          const before = runSnapshot(h, runId);
          const tooLong = `${runId}:${'x'.repeat(174)}`;
          expect(tooLong).toHaveLength(201);
          const invalid = graphAmendment(
            'unsafe',
            requestId,
            revision(h, runId),
            task.id,
            surface === 'http' ? tooLong : `${runId}:bad space`,
          );
          if (surface === 'http') {
            const response = await h.app.inject({
              method: 'POST',
              url: `/v1/crew/runs/${runId}/amendments`,
              headers: { 'x-postbox-actor': planner.id },
              payload: invalid,
            });
            expect.soft(response.statusCode, response.body).toBe(400);
            expect.soft(response.json()).toMatchObject({ code: 'INVALID_BODY' });
          } else {
            expect
              .soft(
                await scopedMcp(h, { ...caller, actorId: planner.id }, 'postbox_crew_amend_graph', {
                  crewRunId: runId,
                  ...invalid,
                }),
              )
              .toMatchObject({
                isError: true,
                data: { code: 'INVALID_BODY' },
              });
          }
          expect(runSnapshot(h, runId)).toEqual(before);
          await h.services.crew.amendGraph(
            { ...caller, actorId: planner.id },
            runId,
            graphAmendment('valid', requestId, revision(h, runId), task.id, `${runId}:valid`),
          );
          expect(h.services.store.listTasks(runId)).toContainEqual(
            expect.objectContaining({ id: `${runId}:untouched legacy` }),
          );
        },
        { native: true, grant: () => true },
      ));
}

async function replaceHttpResponse(
  status: number,
  replacement: (data: unknown) => object,
  action: () => Promise<unknown>,
) {
  const original = globalThis.fetch;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const response = await original(input, init);
    expect(response.status).toBe(status);
    return Response.json(replacement(await response.json()), { status });
  });
  try {
    const result = await action();
    expect(fetch).toHaveBeenCalledTimes(1);
    return result;
  } finally {
    fetch.mockRestore();
  }
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: IR0-07 malformed review after commit requires inspection without echo or resend`, () =>
    fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        expect(
          await native(
            h,
            'crew_submit_plan',
            {
              tasks: [{ id: 'review', description: 'work' }],
            },
            member(h, runId, 'planner').bbThreadId!,
          ),
        ).toEqual(expect.stringContaining('Plan submitted'));
        const worker = member(h, runId, 'worker');
        const task = h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)!;
        expect(
          await native(
            h,
            'crew_report_outcome',
            { taskId: task.id, outcome: 'completed' },
            worker.bbThreadId!,
          ),
        ).toEqual(expect.stringContaining('reported completed'));
        const reviewer = member(h, runId, 'reviewer');
        const result = await replaceHttpResponse(
          200,
          () => ({ id: task.id, state: ['completed'], attempt: 0 }),
          () =>
            native(
              h,
              'crew_submit_review',
              { taskId: task.id, decision: 'SHIP', feedback: 'checked', expectedAttempt: 0 },
              reviewer.bbThreadId!,
            ),
        );
        denied(result, 'Inspect the committed run');
        expect(JSON.stringify(result)).not.toContain('["completed"]');
        expect(h.services.store.listReviewsForTask(task.id)).toHaveLength(1);
        expect(h.services.store.getCrewRun(caller.tenantId, runId)?.state).toBe('done');
      },
      { native: true },
    ));

  it(`${backend}: IR0-07 malformed protected Start success and conflict are uncertain`, () =>
    fixture(
      backend,
      async (h) => {
        const unbound = await replaceHttpResponse(
          201,
          (data) => ({
            ...(data as object),
            supervisionReason: ['supervision_off'],
          }),
          () => native(h, 'postbox_start_crew', { brief: 'unbound start', supervision: 'off' }),
        );
        expect.soft(unbound).toMatchObject({
          isError: true,
          content: [
            expect.objectContaining({
              text: expect.stringContaining('Inspect the original run'),
            }),
          ],
        });
        const spawn = vi.spyOn(h.spawner, 'spawn').mockImplementation(async (request) => {
          h.spawner.requests.push(request);
          throw new SpawnFailure('unknown', 'offline ambiguous launch');
        });
        try {
          const unknown = await replaceHttpResponse(
            409,
            (data) => ({
              ...(data as object),
              detail: 'PRIVATE_UNKNOWN_DETAIL',
              echo: 'PRIVATE_EXTRA_FIELD',
            }),
            () =>
              native(h, 'postbox_start_crew', {
                brief: 'ambiguous start',
                supervision: 'required',
              }),
          );
          expect.soft(unknown).toMatchObject({
            isError: true,
            content: [
              expect.objectContaining({
                text: expect.stringContaining('Inspect the original run'),
              }),
            ],
          });
          expect(JSON.stringify(unknown)).not.toMatch(/PRIVATE_UNKNOWN_DETAIL|PRIVATE_EXTRA_FIELD/);
          expect(h.services.store.listCrewRuns(caller.tenantId)).toHaveLength(2);
          expect(h.spawner.requests).toHaveLength(2);
        } finally {
          spawn.mockRestore();
        }
      },
      { native: true },
    ));

  it(`${backend}: IR0-08 maintenance pages sends and coalesces due duties past inactive rows`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'postbox-030-large-wakes-'));
    const store = backend === 'memory' ? new MemoryStore() : undefined;
    const clock = new FakeClock();
    const tenantId = caller.tenantId;
    let runId!: string;
    const duty = (
      h: Fixture,
      eventId: string,
      threadId: string,
      attempts = 0,
      deferredUntil?: number,
      kind: 'followup' | 'notice' = 'followup',
    ) =>
      h.services.crew.input.delivery.save(h.services.store.getCrewRun(tenantId, runId)!, {
        kind,
        eventId,
        threadId,
        alias: '',
        attempts,
        rearmed: false,
        nextDue: clock.now().getTime(),
        deferredUntil,
      });
    const record = (h: Fixture, key: string) =>
      h.services.store.input('duty', tenantId, runId, key)?.value;
    const wake = async () => {
      throw new Error('offline SDK delivery failed');
    };
    try {
      await fixture(
        backend,
        async (h) => {
          runId = await start(h);
          await new Promise(setImmediate);
          h.wakes.length = 0;
          for (let index = 0; index < 110; index++) duty(h, `unique-${index}`, `thread-${index}`);
          for (let index = 0; index < 101; index++)
            duty(
              h,
              `inactive-${index}`,
              'shared-thread',
              index % 2 === 0 ? 5 : 0,
              index % 2 === 0 ? undefined : clock.now().getTime() + 86_400_000,
            );
          duty(h, 'shared-first', 'shared-thread');
          duty(h, 'shared-second', 'shared-thread', 0, undefined, 'notice');
          h.services.crew.input.delivery.tick();
          await new Promise(setImmediate);
          const calls = h.wakes.map(({ threadId }) => threadId);
          expect.soft(calls.length).toBeGreaterThanOrEqual(98);
          expect.soft(calls.length).toBeLessThanOrEqual(100);
          expect.soft(calls).not.toContain('thread-109');
          expect.soft(calls).not.toContain('shared-thread');
          expect.soft(record(h, 'unique-109')?.attempts).toBe(0);
          const cursor = h.services.store.input('cursor', tenantId, '', 'native-delivery')?.value!;
          expect(cursor.after).toBeLessThan(cursor.through);
          duty(h, 'next-cycle', 'later-thread');
        },
        { directory, store, clock, native: true, wake },
      );
      await fixture(
        backend,
        async (h) => {
          h.services.crew.input.delivery.tick();
          await new Promise(setImmediate);
          expect.soft(h.wakes.map(({ threadId }) => threadId)).toContain('thread-109');
          // Exhausted rows no longer consume page slots: both shared duties now fit on page two.
          expect
            .soft(h.wakes.filter(({ threadId }) => threadId === 'shared-thread'))
            .toHaveLength(1);
          expect.soft(record(h, 'shared-first')?.attempts).toBe(1);
          expect.soft(record(h, 'shared-second')?.attempts).toBe(1);
          expect(record(h, 'inactive-0')?.attempts).toBe(5);
          expect(record(h, 'inactive-1')?.attempts).toBe(0);
          expect(record(h, 'next-cycle')?.attempts).toBe(0);
          expect(h.wakes.map(({ threadId }) => threadId)).not.toContain('later-thread');
          for (let page = 0; page < 3; page++) {
            h.services.crew.input.delivery.tick();
            await new Promise(setImmediate);
          }
          expect(h.wakes.filter(({ threadId }) => threadId === 'later-thread')).toHaveLength(1);
          expect(record(h, 'next-cycle')?.attempts).toBe(1);
        },
        { directory, store, clock, native: true, wake },
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

async function scopedMcp(
  h: Fixture,
  context: Parameters<typeof createMcpServer>[1],
  name: string,
  args: Record<string, unknown>,
) {
  const server = createMcpServer(h.services, context);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'scoped-mcp', version: '1' });
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const result = await client.callTool({ name, arguments: args });
    expect(result.content).toEqual([{ type: 'text', text: expect.any(String) }]);
    const [entry] = result.content as { type: 'text'; text: string }[];
    return { isError: result.isError, data: JSON.parse(entry!.text) as unknown };
  } finally {
    await client.close();
    await server.close();
  }
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: A05 each lost private commit survives reopen and replays identically on service MCP`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'postbox-030-stage-loss-'));
    const options = {
      directory,
      store: backend === 'memory' ? new MemoryStore() : undefined,
      clock: new FakeClock(),
      spawner: new FakeSpawner(),
      native: true,
      grant: () => true,
    };
    let runId!: string;
    let plannerThread!: string;
    let current!: Receipt;

    const stage = async (
      operation: Extract<
        NativeOperation,
        'ask' | 'adopt' | 'defer' | 'reply' | 'ack-reply' | 'continue'
      >,
      tool: string,
      audience: InputAudience,
      makeInput: (h: Fixture) => Record<string, unknown>,
    ) => {
      const threadId = audience === 'owner' ? ownerContext.threadId : plannerThread;
      let payload!: Record<string, unknown>;
      let committed!: Receipt;
      await fixture(
        backend,
        async (h) => {
          payload = makeInput(h);
          const before = revision(h, runId);
          const lost = await replaceHttpResponse(
            200,
            (actual) => {
              committed = actual as Receipt;
              return {};
            },
            () => native(h, tool, payload, threadId),
          );
          denied(lost, 'receipt is missing or invalid');
          expect(committed.revision).toBeGreaterThan(before);
          expect(revision(h, runId)).toBe(committed.revision);
        },
        options,
      );

      await fixture(
        backend,
        async (h) => {
          const before = runSnapshot(h, runId);
          if (operation === 'adopt') {
            expect(h.services.crew.input.binding(before.run!)?.type).toBe('adopted');
          } else {
            const saved = json<{ items: Receipt[] }>(
              await native(h, 'postbox_input_query', { runId, itemId: committed.item.itemId }),
            );
            expect(saved.items).toHaveLength(1);
            expect(saved.items[0]?.item).toMatchObject({
              itemId: committed.item.itemId,
              version: committed.item.version,
              state: committed.item.state,
            });
          }
          const context = { ...ownerContext, threadId, signal: new AbortController().signal };
          const registration = h.authority!.register(context, audience, operation);
          const auth = {
            ...caller,
            actorId: registration.actorId,
            ...(audience === 'owner'
              ? { supervisorProof: registration.proof }
              : { memberProof: registration.proof }),
          };
          const name = 'postbox_crew_input_' + operation.replaceAll('-', '_');
          const bus = vi.spyOn(h.services.store, 'insertMessage');
          try {
            const replay = await scopedMcp(h, auth, name, payload);
            expect(replay.isError).not.toBe(true);
            expect(replay.data).toEqual(committed);
            const detached = replay.data as Receipt;
            if (detached.item) detached.item.state = 'caller-mutation';
            expect(await scopedMcp(h, auth, name, payload)).toEqual({ ...replay, data: committed });
            const changed = { ...payload, expectedRevision: Number(payload.expectedRevision) + 1 };
            expect(await scopedMcp(h, auth, name, changed)).toMatchObject({
              isError: true,
              data: { code: 'CONFLICT', detail: 'key_reuse' },
            });
            expect(
              await scopedMcp(h, auth, name, { ...payload, key: 'fresh-stale-' + operation }),
            ).toMatchObject({
              isError: true,
              data: {
                code: 'CONFLICT',
                detail: operation === 'adopt' ? 'already_bound' : 'revision_changed',
              },
            });
            expect(runSnapshot(h, runId)).toEqual(before);
            expect(bus).not.toHaveBeenCalled();
          } finally {
            bus.mockRestore();
            registration.close();
          }
        },
        options,
      );
      current = committed;
    };

    try {
      await fixture(
        backend,
        async (h) => {
          runId = await start(h);
          plannerThread = member(h, runId, 'planner').bbThreadId!;
        },
        options,
      );
      await stage('adopt', 'postbox_input_adopt', 'owner', (h) => ({
        runId,
        key: 'lost-adopt',
        expectedRevision: revision(h, runId),
        reason: 'authorized fixture',
        evidence: ['fixture'],
        attestation: 'authorized_supervisor',
      }));
      await stage('ask', 'crew_input_ask', 'member', (h) =>
        askPayload(runId, revision(h, runId), { phase: 'planning' }),
      );
      await stage('defer', 'postbox_input_defer', 'owner', (h) => ({
        ...pin(current, 'lost-defer', runId, revision(h, runId)),
        reason: 'await product choice',
      }));
      await stage('reply', 'postbox_input_reply', 'owner', (h) => ({
        ...pin(current, 'lost-reply', runId, revision(h, runId)),
        text: 'permission verified',
        disposition: 'guidance',
        evidence: [],
      }));
      await stage('ack-reply', 'crew_input_ack_reply', 'member', (h) => ({
        ...pin(current, 'lost-ack', runId, revision(h, runId)),
        replyId: current.item.reply?.replyId,
      }));
      await stage('continue', 'crew_input_continue', 'member', (h) => ({
        ...pin(current, 'lost-continue', runId, revision(h, runId)),
        replyId: current.item.reply?.replyId,
        ackId: current.item.ackId,
      }));
      await fixture(
        backend,
        async (h) => {
          const result = await replaceHttpResponse(
            200,
            () => ({}),
            () =>
              native(
                h,
                'crew_submit_plan',
                {
                  tasks: [{ id: 'only-plan', description: 'commits once' }],
                  inputContinuationId: current.item.continuationId,
                },
                plannerThread,
              ),
          );
          denied(result, 'Inspect the committed run');
        },
        options,
      );
      await fixture(
        backend,
        async (h) => {
          expect(h.services.store.listTasks(runId).map(({ id }) => id)).toEqual([
            `${runId}:only-plan`,
          ]);
          expect(
            h.services.store
              .listCrewActivity(runId)
              .filter(({ kind }) => kind === 'plan_submitted'),
          ).toHaveLength(1);
          const settled = json<{ items: Receipt[] }>(
            await native(h, 'postbox_input_query', { runId, itemId: current.item.itemId }),
          );
          expect(settled.items[0]?.item.state).toBe('settled');
          denied(
            await native(
              h,
              'crew_input_query',
              { runId, itemId: current.item.itemId },
              plannerThread,
            ),
            'NOT_FOUND',
          );
        },
        options,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: R6 public inbox, panel activity and logs omit private routing and bodies`, () =>
    fixture(
      backend,
      async (h) => {
        const level = logger.level;
        const logs = startLogCapture();
        const proofs = new Set<string>();
        const fetch = globalThis.fetch;
        const captureProof = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
          const headers = new Headers(init?.headers);
          for (const name of ['x-postbox-supervisor-proof', 'x-postbox-member-proof']) {
            const proof = headers.get(name);
            if (proof) proofs.add(proof);
          }
          return fetch(input, init);
        });
        const activitySignals: unknown[][] = [];
        const unsubscribe = h.services.crew.onActivity((...args: unknown[]) =>
          activitySignals.push(args),
        );
        const panel = createFakePluginHost({
          pluginId: 'postbox',
          dataDir: join(h.dir, 'public-panel'),
          settings: {
            engineBaseUrl: h.baseUrl,
            organizeCrewThreads: false,
            hideCrewThreads: false,
          },
        });
        try {
          await plugin(panel.bb);
          await startFakeCommittedService(panel);
          const runId = await ownerStart(h);
          const planner = member(h, runId, 'planner');
          const asked = json<Receipt>(
            await native(
              h,
              'crew_input_ask',
              askPayload(runId, revision(h, runId), { phase: 'planning' }),
              planner.bbThreadId!,
            ),
          );
          const owner = h.services.store.input('binding', caller.tenantId, runId, 'owner')!.value;
          const question = h.services.store.input(
            'question',
            caller.tenantId,
            runId,
            asked.item.itemId,
          )!.value;
          const aliases = [owner.alias, question.memberAlias];
          expect(new Set(aliases).size).toBe(2);
          for (const alias of aliases) expect(alias).toMatch(/^pbx-input-/);

          const browse = (actorId: string) =>
            h.app.inject({ url: `/v1/actors/${encodeURIComponent(actorId)}/inbox`, headers });
          const pending = (actorId: string) =>
            h.app.inject({ url: '/v1/inbox?limit=200', headers: { 'x-postbox-actor': actorId } });
          const originalInbox = (await pending(owner.alias)).json();
          const [original] = originalInbox.deliveries;
          expect(original.message.body.type).toBe('crew_input_question');
          expect(original.message.type).toBe('event');
          const beforeAck = revision(h, runId);
          const ack = await h.app.inject({
            method: 'POST',
            url: '/v1/inbox/ack',
            headers: { 'x-postbox-actor': owner.alias },
            payload: { messageIds: [original.message.id] },
          });
          expect(ack.json()).toEqual({ acknowledged: [original.message.id] });
          expect((await pending(owner.alias)).json()).toEqual({ deliveries: [] });
          const forged = await h.app.inject({
            method: 'POST',
            url: '/v1/messages',
            headers,
            payload: { destKind: 'actor', dest: planner.id, body: original.message.body },
          });
          expect(forged.statusCode).toBe(201);
          expect(revision(h, runId)).toBe(beforeAck);
          expect(
            json<{ items: Receipt[] }>(
              await native(h, 'postbox_input_query', { runId, itemId: asked.item.itemId }),
            ).items[0]?.item.state,
          ).toBe('waiting_owner');
          const forgedAuthority = await h.app.inject({
            method: 'POST',
            url: '/v1/crew/input/query',
            headers: { 'x-postbox-actor': owner.alias },
            payload: { runId, itemId: asked.item.itemId },
          });
          expect(forgedAuthority.json()).toEqual({
            code: 'FORBIDDEN',
            message: 'Current native authority is required',
          });

          expect(await native(h, 'postbox_pause_crew', { crewRunId: runId })).toEqual(
            '{"ok":true}',
          );
          expect(await native(h, 'postbox_resume_crew', { crewRunId: runId })).toEqual(
            '{"ok":true}',
          );
          const replied = await guidance(h, runId, asked);
          const acked = await memberAck(h, runId, planner.bbThreadId!, replied);
          const continued = json<Receipt>(await continuation(h, runId, planner.bbThreadId!, acked));
          expect(
            await native(
              h,
              'crew_submit_plan',
              {
                tasks: [{ id: 'one', description: 'fixture work' }],
                inputContinuationId: continued.item.continuationId,
              },
              planner.bbThreadId!,
            ),
          ).toEqual(expect.stringContaining('Plan submitted'));
          const worker = member(h, runId, 'worker');
          const task = h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)!;
          expect(
            await native(
              h,
              'crew_report_outcome',
              {
                taskId: task.id,
                outcome: 'failed',
                expectedAttempt: task.attempt,
              },
              worker.bbThreadId!,
            ),
          ).toEqual(expect.stringContaining('reported failed'));
          const followups = json<{ followups: { runId: string; taskId: string; id: string }[] }>(
            await native(h, 'postbox_supervision', {}),
          ).followups;
          expect(followups).toEqual([expect.objectContaining({ runId, taskId: task.id })]);

          const ajv = new Ajv({ strict: false, validateFormats: false });
          const check = (schema: string) =>
            ajv.compile({
              components: publicCatalog.components,
              $ref: `#/components/schemas/${schema}`,
            });
          const inboxSchema = check('InputBusInboxItem');
          const browseSchema = check('InputBusBrowseItem');
          expect(inboxSchema(original)).toBe(true);
          const actorResponse = await h.app.inject({ url: '/v1/actors', headers });
          const actors = actorResponse.json<Array<{ id: string }>>();
          const catalog = await scopedMcp(h, caller, 'postbox_list_actors', {});
          expect(catalog.data).toEqual(actors);
          const allInboxes: unknown[] = [originalInbox];
          for (const { id } of actors) {
            const result = await browse(id);
            expect(result.statusCode).toBe(200);
            expect(
              (await scopedMcp(h, caller, 'postbox_actor_inbox', { actorId: id })).data,
            ).toEqual(result.json());
            expect(JSON.stringify(result.json())).not.toContain('crew_supervisor_followup');
            allInboxes.push(result.json(), (await pending(id)).json());
          }
          expect((await browse(owner.origin.actorId)).statusCode).toBe(404);
          for (const alias of aliases) {
            const result = await browse(alias);
            expect(result.statusCode).toBe(200);
            const rows = result.json<
              Array<{
                body: { type: string };
                senderActorId: string;
                type: string;
                bodyPreview: string;
              }>
            >();
            expect(rows.length).toBeGreaterThan(0);
            expect(
              (await scopedMcp(h, caller, 'postbox_actor_inbox', { actorId: alias })).data,
            ).toEqual(rows);
            const fetched = (await pending(alias)).json<{
              deliveries: Array<{ message: { body: { type: string } } }>;
            }>();
            expect(
              (await scopedMcp(h, { ...caller, actorId: alias }, 'postbox_receive', {})).data,
            ).toEqual(fetched);
            for (const row of rows) {
              expect(row.type).toBe('event');
              expect(row.senderActorId).toBe('postbox-input-hint');
              if (row.body.type === 'crew_supervisor_followup') {
                expect(alias).toBe(owner.alias);
                expect(row.body).toEqual({
                  type: 'crew_supervisor_followup',
                  runId,
                  taskId: task.id,
                  attempt: task.attempt,
                  eventId: followups[0]?.id,
                });
              } else {
                expect(browseSchema(row), JSON.stringify(browseSchema.errors)).toBe(true);
              }
              const body = JSON.stringify(row.body);
              expect(row.bodyPreview).toBe(body.length > 140 ? `${body.slice(0, 140)}…` : body);
            }
            for (const row of fetched.deliveries) {
              if (row.message.body.type !== 'crew_supervisor_followup')
                expect(inboxSchema(row), JSON.stringify(inboxSchema.errors)).toBe(true);
            }
            expect(JSON.stringify({ rows, fetched })).not.toContain(planner.id);
            expect(JSON.stringify({ rows, fetched })).not.toContain(planner.bbThreadId);
            allInboxes.push(rows, fetched);
          }
          const visible = await Promise.all([
            h.app.inject({ url: '/v1/crew/runs', headers }),
            h.app.inject({ url: `/v1/crew/runs/${runId}`, headers }),
            h.app.inject({ url: `/v1/crew/runs/${runId}/activity`, headers }),
          ]);
          expect(visible.map(({ statusCode }) => statusCode)).toEqual([200, 200, 200]);
          const activity =
            visible[2]!.json<Array<{ kind: string; actorId: string; role: string }>>();
          const operatorActivity = activity.filter(
            ({ kind, role }) =>
              role === 'operator' && ['run_started', 'run_paused', 'run_resumed'].includes(kind),
          );
          expect(operatorActivity.map(({ kind }) => kind)).toEqual([
            'run_started',
            'run_paused',
            'run_resumed',
          ]);
          for (const row of operatorActivity) expect(row.actorId).toBe('postbox-input-hint');
          const panelResults = await Promise.all([
            panel.harness.behavior.callRpc('listRuns', null),
            panel.harness.behavior.callRpc('getRun', { runId }),
            panel.harness.behavior.callRpc('getActivity', { runId }),
          ]);
          expect(panelResults).toEqual(
            visible.map((response) => ({ ok: true, data: response.json() })),
          );
          expect(activitySignals.length).toBeGreaterThan(0);
          expect(activitySignals.every((args) => args.length === 0)).toBe(true);
          expect(proofs.size).toBeGreaterThan(0);
          expect(h.wakes.some(({ threadId }) => threadId === owner.origin.threadId)).toBe(true);
          expect(h.wakes.some(({ threadId }) => threadId === planner.bbThreadId)).toBe(true);
          expect(logs.length).toBeGreaterThan(0);
          const surface = JSON.stringify({
            activitySignals,
            publicHttp: visible.map((response) => response.json()),
            publicMcp: (await scopedMcp(h, caller, 'postbox_crew_status', { crewRunId: runId }))
              .data,
            panelResults,
            logs,
            panelLogs: panel.harness.logEntries,
            actorResponse: actors,
            allInboxes,
            wakeText: h.wakes.map(({ text }) => text),
            forgedAuthority: forgedAuthority.json(),
            ack: ack.json(),
          });
          for (const canary of [
            'PRIVATE_QUESTION_CANARY',
            'PRIVATE_REFERENCE_CANARY',
            'PRIVATE_REPLY_CANARY',
            'PRIVATE_EVIDENCE_CANARY',
            owner.origin.threadId,
            owner.origin.actorId,
            replied.item.reply!.replyId,
            acked.item.ackId!,
            continued.item.continuationId!,
            ...aliases,
            ...proofs,
          ])
            expect(surface).not.toContain(canary);
        } finally {
          unsubscribe();
          captureProof.mockRestore();
          stopLogCapture();
          logger.level = level;
          await panel.harness.lifecycle.dispose();
        }
      },
      { native: true },
    ));
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: IR0-02 fallback never uses shared, ambiguous, quarantined, pending or protected history`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'postbox-030-conventional-fences-'));
    const store = backend === 'memory' ? new MemoryStore() : undefined;
    const options = { directory, store, spawner: new FakeSpawner() };
    try {
      if (backend === 'sqlite') createPr14File(join(directory, 'crew.db'));
      let runId!: string;
      await fixture(
        backend,
        async (h) => {
          runId = await start(h);
        },
        options,
      );
      await fixture(
        backend,
        async (h) => {
          const { store } = h.services;
          const tenantId = caller.tenantId;
          const planner = member(h, runId, 'planner');
          const scope = { phase: 'planning' as const };
          const plan = { tasks: [{ id: 'valid', description: 'positive control' }] };
          const threadId = planner.bbThreadId!;
          const routed = () => native(h, 'crew_submit_plan', plan, threadId);
          const fetch = vi.spyOn(globalThis, 'fetch');
          const shared = createFakePluginHost({
            pluginId: 'postbox',
            dataDir: join(directory, 'shared'),
          });
          registerCrewTools(shared.bb, {
            baseUrl: h.baseUrl,
            token: 'fixture-shared-bearer',
            registerNativeInput: h.authority?.register,
            resolveConventionalOutput: h.services.crew.conventionalNativeOutput,
          });
          try {
            denied(
              await shared.harness.behavior.callAgentTool('crew_submit_plan', plan, {
                threadId,
                projectId,
              }),
              'cannot use a shared external bearer',
            );
            const duplicate = { ...planner, id: 'retired-duplicate', state: 'finished' as const };
            store.insertCrewMember(duplicate);
            denied(await routed(), 'FORBIDDEN');
            store.updateCrewMember({ ...duplicate, bbThreadId: 'distinct-retired-thread' });

            const identity = { kind: 'identity' as const, tenantId, runId, key: planner.id };
            store.saveInput({
              ...identity,
              index: 'unresolved',
              value: { state: 'pending', threadId },
            });
            denied(await routed(), 'FORBIDDEN');
            store.saveInput({ ...identity, value: { state: 'settled', threadId } });
            const thread = { kind: 'thread' as const, tenantId, runId: '', key: threadId };
            store.saveInput({ ...thread, value: { memberId: planner.id, quarantined: true } });
            denied(await routed(), 'FORBIDDEN');
            store.saveInput({ ...thread, value: { memberId: planner.id } });

            h.host.harness.sdk.stub('threads.get', () =>
              makeThreadResponse({ id: threadId, projectId: 'prj_moved' }),
            );
            denied(
              await h.host.harness.behavior.callAgentTool('crew_submit_plan', plan, {
                threadId,
                projectId: 'prj_moved',
              }),
              'FORBIDDEN',
            );
            h.host.harness.sdk.stub('threads.get', () =>
              makeThreadResponse({ id: threadId, projectId }),
            );

            const itemId = 'unbound-history';
            const createdAt = h.clock.now().toISOString();
            store.saveInput({
              kind: 'question',
              tenantId,
              runId,
              key: itemId,
              value: {
                threadId,
                memberAlias: '',
                duties: {},
                question: {
                  kind: 'question',
                  itemId,
                  runId,
                  version: 2,
                  scope,
                  askerActorId: planner.id,
                  roleKey: 'planner',
                  category: 'technical',
                  question: 'historic ask',
                  references: [],
                  state: 'superseded',
                  recipient: 'unavailable',
                  holdActive: true,
                  createdAt,
                  updatedAt: createdAt,
                },
              },
            });
            store.saveInput({
              kind: 'phase',
              tenantId,
              runId,
              key: 'planning',
              value: { questionId: itemId },
            });
            // Recreate the inherited unindexed mapping rather than granting new proof.
            store.saveInput({ ...thread, value: {} });
            expect(
              h.services.crew.input.binding(store.getCrewRun(tenantId, runId)!),
            ).toBeUndefined();
            const before = runSnapshot(h, runId);
            denied(await routed(), 'FORBIDDEN');
            expect(runSnapshot(h, runId)).toEqual(before);
            expect(fetch).not.toHaveBeenCalled();
          } finally {
            fetch.mockRestore();
            await shared.harness.lifecycle.dispose();
          }
        },
        { ...options, native: true },
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it(`${backend}: IR0-03 a dead worker with an unsettled writer claim cannot be replaced`, () =>
    fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        expect(
          await native(
            h,
            'crew_submit_plan',
            {
              tasks: [
                { id: 'a-writer', description: 'work' },
                { id: 'b-waiting', description: 'work' },
              ],
            },
            member(h, runId, 'planner').bbThreadId!,
          ),
        ).toEqual(expect.stringContaining('Plan submitted'));
        const worker = member(h, runId, 'worker');
        const task = h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)!;
        const before = h.spawner.requests.length;
        h.services.crew.handleActorDead(worker.id, caller.tenantId);
        h.clock.advanceMs(3_600_000);
        h.services.crew.input.delivery.tick();
        await h.services.crew.reconcileReviewRecoveries();
        expect(h.services.store.getTask(caller.tenantId, task.id)).toMatchObject({
          state: 'claimed',
          claimedBy: worker.id,
          attempt: task.attempt,
        });
        expect(h.services.store.input('writer', caller.tenantId, runId, task.id)?.value).toEqual({
          memberId: worker.id,
          attempt: task.attempt,
        });
        expect(h.spawner.requests).toHaveLength(before);
      },
      { native: true },
    ));
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: current claim role excludes a changed custom native worker without blocking valid demand`, () =>
    fixture(
      backend,
      async (h) => {
        const docs = {
          ...h.services.crewRoles.get(caller.tenantId, 'worker'),
          key: 'docs',
          label: 'Docs',
          tags: [],
        };
        h.services.crewRoles.upsert(caller.tenantId, docs);
        const runId = await ownerStart(h);
        const frozen = h.services.store.getCrewRun(caller.tenantId, runId)!.config.roles;
        const changed = h.services.crewRoles.upsert(caller.tenantId, { ...docs, kind: 'reviewer' });
        const planner = member(h, runId, 'planner');
        expect(
          await native(
            h,
            'crew_submit_plan',
            {
              tasks: [
                { id: 'docs', description: 'documentation', role: 'docs' },
                { id: 'valid', description: 'independent valid worker' },
              ],
            },
            planner.bbThreadId!,
          ),
        ).toEqual(expect.stringContaining('Plan submitted'));
        await new Promise(setImmediate);
        expect.soft(h.spawner.requests.filter((r) => r.role === 'docs')).toHaveLength(0);
        expect
          .soft(h.services.store.listCrewMembers(runId).filter((r) => r.role === 'docs'))
          .toHaveLength(0);
        expect(h.spawner.requests.filter((r) => r.role === 'worker')).toHaveLength(1);
        const worker = member(h, runId, 'worker');
        expect(h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)?.id).toBe(
          `${runId}:valid`,
        );
        expect(h.services.store.getCrewRun(caller.tenantId, runId)!.config.roles).toEqual(frozen);
        expect(h.services.crewRoles.get(caller.tenantId, 'docs')).toEqual(changed);
      },
      { native: true },
    ));

  it(`${backend}: changed claim role vetoes an already due recovery without spending its credit`, () => {
    class CustomNoStart extends FakeSpawner {
      override spawn(request: Parameters<FakeSpawner['spawn']>[0]) {
        if (request.role !== 'docs') return super.spawn(request);
        this.requests.push(request);
        return Promise.reject(new SpawnFailure('not_started', 'fixture no child', 'ENOMEM'));
      }
    }
    return fixture(
      backend,
      async (h) => {
        const docs = {
          ...h.services.crewRoles.get(caller.tenantId, 'worker'),
          key: 'docs',
          label: 'Docs',
          tags: [],
        };
        h.services.crewRoles.upsert(caller.tenantId, docs);
        const runId = await ownerStart(h);
        const planner = member(h, runId, 'planner');
        expect(
          await native(
            h,
            'crew_submit_plan',
            { tasks: [{ id: 'docs', description: 'documentation', role: 'docs' }] },
            planner.bbThreadId!,
          ),
        ).toEqual(expect.stringContaining('Plan submitted'));
        expect(h.spawner.requests.filter((r) => r.role === 'docs')).toHaveLength(1);
        h.services.crewRoles.upsert(caller.tenantId, { ...docs, kind: 'reviewer' });
        h.clock.advanceMs(60_000);
        h.services.crew.input.delivery.tick();
        await new Promise(setImmediate);
        expect.soft(h.spawner.requests.filter((r) => r.role === 'docs')).toHaveLength(1);
        expect
          .soft(
            h.services.store.input('retryBudget', caller.tenantId, runId, 'docs')?.value.used ?? 0,
          )
          .toBe(0);
        h.services.crewRoles.upsert(caller.tenantId, docs);
        h.services.crew.input.delivery.tick();
        await new Promise(setImmediate);
        expect(h.spawner.requests.filter((r) => r.role === 'docs')).toHaveLength(2);
        expect(
          h.services.store.input('retryBudget', caller.tenantId, runId, 'docs')?.value.used,
        ).toBe(1);
      },
      { native: true, spawner: new CustomNoStart() },
    );
  });

  for (const prompt of ['', '   ']) {
    it(`${backend}: blank native worker template has a meaningful shipped fallback (${prompt.length})`, () =>
      fixture(
        backend,
        async (h) => {
          const docs = {
            ...h.services.crewRoles.get(caller.tenantId, 'worker'),
            key: 'docs',
            label: 'Docs',
            prompt,
            tags: [],
          };
          h.services.crewRoles.upsert(caller.tenantId, docs);
          const runId = await ownerStart(h);
          const frozen = h.services.store.getCrewRun(caller.tenantId, runId)!.config.roles;
          const planner = member(h, runId, 'planner');
          expect(
            await native(
              h,
              'crew_submit_plan',
              { tasks: [{ id: 'docs', description: 'documentation', role: 'docs' }] },
              planner.bbThreadId!,
            ),
          ).toEqual(expect.stringContaining('Plan submitted'));
          const request = h.spawner.requests.find((r) => r.role === 'docs')!;
          expect(request).toBeTruthy();
          const rendered = buildRoleBrief({
            prompt: request.promptTemplate,
            crewRunId: request.crewRunId,
            workingContextPath: request.workingContext.repoPath,
            brief: request.brief,
            roleRoster: request.roleRoster,
          });
          expect.soft(rendered).toContain(runId);
          expect.soft(rendered).toContain(h.dir);
          expect.soft(rendered).toContain('native offline planning');
          expect.soft(rendered).toContain('crew_claim_task');
          expect(rendered).toContain('crew_input_ask');
          expect(h.services.store.getCrewRun(caller.tenantId, runId)!.config.roles).toEqual(frozen);
          expect(h.services.crewRoles.get(caller.tenantId, 'docs')).toEqual(docs);
        },
        { native: true },
      ));
  }

  it(`${backend}: native pre-call preparation failure leaves no stranded launch or live member`, () =>
    fixture(
      backend,
      async (h) => {
        const crew = h.services.crew as unknown as { buildRoleRoster(run: CrewRun): string };
        const failure = vi.spyOn(crew, 'buildRoleRoster').mockImplementation(() => {
          throw new Error('fixture preparation failure');
        });
        try {
          await native(h, 'postbox_start_crew', {
            brief: 'native offline preparation fault',
            supervision: 'required',
            workers: 1,
          });
          const run = h.services.store.listCrewRuns(caller.tenantId)[0]!;
          expect(run).toBeTruthy();
          expect
            .soft(
              h.services.store
                .listCrewMembers(run.id)
                .filter((m) => m.state === 'spawning' || m.state === 'active'),
            )
            .toHaveLength(0);
          expect
            .soft(
              h.services.store
                .listInput('launch', { tenantId: caller.tenantId, runId: run.id })
                .filter((r) => r.value.state === 'reserved'),
            )
            .toHaveLength(0);
          expect
            .soft(
              h.services.store.listInput('identity', {
                tenantId: caller.tenantId,
                runId: run.id,
                index: 'unresolved',
              }),
            )
            .toHaveLength(0);
          expect(h.spawner.requests).toHaveLength(0);
          h.clock.advanceMs(300_001);
          h.services.crew.input.delivery.tick();
          await new Promise(setImmediate);
          expect(h.spawner.requests).toHaveLength(0);
        } finally {
          failure.mockRestore();
        }
      },
      { native: true },
    ));
}

function runInput(runId: string) {
  return { tenantId: caller.tenantId, runId };
}

async function maintenance(h: Fixture, advance = 0) {
  h.clock.advanceMs(advance);
  h.services.crew.input.delivery.tick();
  await new Promise(setImmediate);
}

async function publicRun(h: Fixture, runId: string) {
  const response = await h.app.inject({ url: `/v1/crew/runs/${runId}`, headers });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<CrewRunView>();
}

async function nativePlan(h: Fixture, runId: string, tasks: PlanSubmissionInput['tasks']) {
  const planner = member(h, runId, 'planner');
  expect(await native(h, 'crew_submit_plan', { tasks }, planner.bbThreadId!)).toEqual(
    expect.stringContaining('Plan submitted'),
  );
}

function launch(h: Fixture, runId: string, role: string, lane = 0) {
  return h.services.store.input('launch', caller.tenantId, runId, JSON.stringify([role, lane]))!
    .value;
}

function budget(h: Fixture, runId: string, role: string) {
  return h.services.store.input('retryBudget', caller.tenantId, runId, role)?.value.used ?? 0;
}

async function noticeOf(h: Fixture, runId: string, cause: string) {
  const result = json<{
    items: { item: { kind: string; state: string; diagnosis?: { cause: string } } }[];
  }>(await native(h, 'postbox_input_query', { runId }));
  return result.items.find(({ item }) => item.kind === 'notice' && item.diagnosis?.cause === cause)
    ?.item;
}

for (const backend of ['memory', 'sqlite'] as const) {
  it(`${backend}: defer, rearm and dismiss preserve one episode until the condition clears`, () =>
    fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        const notices = () =>
          h.services.store.listInput('notice', runInput(runId)).map((row) => row.value);
        const command = (key: string, action: string) => ({
          runId,
          key,
          action,
          reason: 'inspected pause',
          itemId: notices()[0]!.id,
          expectedVersion: notices()[0]!.version,
          expectedRevision: revision(h, runId),
        });
        await native(h, 'postbox_pause_crew', { crewRunId: runId });
        const original = notices()[0]!;
        expect(original.diagnosis.cause).toBe('manual_pause');
        json(await native(h, 'postbox_input_defer', command('snooze', 'defer')));
        h.wakes.length = 0;
        await maintenance(h, 600_000);
        expect(notices()).toHaveLength(1);
        expect(h.wakes.filter((w) => w.threadId === ownerContext.threadId)).toHaveLength(0);
        for (let i = 0; i < 5; i++) await maintenance(h, 86_400_000);
        expect(await noticeOf(h, runId, 'manual_pause')).toMatchObject({
          delivery: { state: 'exhausted', attempts: 5 },
        });
        expect(
          h.services.store.listInput('duty', {
            ...runInput(runId),
            index: 'pending',
            memberIndex: ownerContext.threadId,
          }),
        ).toHaveLength(0);
        json(await native(h, 'postbox_input_defer', command('rearm', 'rearm')));
        await maintenance(h, 60_000);
        expect(notices()).toHaveLength(1);
        const dismiss = command('dismiss', 'dismiss');
        const receipt = json(await native(h, 'postbox_input_defer', dismiss));
        expect(receipt).toMatchObject({ item: { state: 'closed', delivery: { state: 'closed' } } });
        expect(json(await native(h, 'postbox_input_defer', dismiss))).toEqual(receipt);
        h.wakes.length = 0;
        await maintenance(h, 2 * 86_400_000);
        expect(notices()).toHaveLength(1);
        expect(h.wakes.filter((w) => w.threadId === ownerContext.threadId)).toHaveLength(0);
        expect(h.services.store.input('manual', 'default', runId, 'intent')?.value.paused).toBe(
          true,
        );
        await native(h, 'postbox_resume_crew', { crewRunId: runId });
        await native(h, 'postbox_pause_crew', { crewRunId: runId });
        expect(
          notices()
            .filter((n) => !n.closedAt)
            .map((n) => n.id),
        ).toEqual([expect.any(String)]);
        expect(notices().at(-1)?.id).not.toBe(original.id);
      },
      { native: true },
    ));

  it(`${backend}: restores a lone r14 defer and rejects dismissal of real questions`, () =>
    fixture(
      backend,
      async (h) => {
        const runId = await ownerStart(h);
        const planner = member(h, runId, 'planner');
        const asked = json<Receipt>(
          await native(
            h,
            'crew_input_ask',
            askPayload(runId, revision(h, runId), { phase: 'planning' }),
            planner.bbThreadId!,
          ),
        );
        denied(
          await native(h, 'postbox_input_defer', {
            ...pin(asked, 'not-a-notice', runId),
            action: 'dismiss',
            reason: 'invalid',
          }),
          'scope_changed',
        );
        expect(revision(h, runId)).toBe(asked.revision);
        await native(h, 'postbox_pause_crew', { crewRunId: runId });
        const { store } = h.services;
        const notice = store.listInput('notice', runInput(runId))[0]!;
        const run = store.getCrewRun('default', runId)!;
        const duty = {
          ...notice.value.duty!,
          deferredUntil: h.clock.now().getTime() + 86_400_000,
          attempts: 2,
        };
        h.services.crew.input.delivery.save(run, duty);
        store.saveInput({
          ...notice,
          memberIndex: undefined,
          value: { ...notice.value, duty, version: 2 },
        });
        await maintenance(h, 60_000);
        expect(store.listInput('notice', runInput(runId))).toMatchObject([
          { memberIndex: 'open', key: notice.key, value: { version: 2 } },
        ]);
        expect(await noticeOf(h, runId, 'manual_pause')).toMatchObject({
          delivery: { state: 'deferred', attempts: 2 },
        });
        expect(
          store.input('question', 'default', runId, asked.item.itemId)?.value.question.state,
        ).toBe('waiting_owner');
      },
      { native: true },
    ));

  it(`${backend}: terminal notices retain evidence, repair r14 duplicates and never re-wake after reopen`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'postbox-terminal-'));
    const options = {
      directory,
      store: backend === 'memory' ? new MemoryStore() : undefined,
      clock: new FakeClock(),
      native: true,
    };
    let runId!: string;
    try {
      await fixture(
        backend,
        async (h) => {
          runId = await ownerStart(h);
          h.wakes.length = 0;
          h.services.crew.cancel(caller, runId);
          await maintenance(h, 60_000);
          expect(h.wakes.filter((w) => w.threadId === ownerContext.threadId)).toHaveLength(0);
          const { store } = h.services;
          const run = store.getCrewRun('default', runId)!;
          expect(run.state).toBe('stopped');
          const row = store.listInput('notice', runInput(runId))[0]!;
          expect(row.value).toMatchObject({ diagnosis: { cause: 'terminal_stopped' } });
          const audit = store.input('audit', 'default', runId, row.key)!;
          // r14 left each snoozed notice without memberIndex and its own due duty.
          for (const id of ['old-a', 'old-b']) {
            const duty = {
              ...row.value.duty!,
              itemId: id,
              eventId: `duty-${id}`,
              closed: false,
              attempts: 1,
              deferredUntil: h.clock.now().getTime() + 86_400_000,
            };
            h.services.crew.input.delivery.save(run, duty);
            store.saveInput({ ...audit, key: id });
            store.saveInput({
              ...row,
              key: id,
              memberIndex: undefined,
              value: { ...row.value, id, duty, version: 2 },
            });
          }
        },
        options,
      );
      await fixture(
        backend,
        async (h) => {
          for (let i = 0; i < 4; i++) await maintenance(h, 86_400_000);
          expect(h.wakes).toHaveLength(0);
          const rows = h.services.store.listInput('notice', runInput(runId));
          expect(rows).toHaveLength(3);
          expect(rows.filter((row) => !row.value.closedAt)).toHaveLength(1);
          expect(
            h.services.store.listInput('duty', { ...runInput(runId), index: 'pending' }),
          ).toHaveLength(0);
          expect(await noticeOf(h, runId, 'terminal_stopped')).toMatchObject({
            delivery: { state: 'closed' },
          });
          const run = h.services.store.getCrewRun('default', runId)!;
          expect(run.state).toBe('stopped');
          // A real, unresolved supervision duty must not be silenced by the notice policy.
          h.services.crew.input.delivery.create(
            run,
            'followup',
            ownerContext.threadId,
            '',
            undefined,
            undefined,
            'legitimate-followup',
          );
          await new Promise(setImmediate);
          expect(h.wakes.map((w) => w.threadId)).toEqual([ownerContext.threadId]);
        },
        options,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const action of ['cancel', 'pause'] as const) {
    it(`${backend}: IR1-01 maintenance preserves a concurrently committed ${action} after lost observation`, () =>
      fixture(
        backend,
        async (h) => {
          const runId = await ownerStart(h);
          await nativePlan(h, runId, [{ id: 'work', description: 'keep exact operator state' }]);
          const worker = member(h, runId, 'worker');
          const task = h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)!;
          const asked = json<Receipt>(
            await native(
              h,
              'crew_input_ask',
              askPayload(runId, revision(h, runId), {
                phase: 'worker',
                taskId: task.id,
                attempt: 0,
              }),
              worker.bbThreadId!,
            ),
          );
          expect(asked.item.state).toBe('waiting_owner');
          const { store } = h.services;
          const peerStore = backend === 'sqlite' ? new SqliteStore(join(h.dir, 'crew.db')) : store;
          const peer = buildServices(
            loadConfig({ AUTH_MODE: 'local' }),
            peerStore,
            h.clock,
            new FakeSpawner(),
            new FakeWaker(),
            new FakeThreadResolver(),
            new FakeProjectResolver(),
            h.authority!.bridge,
          );
          const insert = peerStore.insertMessage.bind(peerStore);
          const transact = store.withCrewTransaction.bind(store);
          const cause = action === 'cancel' ? 'terminal_stopped' : 'manual_pause';
          const expected = action === 'cancel' ? 'stopped' : 'paused';
          let injecting = false;
          let injected = false;
          let lostNotice = 0;
          let injectionError: unknown;
          let committed: CrewRun | undefined;
          let committedRevision = 0;
          let committedTasks: ReturnType<Store['listTasks']> | undefined;
          let committedRoster: ReturnType<Store['listCrewMembers']> | undefined;
          const lostObservation = vi
            .spyOn(peerStore, 'insertMessage')
            .mockImplementation((message) => {
              if (
                injecting &&
                !lostNotice &&
                (message.body as { type?: string }).type === 'crew_input_stall'
              ) {
                lostNotice += 1;
                throw new Error('fixture notice bus insert failed');
              }
              insert(message);
            });
          const seam = vi
            .spyOn(store, 'withCrewTransaction')
            .mockImplementation(
              <T>(
                tenantId: string,
                id: string,
                expectedRevision: number | null,
                body: () => T & (T extends PromiseLike<unknown> ? never : unknown),
              ): T => {
                if (!injected && id === runId) {
                  injected = true;
                  injecting = true;
                  h.clock.advanceMs(51);
                  try {
                    peer.crew[action](caller, runId);
                    committed = peerStore.getCrewRun(caller.tenantId, runId);
                    committedRevision = peerStore.getCrewRevision(caller.tenantId, runId);
                    committedTasks = peerStore.listTasks(runId);
                    committedRoster = peerStore.listCrewMembers(runId);
                    expect(
                      peerStore
                        .listInput('notice', runInput(runId))
                        .some(({ value }) => value.diagnosis.cause === cause),
                    ).toBe(false);
                  } catch (error) {
                    injectionError = error;
                  } finally {
                    injecting = false;
                  }
                }
                return transact<T>(tenantId, id, expectedRevision, body);
              },
            );
          try {
            const calls = h.spawner.requests.length;
            const ordinaryWakes = h.waker.wakes.length;
            await maintenance(h, 23);
            expect(injectionError).toBeUndefined();
            expect(injected).toBe(true);
            expect(lostNotice).toBe(1);
            expect(committed).toMatchObject({
              state: expected,
              summary: action === 'cancel' ? { reason: 'cancelled' } : { manualPause: true },
              updatedAt: h.clock.now().toISOString(),
            });
            expect.soft(store.getCrewRun(caller.tenantId, runId)).toEqual(committed);
            expect.soft(revision(h, runId)).toBe(committedRevision + 1);
            const view = await publicRun(h, runId);
            expect.soft(view.state).toBe(expected);
            expect.soft(view.inputSupervision.phase).toBe(expected);
            expect
              .soft(view.inputSupervision.diagnoses)
              .toContainEqual(expect.objectContaining({ cause }));
            expect.soft(JSON.stringify(view)).not.toContain('PRIVATE_QUESTION_CANARY');
            expect.soft(await noticeOf(h, runId, cause)).toMatchObject({ state: 'open' });
            const privateItem = json<{ items: Receipt[] }>(
              await native(h, 'postbox_input_query', {
                runId,
                itemId: asked.item.itemId,
              }),
            ).items[0]!.item;
            expect(privateItem).toMatchObject(
              action === 'cancel'
                ? { state: 'terminated', holdActive: false }
                : { state: 'waiting_owner', holdActive: true },
            );
            expect(
              store.input('manual', caller.tenantId, runId, 'intent')?.value.paused ?? false,
            ).toBe(action === 'pause');
            expect(
              store
                .listCrewActivity(runId)
                .filter(
                  ({ kind }) => kind === (action === 'cancel' ? 'run_cancelled' : 'run_paused'),
                ),
            ).toHaveLength(1);
            if (action === 'pause') {
              expect(
                h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId),
              ).toBeNull();
            }
            await maintenance(h, 60_000);
            expect(store.listTasks(runId)).toEqual(committedTasks!);
            expect(store.listCrewMembers(runId)).toEqual(committedRoster!);
            expect(h.spawner.requests).toHaveLength(calls);
            expect(h.waker.wakes).toHaveLength(ordinaryWakes);
          } finally {
            seam.mockRestore();
            lostObservation.mockRestore();
            peer.crew.supervision.stopMaintenance();
            await peer.crew.stopReviewRecoveryLoop();
            if (peerStore instanceof SqliteStore && peerStore !== store) peerStore.close();
          }
        },
        { native: true },
      ));
  }

  it(`${backend}: IR1-02 reused settled lane reports durable retry exhaustion across reopen`, async () => {
    class ReusedLaneSpawner extends FakeSpawner {
      workerCalls = 0;
      override spawn(request: Parameters<FakeSpawner['spawn']>[0]) {
        if (request.role === 'worker') {
          this.workerCalls += 1;
          if (this.workerCalls <= 2 || this.workerCalls === 4) {
            this.requests.push(request);
            return Promise.reject(new SpawnFailure('not_started', 'fixture no child', 'EAGAIN'));
          }
        }
        return super.spawn(request);
      }
    }
    const directory = mkdtempSync(join(tmpdir(), 'postbox-030-budget-reopen-'));
    const spawner = new ReusedLaneSpawner();
    const clock = new FakeClock();
    const options = { native: true, directory, store: new MemoryStore(), spawner, clock };
    let runId = '';
    let calls: string[];
    const verify = async (h: Fixture) => {
      expect(spawner.workerCalls).toBe(4);
      expect(budget(h, runId, 'worker')).toBe(2);
      expect(
        spawner.requests
          .filter(({ role }) => role === 'worker')
          .map(({ memberActorId }) => memberActorId),
      ).toEqual(calls);
      expect(launch(h, runId, 'worker')).toMatchObject({
        memberId: calls[3],
        recovery: 0,
        lane: 0,
        state: 'no-start',
        qualified: true,
        token: JSON.stringify([`${runId}:next`, 0]),
      });
      expect(
        h.services.store
          .listInput('launchHistory', runInput(runId))
          .filter(({ value }) => value.role === 'worker')
          .map(({ value }) => [value.memberId, value.recovery, value.state]),
      ).toEqual([
        [calls[0], 0, 'no-start'],
        [calls[1], 1, 'no-start'],
        [calls[2], 2, 'started'],
      ]);
      const { inputSupervision } = await publicRun(h, runId);
      expect
        .soft(inputSupervision.diagnoses)
        .toContainEqual(expect.objectContaining({ cause: 'retry_exhausted' }));
      expect
        .soft(inputSupervision.diagnoses)
        .not.toContainEqual(expect.objectContaining({ cause: 'retry_scheduled' }));
      expect
        .soft(await noticeOf(h, runId, 'retry_exhausted'))
        .toMatchObject({ state: 'open', roleKey: 'worker' });
    };
    try {
      await fixture(
        backend,
        async (h) => {
          expect(
            await native(h, 'postbox_start_crew', {
              brief: 'bounded lifetime budget',
              supervision: 'required',
              workers: 1,
            }),
          ).toEqual(expect.stringContaining('supervision=supervised'));
          runId = h.services.store.listCrewRuns(caller.tenantId)[0]!.id;
          await nativePlan(h, runId, [
            { id: 'first', description: 'first work' },
            { id: 'next', description: 'fresh initial placement', dependsOn: ['first'] },
          ]);
          expect(spawner.workerCalls).toBe(1);
          await maintenance(h, 60_000);
          expect(spawner.workerCalls).toBe(2);
          await maintenance(h, 300_000);
          expect(spawner.workerCalls).toBe(3);
          expect(budget(h, runId, 'worker')).toBe(2);
          const { memberId } = launch(h, runId, 'worker');
          const worker = h.services.store.getCrewMember(caller.tenantId, memberId)!;
          expect(worker.bbThreadId).toBeTruthy();
          expect(h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)?.id).toBe(
            `${runId}:first`,
          );
          expect(
            await native(
              h,
              'crew_report_outcome',
              {
                taskId: `${runId}:first`,
                outcome: 'completed',
                expectedAttempt: 0,
              },
              worker.bbThreadId!,
            ),
          ).toEqual(expect.stringContaining('reported completed'));
          const reviewer = member(h, runId, 'reviewer');
          h.clock.advanceMs(h.services.config.livenessWindowMs + 1);
          await native(h, 'crew_heartbeat', {}, member(h, runId, 'planner').bbThreadId!);
          await native(h, 'crew_heartbeat', {}, reviewer.bbThreadId!);
          expect(h.services.reaper.sweep().deadActors).toContain(worker.id);
          await new Promise(setImmediate);
          expect(h.services.store.getCrewMember(caller.tenantId, worker.id)?.state).toBe('dead');
          expect(
            json(
              await native(
                h,
                'crew_submit_review',
                {
                  taskId: `${runId}:first`,
                  decision: 'SHIP',
                  feedback: 'fixture independent review',
                  expectedAttempt: 0,
                },
                reviewer.bbThreadId!,
              ),
            ),
          ).toMatchObject({ state: 'completed', attempt: 0 });
          calls = spawner.requests
            .filter(({ role }) => role === 'worker')
            .map(({ memberActorId }) => memberActorId);
          expect(new Set(calls).size).toBe(4);
          await verify(h);
        },
        options,
      );
      await fixture(
        backend,
        async (h) => {
          await maintenance(h, 1_000_000);
          await verify(h);
        },
        options,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it(`${backend}: IR1-03 cap request preparation records exact noninvocation across reopen`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'postbox-030-cap-prepare-'));
    const spawner = new FakeSpawner();
    const options = {
      native: true,
      directory,
      store: new MemoryStore(),
      spawner,
      clock: new FakeClock(),
    };
    let runId = '';
    let reviewId = '';
    let retiredPlanner = '';
    const verify = async (h: Fixture) => {
      const { store } = h.services;
      const cap = store
        .listInput('launch', runInput(runId))
        .find(({ value }) => value.token === `cap:${reviewId}`)!.value;
      const dispatch = `${cap.memberId}:${cap.generation}`;
      expect(cap).toMatchObject({
        role: 'planner',
        state: 'no-start',
        qualified: false,
        recovery: 0,
      });
      expect(store.getCrewMember(caller.tenantId, cap.memberId)?.state).toBe('dead');
      expect(store.input('identity', caller.tenantId, runId, cap.memberId)?.value.state).toBe(
        'no-child',
      );
      expect(
        store.getCrewRecord(caller.tenantId, runId, 'review_recovery_dispatch', dispatch),
      ).toMatchObject({
        payload: { type: 'intent', reviewId, memberId: cap.memberId },
      });
      expect
        .soft(
          store.getCrewRecord(
            caller.tenantId,
            runId,
            'review_recovery_dispatch',
            `${dispatch}:settled`,
          ),
        )
        .toMatchObject({
          payload: { type: 'settlement', reviewId, memberId: cap.memberId },
          result: { status: 'failed', invoked: false },
        });
      expect(budget(h, runId, 'planner')).toBe(0);
      expect(
        spawner.requests
          .filter(({ role }) => role === 'planner')
          .map(({ memberActorId }) => memberActorId),
      ).toEqual([retiredPlanner]);
      expect(await publicRun(h, runId)).toMatchObject({
        reviewRecoveries: [{ reviewId, status: 'needs_operator' }],
        inputSupervision: {
          diagnoses: expect.arrayContaining([
            { cause: 'dispatch_not_started', nextAction: 'inspect_launch' },
          ]),
        },
      });
      expect(await noticeOf(h, runId, 'dispatch_not_started')).toMatchObject({
        state: 'open',
        roleKey: 'planner',
      });
    };
    try {
      await fixture(
        backend,
        async (h) => {
          runId = await ownerStart(h);
          const { store } = h.services;
          const run = store.getCrewRun(caller.tenantId, runId)!;
          store.updateCrewRun({ ...run, config: { ...run.config, reviewIterationCap: 1 } });
          await nativePlan(h, runId, [{ id: 'cap', description: 'capped work' }]);
          retiredPlanner = member(h, runId, 'planner').id;
          h.services.crew.handleActorDead(retiredPlanner, caller.tenantId);
          expect(store.getCrewMember(caller.tenantId, retiredPlanner)?.state).toBe('dead');
          const worker = member(h, runId, 'worker');
          const reviewer = member(h, runId, 'reviewer');
          const task = h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)!;
          expect(
            await native(
              h,
              'crew_report_outcome',
              { taskId: task.id, outcome: 'completed', expectedAttempt: 0 },
              worker.bbThreadId!,
            ),
          ).toEqual(expect.stringContaining('reported completed'));
          const crew = h.services.crew as unknown as {
            nativeLaunchRequest(run: CrewRun, member: CrewMember, token: string): unknown;
          };
          const build = crew.nativeLaunchRequest.bind(crew);
          const failure = vi
            .spyOn(crew, 'nativeLaunchRequest')
            .mockImplementation((r, m, token) => {
              if (m.role === 'planner' && token.startsWith('cap:'))
                throw new Error('fixture cap preparation failed');
              return build(r, m, token);
            });
          try {
            expect(
              json(
                await native(
                  h,
                  'crew_submit_review',
                  {
                    taskId: task.id,
                    decision: 'NEEDS_WORK',
                    feedback: 'missing cap check',
                    expectedAttempt: 0,
                  },
                  reviewer.bbThreadId!,
                ),
              ),
            ).toMatchObject({ state: 'needs_human', attempt: 1 });
            reviewId = store
              .listCrewRecords(caller.tenantId, runId)
              .find(({ kind }) => kind === 'review_recovery')!.key;
            expect(failure).toHaveBeenCalledTimes(1);
            expect(failure.mock.calls[0]![2]).toBe(`cap:${reviewId}`);
            await verify(h);
          } finally {
            failure.mockRestore();
          }
        },
        options,
      );
      await fixture(
        backend,
        async (h) => {
          await maintenance(h, 1_000_000);
          await h.services.crew.reconcileReviewRecoveries();
          await verify(h);
        },
        options,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it(`${backend}: IR1-04 live custom worker with incompatible current slot exposes sustained demand`, () =>
    fixture(
      backend,
      async (h) => {
        const { store, crewRoles } = h.services;
        const docs = {
          ...crewRoles.get(caller.tenantId, 'worker'),
          key: 'docs',
          label: 'Docs',
          tags: [],
        };
        crewRoles.upsert(caller.tenantId, docs);
        expect(
          await native(h, 'postbox_start_crew', {
            brief: 'custom role demand',
            supervision: 'required',
            workers: 1,
          }),
        ).toEqual(expect.stringContaining('supervision=supervised'));
        const runId = store.listCrewRuns(caller.tenantId)[0]!.id;
        const first = `${runId}:a`;
        const sibling = `${runId}:b`;
        await nativePlan(h, runId, [
          { id: 'a', description: 'first task', role: 'docs' },
          { id: 'b', description: 'independent ready task', role: 'docs' },
        ]);
        const frozen = store.getCrewRun(caller.tenantId, runId)!.config;
        const worker = member(h, runId, 'docs');
        const workerCaller = { ...caller, actorId: worker.id };
        expect(h.services.crew.claimTask(workerCaller, runId)?.id).toBe(first);
        const demand = () => store.input('demand', caller.tenantId, runId, 'docs')?.value;
        const missing = 'worker_demand';
        await maintenance(h, 300_000);
        expect(demand()?.signature ?? '').toBe('');
        expect(await noticeOf(h, runId, missing)).toBeUndefined();
        expect(
          await native(
            h,
            'crew_report_outcome',
            { taskId: first, outcome: 'completed', expectedAttempt: 0 },
            worker.bbThreadId!,
          ),
        ).toEqual(expect.stringContaining('reported completed'));
        const changed = { ...docs, kind: 'reviewer' as const };
        crewRoles.upsert(caller.tenantId, changed);
        const claims = () =>
          h.app.inject({
            method: 'POST',
            url: `/v1/crew/runs/${runId}/tasks/claim`,
            headers: { 'x-postbox-actor': worker.id },
          });
        const deniedClaim = await claims();
        expect(deniedClaim.statusCode, deniedClaim.body).toBe(403);
        const since = h.clock.now().getTime();
        await maintenance(h);
        expect.soft(demand()).toMatchObject({ since, signature: expect.stringContaining(sibling) });
        await maintenance(h, 299_999);
        expect(await noticeOf(h, runId, missing)).toBeUndefined();
        await maintenance(h, 1);
        expect(store.getCrewMember(caller.tenantId, worker.id)).toMatchObject({
          state: 'active',
          bbThreadId: worker.bbThreadId,
        });
        expect(store.getTask(caller.tenantId, sibling)).toMatchObject({
          state: 'ready',
          claimedBy: null,
        });
        expect
          .soft((await publicRun(h, runId)).inputSupervision.diagnoses)
          .toContainEqual({ cause: missing, nextAction: 'inspect_worker_capacity' });
        expect
          .soft(await noticeOf(h, runId, missing))
          .toMatchObject({ state: 'open', roleKey: 'docs' });
        expect(crewRoles.get(caller.tenantId, 'docs')).toEqual(changed);
        expect(store.getCrewRun(caller.tenantId, runId)!.config).toEqual(frozen);
        crewRoles.upsert(caller.tenantId, docs);
        await maintenance(h);
        expect
          .soft(await noticeOf(h, runId, missing))
          .toMatchObject({ state: 'closed', roleKey: 'docs' });
        expect(demand()?.signature ?? '').toBe('');
        expect((await publicRun(h, runId)).inputSupervision.diagnoses).not.toContainEqual(
          expect.objectContaining({ cause: missing }),
        );
        const allowedClaim = await claims();
        expect(allowedClaim.statusCode, allowedClaim.body).toBe(200);
        expect(allowedClaim.json()).toMatchObject({ id: sibling });
        expect(store.getTask(caller.tenantId, sibling)).toMatchObject({
          state: 'claimed',
          claimedBy: worker.id,
        });
        expect(
          h.spawner.requests
            .filter(({ role }) => role === 'docs')
            .map(({ memberActorId }) => memberActorId),
        ).toEqual([worker.id]);
        expect(crewRoles.get(caller.tenantId, 'docs')).toEqual(docs);
        expect(store.getCrewRun(caller.tenantId, runId)!.config).toEqual(frozen);
      },
      { native: true },
    ));

  for (const mode of ['active', 'retired', 'pause', 'unknown', 'applied'] as const) {
    it(`${backend}: IR1-05 native pending graph cue targets the current coordinator (${mode})`, () =>
      fixture(
        backend,
        async (h) => {
          const runId = await ownerStart(h);
          await nativePlan(h, runId, [
            { id: 'a', description: 'task requiring a prerequisite' },
            { id: 'b', description: 'sibling keeps run executing' },
          ]);
          const { store } = h.services;
          const planner = member(h, runId, 'planner');
          expect(await native(h, 'crew_heartbeat', {}, planner.bbThreadId!)).toEqual('ok');
          expect(store.getCrewMember(caller.tenantId, planner.id)?.state).toBe('active');
          if (mode !== 'active') h.services.crew.handleActorDead(planner.id, caller.tenantId);
          const worker = member(h, runId, 'worker');
          const task = h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)!;
          expect(task.id).toBe(`${runId}:a`);
          const spawn = h.spawner.spawn.bind(h.spawner);
          const joining = vi.spyOn(h.spawner, 'spawn').mockImplementation(async (request) => {
            if (request.role !== 'planner') return spawn(request);
            if (mode === 'pause') h.services.crew.pause(caller, runId);
            if (mode === 'unknown') {
              h.spawner.requests.push(request);
              return { bbThreadId: null };
            }
            return spawn(request);
          });
          let applied: ReturnType<Fixture['services']['crew']['amendGraph']> | undefined;
          const unsubscribe = h.services.crew.onActivity(() => {
            if (mode !== 'applied' || applied) return;
            const next = store
              .listCrewMembers(runId)
              .find((row) => row.role === 'planner' && row.id !== planner.id && row.bbThreadId);
            if (!next) return;
            unsubscribe();
            const source = store
              .listCrewRecords(caller.tenantId, runId)
              .find(({ kind }) => kind === 'request')!;
            applied = h.services.crew.amendGraph(
              { ...caller, actorId: next.id },
              runId,
              graphAmendment(
                'apply-at-join',
                source.key,
                revision(h, runId),
                task.id,
                `${runId}:generated`,
              ),
            );
            void applied.catch(() => {});
          });
          try {
            expect(
              await native(
                h,
                'crew_report_outcome',
                {
                  taskId: task.id,
                  outcome: 'failed',
                  expectedAttempt: 0,
                  blocker: {
                    kind: 'technical_dependency',
                    reason: 'requires generated prerequisite',
                    evidence: ['fixture reproduction'],
                    references: ['fixture source'],
                  },
                },
                worker.bbThreadId!,
              ),
            ).toEqual(expect.stringContaining('reported failed'));
            const requests = store.listCrewRecords(caller.tenantId, runId);
            const blocker = requests.find(({ kind }) => kind === 'blocker')!;
            expect(requests.find(({ kind }) => kind === 'request')).toMatchObject({
              key: blocker.key,
              payload: { blockerId: blocker.key, requester: worker.id, source: 'worker' },
            });
            expect(blocker.payload).toMatchObject({
              taskId: task.id,
              attempt: 0,
              reporter: worker.id,
              kind: 'technical_dependency',
            });
            const view = await publicRun(h, runId);
            const plannerCalls = h.spawner.requests.filter(({ role }) => role === 'planner');
            const cue = h.waker.wakes.filter(({ reason }) =>
              reason.includes('A dependency change request is pending'),
            );
            expect(plannerCalls).toHaveLength(mode === 'active' ? 1 : 2);
            if (mode === 'pause' || mode === 'unknown' || mode === 'applied') {
              expect(cue).toEqual([]);
              if (mode === 'pause') expect(view.state).toBe('paused');
              if (mode === 'unknown')
                expect(view.inputSupervision.diagnoses).toContainEqual(
                  expect.objectContaining({ cause: 'dispatch_unknown' }),
                );
              if (mode === 'applied') {
                expect(await applied).toMatchObject({ requestId: blocker.key });
                expect(view.requests).toContainEqual(
                  expect.objectContaining({
                    key: blocker.key,
                    result: expect.objectContaining({ status: 'applied' }),
                  }),
                );
              }
              return;
            }
            expect(view.state).toBe('executing');
            expect(view.requests).toContainEqual(
              expect.objectContaining({
                key: blocker.key,
                result: expect.objectContaining({ status: 'pending' }),
              }),
            );
            const current = store.getCrewMember(
              caller.tenantId,
              plannerCalls.at(-1)!.memberActorId,
            )!;
            expect(current.bbThreadId).toBeTruthy();
            expect(
              store.getUniqueCrewMemberByThreadId(caller.tenantId, current.bbThreadId!)?.id,
            ).toBe(current.id);
            expect(cue).toEqual([
              {
                bbThreadId: current.bbThreadId,
                reason: expect.stringContaining(
                  'crew_amend_graph with its id and current revision within its authorized affected tasks',
                ),
              },
            ]);
          } finally {
            unsubscribe();
            joining.mockRestore();
          }
        },
        { native: true },
      ));
  }
}

for (const backend of ['memory', 'sqlite'] as const) {
  for (const cancelOnRelease of [false, true]) {
    it(`${backend}: R3 charged planner veto survives reopen and ${cancelOnRelease ? 'cancel wins before reinvocation' : 'release invokes exactly once'}`, async () => {
      class FirstNoChild extends FakeSpawner {
        override spawn(request: Parameters<FakeSpawner['spawn']>[0]) {
          if (this.requests.length) return super.spawn(request);
          this.requests.push(request);
          return Promise.reject(
            new SpawnFailure('not_started', 'synthetic no-child proof', 'ENOMEM'),
          );
        }
      }
      const directory = mkdtempSync(join(tmpdir(), 'postbox-030-charged-veto-'));
      const spawner = new FirstNoChild();
      const options = {
        native: true,
        directory,
        store: new MemoryStore(),
        spawner,
        clock: new FakeClock(),
      };
      let runId = '';
      let initialMemberId = '';
      let charged!: LaunchRecord;
      const accounting = (h: Fixture, record: LaunchRecord, generation: number) =>
        h.services.store.getCrewRecord(
          caller.tenantId,
          runId,
          'review_recovery_dispatch',
          `${record.memberId}:${generation}:settled`,
        )?.result;
      const assertNoCall = (h: Fixture) => {
        expect(spawner.requests).toHaveLength(1);
        expect(budget(h, runId, 'planner')).toBe(1);
        expect(h.services.store.listTasks(runId)).toEqual([]);
        expect(
          h.services.store
            .listCrewMembers(runId)
            .every(({ state }) => !['active', 'spawning'].includes(state)),
        ).toBe(true);
        expect(h.wakes.some(({ text }) => text.includes('membership'))).toBe(false);
      };
      try {
        await fixture(
          backend,
          async (h) => {
            expect(
              await native(h, 'postbox_start_crew', {
                brief: 'durable charged planner veto',
                supervision: 'required',
              }),
            ).toEqual(expect.stringContaining('retry scheduled'));
            const { store } = h.services;
            runId = store.listCrewRuns(caller.tenantId)[0]!.id;
            const first = launch(h, runId, 'planner');
            initialMemberId = first.memberId;
            expect(first).toMatchObject({
              state: 'no-start',
              qualified: true,
              recovery: 0,
              generation: 1,
            });
            expect(budget(h, runId, 'planner')).toBe(0);
            await maintenance(h, 59_999);
            expect(spawner.requests).toHaveLength(1);
            expect(launch(h, runId, 'planner')).toEqual(first);
            const insert = store.insertCrewMember.bind(store);
            const maxWorkers = h.services.config.maxWorkers;
            let seamError: unknown;
            const hook = vi.spyOn(store, 'insertCrewMember').mockImplementationOnce((member) => {
              insert(member);
              store.afterCommit(() => {
                try {
                  charged = launch(h, runId, 'planner');
                  expect(charged).toMatchObject({
                    token: first.token,
                    lane: first.lane,
                    generation: 1,
                    due: first.failedAt! + 60_000,
                    state: 'reserved',
                    memberId: member.id,
                    recovery: 1,
                  });
                  expect(charged.memberId).not.toBe(first.memberId);
                  expect(budget(h, runId, 'planner')).toBe(1);
                  expect(spawner.requests).toHaveLength(1);
                  expect(store.getCrewMember(caller.tenantId, charged.memberId)?.state).toBe(
                    'spawning',
                  );
                  h.services.config.maxWorkers = 0;
                } catch (error) {
                  seamError = error;
                }
              });
            });
            try {
              await maintenance(h, 1);
            } finally {
              hook.mockRestore();
              h.services.config.maxWorkers = maxWorkers;
            }
            expect(seamError).toBeUndefined();
            expect(charged).toBeDefined();
            expect(launch(h, runId, 'planner')).toEqual({ ...charged, state: 'deferred' });
            expect(accounting(h, charged, 1)).toEqual({ status: 'failed', invoked: false });
            expect(
              store.input('identity', caller.tenantId, runId, charged.memberId)?.value.state,
            ).toBe('no-child');
            // Pending native identity fences owner writes during reservation.
            // Once the capacity veto settles no-child, a native pause can hold it over reopen.
            expect(await native(h, 'postbox_pause_crew', { crewRunId: runId })).toEqual(
              '{"ok":true}',
            );
            assertNoCall(h);
          },
          options,
        );
        await fixture(
          backend,
          async (h) => {
            const { store } = h.services;
            expect(launch(h, runId, 'planner')).toEqual({ ...charged, state: 'deferred' });
            expect((await publicRun(h, runId)).inputSupervision.diagnoses).toEqual(
              expect.arrayContaining([
                { cause: 'dispatch_deferred', nextAction: 'inspect_launch' },
                { cause: 'manual_pause', nextAction: 'inspect_pause' },
              ]),
            );
            await maintenance(h, 600_000);
            assertNoCall(h);
            let released: LaunchRecord | undefined;
            let cancelled: CrewRun | undefined;
            let seamError: unknown;
            const update = store.updateCrewMember.bind(store);
            const hook = vi.spyOn(store, 'updateCrewMember').mockImplementation((member) => {
              update(member);
              if (released || member.id !== charged.memberId || member.state !== 'spawning') return;
              store.afterCommit(() => {
                try {
                  released = launch(h, runId, 'planner');
                  expect(released).toMatchObject({
                    memberId: charged.memberId,
                    token: charged.token,
                    lane: charged.lane,
                    recovery: charged.recovery,
                    due: charged.due,
                    generation: charged.generation + 1,
                    state: 'reserved',
                  });
                  expect(budget(h, runId, 'planner')).toBe(1);
                  expect(spawner.requests).toHaveLength(1);
                  if (cancelOnRelease) {
                    h.services.crew.cancel(caller, runId);
                    cancelled = store.getCrewRun(caller.tenantId, runId);
                  }
                } catch (error) {
                  seamError = error;
                }
              });
            });
            try {
              expect(await native(h, 'postbox_resume_crew', { crewRunId: runId })).toEqual(
                '{"ok":true}',
              );
              await new Promise(setImmediate);
            } finally {
              hook.mockRestore();
            }
            expect(seamError).toBeUndefined();
            expect(released).toBeDefined();
            expect(released!.session).not.toBe(charged.session);
            await maintenance(h, 600_000);
            await maintenance(h);
            expect(budget(h, runId, 'planner')).toBe(1);
            expect(accounting(h, charged, 1)).toEqual({ status: 'failed', invoked: false });
            expect(
              store
                .listInput('launchHistory', runInput(runId))
                .map(({ value }) => [value.recovery, value.generation, value.state]),
            ).toEqual([
              [0, 1, 'no-start'],
              [1, 1, 'deferred'],
              ...(cancelOnRelease ? [[1, 2, 'reserved']] : []),
            ]);
            if (cancelOnRelease) {
              assertNoCall(h);
              expect(cancelled).toMatchObject({
                state: 'stopped',
                summary: { reason: 'cancelled' },
              });
              expect(store.getCrewRun(caller.tenantId, runId)).toEqual(cancelled);
              expect(launch(h, runId, 'planner')).toEqual({ ...released, state: 'withdrawn' });
              expect(accounting(h, charged, 2)).toEqual({ status: 'failed', invoked: false });
              expect(await noticeOf(h, runId, 'terminal_stopped')).toMatchObject({ state: 'open' });
            } else {
              expect(spawner.requests.map(({ memberActorId }) => memberActorId)).toEqual([
                initialMemberId,
                charged.memberId,
              ]);
              expect(launch(h, runId, 'planner')).toEqual({ ...released, state: 'started' });
              expect(accounting(h, charged, 2)).toEqual({ status: 'joined' });
              expect(store.getCrewMember(caller.tenantId, charged.memberId)).toMatchObject({
                bbThreadId: 'fake-thread-1',
                state: 'spawning',
              });
              expect(
                await native(
                  h,
                  'crew_submit_plan',
                  {
                    tasks: [{ id: 'work', description: 'only the released planner may submit' }],
                  },
                  'fake-thread-1',
                ),
              ).toEqual(expect.stringContaining('Plan submitted'));
            }
          },
          options,
        );
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
}

for (const backend of ['memory', 'sqlite'] as const) {
  for (const mode of [
    'retry',
    'reopen',
    'deferred',
    'pause',
    'unknown',
    'applied',
    'cancel',
  ] as const) {
    it(`${backend}: IR2-01 delayed change coordinator gets one current cue (${mode})`, async () => {
      class DelayedCoordinator extends FakeSpawner {
        plannerCalls = 0;
        beforeRetry?: (request: Parameters<FakeSpawner['spawn']>[0]) => 'unknown' | void;
        override spawn(request: Parameters<FakeSpawner['spawn']>[0]) {
          if (request.role === 'planner') {
            this.plannerCalls += 1;
            if (this.plannerCalls === 2) {
              this.requests.push(request);
              return Promise.reject(
                new SpawnFailure('not_started', 'synthetic no-child coordinator', 'EAGAIN'),
              );
            }
            if (this.plannerCalls === 3 && this.beforeRetry?.(request) === 'unknown') {
              this.requests.push(request);
              return Promise.resolve({ bbThreadId: null });
            }
          }
          return super.spawn(request);
        }
      }
      const directory = mkdtempSync(join(tmpdir(), 'postbox-030-delayed-cue-'));
      const spawner = new DelayedCoordinator();
      const options = {
        native: true,
        directory,
        spawner,
        store: new MemoryStore(),
        clock: new FakeClock(),
      };
      let runId = '';
      let retiredThread = '';
      let retiredId = '';
      let requestId = '';
      let charged: LaunchRecord | undefined;
      const cue = (h: Fixture) =>
        h.waker.wakes.filter(({ reason }) =>
          reason.includes('A dependency change request is pending'),
        );
      const retry = async (h: Fixture) => {
        const { store } = h.services;
        spawner.beforeRetry = () => {
          if (mode === 'pause') h.services.crew.pause(caller, runId);
          if (mode === 'cancel') h.services.crew.cancel(caller, runId);
          if (mode === 'unknown') return 'unknown';
        };
        let applying: ReturnType<Fixture['services']['crew']['amendGraph']> | undefined;
        const unsubscribe = h.services.crew.onActivity(() => {
          if (mode !== 'applied' || applying) return;
          const joined = store
            .listCrewMembers(runId)
            .find(
              (m) =>
                m.role === 'planner' && m.id !== retiredId && m.bbThreadId && m.state !== 'dead',
            );
          if (!joined) return;
          applying = h.services.crew.amendGraph(
            { ...caller, actorId: joined.id },
            runId,
            graphAmendment(
              'apply-delayed-cue',
              requestId,
              revision(h, runId),
              `${runId}:a`,
              `${runId}:generated`,
            ),
          );
          void applying.catch(() => {});
        });
        try {
          await maintenance(h, mode === 'deferred' ? 0 : 60_000);
          if (applying) await applying;
          expect(spawner.plannerCalls).toBe(3);
          expect(budget(h, runId, 'planner')).toBe(1);
          expect(cue(h).some((entry) => entry.bbThreadId === retiredThread)).toBe(false);
          if (mode === 'pause' || mode === 'unknown' || mode === 'applied' || mode === 'cancel') {
            expect(cue(h)).toEqual([]);
            const view = await publicRun(h, runId);
            if (mode === 'pause') expect(view.state).toBe('paused');
            if (mode === 'cancel') expect(view.state).toBe('stopped');
            if (mode === 'unknown')
              expect(view.inputSupervision.diagnoses).toContainEqual(
                expect.objectContaining({ cause: 'dispatch_unknown' }),
              );
            if (mode === 'applied')
              expect(view.requests).toContainEqual(
                expect.objectContaining({
                  key: requestId,
                  result: expect.objectContaining({ status: 'applied' }),
                }),
              );
            return;
          }
          const joined = store.getCrewMember(
            caller.tenantId,
            spawner.requests.filter((r) => r.role === 'planner').at(-1)!.memberActorId,
          )!;
          expect(joined.bbThreadId).toBeTruthy();
          expect(store.getUniqueCrewMemberByThreadId(caller.tenantId, joined.bbThreadId!)?.id).toBe(
            joined.id,
          );
          expect(cue(h)).toEqual([
            {
              bbThreadId: joined.bbThreadId,
              reason: expect.stringContaining('crew_amend_graph with its id and current revision'),
            },
          ]);
          if (charged)
            expect(launch(h, runId, 'planner')).toMatchObject({
              memberId: charged.memberId,
              token: charged.token,
              lane: charged.lane,
              recovery: charged.recovery,
              due: charged.due,
              generation: charged.generation + 1,
              state: 'started',
            });
          await maintenance(h, 60_000);
          expect(spawner.plannerCalls).toBe(3);
          expect(cue(h)).toHaveLength(1);
        } finally {
          unsubscribe();
          spawner.beforeRetry = undefined;
        }
      };
      try {
        await fixture(
          backend,
          async (h) => {
            runId = await ownerStart(h);
            await nativePlan(h, runId, [
              { id: 'a', description: 'requires prerequisite' },
              { id: 'b', description: 'independent sibling' },
            ]);
            const planner = member(h, runId, 'planner');
            retiredId = planner.id;
            retiredThread = planner.bbThreadId!;
            h.services.crew.handleActorDead(planner.id, caller.tenantId);
            const worker = member(h, runId, 'worker');
            const task = h.services.crew.claimTask({ ...caller, actorId: worker.id }, runId)!;
            expect(
              await native(
                h,
                'crew_report_outcome',
                {
                  taskId: task.id,
                  outcome: 'failed',
                  expectedAttempt: 0,
                  blocker: {
                    kind: 'technical_dependency',
                    reason: 'delayed prerequisite',
                    evidence: ['fixture'],
                    references: ['source'],
                  },
                },
                worker.bbThreadId!,
              ),
            ).toEqual(expect.stringContaining('reported failed'));
            requestId = h.services.store
              .listCrewRecords(caller.tenantId, runId)
              .find((r) => r.kind === 'request')!.key;
            expect(spawner.plannerCalls).toBe(2);
            expect(cue(h)).toEqual([]);
            if (mode === 'deferred') {
              const { store } = h.services;
              const insert = store.insertCrewMember.bind(store);
              const cap = h.services.config.maxWorkers;
              const hook = vi.spyOn(store, 'insertCrewMember').mockImplementationOnce((m) => {
                insert(m);
                store.afterCommit(() => {
                  charged = launch(h, runId, 'planner');
                  h.services.config.maxWorkers = 0;
                });
              });
              try {
                await maintenance(h, 60_000);
              } finally {
                hook.mockRestore();
                h.services.config.maxWorkers = cap;
              }
              expect(charged?.recovery).toBe(1);
              expect(launch(h, runId, 'planner')).toMatchObject({ state: 'deferred' });
              expect(spawner.plannerCalls).toBe(2);
              expect(cue(h)).toEqual([]);
            }
            if (mode === 'retry') await retry(h);
          },
          options,
        );
        if (mode !== 'retry') await fixture(backend, retry, options);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
}
