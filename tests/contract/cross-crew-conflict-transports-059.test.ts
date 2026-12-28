import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sharedCatalog, sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import { buildApp } from '../../src/http/app';
import { createMcpServer } from '../../src/mcp/server';
import { conflictHarness } from '../helpers/shared-conflict-059';
import { envelope, mcpResult, sharedHarness, tenant, tokens } from '../helpers/shared-026';

const operation = 'conflict_report';
const path = '/v1/shared/conflicts/report';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

describe.each(['memory', 'sqlite'] as const)('%s conflict-report transport parity', (kind) => {
  let h: Awaited<ReturnType<typeof conflictHarness>>;
  let app: ReturnType<typeof buildApp>;
  let connections: Array<{
    client: Client;
    server: ReturnType<typeof createMcpServer>;
    bearer: string | null;
  }>;

  beforeEach(async () => {
    h = await conflictHarness(kind);
    app = buildApp(h.services);
    await app.ready();
    connections = [];
  });
  afterEach(async () => {
    for (const { client, server } of connections ?? []) {
      await client.close();
      await server.close();
    }
    await app?.close();
    await h?.close();
  });

  async function pair(
    input: object,
    status = 200,
    bearer: string | null = tokens.contributor,
    first: 'http' | 'mcp' = 'http',
  ) {
    let connection = connections.find((row) => row.bearer === bearer);
    if (!connection) {
      const server = createMcpServer(h.services, {
        tenantId: 'untrusted-context',
        actorId: null,
        sharedBearer: bearer ?? undefined,
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'conflict-059', version: '1.0' });
      await client.connect(clientTransport);
      connection = { client, server, bearer };
      connections.push(connection);
    }
    const httpCall = () =>
      app.inject({
        method: 'POST',
        url: path,
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
        payload: input,
      });
    const client = connection.client;
    const mcpCall = () => mcpResult(client, operation, input as Record<string, unknown>);
    const [http, mcp] =
      first === 'http'
        ? ([await httpCall(), await mcpCall()] as const)
        : await (async () => {
            const result = await mcpCall();
            return [await httpCall(), result] as const;
          })();
    expect(http.statusCode, http.body).toBe(status);
    expect(mcp.isError).toBe(status !== 200);
    if ((input as Record<string, unknown>).correlationId === undefined) {
      expect(mcp.body.correlationId).toBeTypeOf('string');
      expect(http.json().correlationId).toBeTypeOf('string');
      expect({ ...mcp.body, correlationId: 'generated' }).toEqual({
        ...http.json(),
        correlationId: 'generated',
      });
    } else expect(mcp.body).toEqual(http.json());
    return http.json<Record<string, unknown>>();
  }

  it.each(['http', 'mcp'] as const)(
    'accepts a completed published review through %s first and replays one bilateral result',
    async (first) => {
      const input = h.reportInput();
      const result = await pair(input, 200, tokens.contributor, first);
      expect(result).toMatchObject({ runId: h.source, peerRunId: h.peer, paths: input.paths });
      expect(conforms(sharedDefinition('ConflictReportResult'), result)).toBe(true);
      for (const [runId, peerRunId] of [
        [h.source, h.peer],
        [h.peer, h.source],
      ]) {
        const run = h.store.getSharedRun(tenant, runId!)!;
        expect(run.crossCrewConflictWarnings).toEqual([
          { peerRunId, paths: result.paths, reportedAt: result.reportedAt },
        ]);
        expect(
          run.pendingBulletins?.filter(({ kind }) => kind === 'merge_conflict_detected'),
        ).toHaveLength(1);
      }
      expect(await pair(input)).toEqual(result);
      expect(await pair({ ...input, paths: ['src/changed.ts'] }, 409)).toMatchObject({
        code: 'CONFLICT',
      });
    },
  );

  it('accepts explicit publication recovery while forbidding borrowed assignment authority', async () => {
    const input = h.recoveryInput();
    expect(await pair(input)).toMatchObject({ runId: h.source, peerRunId: h.peer });
    for (const patch of [
      { assignmentId: h.reportInput().assignmentId },
      { processInstanceId: h.reportInput().processInstanceId },
      { token: h.reportInput().token },
    ])
      expect(await pair({ ...input, ...patch }, 400)).toMatchObject({ code: 'BAD_REQUEST' });
  });

  it.each(['http', 'mcp'] as const)(
    'fences publication recovery replay after task attempt supersession through %s first',
    async (first) => {
      const input = h.recoveryInput();
      const result = await pair(input, 200, tokens.contributor, first);
      expect(await pair(input, 200, tokens.contributor, first)).toEqual(result);
      const runs = [h.source, h.peer].map((runId) => h.store.getSharedRun(tenant, runId));
      const receipt = h.store.getSharedRequest(tenant, 'contributor', operation, input.requestId);
      const task = h.store.getTask(tenant, input.taskId)!;
      h.store.updateTask({ ...task, attempt: task.attempt + 1 });

      expect(await pair(input, 409, tokens.contributor, first)).toMatchObject({
        code: 'STALE_ASSIGNMENT',
        correlationId: input.correlationId,
      });
      expect([h.source, h.peer].map((runId) => h.store.getSharedRun(tenant, runId))).toEqual(runs);
      expect(h.store.getSharedRequest(tenant, 'contributor', operation, input.requestId)).toEqual(
        receipt,
      );
    },
  );

  it('preserves strict envelopes, bounded input and malformed-input parity before mutation', async () => {
    const input = h.reportInput();
    for (const patch of [
      { contractVersion: '2.0' },
      { requestId: undefined },
      { correlationId: undefined },
      { tenantId: 'shared:foreign' },
      { token: 'short' },
      { generation: -1 },
      { attempt: -1 },
      { authority: 'operator' },
      { assignmentId: undefined },
      { processInstanceId: undefined },
      { baseSha: 'not-a-sha' },
      { paths: [] },
      { paths: [''] },
      { paths: [7] },
      { paths: ['x'.repeat(1025)] },
      { paths: Array.from({ length: 257 }, () => 'src/a.ts') },
      { paths: ['src/a.ts'], reportedAt: '2026-01-01T00:00:00.000Z' },
    ])
      expect(await pair({ ...input, ...patch }, 400)).toMatchObject({ code: 'BAD_REQUEST' });
    expect(h.store.getSharedRun(tenant, h.source)?.crossCrewConflictWarnings).toBeUndefined();
    expect(h.store.getSharedRun(tenant, h.peer)?.crossCrewConflictWarnings).toBeUndefined();
  });

  it('fences stale runner and publication coordinates identically', async () => {
    const input = h.reportInput();
    for (const patch of [
      { generation: input.generation + 1 },
      { processInstanceId: 'another-process' },
      { assignmentId: 'another-assignment' },
      { token: 'X'.repeat(43) },
      { attempt: input.attempt + 1 },
      { sourceDigest: 'f'.repeat(64) },
      { baseSha: 'f'.repeat(40) },
      { reviewedSha: 'f'.repeat(40) },
      { integratedSha: 'f'.repeat(40) },
    ])
      expect(await pair({ ...input, ...patch }, 409)).toMatchObject({ code: 'STALE_ASSIGNMENT' });
    expect(h.store.getSharedRun(tenant, h.source)?.crossCrewConflictWarnings).toBeUndefined();
    expect(h.store.getSharedRun(tenant, h.peer)?.crossCrewConflictWarnings).toBeUndefined();
  });

  it.each([null, 'invalid-token', tokens.operator])(
    'requires authenticated contributing runner authority (%s)',
    async (bearer) => {
      const status = bearer === tokens.operator ? 403 : 401;
      expect(await pair(h.reportInput(), status, bearer)).toMatchObject({
        code: status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN',
      });
    },
  );
});

