import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Value } from '@sinclair/typebox/value';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createPoolBridge } from '../src/cli/pool-mcp';
import { poolInviteContract } from '../src/contracts/runner-pool';
import { compileCheck, conforms } from '../src/contracts/validation';
import { createPoolJoinTools, registerPoolJoinRoutes } from '../src/http/routes/pool-join';
import type { Services } from '../src/services/container';
import type { PoolInvitesService } from '../src/services/pool-invites';
import { inProcessApp } from './helpers/in-process-fetch';

const authority = {
  requestId: 'failure-request',
  scopeId: 'scope',
  runId: 'run',
  sessionId: 'session',
  generation: 1,
  assignmentId: 'assignment',
  processInstanceId: 'process',
  token: 't'.repeat(43),
  localCessationConfirmed: true,
  failureClass: 'execution_rejected',
};
const review = {
  kind: 'review',
  taskId: 'task',
  attempt: 0,
  sourceDigest: 'a'.repeat(64),
  checksDigest: 'b'.repeat(64),
};
const qa = { kind: 'qa', qaAttempt: 0, reviewedIntegrationSha: 'c'.repeat(40) };
const result = {
  assignmentId: authority.assignmentId,
  requestId: authority.requestId,
  replacementInvitationMessageId: 'replacement',
  retryCost: 0,
  failureClass: authority.failureClass,
  ...review,
};

describe('assignment failure pool contract', () => {
  it('requires exact authority, local cessation, bounded classification, and one target', () => {
    const schema = poolInviteContract.assignmentFailure.inputSchema;
    const check = (input: unknown, valid: boolean) => {
      expect(conforms(schema, input), 'JSON Schema').toBe(valid);
      expect(Value.Check(schema, input), 'TypeBox').toBe(valid);
      expect(compileCheck(schema)(input), 'compiled TypeBox').toBe(valid);
    };
    for (const target of [review, qa]) {
      const input = { ...authority, ...target };
      check(input, true);
      for (const field of Object.keys(input)) {
        const incomplete: Record<string, unknown> = { ...input };
        delete incomplete[field];
        check(incomplete, false);
      }
      for (const overrides of [
        { localCessationConfirmed: false },
        { localCessationConfirmed: 'true' },
        { failureClass: 'provider_quota' },
        { failureClass: 'x'.repeat(129) },
        { failureClass: '' },
        { generation: -1 },
        { requestId: '' },
        { requestId: 'x'.repeat(129) },
        { token: 'wrong' },
        { kind: 'work' },
        { kind: 'planning' },
        { planningAttempt: 0 },
        { provider: 'codex' },
        { resetsAt: '2026-12-29T00:00:00.000Z' },
        { rawError: 'unbounded provider output' },
      ])
        check({ ...input, ...overrides }, false);
      for (const failureClass of ['execution_rejected', 'invalid_result', 'workspace_unavailable'])
        check({ ...input, failureClass }, true);
      check({ ...input, contractVersion: '1.0', correlationId: 'correlation' }, true);
    }
    check({ ...authority, ...review, ...qa }, false);
    check({ ...authority, ...qa, ...review }, false);
    check({ ...authority, ...review, sourceDigest: 'not-a-digest' }, false);
    check({ ...authority, ...qa, reviewedIntegrationSha: 'not-a-sha' }, false);
  });

  it('binds the replay result to the original request and replacement target', () => {
    const schema = poolInviteContract.assignmentFailure.outputSchema;
    expect(Value.Check(schema, result)).toBe(true);
    const qaResult = {
      assignmentId: authority.assignmentId,
      requestId: authority.requestId,
      replacementInvitationMessageId: 'qa-replacement',
      retryCost: 0,
      failureClass: authority.failureClass,
      ...qa,
    };
    expect(Value.Check(schema, qaResult)).toBe(true);
    expect(Value.Check(schema, { ...result, retryCost: 1 })).toBe(false);
    expect(Value.Check(schema, { ...result, quota: {} })).toBe(false);
    expect(Value.Check(schema, { ...result, ...qa })).toBe(false);
  });
});

it('forwards assignment failures through HTTP, coordinator MCP, and the pool MCP bridge without a listener', async () => {
  const root = await mkdtemp(join(tmpdir(), 'assignment-failure-transport-'));
  const credentialFile = join(root, 'credential');
  await writeFile(credentialFile, 'contributor-token', { mode: 0o600 });
  const input = { ...authority, ...review };
  const reportAssignmentFailure = vi.fn(() => result);
  const service = { reportAssignmentFailure } as unknown as PoolInvitesService;
  const app = Fastify();
  registerPoolJoinRoutes(app, service);
  const route = inProcessApp(app);
  const server = createPoolBridge(new URL(route.origin), credentialFile);
  const client = new Client({ name: 'assignment-failure-test', version: '1.0' });
  try {
    const contract = poolInviteContract.assignmentFailure;
    const response = await app.inject({
      method: 'POST',
      url: contract.path,
      headers: { authorization: 'Bearer contributor-token' },
      payload: input,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual(result);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(reportAssignmentFailure).toHaveBeenLastCalledWith('contributor-token', input);

    const tool = createPoolJoinTools(service).find(({ name }) => name === contract.tool)!;
    expect(tool.inputSchema).toEqual(contract.inputSchema);
    expect(
      await tool.handler(
        {} as Services,
        { tenantId: 'tenant', actorId: null, sharedBearer: 'contributor-token' },
        input,
      ),
    ).toEqual(result);
    expect(reportAssignmentFailure).toHaveBeenLastCalledWith('contributor-token', input);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const listed = await client.listTools();
    const bridgeTool = listed.tools.find(({ name }) => name === contract.tool);
    expect(bridgeTool).toBeDefined();
    expect(JSON.stringify(bridgeTool!.inputSchema)).toBe(JSON.stringify(contract.inputSchema));
    const call = await client.callTool({ name: contract.tool, arguments: input });
    expect(call.isError, JSON.stringify(call)).toBeFalsy();
    expect(JSON.parse((call.content as Array<{ text: string }>)[0]!.text)).toEqual(result);
    expect(reportAssignmentFailure).toHaveBeenCalledTimes(3);
    expect(reportAssignmentFailure).toHaveBeenLastCalledWith('contributor-token', input);
  } finally {
    await client.close();
    await server.close();
    route.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
