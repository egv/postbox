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

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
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
    {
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
