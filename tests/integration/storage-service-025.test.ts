import { afterEach, describe, expect, it } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
  renameSync,
  readdirSync,
  truncateSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { buildServices } from '../../src/services/container';
import { GeneratedStorageService, STORAGE_DEFAULTS } from '../../src/services/generated-storage';
import { GeneratedStorageFilesystem } from '../../src/storage/filesystem';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeWaker } from '../helpers';

const close: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const action of close.splice(0).reverse()) await action();
});
async function setup(backend: string, filesystem = new GeneratedStorageFilesystem()) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-025-service-')));
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'worktree-a'),
    second = join(dir, 'worktree-b'),
    original = join(dir, 'original-repo');
  for (const path of [workspace, second, original]) {
    mkdirSync(path);
    writeFileSync(join(path, 'source.go'), 'dirty source');
    writeFileSync(join(path, 'accepted-report.json'), '{"SHIP":"retained"}');
  }
  const config = {
    ...loadConfig({}),
    storageRoot: join(dir, 'pools'),
    storageHostId: 'host-fixture',
  };
  const store =
    backend === 'sqlite' ? new SqliteStore(join(dir, 'synthetic.sqlite')) : new MemoryStore();
  let closed = false;
  const closeStore = () => {
    if (!closed) {
      closed = true;
      store.close();
    }
  };
  close.push(closeStore);
  const clock = new FakeClock(),
    environments = new Map<string, { hostId: string; environmentId: string; path: string }>();
  const resolveWorkspace = async (id: string) => {
    const env = environments.get(id);
    if (!env) throw new Error('unknown actual member environment');
    return { ...env };
  };
  const services = buildServices(
    config,
    store,
    clock,
    new FakeSpawner(),
    new FakeWaker(),
    new FakeThreadResolver(),
    new FakeProjectResolver(),
    { filesystem, resolveWorkspace },
  );
  const op = { tenantId: 'default', actorId: 'operator' };
  const run = await services.crew.start(op, {
    brief: 'Storage synthetic',
    workingContext: { repoPath: original, isolation: 'worktree' },
  });
  const planner = store.listCrewMembers(run.id)[0]!;
  await services.crew.submitPlan({ ...op, actorId: planner.id }, run.id, [
    { id: 'accepted', description: 'Prior SHIP' },
    { id: 'pending', description: 'Independent work' },
  ]);
  const members = store.listCrewMembers(run.id);
  for (const member of members)
    environments.set(member.bbThreadId!, {
      hostId: 'host-fixture',
      environmentId: `env-${member.id}`,
      path: workspace,
    });
  const accepted = store.getTask('default', `${run.id}:accepted`)!;
  store.updateTask({ ...accepted, state: 'completed' });
  store.insertReview({
    id: 'prior-review',
    tenantId: 'default',
    crewRunId: run.id,
    taskId: accepted.id,
    attempt: accepted.attempt,
    decision: 'SHIP',
    feedback: 'Accepted independent work',
    createdAt: clock.now().toISOString(),
  });
  const caller = { ...op, actorId: planner.id };
  const acquire = (key = 'first', revision = store.getGeneratedStorageRegistry()?.revision ?? 0) =>
    services.generatedStorage.acquire(caller, {
      runId: run.id,
      kind: 'go-build-cache',
      key,
      expectedRevision: revision,
    });
  const history = () =>
    JSON.stringify({
      tasks: store.listTasks(run.id),
      reviews: store.listReviewsForTask(accepted.id),
      activity: store.listCrewActivity(run.id),
      reservations: store.listHeldReservations('default'),
    });
  return {
    dir,
    config,
    store,
    clock,
    services,
    op,
    run,
    planner,
    members,
    caller,
    acquire,
    workspace,
    second,
    original,
    environments,
    resolveWorkspace,
    history,
    filesystem,
    closeStore,
  };
}

it('reopens committed SQLite ownership/lease/replay state without changing prior SHIP history', async () => {
  const f = await setup('sqlite'),
    first = await f.acquire('durable', 0);
  const tasks = f.store.listTasks(f.run.id),
    reviews = f.store.listReviewsForTask(`${f.run.id}:accepted`);
  f.closeStore();
  const reopened = new SqliteStore(join(f.dir, 'synthetic.sqlite'));
  close.push(() => reopened.close());
  const service = new GeneratedStorageService(reopened, f.clock, f.config, {
    resolveWorkspace: f.resolveWorkspace,
  });
  expect(
    await service.acquire(f.caller, {
      runId: f.run.id,
      kind: 'go-build-cache',
      key: 'durable',
      expectedRevision: 0,
    }),
  ).toEqual(first);
  expect(reopened.listTasks(f.run.id)).toEqual(tasks);
  expect(reopened.listReviewsForTask(`${f.run.id}:accepted`)).toEqual(reviews);
  expect(reopened.getGeneratedStorageRegistry()!.leases).toHaveLength(1);
});

