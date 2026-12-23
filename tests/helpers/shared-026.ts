import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { SharedCredential } from '../../src/domain/shared';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import { createMcpServer } from '../../src/mcp/server';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { FakeWaker } from '../helpers';

export const tenant = 'shared:collaboration';
export const workspace = { id: 'workspace-a', repositoryId: '20', isolation: 'isolated' as const };
export const tokens = {
  operator: 'fake-operator',
  contributor: 'fake-contributor',
  other: 'fake-other',
};
export const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export const envelope = (requestId: string) => ({
  contractVersion: '1.0',
  correlationId: 'correlation',
  requestId,
});
export const scopeInput = (requestId = 'scope') => ({
  ...envelope(requestId),
  scopeId: 'scope',
  expectedRevision: 0,
  integrationId: 'integration',
  installationId: '10',
  repositoryId: '20',
  owner: 'owner',
  repository: 'repo',
  eligibleLabel: 'crew',
  allowedPoolIds: ['pool-a', 'pool-b'],
  plannerPoolIds: ['pool-a'],
  requiredChecks: ['test'],
  maxConcurrent: 3,
  enabled: true,
  acceptedDesignReceiptId: 'design',
});
export const grantInput = (requestId = 'grant') => ({
  ...envelope(requestId),
  scopeId: 'scope',
  poolId: 'pool-a',
  expectedRevision: 0,
  roles: ['planner', 'worker', 'reviewer'],
  capabilities: ['typescript'],
  workspaces: [workspace],
  maxConcurrent: 2,
  enabled: true,
});
export const registerInput = (requestId = 'register') => ({
  ...envelope(requestId),
  scopeId: 'scope',
  hostId: 'host-a',
  agentId: 'agent-a',
  bootId: 'boot-a',
  roles: ['planner', 'worker', 'reviewer'],
  capabilities: ['typescript'],
  workspaceIds: [workspace.id],
  maxConcurrent: 2,
  runnerType: 'cli',
  provider: 'fake',
});
export const paths: Record<string, string> = {
  admit: '/v1/shared/admissions',
  change_request: '/v1/shared/changes/request',
  change_decide: '/v1/shared/changes/decide',
  change_amend: '/v1/shared/changes/amend',
  plan: '/v1/shared/plans',
  reconcile: '/v1/shared/reconcile',
  claim: '/v1/shared/claims',
  lease_renew: '/v1/shared/leases/renew',
  outcome: '/v1/shared/outcomes',
  review: '/v1/shared/reviews',
  recover: '/v1/shared/recoveries',
  inbox: '/v1/shared/inbox',
  inbox_ack: '/v1/shared/inbox/ack',
  scope_put: '/v1/shared/scopes/put',
  grant_put: '/v1/shared/grants/put',
  host_register: '/v1/shared/hosts/register',
  heartbeat: '/v1/shared/hosts/heartbeat',
  status: '/v1/shared/status',
  blackboard: '/v1/shared/blackboard',
};

