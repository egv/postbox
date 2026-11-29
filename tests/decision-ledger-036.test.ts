import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/config';
import { buildOpenApiDocument } from '../src/contracts/openapi';
import { FakeClock } from '../src/domain/clock';
import {
  buildDecisionsDigest,
  decisionAttempt,
  formatDecisionsForReview,
  formatDecisionsMarkdown,
  recordOwnerDecision,
  recordWorkerDecisions,
  validateWorkerDecisions,
} from '../src/domain/decisions';
import type { CrewMember, CrewRun, Task } from '../src/domain/types';
import { buildApp } from '../src/http/app';
import { createMcpServer } from '../src/mcp/server';
import { buildServices } from '../src/services/container';
import { createInputAuthority } from '../src/services/input-authority';
import { FakeProjectResolver } from '../src/services/project-resolver';
import { FakeSpawner } from '../src/services/spawner';
import { MemoryStore } from '../src/store/memory';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';

const tenantId = 'default';
const crewRunId = 'crew';
const taskId = 'crew:work';
const createdAt = '2026-11-27T00:00:00.000Z';
const tactical = { what: 'Use a map', why: 'Keys are unique', alternative: 'Use a list' };

describe('036 decision ledger', () => {
  it('publishes the HTTP ask fields as optional extensions of the 030 request', () => {
    const { components } = buildOpenApiDocument() as {
      components: {
        schemas: Record<string, { properties: Record<string, unknown>; required: string[] }>;
      };
    };
    const request = components.schemas.CrewInput030AskRequest;
    for (const field of [
      'classCRequired',
      'escalationClass',
      'reasonCategory',
      'impactedBoundary',
    ]) {
      expect(request?.properties).toHaveProperty(field);
      expect(request?.required).not.toContain(field);
    }
  });

  it('accepts optional and empty lists, trims fields, and counts Unicode characters', () => {
    expect(validateWorkerDecisions(undefined)).toEqual([]);
    expect(validateWorkerDecisions([])).toEqual([]);
    expect(validateWorkerDecisions([{ ...tactical, what: ` ${'𐐀'.repeat(512)} ` }])).toEqual([
      { ...tactical, what: '𐐀'.repeat(512) },
    ]);
    expect(validateWorkerDecisions(Array.from({ length: 12 }, () => tactical))).toHaveLength(12);
  });

  it('rejects malformed, blank, and oversized entries', () => {
    for (const malformed of [
      null,
      {},
      [null],
      [{ ...tactical, alternative: undefined }],
      [{ ...tactical, what: '   ' }],
      [{ ...tactical, why: 'é'.repeat(513) }],
      Array.from({ length: 13 }, () => tactical),
    ]) {
      expect(() => validateWorkerDecisions(malformed)).toThrow(
        expect.objectContaining({ code: 'INVALID_BODY' }),
      );
    }
  });

  it('publishes the current attempt and retains prior owner rulings and history', () => {
    const context = { id: 'report', tenantId, crewRunId, taskId, decidedBy: 'worker', createdAt };
    const previous = recordWorkerDecisions({ ...context, attempt: 0 }, [tactical]);
    const current = recordWorkerDecisions({ ...context, attempt: 1 }, [
      { ...tactical, what: 'Use an index' },
    ]);
    const ruling = recordOwnerDecision(
      { ...context, id: 'reply', attempt: 0, decidedBy: 'owner' },
      {
        question: 'Which output contract applies?',
        choice: 'Keep A',
        rationale: 'Existing client',
      },
    );
    const history = [...previous, ruling, ...current];
    const digest = buildDecisionsDigest([{ id: taskId, attempt: 1 }], history);

    expect(history.map(decisionAttempt)).toEqual([0, 0, 1]);
    expect(digest).toEqual([ruling, ...current]);
    expect(buildDecisionsDigest([{ id: taskId, attempt: 2 }], history)).toEqual([ruling]);
    expect(formatDecisionsMarkdown(digest)).toBe(
      '## Decisions\n\n- [work · C] Keep A — Existing client\n' +
        '- [work · B] Use an index — Keys are unique (alt: Use a list)',
    );
    expect(formatDecisionsForReview(digest)).toMatch(/Class B.*Class C.*spec.*P1\/P2/);
    expect(formatDecisionsForReview(digest)).toContain('Keep A');
  });
});

