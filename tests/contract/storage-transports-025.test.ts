import { afterEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { makeHarness } from '../helpers';
import { createMcpServer } from '../../src/mcp/server';
import { callTool, callToolExpectError } from './harness';
import {
  createStorageWorkspaceResolver,
  createStorageHostResolver,
} from '../../bb-plugin-postbox/storage-adapter';
import { registerCrewTools } from '../../bb-plugin-postbox/crew-tools';

const close: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const action of close.splice(0).reverse()) await action();
});
it('native host inventory uses actual SDK dataDir and fails closed without local host or storage identity', async () => {
  let config: { primaryHostId?: string; dataDir?: string } = {
    primaryHostId: 'owning-host',
    dataDir: '/private/tmp/synthetic-bb-data',
  };
  const sdk = { system: { config: async () => config } } as unknown as Parameters<
    typeof createStorageHostResolver
  >[0];
  const resolve = createStorageHostResolver(sdk);
  expect(await resolve()).toEqual({
    hostId: 'owning-host',
    protectedRoots: ['/private/tmp/synthetic-bb-data'],
  });
  config = { primaryHostId: 'owning-host' };
  await expect(resolve()).rejects.toThrow();
  config = { dataDir: '/private/tmp/synthetic-bb-data' };
  await expect(resolve()).rejects.toThrow();
});

it('HTTP and actual MCP agree on disabled status, unsupported deletion, strict inputs and authority', async () => {
  const h = await makeHarness();
  close.push(() => h.app.close());
  const server = createMcpServer(h.services, { tenantId: 'default', actorId: 'operator' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'storage-synthetic', version: '0' });
  await client.connect(ct);
  close.push(() => client.close());
  const http = await h.app.inject({
    method: 'GET',
    url: '/v1/storage/status',
    headers: { 'x-postbox-actor': 'operator' },
  });
  expect(await callTool(client, 'postbox_storage_status', {})).toEqual(http.json());
  expect(await callTool(client, 'postbox_storage_cleanup', {})).toMatchObject({
    deleted: 0,
    reclaimedBytes: null,
    capability: 'unsupported_host_fence',
  });
  expect(
    await callToolExpectError(client, 'postbox_storage_cleanup', { force: true }),
  ).toMatchObject({ code: 'INVALID_BODY' });
  const bad = await h.app.inject({
    method: 'POST',
    url: '/v1/storage/cleanup',
    headers: { 'x-postbox-actor': 'operator' },
    payload: { force: true },
  });
  expect(bad.statusCode).toBe(400);
});

it('native member storage tools retain caller identity, exact envelopes and shared-bearer refusal without organization wakes', async () => {
  type Tool = { execute(input: unknown, ctx: { threadId: string }): Promise<unknown> };
  const tools = new Map<string, Tool>(),
    changed = vi.fn();
  const sdk = {
    agents: { registerTool: (tool: Tool & { name: string }) => tools.set(tool.name, tool) },
    log: { info() {} },
  } as unknown as Parameters<typeof registerCrewTools>[0];
  const fetcher = vi.fn(
    async (
      url: string,
      options: { method?: string; headers: Record<string, string>; body?: string },
    ) => {
      if (url.includes('/by-thread/'))
        return new Response(
          JSON.stringify({ id: 'member', crewRunId: 'run', role: 'worker', state: 'active' }),
        );
      expect(options.headers['x-postbox-actor']).toBe('member');
      expect(JSON.parse(options.body!)).toEqual({
        runId: 'run',
        kind: 'go-build-cache',
        key: ' unknown-response-key ',
        expectedRevision: 7,
      });
      return new Response(JSON.stringify({ code: 'CONFLICT', message: 'stale storage revision' }), {
        status: 409,
      });
    },
  );
  vi.stubGlobal('fetch', fetcher);
  registerCrewTools(sdk, { baseUrl: 'http://synthetic', token: '', onMutation: changed });
  const response = await tools
    .get('crew_storage_acquire')!
    .execute({ key: ' unknown-response-key ', expectedRevision: 7 }, { threadId: 'thread' });
  expect(response).toMatchObject({ isError: true });
  expect(JSON.stringify(response)).toContain('CONFLICT');
  expect(changed).not.toHaveBeenCalled();
  registerCrewTools(sdk, { baseUrl: 'http://synthetic', token: 'synthetic-shared' });
  fetcher.mockClear();
  for (const name of ['crew_storage_acquire', 'crew_storage_release', 'crew_storage_pin']) {
    expect(await tools.get(name)!.execute({}, { threadId: 'thread' })).toMatchObject({
      isError: true,
    });
    expect(fetcher).not.toHaveBeenCalled();
  }
});

it('native resolver observes actual member environment and fails closed on missing or foreign/stale identity', async () => {
  let environment = {
    id: 'actual-worktree',
    hostId: 'owning-host',
    path: '/private/tmp/actual-worktree',
    status: 'ready',
    hostLifecycle: 'active',
  };
  const sdk = {
    system: { config: async () => ({ primaryHostId: 'owning-host' }) },
    threads: {
      get: async () => ({
        id: 'member-thread',
        environmentId: 'actual-worktree',
        archivedAt: null,
        deletedAt: null,
      }),
    },
    environments: { get: async () => environment },
  } as unknown as Parameters<typeof createStorageWorkspaceResolver>[0];
  const resolve = createStorageWorkspaceResolver(sdk);
  expect(await resolve('member-thread')).toEqual({
    hostId: 'owning-host',
    environmentId: 'actual-worktree',
    path: '/private/tmp/actual-worktree',
  });
  environment = { ...environment, hostId: 'foreign-host' };
  await expect(resolve('member-thread')).rejects.toThrow();
  environment = { ...environment, hostId: 'owning-host' };
  environment = { ...environment, id: 'replaced-worktree' };
  await expect(resolve('member-thread')).rejects.toThrow();
});