describe('059 conflict-report HTTP/MCP parity without listeners', () => {
  it('publishes the shared conflict-report contract through both transports', async () => {
    const h = await sharedHarness('memory', { inProcess: true });
    cleanups.push(h.close);
    const client = await h.mcp({
      tenantId: 'untrusted-context',
      actorId: null,
      sharedBearer: tokens.contributor,
    });
    const tool = sharedCatalog.find(({ name }) => name === `postbox_shared_${operation}`);
    expect(tool).toMatchObject({
      http: { method: 'POST', path },
      deliveryPhase: '059',
    });
    expect((await client.listTools()).tools.map(({ name }) => name)).toContain(
      `postbox_shared_${operation}`,
    );
    expect(sharedDefinition(tool!.outputSchema.$ref.replace('#/$defs/', '')).type).toBe('object');
  });

  it('rejects malformed envelopes equally without reflecting private input', async () => {
    const h = await sharedHarness('memory', { inProcess: true });
    cleanups.push(h.close);
    const client = await h.mcp({
      tenantId: 'untrusted-context',
      actorId: null,
      sharedBearer: tokens.contributor,
    });
    const payload = { ...envelope('invalid-report'), unexpected: 'PRIVATE-CONFLICT-CANARY' };
    const http = await h.app.inject({
      method: 'POST',
      url: path,
      headers: { authorization: `Bearer ${tokens.contributor}` },
      payload,
    });
    expect(http.statusCode).toBe(400);
    const mcp = await mcpResult(client, operation, payload);
    expect(mcp.isError).toBe(true);
    expect(mcp.body).toEqual(http.json());
    expect(mcp.body).toMatchObject({ code: 'BAD_REQUEST', correlationId: payload.correlationId });
    expect(conforms(sharedDefinition('Error'), mcp.body)).toBe(true);
    expect(JSON.stringify(mcp.body)).not.toContain('PRIVATE-CONFLICT-CANARY');
  });
});