it.each(['http', 'mcp'] as const)(
  'persists worker decisions and projects review and rework context over %s',
  async (transport) => {
    const store = new SqliteStore(':memory:');
    const services = buildServices(
      loadConfig({ AUTH_MODE: 'local' }),
      store,
      new FakeClock(),
      new FakeSpawner(),
      undefined,
      undefined,
      new FakeProjectResolver(),
    );
    const app = buildApp(services);
    const crew = services.crew;
    const owner = { tenantId, actorId: 'operator' };
    const client = new Client({ name: '036-ledger', version: '1.0.0' });
    try {
      const run = await crew.start(owner, {
        brief: 'Implement an index',
        workingContext: { repoPath: process.cwd() },
      });
      const member = (role: string) => ({
        ...owner,
        actorId: store.listCrewMembers(run.id).find((entry) => entry.role === role)!.id,
      });
      await crew.submitPlan(member('planner'), run.id, [
        { id: 'work', description: 'Use a lookup table' },
      ]);
      const task = crew.claimTask(member('worker'), run.id)!;
      const worker = member('worker');
      const route = `/v1/crew/runs/${run.id}`;
      if (transport === 'mcp') {
        const server = createMcpServer(services, worker);
        const [a, b] = InMemoryTransport.createLinkedPair();
        await server.connect(b);
        await client.connect(a);
      }
      async function call(
        method: 'GET' | 'POST',
        path: string,
        tool: string,
        payload?: Record<string, unknown>,
      ) {
        if (transport === 'http') {
          const response = await app.inject({
            method,
            url: route + path,
            payload,
            headers: { 'x-postbox-actor': worker.actorId },
          });
          return { ok: response.statusCode === 200, body: response.json() as unknown };
        }
        const response = await client.callTool({
          name: `postbox_crew_${tool}`,
          arguments: {
            crewRunId: run.id,
            ...(tool === 'report_outcome' ? { taskId: task.id } : {}),
            ...payload,
          },
        });
        return {
          ok: !response.isError,
          body: JSON.parse((response.content as Array<{ text: string }>)[0]!.text) as unknown,
        };
      }
      const outcomePath = `/tasks/${encodeURIComponent(task.id)}/outcome`;
      const blocked = await call('POST', outcomePath, 'report_outcome', {
        outcome: 'failed',
        expectedAttempt: 0,
        blocker: {
          kind: 'owner_decision',
          reason: 'Choose a variable name',
          evidence: [],
          references: [],
          escalationClass: 'B',
          reasonCategory: 'spec_contradiction',
        },
      });
      expect(blocked.body).toMatchObject({
        code: 'INVALID_BODY',
        message: expect.stringContaining('CLASS_B_AUTONOMOUS_REQUIRED'),
      });
      const invalid = await call('POST', outcomePath, 'report_outcome', {
        outcome: 'completed',
        expectedAttempt: 0,
        decisions: [{ ...tactical, why: '   ' }],
      });
      expect(invalid.ok).toBe(false);
      expect(store.listTaskDecisions(tenantId, run.id)).toEqual([]);
      expect(
        (
          await call('POST', outcomePath, 'report_outcome', {
            outcome: 'completed',
            expectedAttempt: 0,
            decisions: [{ ...tactical, what: '  Use a map  ' }],
          })
        ).ok,
      ).toBe(true);
      const stored = store.listTaskDecisions(tenantId, run.id);
      expect(stored).toEqual([
        expect.objectContaining({
          decisionClass: 'B',
          taskId: task.id,
          choice: tactical.what,
          decidedBy: worker.actorId,
        }),
      ]);
      expect(stored.map(decisionAttempt)).toEqual([0]);
      expect((await call('GET', '', 'status')).body).toMatchObject({
        decisionsDigest: stored,
        decisionsMarkdown: expect.stringContaining('## Decisions'),
        tasks: [
          { taskDecisions: stored, decisionContext: expect.stringMatching(/Class B.*P1\/P2/) },
        ],
      });
      await crew.submitReview(
        member('reviewer'),
        run.id,
        task.id,
        'NEEDS_WORK',
        'Fix the empty lookup',
      );
      expect((await call('POST', '/tasks/claim', 'claim_task')).body).toMatchObject({
        attempt: 1,
        decisions: stored,
        description: expect.stringContaining('Use a map'),
      });
    } finally {
      await client.close();
      await crew.stopReviewRecoveryLoop();
      await app.close();
      store.close();
    }
  },
);

