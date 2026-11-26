/** Actual packaged engine/helper/SDK boundary. Only disposable terminal rows. */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { makeHarness } from '../../tests/helpers';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { startFakeCommittedService } from './committed-service';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-025-packaged-')));
const environmentKeys = ['POSTBOX_DB', 'POSTBOX_STORAGE_ROOT', 'POSTBOX_STORAGE_HOST_ID'] as const;
const saved = Object.fromEntries(environmentKeys.map(key => [key, process.env[key]]));
const workspace = join(dir, 'workspace'); mkdirSync(workspace);
writeFileSync(join(workspace, 'accepted-source.go'), 'accepted source and causal evidence');
const storageRoot = join(dir, 'owned-storage');
const databaseDir = join(dir, 'database'); mkdirSync(databaseDir);
const database = join(databaseDir, 'synthetic.sqlite');
const hostDataDir = join(dir, 'host');
const h = await makeHarness({ storageRoot, storageHostId: 'synthetic-host', dbPath: database });
// Inject a trusted synthetic actual-workspace resolver into the fixture service.
const { GeneratedStorageService } = await import('../../src/services/generated-storage');
h.services.generatedStorage = new GeneratedStorageService(h.services.store, h.clock, h.services.config, {
  resolveWorkspace: async () => ({ hostId: 'synthetic-host', environmentId: 'synthetic-environment', path: workspace }),
  resolveHost: async () => ({ hostId: 'synthetic-host', protectedRoots: [hostDataDir] }),
});
const op = { tenantId: 'default', actorId: 'operator' };
let host: ReturnType<typeof createFakePluginHost> | undefined;
try {
  const run = await h.services.crew.start(op, { brief: 'Synthetic storage source', workingContext: { repoPath: workspace } });
  const member = h.services.store.listCrewMembers(run.id)[0]!;
  const acquired = await h.services.generatedStorage.acquire({ ...op, actorId: member.id }, { runId: run.id, kind: 'go-build-cache', key: 'packaged-seed', expectedRevision: 0 });
  writeFileSync(join(acquired.pool.path, 'known-generated-cache'), 'regenerable payload');
  // An independent pending acquire on the already-ready pool is interrupted.
  // The packaged operator must abandon only its metadata, preserving the first lease/data.
  const { GeneratedStorageFilesystem } = await import('../../src/storage/filesystem');
  const interruptedFs = new GeneratedStorageFilesystem();
  interruptedFs.ensure = async () => { throw new Error('synthetic pending-use interruption'); };
  const interruptedService = new GeneratedStorageService(h.services.store, h.clock, h.services.config, {
    filesystem: interruptedFs,
    resolveWorkspace: async () => ({ hostId: 'synthetic-host', environmentId: 'synthetic-environment', path: workspace }),
    resolveHost: async () => ({ hostId: 'synthetic-host', protectedRoots: [hostDataDir] }),
  });
  await assert.rejects(interruptedService.acquire({ ...op, actorId: member.id }, { runId: run.id, kind: 'go-build-cache', key: 'packaged-pending', expectedRevision: acquired.registryRevision }));
  const seed = new SqliteStore(database);
  seed.insertCrewRun({ ...run, state: 'done' });
  seed.insertCrewMember({ ...member, state: 'finished' });
  const registry = h.services.store.getGeneratedStorageRegistry()!;
  for (let revision = 0; revision < registry.revision; revision++) seed.saveGeneratedStorageRegistry(revision, registry);
  seed.close();
  process.env.POSTBOX_DB = database;
  process.env.POSTBOX_STORAGE_ROOT = storageRoot;
  process.env.POSTBOX_STORAGE_HOST_ID = 'synthetic-host';
  host = createFakePluginHost({ pluginId: 'postbox', dataDir: hostDataDir, settings: { organizeCrewThreads: false },
    sdk: { system: { config: async () => ({ primaryHostId: 'synthetic-host', dataDir: hostDataDir }) } } });
  const { default: plugin } = await import(new URL('../dist/server.js', import.meta.url).href) as { default(bb: BbPluginApi): Promise<void> };
  await plugin(host.bb);
  await startFakeCommittedService(host);
  const result = await host.harness.behavior.callRpc('storagePreview', null);
  assert.ok(result && typeof result === 'object' && 'ok' in result && result.ok === true && 'data' in result);
  const data = result.data as { capability: string; deleted: number; pools: Array<{ logicalBytes: number; measurementComplete: boolean }>; registryRevision: number };
  assert.equal(data.capability, 'unsupported_host_fence'); assert.equal(data.deleted, 0);
  assert.equal(data.pools.length, 1); assert.equal(data.pools[0]!.measurementComplete, true);
  assert.equal(data.pools[0]!.logicalBytes, Buffer.byteLength('regenerable payload'));
  const cleanup = await host.harness.behavior.callRpc('storageCleanup', null);
  assert.ok(cleanup && typeof cleanup === 'object' && 'ok' in cleanup && cleanup.ok === true && 'data' in cleanup);
  const cleaned = cleanup.data as typeof data;
  assert.equal(cleaned.registryRevision, data.registryRevision, 'manual cleanup does not mutate registry');
  assert.equal(cleaned.deleted, 0); assert.equal(cleaned.pools[0]!.logicalBytes, data.pools[0]!.logicalBytes);
  const reconcileInput = { poolId: acquired.pool.id, key: 'packaged-reconcile', expectedRevision: data.registryRevision };
  const reconciled = await host.harness.behavior.callRpc('storageReconcile', reconcileInput);
  assert.ok(reconciled && typeof reconciled === 'object' && 'ok' in reconciled && reconciled.ok === true && 'data' in reconciled);
  assert.ok(reconciled.data && typeof reconciled.data === 'object' && 'abandonedKeys' in reconciled.data);
  assert.deepEqual(reconciled.data.abandonedKeys, ['packaged-pending']);
  assert.ok(!('path' in reconciled.data));
  assert.deepEqual(await host.harness.behavior.callRpc('storageReconcile', reconcileInput), reconciled);
  await assert.rejects(host.harness.behavior.callRpc('storageReconcile', { ...reconcileInput, force: true }));
  const check = new SqliteStore(database), persisted = check.getGeneratedStorageRegistry()!;
  assert.equal(persisted.leases.length, 1); assert.equal(persisted.leases[0]!.releasedAt, null);
  assert.equal(persisted.requests.find(row => row.key === 'packaged-pending')!.state, 'abandoned'); check.close();
  const denied = await host.harness.behavior.callRpc('storageAcquire', { runId: run.id, memberId: member.id, kind: 'go-build-cache', key: 'terminal-refusal', expectedRevision: data.registryRevision });
  assert.ok(denied && typeof denied === 'object' && 'ok' in denied && denied.ok === false && 'error' in denied);
  assert.equal((denied.error as { status: number }).status, 403);
  assert.equal(readFileSync(join(workspace, 'accepted-source.go'), 'utf8'), 'accepted source and causal evidence');
  assert.equal(readFileSync(join(acquired.pool.path, 'known-generated-cache'), 'utf8'), 'regenerable payload');
  assert.equal(host.harness.inspection.sdk.callsTo('threads.spawn').length, 0);
  assert.equal(host.harness.inspection.sdk.callsTo('threads.update').length, 0);
  console.log(JSON.stringify({ packagedStorage: 'passed', actualBundledPythonHelper: true, syntheticTerminalDatabaseOnly: true, logicalBytes: data.pools[0]!.logicalBytes, deleted: 0, reclaimedBytes: null, nativeTypedForbidden: 403, reconciliation: 'ready-pool pending request abandoned; active lease preserved; exact replay', nativeMetadataWrites: 0, sdkAgentsSpawned: 0, hostFence: 'unsupported', realCleanup: false, adoption: false }));
} finally {
  await host?.harness.lifecycle.dispose();
  await h.app.close();
  for (const key of environmentKeys) { const value = saved[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(dir, { recursive: true, force: true });
}