describe.each(['memory', 'sqlite'])('owned storage service (%s)', (backend) => {
  it('keys by actual host/workspace, reuses two environment records and separates actual worktrees within one run', async () => {
    const f = await setup(backend),
      before = f.history();
    const first = await f.acquire();
    const worker = f.members.find((m) => m.role === 'worker')!;
    const same = await f.services.generatedStorage.acquire(
      { ...f.op, actorId: worker.id },
      {
        runId: f.run.id,
        kind: 'go-build-cache',
        key: 'same-actual-workspace',
        expectedRevision: first.registryRevision,
      },
    );
    expect(same.pool.id).toBe(first.pool.id);
    expect(same.lease.environment.environmentId).not.toBe(first.lease.environment.environmentId);
    f.environments.set(worker.bbThreadId!, {
      hostId: 'host-fixture',
      environmentId: 'other-worktree',
      path: f.second,
    });
    const separate = await f.services.generatedStorage.acquire(
      { ...f.op, actorId: worker.id },
      {
        runId: f.run.id,
        kind: 'go-build-cache',
        key: 'distinct-worktree',
        expectedRevision: same.registryRevision,
      },
    );
    expect(separate.pool.id).not.toBe(first.pool.id);
    expect(separate.pool.workspace.path).toBe(f.second);
    expect(first.pool.workspace.path).not.toBe(f.original);
    expect(f.history()).toBe(before);
  });

  it('does not reactivate released or expired acquisition replays or leak another actor result', async () => {
    const f = await setup(backend),
      first = await f.acquire('live', 0);
    const other = f.members.find((m) => m.role === 'worker')!;
    await expect(
      f.services.generatedStorage.acquire(
        { ...f.op, actorId: other.id },
        { runId: f.run.id, kind: 'go-build-cache', key: 'live', expectedRevision: 0 },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const released = await f.services.generatedStorage.release(f.caller, {
      leaseId: first.lease.id,
      key: 'release',
      expectedRevision: first.registryRevision,
    });
    const snapshot = JSON.stringify(f.store.getGeneratedStorageRegistry());
    await expect(f.acquire('live', 0)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(snapshot);
    const next = await f.acquire('new-use', released.registryRevision);
    f.clock.advanceMs(STORAGE_DEFAULTS.leaseMs + 1);
    const beforeExpiryReplay = JSON.stringify(f.store.getGeneratedStorageRegistry());
    await expect(f.acquire('new-use', released.registryRevision)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(beforeExpiryReplay);
    expect(
      f.store.getGeneratedStorageRegistry()!.leases.find((l) => l.id === next.lease.id)!.releasedAt,
    ).toBeNull();
  });

  it('refuses an old lease replay after its environment changes even when the actual pool is reused', async () => {
    const f = await setup(backend);
    const first = await f.acquire('old-environment', 0);
    f.environments.set(f.planner.bbThreadId!, {
      hostId: 'host-fixture',
      environmentId: 'new-environment-same-workspace',
      path: f.workspace,
    });
    await expect(f.acquire('old-environment', 0)).rejects.toMatchObject({ code: 'CONFLICT' });
    const second = await f.acquire('fresh-environment', first.registryRevision);
    expect(second.pool.id).toBe(first.pool.id);
    expect(second.lease.environment.environmentId).not.toBe(first.lease.environment.environmentId);
  });

  it('retains a durable owned intent without exposing a lease when the run stops during filesystem creation, then recovers exactly', async () => {
    const fs = new GeneratedStorageFilesystem();
    const ensure = fs.ensure.bind(fs);
    let stop = () => {};
    fs.ensure = async (input) => {
      const proof = await ensure(input);
      stop();
      return proof;
    };
    const f = await setup(backend, fs);
    stop = () => f.services.crew.cancel(f.op, f.run.id);
    await expect(f.acquire('interrupted', 0)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const retained = f.store.getGeneratedStorageRegistry()!;
    expect(retained.pools[0]!.state).toBe('allocating');
    expect(retained.leases).toHaveLength(0);
    expect(readdirSync(f.config.storageRoot)).toContain(retained.pools[0]!.relativeName);
    stop = () => {};
    // Synthetic authoritative reactivation only; no real run is touched.
    f.store.updateCrewRun({ ...f.store.getCrewRun('default', f.run.id)!, state: 'executing' });
    f.store.updateCrewMember({
      ...f.store.getCrewMember('default', f.planner.id)!,
      state: 'active',
    });
    const recovered = await f.acquire('interrupted', 0);
    expect(recovered.pool.id).toBe(retained.pools[0]!.id);
    expect(f.store.getGeneratedStorageRegistry()!.pools).toHaveLength(1);
    expect(f.store.getGeneratedStorageRegistry()!.leases).toHaveLength(1);
  });

  it.each(['dead', 'changed-thread', 'changed-environment', 'replaced-workspace'])(
    'revalidates %s after filesystem awaits',
    async (mode) => {
      const fs = new GeneratedStorageFilesystem();
      const ensure = fs.ensure.bind(fs);
      let mutate = () => {};
      fs.ensure = async (input) => {
        const proof = await ensure(input);
        mutate();
        return proof;
      };
      const f = await setup(backend, fs);
      mutate = () => {
        if (mode === 'dead') f.store.updateCrewMember({ ...f.planner, state: 'dead' });
        if (mode === 'changed-thread')
          f.store.updateCrewMember({ ...f.planner, bbThreadId: 'replacement-thread' });
        if (mode === 'changed-environment')
          f.environments.set(f.planner.bbThreadId!, {
            hostId: 'host-fixture',
            environmentId: 'replacement-environment',
            path: f.workspace,
          });
        if (mode === 'replaced-workspace') {
          renameSync(f.workspace, f.workspace + '-retained');
          mkdirSync(f.workspace);
        }
      };
      await expect(f.acquire()).rejects.toBeDefined();
      expect(f.store.getGeneratedStorageRegistry()!.leases).toHaveLength(0);
      expect(f.store.getGeneratedStorageRegistry()!.pools[0]!.state).toBe('allocating');
    },
  );

  it('retains and recovers a final CAS loser without duplicate pools or leases', async () => {
    const fs = new GeneratedStorageFilesystem();
    const ensure = fs.ensure.bind(fs);
    let race = () => {};
    fs.ensure = async (input) => {
      const proof = await ensure(input);
      race();
      return proof;
    };
    const f = await setup(backend, fs);
    race = () => {
      const registry = f.store.getGeneratedStorageRegistry()!;
      f.store.saveGeneratedStorageRegistry(registry.revision, registry);
    };
    await expect(f.acquire('lost-final-cas', 0)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.store.getGeneratedStorageRegistry()!.leases).toHaveLength(0);
    race = () => {};
    const result = await f.acquire('lost-final-cas', 0);
    expect(result.pool.state).toBe('ready');
    expect(f.store.getGeneratedStorageRegistry()!.pools).toHaveLength(1);
    expect(f.store.getGeneratedStorageRegistry()!.leases).toHaveLength(1);
  });

  it('revalidates root ownership after the final external workspace observation', async () => {
    const fs = new GeneratedStorageFilesystem();
    const observe = fs.workspace.bind(fs);
    let calls = 0;
    let replace = () => {};
    fs.workspace = async (path) => {
      calls++;
      const result = await observe(path);
      if (calls === 2) replace();
      return result;
    };
    const f = await setup(backend, fs);
    replace = () => {
      renameSync(f.config.storageRoot, f.config.storageRoot + '-retained');
      mkdirSync(f.config.storageRoot, { mode: 0o700 });
    };
    await expect(f.acquire()).rejects.toBeDefined();
    expect(f.store.getGeneratedStorageRegistry()!.leases).toHaveLength(0);
    expect(readdirSync(f.config.storageRoot)).toEqual([]);
  });

  it('serializes two service instances with CAS and requires a fresh admission measurement after conflict', async () => {
    const f = await setup(backend);
    const second = new GeneratedStorageService(f.store, f.clock, f.config, {
      filesystem: f.filesystem,
      resolveWorkspace: f.resolveWorkspace,
    });
    const results = await Promise.allSettled([
      f.acquire('one', 0),
      second.acquire(f.caller, {
        runId: f.run.id,
        kind: 'go-build-cache',
        key: 'two',
        expectedRevision: 0,
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(f.store.getGeneratedStorageRegistry()!.pools).toHaveLength(1);
    expect(f.store.getGeneratedStorageRegistry()!.leases).toHaveLength(1);
  });

  it('uses logical sparse size for soft admission, keeps free space separate, and refuses incomplete scans', async () => {
    const f = await setup(backend),
      first = await f.acquire();
    const sparse = join(first.pool.path, 'sparse-generated-cache');
    writeFileSync(sparse, '');
    truncateSync(sparse, STORAGE_DEFAULTS.poolBytes);
    const inventory = await f.services.generatedStorage.inventory(f.op);
    expect(inventory.pools[0]!.logicalBytes).toBeGreaterThanOrEqual(STORAGE_DEFAULTS.poolBytes);
    expect(inventory.availableBytes).toEqual(expect.any(Number));
    expect(inventory).not.toHaveProperty('freedBytes');
    const before = JSON.stringify(f.store.getGeneratedStorageRegistry());
    await expect(f.acquire('over-budget')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(before);
    truncateSync(sparse, 0);
    const limited = new GeneratedStorageService(f.store, f.clock, f.config, {
      resolveWorkspace: f.resolveWorkspace,
      filesystem: new GeneratedStorageFilesystem({ maxEntries: 1 }),
    });
    writeFileSync(join(first.pool.path, 'second-generated-cache'), 'cache');
    await expect(
      limited.acquire(f.caller, {
        runId: f.run.id,
        kind: 'go-build-cache',
        key: 'partial-scan',
        expectedRevision: first.registryRevision,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(before);
  });

  it('keeps permanent pins and preview/manual cleanup read-only while preserving SHIP/source/evidence', async () => {
    const f = await setup(backend),
      history = f.history(),
      first = await f.acquire();
    writeFileSync(join(first.pool.path, 'cache-entry'), 'regenerable cache');
    const pin = await f.services.generatedStorage.pin(f.caller, {
      poolId: first.pool.id,
      runId: f.run.id,
      reference: 'protected artifact outside pool',
      reason: 'accepted handoff audit',
      key: 'pin',
      expectedRevision: first.registryRevision,
    });
    await f.services.generatedStorage.release(f.caller, {
      leaseId: first.lease.id,
      key: 'release',
      expectedRevision: pin.registryRevision,
    });
    f.clock.advanceMs(STORAGE_DEFAULTS.retentionMs + 1);
    const registry = JSON.stringify(f.store.getGeneratedStorageRegistry());
    const result = await f.services.generatedStorage.cleanup(f.op);
    expect(result).toMatchObject({
      deleted: 0,
      reclaimedBytes: null,
      capability: 'unsupported_host_fence',
      automaticDeletion: false,
    });
    expect(result.pools[0]!.blockers).toContain('artifact_pin');
    expect(result.pools[0]!.blockers).toContain('unsupported_host_fence');
    expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(registry);
    expect(f.history()).toBe(history);
    expect(readFileSync(join(first.pool.path, 'cache-entry'), 'utf8')).toBe('regenerable cache');
    for (const path of [f.workspace, f.second, f.original]) {
      expect(readFileSync(join(path, 'source.go'), 'utf8')).toBe('dirty source');
      expect(readFileSync(join(path, 'accepted-report.json'), 'utf8')).toContain('SHIP');
    }
  });

  it('reserves metadata capacity for releasing every admitted lease', async () => {
    const f = await setup(backend);
    const bounded = new GeneratedStorageService(f.store, f.clock, f.config, {
      filesystem: f.filesystem,
      resolveWorkspace: f.resolveWorkspace,
      limits: { maxRecords: 4 },
    });
    const acquire = (key: string) =>
      bounded.acquire(f.caller, {
        runId: f.run.id,
        kind: 'go-build-cache',
        key,
        expectedRevision: f.store.getGeneratedStorageRegistry()?.revision ?? 0,
      });
    const one = await acquire('one'),
      two = await acquire('two');
    await expect(acquire('refuse-third')).rejects.toMatchObject({ code: 'CONFLICT' });
    await bounded.release(f.caller, {
      leaseId: one.lease.id,
      key: 'release-one',
      expectedRevision: two.registryRevision,
    });
    await bounded.release(f.caller, {
      leaseId: two.lease.id,
      key: 'release-two',
      expectedRevision: f.store.getGeneratedStorageRegistry()!.revision,
    });
    expect(f.store.getGeneratedStorageRegistry()!.leases.every((l) => l.releasedAt !== null)).toBe(
      true,
    );
    expect(f.store.getGeneratedStorageRegistry()!.requests).toHaveLength(4);
  });

  it('requires a local actual-workspace resolver and rejects foreign hosts and root overlap before writes', async () => {
    const f = await setup(backend);
    const absent = new GeneratedStorageService(f.store, f.clock, f.config);
    await expect(
      absent.acquire(f.caller, {
        runId: f.run.id,
        kind: 'go-build-cache',
        key: 'missing',
        expectedRevision: 0,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    f.environments.set(f.planner.bbThreadId!, {
      hostId: 'foreign-host',
      environmentId: 'foreign',
      path: f.workspace,
    });
    await expect(f.acquire('foreign')).rejects.toMatchObject({ code: 'CONFLICT' });
    f.environments.set(f.planner.bbThreadId!, {
      hostId: 'host-fixture',
      environmentId: 'valid',
      path: f.workspace,
    });
    const overlapping = new GeneratedStorageService(
      f.store,
      f.clock,
      { ...f.config, storageRoot: f.dir },
      { resolveWorkspace: f.resolveWorkspace },
    );
    await expect(
      overlapping.acquire(f.caller, {
        runId: f.run.id,
        kind: 'go-build-cache',
        key: 'overlap',
        expectedRevision: 0,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.store.getGeneratedStorageRegistry()).toBeUndefined();
    expect(readdirSync(f.dir)).not.toContain('pools');
  });
});