it('records one owner ruling for each authorized task and replays without duplicating it', async () => {
  const store = new MemoryStore();
  const services = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    new FakeClock(),
    new FakeSpawner(),
    undefined,
    undefined,
    new FakeProjectResolver(),
  );
  const crew = services.crew;
  const owner = { tenantId, actorId: 'operator' };
  try {
    const run = await crew.start(owner, {
      brief: 'Agree on response scope',
      workingContext: { repoPath: process.cwd() },
    });
    const planner = {
      ...owner,
      actorId: store.listCrewMembers(run.id).find((entry) => entry.role === 'planner')!.id,
    };
    await crew.submitPlan(planner, run.id, [
      { id: 'work', description: 'Return an existing registration' },
    ]);
    const affectedTaskIds = [`${run.id}:work`];
    await crew.requestChange(planner, run.id, {
      key: 'change',
      affectedTaskIds,
      scopeRationale: 'Existing clients',
      reason: 'Which contract applies?',
      references: [],
      evidence: [],
      requiresDecision: true,
    });
    const decision = {
      key: 'decision',
      expectedRevision: store.getCrewRevision(tenantId, run.id),
      affectedTaskIds,
      decision: 'authorize',
      guidance: 'Keep the existing response.',
    } as const;
    const result = await crew.decideChange(owner, run.id, 'change', decision);
    expect(await crew.decideChange(owner, run.id, 'change', decision)).toEqual(result);
    expect(store.listTaskDecisions(tenantId, run.id)).toEqual([
      expect.objectContaining({
        taskId: affectedTaskIds[0],
        decisionClass: 'C',
        decidedBy: owner.actorId,
        choice: decision.guidance,
      }),
    ]);
  } finally {
    await crew.stopReviewRecoveryLoop();
    store.close();
  }
});

