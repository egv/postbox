import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { MemoryStore } from '../../src/store/memory';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { FakeWaker } from '../helpers';
import { GeneratedStorageFilesystem } from '../../src/storage/filesystem';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp/server';
import { callTool, callToolExpectError } from './harness';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(filesystem = new GeneratedStorageFilesystem()) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-025-contract-')));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'source.go'), 'uncommitted source and accepted evidence');
  const root = join(directory, 'owned-pools');
  const config = { ...loadConfig({}), storageRoot: root, storageHostId: 'fixture-host' };
  const store = new MemoryStore();
  const services = buildServices(
    config,
    store,
    new FakeClock(),
    new FakeSpawner(),
    new FakeWaker(),
    new FakeThreadResolver(),
    new FakeProjectResolver(),
    undefined,
    undefined,
    {
      filesystem,
      resolveHost: async () => ({
        hostId: 'fixture-host',
        protectedRoots: [join(directory, 'bb-data')],
      }),
      resolveWorkspace: async () => ({
        hostId: 'fixture-host',
        environmentId: 'fixture-environment',
        path: workspace,
      }),
    },
  );
  const app = buildApp(services);
  await app.ready();
  cleanup.push(() => app.close());
  const operator = { tenantId: 'default', actorId: 'operator' };
  const run = await services.crew.start(operator, {
    brief: 'Synthetic storage',
    workingContext: { repoPath: workspace },
  });
  const planner = store.listCrewMembers(run.id)[0]!;
  return { app, services, store, root, directory, workspace, run, planner };
}

it('reconciles an absent abandoned intent through HTTP and MCP with identical authority, replay and strict-envelope behavior', async () => {
  const fs = new GeneratedStorageFilesystem();
  fs.ensure = async () => {
    throw new Error('owned synthetic helper stopped before mkdir');
  };
  const f = await fixture(fs),
    op = { tenantId: 'default', actorId: 'operator' };
  await expect(
    f.services.generatedStorage.acquire(
      { ...op, actorId: f.planner.id },
      { runId: f.run.id, kind: 'go-build-cache', key: 'abandoned', expectedRevision: 0 },
    ),
  ).rejects.toBeDefined();
  f.services.crew.cancel(op, f.run.id);
  const registry = f.store.getGeneratedStorageRegistry()!;
  const payload = {
    poolId: registry.pools[0]!.id,
    key: 'operator-reconcile',
    expectedRevision: registry.revision,
  };
  const before = JSON.stringify(registry);
  const denied = await f.app.inject({
    method: 'POST',
    url: '/v1/storage/reconcile',
    headers: { 'x-postbox-actor': f.planner.id },
    payload,
  });
  expect(denied.statusCode).toBe(403);
  expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(before);
  const done = await f.app.inject({
    method: 'POST',
    url: '/v1/storage/reconcile',
    headers: { 'x-postbox-actor': 'operator' },
    payload,
  });
  expect(done.statusCode).toBe(200);
  expect(done.json()).toMatchObject({
    poolId: payload.poolId,
    state: 'accountable',
    abandonedKeys: ['abandoned'],
    logicalBytes: 0,
  });
  expect(done.json()).not.toHaveProperty('path');
  const server = createMcpServer(f.services, op),
    [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'storage-reconciliation-synthetic', version: '0' });
  await client.connect(ct);
  cleanup.push(() => client.close());
  expect(await callTool(client, 'postbox_storage_reconcile', payload)).toEqual(done.json());
  expect(
    await callToolExpectError(client, 'postbox_storage_reconcile', { ...payload, force: true }),
  ).toMatchObject({ code: 'INVALID_BODY' });
  expect(
    await callToolExpectError(client, 'postbox_storage_reconcile', {
      ...payload,
      poolId: 'changed-payload',
    }),
  ).toMatchObject({ code: 'CONFLICT' });
  const after = JSON.stringify(f.store.getGeneratedStorageRegistry());
  const replayDenied = await f.app.inject({
    method: 'POST',
    url: '/v1/storage/reconcile',
    headers: { 'x-postbox-actor': f.planner.id },
    payload,
  });
  expect(replayDenied.statusCode).toBe(403);
  expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(after);
  expect(readdirSync(f.directory)).toEqual(['workspace']);
});

it('returns explicit disabled/fence status without creating a root', async () => {
  const f = await fixture();
  const response = await f.app.inject({
    method: 'GET',
    url: '/v1/storage/status',
    headers: { 'x-postbox-actor': 'operator' },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    configured: true,
    capability: 'unsupported_host_fence',
    automaticDeletion: false,
  });
  expect(readdirSync(f.directory)).toEqual(['workspace']);
});

it('allocates one Go pool with a lease and never adopts an arbitrary supplied path', async () => {
  const f = await fixture();
  const payload = {
    runId: f.run.id,
    kind: 'go-build-cache',
    key: 'first-use',
    expectedRevision: 0,
  };
  const response = await f.app.inject({
    method: 'POST',
    url: '/v1/storage/acquire',
    headers: { 'x-postbox-actor': f.planner.id },
    payload,
  });
  expect(response.statusCode).toBe(200);
  const first = response.json() as {
    pool: { id: string; path: string };
    lease: { id: string };
    registryRevision: number;
  };
  expect(first.pool.path.startsWith(f.root + '/')).toBe(true);
  const replay = await f.app.inject({
    method: 'POST',
    url: '/v1/storage/acquire',
    headers: { 'x-postbox-actor': f.planner.id },
    payload,
  });
  expect(replay.statusCode).toBe(200);
  expect(replay.json()).toEqual(first);
  const second = await f.app.inject({
    method: 'POST',
    url: '/v1/storage/acquire',
    headers: { 'x-postbox-actor': f.planner.id },
    payload: { ...payload, key: 'next-review-use', expectedRevision: first.registryRevision },
  });
  expect(second.statusCode).toBe(200);
  expect(second.json().pool.id).toBe(first.pool.id);
  expect(second.json().lease.id).not.toBe(first.lease.id);
  const unknown = await f.app.inject({
    method: 'POST',
    url: '/v1/storage/acquire',
    headers: { 'x-postbox-actor': f.planner.id },
    payload: { ...payload, path: f.workspace },
  });
  expect(unknown.statusCode).toBe(400);
  // Several bounded host-local helpers run sequentially in this contract case.
}, 15_000);

it('rejects unsafe shared output kinds and manual cleanup never mutates the filesystem', async () => {
  const f = await fixture();
  for (const kind of ['scratch', 'build-output']) {
    const response = await f.app.inject({
      method: 'POST',
      url: '/v1/storage/acquire',
      headers: { 'x-postbox-actor': f.planner.id },
      payload: { runId: f.run.id, kind, key: kind, expectedRevision: 0 },
    });
    expect(response.statusCode).toBe(400);
  }
  const before = readdirSync(f.directory);
  const response = await f.app.inject({
    method: 'POST',
    url: '/v1/storage/cleanup',
    headers: { 'x-postbox-actor': 'operator' },
    payload: {},
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    deleted: 0,
    reclaimedBytes: null,
    capability: 'unsupported_host_fence',
  });
  expect(readdirSync(f.directory)).toEqual(before);
});

it('enforces operator preview authority before touching registered files', async () => {
  const f = await fixture();
  const response = await f.app.inject({
    method: 'POST',
    url: '/v1/storage/preview',
    headers: { 'x-postbox-actor': f.planner.id },
    payload: {},
  });
  expect(response.statusCode).toBe(403);
  expect(response.json().code).toBe('FORBIDDEN');
  expect(readdirSync(f.directory)).toEqual(['workspace']);
});
