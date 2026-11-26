import { afterEach, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { makeHarness, type TestHarness } from '../helpers';
import { hashToken, resolveAuth } from '../../src/http/auth';
import { createMcpServer } from '../../src/mcp/server';
import { callTool, callToolExpectError } from './harness';
import { registerCrewTools } from '../../bb-plugin-postbox/crew-tools';

let h: TestHarness;
const clients: Client[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const client of clients.splice(0)) await client.close();
  await h?.app.close();
});

async function fixture() {
  h = await makeHarness({ authMode: 'multi' });
  const operator = h.services.credentials.provision('default', 'Synthetic operator', 'human');
  const caller = (actorId: string) => ({ tenantId: 'default', actorId });
  const run = await h.services.crew.start(caller(operator.actorId), {
    brief: 'Authenticated synthetic roles',
    workingContext: { repoPath: '/tmp/postbox-024-auth' },
    config: { workerConcurrency: 2 },
  });
  const live = (role: string) =>
    h.services.store
      .listCrewMembers(run.id)
      .find((m) => m.role === role && m.state !== 'finished' && m.state !== 'dead')!;
  await h.services.crew.submitPlan(caller(live('planner').id), run.id, [
    { id: 'a', description: 'Original' },
    { id: 'b', description: 'Independent' },
  ]);
  const worker = live('worker');
  const task = h.services.crew.claimTask(caller(worker.id), run.id)!;
  await h.services.crew.reportOutcome(caller(worker.id), run.id, task.id, 'failed', {
    kind: 'technical_dependency',
    reason: 'Missing design',
    references: ['synthetic issue'],
    evidence: ['synthetic RED'],
  });
  const planner = live('planner');
  const reviewer = live('reviewer');
  function tokenFor(actorId: string) {
    const token = `synthetic-member-${actorId}`;
    h.services.store.insertCredential({
      id: `credential-${actorId}`,
      tenantId: 'default',
      actorId,
      tokenHash: hashToken(token),
      createdAt: h.clock.now().toISOString(),
      revokedAt: null,
    });
    return token;
  }
  const plannerToken = tokenFor(planner.id),
    workerToken = tokenFor(worker.id),
    reviewerToken = tokenFor(reviewer.id);
  async function mcp(token: string, spoofed: string) {
    // The real MCP server receives the same credential-verified context used by
    // HTTP; the linked SDK transports exercise actual tool/error serialization.
    const context = resolveAuth(h.services, {
      headers: { authorization: `Bearer ${token}`, 'x-postbox-actor': spoofed },
    } as unknown as FastifyRequest);
    const server = createMcpServer(h.services, context);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'multi-auth-fixture', version: '0.0.0' });
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }
  return {
    run,
    operator,
    worker,
    planner,
    reviewer,
    plannerToken,
    workerToken,
    reviewerToken,
    task,
    mcp,
  };
}

it('shared-bearer native member and supervisor tools fail closed before networking', async () => {
  const f = await fixture();
  type Tool = { execute(params: unknown, ctx: { threadId: string }): Promise<unknown> };
  const tools = new Map<string, Tool>();
  const fetcher = vi.fn(
    async (
      url: string,
      options: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      const response = await h.app.inject({
        method: (options.method ?? 'GET') as 'GET' | 'POST',
        url: new URL(url).pathname,
        headers: options.headers,
        ...(options.body === undefined ? {} : { payload: options.body }),
      });
      return new Response(response.body, { status: response.statusCode });
    },
  );
  vi.stubGlobal('fetch', fetcher);
  const before = h.services.store.getCrewRevision('default', f.run.id);
  for (const token of [f.operator.token, f.workerToken]) {
    registerCrewTools(
      {
        agents: { registerTool: (tool: Tool & { name: string }) => tools.set(tool.name, tool) },
        log: { info() {} },
      } as unknown as Parameters<typeof registerCrewTools>[0],
      { baseUrl: 'http://synthetic', token },
    );
    for (const [name, tool] of tools) {
      if (name === 'postbox_start_crew') continue;
      for (const member of [f.planner, f.worker, f.reviewer]) {
        fetcher.mockClear();
        const result = await tool.execute({}, { threadId: member.bbThreadId! });
        expect(result).toMatchObject({ isError: true });
        expect(JSON.stringify(result)).toContain('credential');
        expect(fetcher, name).not.toHaveBeenCalled();
      }
    }
  }
  expect([...tools.keys()].sort()).toEqual(
    [
      'crew_amend_graph',
      'crew_claim_task',
      'crew_heartbeat',
      'crew_recover_review',
      'crew_release',
      'crew_report_outcome',
      'crew_request_change',
      'crew_reserve',
      'crew_status',
      'crew_storage_acquire',
      'crew_storage_pin',
      'crew_storage_release',
      'crew_submit_plan',
      'crew_submit_review',
      'postbox_advance_handoff',
      'postbox_link_handoff',
      'postbox_resolve_followup',
      'postbox_start_crew',
      'postbox_supervision',
      'crew_input_ack_reply',
      'crew_input_ask',
      'crew_input_continue',
      'crew_input_query',
      'postbox_input_adopt',
      'postbox_input_defer',
      'postbox_input_query',
      'postbox_input_reply',
      'postbox_pause_crew',
      'postbox_resume_crew',
    ].sort(),
  );
  expect(h.services.store.getCrewRevision('default', f.run.id)).toBe(before);
});