describe.each(['memory', 'sqlite'] as const)('036 supervised input on %s', (backend) => {
  async function fixture(runTest: (fixture: ReturnType<typeof setup>) => Promise<void>) {
    const parts = setup();
    try {
      await runTest(parts);
    } finally {
      parts.authority.close();
      parts.services.crew.supervision.stopMaintenance();
      await parts.services.crew.stopReviewRecoveryLoop();
      await parts.app.close();
      if (parts.store instanceof SqliteStore) parts.store.close();
    }
  }

  function setup() {
    const store = backend === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
    const clock = new FakeClock(new Date(createdAt));
    const authority = createInputAuthority(store, clock, async () => undefined);
    const services = buildServices(
      loadConfig({ AUTH_MODE: 'local' }),
      store,
      clock,
      new FakeSpawner(),
      undefined,
      undefined,
      undefined,
      authority.bridge,
    );
    const app = buildApp(services);
    const projectId = 'project';
    const worker = {
      id: 'worker',
      tenantId,
      crewRunId,
      role: 'worker',
      bbThreadId: 'thr_worker',
      state: 'active',
      lastHeartbeatAt: createdAt,
      currentActivity: null,
      createdAt,
    } satisfies CrewMember;
    const crew = {
      id: crewRunId,
      tenantId,
      brief: 'Keep the existing client contract',
      workingContext: { repoPath: process.cwd(), bbProject: projectId, isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3, models: {} },
      state: 'executing',
      summary: null,
      createdAt,
      updatedAt: createdAt,
    } satisfies CrewRun;
    const task = {
      id: taskId,
      tenantId,
      crewRunId,
      description: 'Implement client contract',
      dependsOn: [],
      state: 'claimed',
      claimedBy: worker.id,
      attempt: 2,
      createdAt,
      updatedAt: createdAt,
    } satisfies Task;
    store.insertCrewRun(crew);
    store.insertCrewMember(worker);
    store.insertTask(task);
    services.crew.input.bindOriginal(crew, {
      tenantId,
      actorId: 'postbox-supervisor:thr_owner',
      threadId: 'thr_owner',
      projectId,
    });
    services.crew.input.settleIdentity(crew, worker, worker.bbThreadId);
    const revision = () => store.getCrewRevision(tenantId, crewRunId);
    const context = (threadId: string) => ({
      threadId,
      projectId,
      signal: new AbortController().signal,
    });
    const ask = {
      runId: crewRunId,
      key: 'ask',
      expectedRevision: revision(),
      scope: { phase: 'worker', taskId, attempt: task.attempt },
      category: 'owner_decision',
      question: 'Which client contract applies?',
      references: ['FR-003'],
    };
    async function post(operation: 'ask' | 'reply', payload: Record<string, unknown>) {
      const audience = operation === 'ask' ? 'member' : 'owner';
      const registration = authority.register(
        context(operation === 'ask' ? worker.bbThreadId : 'thr_owner'),
        audience,
        operation,
      );
      try {
        return await app.inject({
          method: 'POST',
          url: `/v1/crew/input/${operation}`,
          headers: {
            'x-postbox-actor': registration.actorId,
            [operation === 'ask' ? 'x-postbox-member-proof' : 'x-postbox-supervisor-proof']:
              registration.proof,
          },
          payload,
        });
      } finally {
        registration.close();
      }
    }
    return { app, ask, authority, context, post, revision, services, store, worker };
  }

  it('rejects invalid Class C markers without creating a hold and accepts legacy asks', () =>
    fixture(async ({ ask, post, revision }) => {
      for (const escalation of [
        { classCRequired: true },
        { classCRequired: true, escalationClass: 'C' },
        { classCRequired: true, escalationClass: 'C', reasonCategory: 'style' },
        { escalationClass: 'B', reasonCategory: 'spec_contradiction' },
        { escalationClass: 'A', reasonCategory: 'spec_contradiction' },
        { escalationClass: 'C' },
        { escalationClass: 'C', reasonCategory: 'style' },
        { reasonCategory: 'spec_contradiction' },
      ]) {
        const result = await post('ask', { ...ask, ...escalation });
        expect(result.statusCode, result.body).toBe(400);
        expect(result.json()).toMatchObject({
          code: 'INVALID_BODY',
          message: expect.stringMatching(/CLASS_B_AUTONOMOUS_REQUIRED.*Class B.*decisions/),
        });
      }
      expect(revision()).toBe(ask.expectedRevision);
      const accepted = await post('ask', ask);
      expect(accepted.statusCode, accepted.body).toBe(200);
    }));

  it('publishes optional escalation fields and applies the same guard on MCP', () =>
    fixture(async ({ ask, authority, context, services, worker }) => {
      const registration = authority.register(context(worker.bbThreadId), 'member', 'ask');
      const server = createMcpServer(services, {
        actorId: registration.actorId,
        memberProof: registration.proof,
        tenantId,
      });
      const client = new Client({ name: '036-input-fixture', version: '1.0.0' });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide);
      await client.connect(clientSide);
      try {
        const name = 'postbox_crew_input_ask';
        const catalog = await client.listTools();
        const contract = catalog.tools.find((tool) => tool.name === name)?.inputSchema;
        expect(contract?.properties).toHaveProperty('reasonCategory');
        expect(contract?.properties).toHaveProperty('classCRequired.type', 'boolean');
        expect(contract?.required).not.toContain('classCRequired');
        expect(contract?.required).not.toContain('escalationClass');
        const rejected = await client.callTool({
          name,
          arguments: { ...ask, classCRequired: true },
        });
        expect(rejected).toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining('CLASS_B_AUTONOMOUS_REQUIRED') }],
        });
        const accepted = await client.callTool({
          name,
          arguments: {
            ...ask,
            classCRequired: true,
            escalationClass: 'C',
            reasonCategory: 'spec_contradiction',
          },
        });
        expect(accepted.isError).toBeFalsy();
      } finally {
        await client.close();
        await server.close();
        registration.close();
      }
    }));

  it('records guidance and evidence once, with scope and authenticated supervisor identity', () =>
    fixture(async ({ ask, post, store }) => {
      const accepted = await post('ask', {
        ...ask,
        classCRequired: true,
        escalationClass: 'C',
        reasonCategory: 'class_a_boundary_change',
        impactedBoundary: 'FR-003 response contract',
      });
      expect(accepted.statusCode, accepted.body).toBe(200);
      const { revision, item } = accepted.json<{
        revision: number;
        item: { itemId: string; version: number };
      }>();
      const reply = {
        runId: crewRunId,
        key: 'reply',
        itemId: item.itemId,
        expectedVersion: item.version,
        expectedRevision: revision,
        disposition: 'guidance',
        text: 'Keep response A',
        evidence: ['FR-003', 'Client integration tests'],
      };
      const response = await post('reply', reply);
      expect(response.statusCode, response.body).toBe(200);
      const replay = await post('reply', reply);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json()).toEqual(response.json());
      const ledger = store.listTaskDecisions(tenantId, crewRunId);
      expect(ledger).toEqual([
        expect.objectContaining({
          taskId,
          decisionClass: 'C',
          question: ask.question,
          choice: reply.text,
          rationale: reply.evidence.join('\n'),
          decidedBy: 'postbox-supervisor:thr_owner',
        }),
      ]);
      expect(ledger.map(decisionAttempt)).toEqual([ask.scope.attempt]);
    }));
});
