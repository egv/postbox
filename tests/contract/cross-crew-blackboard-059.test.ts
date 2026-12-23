import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { sharedCatalog, sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import { FakeClock } from '../../src/domain/clock';
import type { CrossCrewDeclarations } from '../../src/domain/cross-crew';
import type {
  SharedConfiguration,
  SharedRunRecord,
  SharedTaskDefinition,
} from '../../src/domain/shared';
import { buildApp } from '../../src/http/app';
import { createMcpServer } from '../../src/mcp/server';
import { buildServices } from '../../src/services/container';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import {
  envelope,
  grantInput,
  hash,
  mcpResult,
  registerInput,
  scopeInput,
  tenant,
  tokens,
  workspace,
} from '../helpers/shared-026';

const path = '/v1/shared/blackboard';
const request = (requestId = 'blackboard') => ({ ...envelope(requestId), scopeId: 'scope' });

async function harness(store: Store) {
  const clock = new FakeClock(new Date('2026-12-20T12:00:00.000Z'));
  const credential = (id: 'operator' | 'contributor') => ({
    id,
    audience: 'shared-v1' as const,
    tokenHash: hash(tokens[id]),
    userId: id,
    poolId: id === 'operator' ? null : 'pool-a',
    scopeIds: id === 'operator' ? ['scope', 'other-scope'] : ['scope'],
    permissions:
      id === 'operator'
        ? ['operator' as const, 'audit' as const]
        : ['contribute' as const, 'plan' as const],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    roles: ['planner' as const, 'worker' as const, 'reviewer' as const],
    capabilities: ['typescript'],
    workspaces: [workspace],
    maxConcurrent: 2,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  });
  const shared: SharedConfiguration = {
    collaborationId: 'collaboration',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 7),
    credentials: [credential('operator'), credential('contributor')],
    verifyRepository: async () => ({
      installationId: '10',
      repositoryId: '20',
      owner: 'owner',
      repository: 'repo',
    }),
  };
  const services = buildServices(
    { ...loadConfig({ AUTH_MODE: 'local' }), listenerProfile: 'shared', shared },
    store,
    clock,
  );
  await services.shared!.execute('scope_put', tokens.operator, scopeInput());
  await services.shared!.execute('scope_put', tokens.operator, {
    ...scopeInput('other-scope'),
    scopeId: 'other-scope',
  });
  await services.shared!.execute('grant_put', tokens.contributor, grantInput());
  const { sessionId, generation } = (await services.shared!.execute(
    'host_register',
    tokens.contributor,
    registerInput(),
  )) as { sessionId: string; generation: number };
  const session = { sessionId, generation };
  const app = buildApp(services);
  await app.ready();
  await services.shared!.webhooks.stop();
  const connections: Array<{
    client: Client;
    server: ReturnType<typeof createMcpServer>;
    bearer: string | undefined;
  }> = [];
  async function mcp(body: Record<string, unknown>, bearer: string | undefined = tokens.operator) {
    let connection = connections.find((item) => item.bearer === bearer);
    if (!connection) {
      const server = createMcpServer(services, {
        tenantId: 'untrusted-context',
        actorId: null,
        sharedBearer: bearer,
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'blackboard-059', version: '1.0' });
      await client.connect(clientTransport);
      connection = { client, server, bearer };
      connections.push(connection);
    }
    return mcpResult(connection.client, 'blackboard', body);
  }
  async function http(body: Record<string, unknown>, bearer: string | undefined = tokens.operator) {
    const response = await app.inject({
      method: 'POST',
      url: path,
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      payload: body,
    });
    return { status: response.statusCode, body: response.json() as Record<string, unknown> };
  }
  function seed(runId: string, scopeId = 'scope', tenantId = tenant) {
    const now = clock.now().toISOString();
    if (!store.getTenant(tenantId))
      store.insertTenant({ id: tenantId, name: tenantId, createdAt: now });
    store.insertCrewRun({
      id: runId,
      tenantId,
      brief: `${runId} title\nPrivate full brief`,
      workingContext: { repoPath: '/tmp', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
      state: 'executing',
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    const labels: SharedTaskDefinition & CrossCrewDeclarations = {
      key: 'schema',
      title: 'Billing schema',
      capabilities: [],
      reviewCapabilities: [],
      integration: false,
      territory: ['src/billing/schema.ts'],
      contracts: ['Billing.recordCharge'],
    };
    const metadata: SharedRunRecord & CrossCrewDeclarations = {
      tenantId,
      runId,
      scopeId,
      parentIssueId: '30',
      planningAttempt: 0,
      planningState: 'planned',
      projectionState: 'confirmed',
      territory: ['src/billing'],
      contracts: ['Ledger'],
      taskLabels: { [`${runId}:schema`]: labels },
      memberIdentities:
        runId === 'requester'
          ? [{ memberId: 'member', sessionId: session.sessionId, role: 'planner', number: 1 }]
          : [],
    };
    store.putSharedRun(metadata);
    store.insertTask({
      id: `${runId}:schema`,
      tenantId,
      crewRunId: runId,
      description: 'Create the charge table',
      dependsOn: [],
      state: 'ready',
      claimedBy: null,
      attempt: 0,
      createdAt: now,
      updatedAt: now,
    });
    for (const decisionClass of ['A', 'B', 'C'] as const) {
      store.insertTaskDecision({
        id: `${runId}:${decisionClass}`,
        tenantId,
        crewRunId: runId,
        taskId: null,
        decisionClass,
        question: 'Which ledger?',
        choice: 'Reuse ledger',
        rationale: 'Shared interface',
        alternativesRejected: ['New ledger'],
        decidedBy: 'planner',
        createdAt: now,
      });
    }
    store.upsertRunGitState({
      tenantId,
      crewRunId: runId,
      baseBranch: 'main',
      baseSha: 'a'.repeat(40),
      integrationBranch: `postbox/${runId}`,
      integrationSha: 'b'.repeat(40),
      updatedAt: now,
    });
  }
  seed('requester');
  seed('peer');
  seed('foreign-scope', 'other-scope');
  seed('foreign-tenant', 'scope', 'shared:foreign');
  return {
    store,
    clock,
    shared,
    services,
    session,
    http,
    mcp,
    seed,
    async close() {
      for (const { client, server } of connections) {
        await client.close();
        await server.close();
      }
      await app.close();
      store.close();
    },
  };
}

describe.each(['memory', 'sqlite'] as const)('%s shared blackboard transport contract', (kind) => {
  let h: Awaited<ReturnType<typeof harness>>;
  beforeEach(async () => {
    h = await harness(kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:'));
  });
  afterEach(async () => {
    await h?.close();
  });

  async function pair(body: Record<string, unknown>, status = 200, bearer = tokens.operator) {
    const http = await h.http(body, bearer);
    const mcp = await h.mcp(body, bearer);
    expect(http.status).toBe(status);
    expect(mcp.isError).toBe(status !== 200);
    expect(mcp.body).toEqual(http.body);
    return http.body;
  }

  it('publishes the shared catalog operation and returns equal tenant/scope-isolated HTTP and MCP snapshots', async () => {
    const tool = sharedCatalog.find(({ name }) => name === 'postbox_shared_blackboard');
    expect(tool).toMatchObject({
      http: { method: 'POST', path },
      inputSchema: { $ref: '#/$defs/BlackboardInput' },
      outputSchema: { $ref: '#/$defs/ProjectBlackboardSnapshot' },
    });
    const result = await pair({ ...request(), runId: 'requester' });
    expect(result).toMatchObject({
      scopeId: 'scope',
      generatedAt: h.clock.now().toISOString(),
      entries: [
        {
          runId: 'peer',
          title: 'peer title',
          territory: ['src/billing'],
          contracts: ['Ledger'],
          tasks: [
            {
              taskId: 'peer:schema',
              key: 'schema',
              title: 'Billing schema',
              description: 'Create the charge table',
              state: 'ready',
              territory: ['src/billing/schema.ts'],
              contracts: ['Billing.recordCharge'],
              dependsOn: [],
            },
          ],
          decisions: [{ decisionClass: 'B' }, { decisionClass: 'C' }],
          integrationBranch: 'postbox/peer',
          integrationSha: 'b'.repeat(40),
        },
      ],
    });
    expect(result.entries as unknown[]).toHaveLength(1);
    expect(conforms(sharedDefinition('ProjectBlackboardSnapshot'), result)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16_384);
    expect(JSON.stringify(result)).not.toMatch(/foreign-|Private full brief/);
    expect((await h.mcp({ ...request('independent-mcp'), runId: 'requester' })).body).toEqual(
      result,
    );
    const all = await pair(request('whole-scope'));
    expect((all.entries as Array<{ runId: string }>).map(({ runId }) => runId).sort()).toEqual([
      'peer',
      'requester',
    ]);
  });

  it('returns a schema-valid empty snapshot and delivered peer coordinates', async () => {
    const metadata = h.store.getSharedRun(tenant, 'foreign-scope')!;
    const run = h.store.getCrewRun(tenant, metadata.runId)!;
    h.store.updateCrewRun({ ...run, state: 'done' });
    expect(await pair({ ...request('empty'), scopeId: 'other-scope' })).toEqual({
      scopeId: 'other-scope',
      generatedAt: h.clock.now().toISOString(),
      entries: [],
    });
    h.store.putSharedRun({
      ...metadata,
      stage: 'delivered',
      deliveryPr: {
        runId: run.id,
        prNumber: 42,
        prUrl: 'https://example.test/pull/42',
        headBranch: 'postbox/foreign-scope',
        headSha: 'b'.repeat(40),
        baseBranch: 'main',
        updatedAt: h.clock.now().toISOString(),
      },
    });
    const delivered = await pair({ ...request('delivered'), scopeId: 'other-scope' });
    expect(delivered).toMatchObject({
      entries: [{ state: 'done', stage: 'delivered', deliveryPr: { prNumber: 42 } }],
    });
    expect(conforms(sharedDefinition('ProjectBlackboardSnapshot'), delivered)).toBe(true);
  });

  it.each(['contractVersion', 'correlationId', 'requestId', 'scopeId'])(
    'requires envelope/scope field %s before persisting a replay',
    async (field) => {
      const input: Record<string, unknown> = request();
      delete input[field];
      const put = vi.spyOn(h.store, 'putSharedRequest');
      for (const response of [await h.http(input), await h.mcp(input)])
        expect(response.body).toMatchObject({ code: 'BAD_REQUEST' });
      expect(put).not.toHaveBeenCalled();
    },
  );

  it.each([
    { contractVersion: '2.0' },
    { requestId: '' },
    { correlationId: 7 },
    { scopeId: '' },
    { runId: '' },
    { sessionId: 'session' },
    { generation: 1 },
    { sessionId: 'session', generation: -1 },
    { sessionId: 'session', generation: 0.5 },
    { tenantId: 'shared:foreign' },
    { unexpected: 'PRIVATE-CANARY' },
  ])('rejects invalid envelopes and inputs: %j', async (fields) => {
    const input = { ...request(), ...fields };
    const put = vi.spyOn(h.store, 'putSharedRequest');
    for (const response of [await h.http(input), await h.mcp(input)]) {
      expect(response.body).toMatchObject({ code: 'BAD_REQUEST' });
      expect(JSON.stringify(response.body)).not.toContain('PRIVATE-CANARY');
    }
    expect(put).not.toHaveBeenCalled();
  });

  it('rejects invalid credentials and unauthorized scopes before reading peers', async () => {
    const reads = vi.spyOn(h.store, 'listSharedRuns');
    expect(await pair(request(), 401, 'invalid-token')).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await pair({ ...request(), scopeId: 'forbidden' }, 403)).toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(
      await pair({ ...request(), scopeId: 'other-scope', ...h.session }, 403, tokens.contributor),
    ).toMatchObject({ code: 'FORBIDDEN' });
    expect(reads).not.toHaveBeenCalled();
  });

  it.each(['foreign-scope', 'foreign-tenant', 'missing'])(
    'rejects requester run %s outside the requested tenant/scope',
    async (runId) => {
      expect(await pair({ ...request(), runId }, 404)).toMatchObject({ code: 'NOT_FOUND' });
    },
  );

  it('uses the original snapshot on retries and returns current data only for a new request ID', async () => {
    const input = { ...request(), runId: 'requester' };
    const original = await pair(input);
    h.clock.advanceMs(1000);
    h.seed('new-peer');
    const reads = vi.spyOn(h.store, 'listSharedRuns');
    expect(await pair(input)).toEqual(original);
    expect(reads).not.toHaveBeenCalled();
    const fresh = await pair({ ...input, requestId: 'fresh' });
    expect(fresh.generatedAt).not.toBe(original.generatedAt);
    expect(fresh.entries as unknown[]).toHaveLength(2);
  });

  it.each([{ correlationId: 'changed' }, { scopeId: 'other-scope' }, { runId: 'peer' }])(
    'conflicts on request ID reuse with a changed request: %j',
    async (fields) => {
      const input = request();
      const original = await pair(input);
      expect(await pair({ ...input, ...fields }, 409)).toMatchObject({ code: 'CONFLICT' });
      expect(await pair(input)).toEqual(original);
    },
  );

  it.each(['revoked', 'expired', 'scope', 'repository', 'disabled', 'permission'] as const)(
    'rechecks %s authority before replaying a cached snapshot',
    async (change) => {
      const input = request();
      await pair(input);
      const operator = h.shared.credentials[0]!;
      if (change === 'revoked') operator.revokedAt = h.clock.now().toISOString();
      if (change === 'expired') operator.expiresAt = h.clock.now().toISOString();
      if (change === 'scope') operator.scopeIds = [];
      if (change === 'repository') operator.repositories = [];
      if (change === 'permission') operator.permissions = ['watch'];
      if (change === 'disabled')
        h.store.putSharedScope({ ...h.store.getSharedScope(tenant, 'scope')!, enabled: false });
      const status = change === 'revoked' || change === 'expired' ? 401 : 403;
      expect(await pair(input, status)).toMatchObject({
        code: status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN',
      });
    },
  );

  it('requires a current contributor session and requester participation', async () => {
    expect(await pair(request(), 403, tokens.contributor)).toMatchObject({ code: 'FORBIDDEN' });
    const input = { ...request(), ...h.session, runId: 'requester' };
    expect(await pair(input, 200, tokens.contributor)).toMatchObject({
      entries: [{ runId: 'peer' }],
    });
    expect(
      await pair({ ...input, requestId: 'nonparticipant', runId: 'peer' }, 403, tokens.contributor),
    ).toMatchObject({ code: 'FORBIDDEN' });
    expect(
      await pair(
        { ...input, requestId: 'wrong-generation', generation: h.session.generation + 1 },
        409,
        tokens.contributor,
      ),
    ).toMatchObject({ code: 'STALE_ASSIGNMENT' });
  });

  it.each(['fenced', 'expired', 'grant', 'participation'] as const)(
    'rechecks contributor %s before replay',
    async (change) => {
      const input = { ...request(), ...h.session, runId: 'requester' };
      await pair(input, 200, tokens.contributor);
      if (change === 'fenced')
        h.store.putSharedSession({
          ...h.store.getSharedSession(tenant, h.session.sessionId)!,
          status: 'fenced',
        });
      if (change === 'expired') h.clock.advanceMs(60_001);
      if (change === 'grant')
        h.store.putSharedGrant({
          ...h.store.getSharedGrant(tenant, 'scope', 'pool-a')!,
          enabled: false,
        });
      if (change === 'participation')
        h.store.putSharedRun({
          ...h.store.getSharedRun(tenant, 'requester')!,
          memberIdentities: [],
        });
      const stale = change === 'fenced' || change === 'expired';
      expect(await pair(input, stale ? 409 : 403, tokens.contributor)).toMatchObject({
        code: stale ? 'STALE_ASSIGNMENT' : 'FORBIDDEN',
      });
    },
  );

  it('fences explicitly supplied observer sessions as well', async () => {
    expect(await pair({ ...request(), sessionId: 'missing', generation: 0 }, 409)).toMatchObject({
      code: 'STALE_ASSIGNMENT',
    });
  });
});