it('actual multi-auth HTTP/MCP preserve planner attribution and worker/reviewer separation despite actor headers', async () => {
  const f = await fixture();
  const headers = (token: string, spoofed: string) => ({
    authorization: `Bearer ${token}`,
    'x-postbox-actor': spoofed,
  });
  const request = await h.app.inject({
    method: 'POST',
    url: `/v1/crew/runs/${f.run.id}/change-requests`,
    headers: headers(f.plannerToken, f.operator.actorId),
    payload: {
      key: 'planner-request',
      affectedTaskIds: [`${f.run.id}:b`],
      scopeRationale: 'Same authorized scope',
      reason: 'Planner request',
      references: [],
      evidence: [],
      requiresDecision: false,
      assessment: { inScope: true, rationale: 'Same scope' },
    },
  });
  expect(request.statusCode).toBe(200);
  expect(
    h.services.store.getCrewRecord('default', f.run.id, 'request', 'planner-request')!.payload,
  ).toMatchObject({ requester: f.planner.id, source: 'planner' });
  const requestId = h.services.crew
    .getRunDetail({ tenantId: 'default', actorId: f.operator.actorId }, f.run.id)
    .requests.find((record) => record.payload.blockerId)!.key;
  const patch = {
    crewRunId: f.run.id,
    key: 'accepted-patch',
    requestId,
    expectedRevision: h.services.store.getCrewRevision('default', f.run.id),
    assessment: { inScope: true, rationale: 'Same scope' },
    tasks: [{ id: `${f.run.id}:design`, description: 'Design prerequisite' }],
    edges: [{ taskId: f.task.id, dependsOn: `${f.run.id}:design` }],
  };
  const worker = await f.mcp(f.workerToken, f.planner.id);
  expect(await callToolExpectError(worker, 'postbox_crew_amend_graph', patch)).toMatchObject({
    code: 'FORBIDDEN',
  });
  const planner = await f.mcp(f.plannerToken, f.operator.actorId);
  await callTool(planner, 'postbox_crew_amend_graph', patch);
  expect(
    h.services.store.getCrewRecord('default', f.run.id, 'amendment', 'accepted-patch')!.payload,
  ).toMatchObject({ planner: f.planner.id, applier: f.planner.id });
  const ownerPatch = await h.app.inject({
    method: 'POST',
    url: `/v1/crew/runs/${f.run.id}/amendments`,
    headers: headers(f.operator.token, f.planner.id),
    payload: { ...patch, crewRunId: undefined, key: 'operator-cannot-spoof-planner' },
  });
  expect(ownerPatch.statusCode).toBe(403);
  const plannedClaim = await h.app.inject({
    method: 'POST',
    url: `/v1/crew/runs/${f.run.id}/tasks/claim`,
    headers: headers(f.plannerToken, f.worker.id),
  });
  expect(plannedClaim.statusCode).toBe(403);
  const claimed = await h.app.inject({
    method: 'POST',
    url: `/v1/crew/runs/${f.run.id}/tasks/claim`,
    headers: headers(f.workerToken, f.planner.id),
  });
  expect(claimed.statusCode).toBe(200);
  const task = claimed.json() as { id: string; attempt: number };
  const completed = await h.app.inject({
    method: 'POST',
    url: `/v1/crew/runs/${f.run.id}/tasks/${encodeURIComponent(task.id)}/outcome`,
    headers: headers(f.workerToken, f.reviewer.id),
    payload: { outcome: 'completed', expectedAttempt: task.attempt },
  });
  expect(completed.statusCode).toBe(200);
  expect(
    await callToolExpectError(worker, 'postbox_crew_submit_review', {
      crewRunId: f.run.id,
      taskId: task.id,
      decision: 'SHIP',
      feedback: 'cannot self review',
      expectedAttempt: task.attempt,
    }),
  ).toMatchObject({ code: 'FORBIDDEN' });
  const reviewer = await f.mcp(f.reviewerToken, f.worker.id);
  await callTool(reviewer, 'postbox_crew_submit_review', {
    crewRunId: f.run.id,
    taskId: task.id,
    decision: 'SHIP',
    feedback: 'independent review',
    expectedAttempt: task.attempt,
  });
  expect(h.services.store.listReviewsForTask(task.id)).toMatchObject([
    { decision: 'SHIP', attempt: task.attempt },
  ]);
});