export async function sharedHarness(
  kind: 'memory' | 'sqlite' = 'memory',
  options: { inProcess?: boolean } = {},
) {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'shared-026-s1-'));
  const dbPath = join(root, 'data.db');
  const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(dbPath);
  const clock = new FakeClock();
  let identityCalls = 0;
  let identityAvailable = true;
  const repositoryIdentity = {
    installationId: '10',
    repositoryId: '20',
    owner: 'owner',
    repository: 'repo',
  };
  const identity = createServer((_request, response) => {
    identityCalls++;
    response.writeHead(identityAvailable ? 200 : 503, { 'content-type': 'application/json' });
    response.end(JSON.stringify(repositoryIdentity));
  });
  let identityUrl = '';
  if (!options.inProcess) {
    identity.listen(0, '127.0.0.1');
    await once(identity, 'listening');
    const address = identity.address();
    if (!address || typeof address === 'string') throw new Error('missing fake identity address');
    identityUrl = `http://127.0.0.1:${address.port}/identity`;
  }
  const credential = (
    name: keyof typeof tokens,
    userId: string,
    poolId: string | null,
  ): SharedCredential => ({
    id: name,
    audience: 'shared-v1',
    tokenHash: hash(tokens[name]),
    userId,
    poolId,
    scopeIds: ['scope'],
    permissions: poolId
      ? ['contribute', ...(poolId === 'pool-a' ? ['plan' as const] : [])]
      : ['operator', 'audit'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    roles: ['planner', 'worker', 'reviewer'],
    capabilities: ['typescript'],
    workspaces: poolId === 'pool-a' ? [workspace] : [{ ...workspace, id: 'workspace-b' }],
    maxConcurrent: 2,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null as string | null,
  });
  const shared = {
    collaborationId: 'collaboration',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 7),
    credentials: [
      credential('operator', 'user-operator', null),
      credential('contributor', 'user-a', 'pool-a'),
      credential('other', 'user-b', 'pool-b'),
    ],
    async verifyRepository() {
      if (options.inProcess) {
        identityCalls++;
        if (!identityAvailable) throw new Error('fake identity unavailable');
        return { ...repositoryIdentity };
      }
      const response = await fetch(identityUrl);
      if (!response.ok) throw new Error('fake identity unavailable');
      return response.json() as Promise<typeof repositoryIdentity>;
    },
  };
  const config = {
    ...loadConfig({ AUTH_MODE: 'local' }),
    listenerProfile: 'shared' as const,
    shared,
  };
  const spawner = new FakeSpawner();
  const services = buildServices(
    config,
    store,
    clock,
    spawner,
    new FakeWaker(),
    new FakeThreadResolver(),
    new FakeProjectResolver(),
  );
  const app = buildApp(services);
  const baseUrl = options.inProcess ? '' : await app.listen({ port: 0, host: '127.0.0.1' });
  if (options.inProcess) await app.ready();
  const legacyServices = buildServices(
    { ...config, listenerProfile: 'legacy' as const },
    store,
    clock,
    spawner,
    new FakeWaker(),
    new FakeThreadResolver(),
    new FakeProjectResolver(),
  );
  const legacy = buildApp(legacyServices);
  const legacyUrl = options.inProcess ? '' : await legacy.listen({ port: 0, host: '127.0.0.1' });
  if (options.inProcess) await legacy.ready();
  const httpMcpServers: ReturnType<typeof createServer>[] = [];
  const loopbackClients: Client[] = [];
  const mcpResources: Array<{ client: Client; server: ReturnType<typeof createMcpServer> }> = [];
  async function mcp(
    ctx: { tenantId: string; actorId: string | null; sharedBearer?: string },
    legacyProfile = false,
  ) {
    const server = createMcpServer(legacyProfile ? legacyServices : services, ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'shared-026-test', version: '1.0' });
    await client.connect(clientTransport);
    mcpResources.push({ client, server });
    return client;
  }
  async function loopbackMcp(token: string) {
    if (options.inProcess) return mcp({ tenantId: 'default', actorId: null, sharedBearer: token });
    const http = createServer(async (request, response) => {
      const authorization = request.headers.authorization;
      const server = createMcpServer(services, {
        tenantId: 'default',
        actorId: null,
        sharedBearer: authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined,
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      response.on('close', () => {
        void transport.close();
        void server.close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(request, response);
      } catch {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      }
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    httpMcpServers.push(http);
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('missing MCP address');
    const client = new Client({ name: 'loopback-026', version: '1.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    loopbackClients.push(client);
    return client;
  }
  async function request(operation: string, body: unknown, token: string | null = tokens.operator) {
    const headers = {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    if (options.inProcess) {
      const response = await app.inject({
        method: 'POST',
        url: paths[operation]!,
        headers,
        payload: JSON.stringify(body),
      });
      return { status: response.statusCode, body: response.json<Record<string, unknown>>() };
    }
    const response = await fetch(baseUrl + paths[operation], {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }
  async function close() {
    try {
      for (const client of loopbackClients) await client.close();
      for (const http of httpMcpServers) {
        http.closeAllConnections();
        await new Promise<void>((resolve) => http.close(() => resolve()));
      }
      for (const resource of mcpResources) {
        await resource.client.close();
        await resource.server.close();
      }
      await app.close();
      await legacy.close();
    } finally {
      if (identity.listening) {
        identity.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          identity.close((error) => (error ? reject(error) : resolve())),
        );
      }
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  }
  return {
    root,
    dbPath,
    store,
    clock,
    shared,
    services,
    legacyServices,
    app,
    legacy,
    baseUrl,
    legacyUrl,
    spawner,
    request,
    mcp,
    loopbackMcp,
    close,
    identityCalls: () => identityCalls,
    setIdentityAvailable: (value: boolean) => {
      identityAvailable = value;
    },
  };
}
export type SharedHarness = Awaited<ReturnType<typeof sharedHarness>>;
export async function mcpResult(client: Client, operation: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name: `postbox_shared_${operation}`, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return {
    isError: Boolean(result.isError),
    body: JSON.parse(content[0]!.text) as Record<string, unknown>,
  };
}
