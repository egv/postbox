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
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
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
  const databaseDir = join(dir, 'database');
  mkdirSync(databaseDir);
  const config = {
    ...loadConfig({}),
    dbPath: backend === 'sqlite' ? join(databaseDir, 'synthetic.sqlite') : ':memory:',
    storageRoot: join(dir, 'pools'),
    storageHostId: 'host-fixture',
  };
  const store = backend === 'sqlite' ? new SqliteStore(config.dbPath) : new MemoryStore();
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
  const resolveHost = async () => ({
    hostId: 'host-fixture',
    protectedRoots: [join(dir, 'bb-data')],
  });
  const services = buildServices(
    config,
    store,
    clock,
    new FakeSpawner(),
    new FakeWaker(),
    new FakeThreadResolver(),
    new FakeProjectResolver(),
    undefined,
    undefined,
    { filesystem, resolveWorkspace, resolveHost },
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
    resolveHost,
    databaseDir,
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
  const reopened = new SqliteStore(f.config.dbPath);
  close.push(() => reopened.close());
  const service = new GeneratedStorageService(reopened, f.clock, f.config, {
    resolveWorkspace: f.resolveWorkspace,
    resolveHost: f.resolveHost,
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
  it('rejects replay if the lease expires during an ownership-proof await', async () => {
    const fs = new GeneratedStorageFilesystem(),
      ensure = fs.ensure.bind(fs);
    let advance = () => {};
    fs.ensure = async (input) => {
      const result = await ensure(input);
      advance();
      return result;
    };
    const f = await setup(backend, fs);
    await f.acquire('expiry-race', 0);
    const before = JSON.stringify(f.store.getGeneratedStorageRegistry());
    advance = () => f.clock.advanceMs(STORAGE_DEFAULTS.leaseMs + 1);
    await expect(f.acquire('expiry-race', 0)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(before);
  });

  it.each(['over-budget', 'unsafe'])(
    'measures recovering content before publishing a lease: %s',
    async (kind) => {
      const fs = new GeneratedStorageFilesystem(),
        ensure = fs.ensure.bind(fs);
      let race = () => {};
      fs.ensure = async (input) => {
        const proof = await ensure(input);
        race();
        return proof;
      };
      const f = await setup(backend, fs);
      race = () => {
        const r = f.store.getGeneratedStorageRegistry()!;
        f.store.saveGeneratedStorageRegistry(r.revision, r);
      };
      await expect(f.acquire('recover-content', 0)).rejects.toMatchObject({ code: 'CONFLICT' });
      race = () => {};
      const pool = f.store.getGeneratedStorageRegistry()!.pools[0]!,
        path = join(f.config.storageRoot, pool.relativeName, 'late-content');
      if (kind === 'over-budget') {
        writeFileSync(path, '');
        truncateSync(path, STORAGE_DEFAULTS.poolBytes);
      } else symlinkSync(join(f.workspace, 'source.go'), path);
      const before = JSON.stringify(f.store.getGeneratedStorageRegistry());
      await expect(f.acquire('recover-content', 0)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(f.store.getGeneratedStorageRegistry()!.leases).toHaveLength(0);
      expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(before);
      expect(readFileSync(join(f.workspace, 'source.go'), 'utf8')).toBe('dirty source');
    },
  );

  it.each(['relative-db', 'nested-db', 'bb-data', 'bb-alias', 'parent'])(
    'rejects protected data-root overlap before intent/FS writes: %s',
    async (kind) => {
      const f = await setup(backend),
        bbData = join(f.dir, 'bb-data');
      mkdirSync(bbData);
      const alias = join(f.dir, 'bb-alias');
      symlinkSync(bbData, alias);
      const db = join(f.databaseDir, 'fixture.sqlite');
      const root =
        kind === 'parent'
          ? f.dir
          : kind.startsWith('bb')
            ? join(bbData, 'pools')
            : join(f.databaseDir, 'pools');
      const config = {
        ...f.config,
        storageRoot: root,
        dbPath: kind === 'relative-db' ? relative(process.cwd(), db) : db,
      };
      const service = new GeneratedStorageService(f.store, f.clock, config, {
        resolveWorkspace: f.resolveWorkspace,
        resolveHost: async () => ({
          hostId: 'host-fixture',
          protectedRoots: [kind === 'bb-alias' ? alias : bbData],
        }),
      });
      await expect(
        service.acquire(f.caller, {
          runId: f.run.id,
          kind: 'go-build-cache',
          key: kind,
          expectedRevision: 0,
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(f.store.getGeneratedStorageRegistry()).toBeUndefined();
      expect(readFileSync(join(f.workspace, 'accepted-report.json'), 'utf8')).toContain('SHIP');
    },
  );

  it.each(['before-root', 'before-pool', 'present'])(
    'reconciles abandoned %s intent for distinct later live work without resurrecting its owner',
    async (boundary) => {
      const fs = new GeneratedStorageFilesystem(),
        ensure = fs.ensure.bind(fs);
      let fail = true;
      fs.ensure = async (input) => {
        if (boundary === 'present' || boundary === 'before-pool') {
          const proof = await ensure(input);
          if (fail && boundary === 'before-pool')
            rmSync(proof.path, { recursive: true, force: true }); // owned fixture simulates pre-pool boundary
        }
        if (fail) throw new Error('synthetic interrupted helper');
        return ensure(input);
      };
      const f = await setup(backend, fs);
      await expect(f.acquire('abandoned', 0)).rejects.toBeDefined();
      fail = false;
      f.services.crew.cancel(f.op, f.run.id);
      const pool = f.store.getGeneratedStorageRegistry()!.pools[0]!;
      const result = await f.services.generatedStorage.reconcile(f.op, {
        poolId: pool.id,
        key: 'reconcile',
        expectedRevision: f.store.getGeneratedStorageRegistry()!.revision,
      });
      expect(result).toMatchObject({ poolId: pool.id });
      expect(f.store.getCrewRun('default', f.run.id)!.state).toBe('stopped');
      expect(f.store.getCrewMember('default', f.planner.id)!.state).toBe('finished');
      const nextRun = await f.services.crew.start(f.op, {
        brief: 'Distinct later live storage work',
        workingContext: { repoPath: f.original },
      });
      const nextMember = f.store.listCrewMembers(nextRun.id)[0]!;
      f.environments.set(nextMember.bbThreadId!, {
        hostId: 'host-fixture',
        environmentId: 'later-live-environment',
        path: f.second,
      });
      const acquired = await f.services.generatedStorage.acquire(
        { ...f.op, actorId: nextMember.id },
        {
          runId: nextRun.id,
          kind: 'go-build-cache',
          key: 'later-work',
          expectedRevision: f.store.getGeneratedStorageRegistry()!.revision,
        },
      );
      expect(acquired.pool.workspace.path).toBe(f.second);
      expect(f.store.getCrewRun('default', f.run.id)!.state).toBe('stopped');
      await expect(f.acquire('abandoned', 0)).rejects.toBeDefined();
    },
  );

  it('protects both the declared database parent and its symlink target before any intent', async () => {
    const f = await setup(backend),
      target = join(f.dir, 'actual-database');
    mkdirSync(target);
    writeFileSync(join(target, 'target.sqlite'), 'protected synthetic database sentinel');
    const alias = join(f.databaseDir, 'alias.sqlite');
    symlinkSync(join(target, 'target.sqlite'), alias);
    for (const parent of [target, f.databaseDir]) {
      const service = new GeneratedStorageService(
        f.store,
        f.clock,
        { ...f.config, dbPath: alias, storageRoot: join(parent, 'pools') },
        { resolveHost: f.resolveHost, resolveWorkspace: f.resolveWorkspace },
      );
      await expect(
        service.acquire(f.caller, {
          runId: f.run.id,
          kind: 'go-build-cache',
          key: parent,
          expectedRevision: 0,
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(f.store.getGeneratedStorageRegistry()).toBeUndefined();
    }
    expect(readFileSync(join(target, 'target.sqlite'), 'utf8')).toBe(
      'protected synthetic database sentinel',
    );
    expect(readdirSync(target)).toEqual(['target.sqlite']);
  });

  it.each(['all-absent', 'mixed-targets'])(
    'rejects a foreign root sibling with %s accountable accounting before persisting another intent',
    async (mode) => {
      const fs = new GeneratedStorageFilesystem(),
        ensure = fs.ensure.bind(fs);
      fs.ensure = async (input) => {
        const proof = await ensure(input);
        // Owned private fixture models interruption after root initialization, before pool mkdir.
        rmSync(proof.path, { recursive: true, force: true });
        throw new Error('synthetic absent-pool interruption');
      };
      const f = await setup(backend, fs);
      await expect(f.acquire('missing-pool', 0)).rejects.toBeDefined();
      f.services.crew.cancel(f.op, f.run.id);
      const registry = f.store.getGeneratedStorageRegistry()!;
      await f.services.generatedStorage.reconcile(f.op, {
        poolId: registry.pools[0]!.id,
        key: 'absent-pool-reconcile',
        expectedRevision: registry.revision,
      });
      const nextRun = await f.services.crew.start(f.op, {
        brief: 'Later owner must not persist intent over foreign root data',
        workingContext: { repoPath: f.original },
      });
      const nextMember = f.store.listCrewMembers(nextRun.id)[0]!;
      f.environments.set(nextMember.bbThreadId!, {
        hostId: 'host-fixture',
        environmentId: 'later-root-check',
        path: f.second,
      });
      fs.ensure = ensure;
      if (mode === 'mixed-targets')
        await f.services.generatedStorage.acquire(
          { ...f.op, actorId: nextMember.id },
          {
            runId: nextRun.id,
            kind: 'go-build-cache',
            key: 'present-target',
            expectedRevision: f.store.getGeneratedStorageRegistry()!.revision,
          },
        );
      const foreign = join(f.config.storageRoot, 'unregistered-output');
      mkdirSync(foreign, { mode: 0o700 });
      writeFileSync(join(foreign, 'sentinel'), 'unknown data must remain');
      const before = JSON.stringify(f.store.getGeneratedStorageRegistry());
      const inventory = await f.services.generatedStorage.inventory(f.op);
      expect(
        inventory.pools.every((pool) => !pool.measurementComplete && pool.logicalBytes === null),
      ).toBe(true);
      await expect(
        f.services.generatedStorage.acquire(
          { ...f.op, actorId: nextMember.id },
          {
            runId: nextRun.id,
            kind: 'go-build-cache',
            key: 'refuse-before-intent',
            expectedRevision: f.store.getGeneratedStorageRegistry()!.revision,
          },
        ),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(before);
      expect(readFileSync(join(foreign, 'sentinel'), 'utf8')).toBe('unknown data must remain');
      expect(f.store.getCrewRun('default', f.run.id)!.state).toBe('stopped');
    },
  );

  it('refuses filesystem admission and leaves inventory unmeasured when trusted host inventory is unavailable', async () => {
    const f = await setup(backend);
    await f.acquire();
    const before = JSON.stringify(f.store.getGeneratedStorageRegistry());
    const fs = new GeneratedStorageFilesystem();
    let filesystemCalls = 0;
    fs.ensure = async () => {
      filesystemCalls++;
      throw new Error('must not inspect protected data');
    };
    fs.scan = async () => {
      filesystemCalls++;
      throw new Error('must not scan protected data');
    };
    const service = new GeneratedStorageService(f.store, f.clock, f.config, {
      filesystem: fs,
      resolveWorkspace: f.resolveWorkspace,
    });
    await expect(
      service.acquire(f.caller, {
        runId: f.run.id,
        kind: 'go-build-cache',
        key: 'no-host-proof',
        expectedRevision: f.store.getGeneratedStorageRegistry()!.revision,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const inventory = await service.inventory(f.op);
    expect(inventory.pools[0]!.measurementComplete).toBe(false);
    expect(inventory.pools[0]!.logicalBytes).toBeNull();
    expect(filesystemCalls).toBe(0);
    expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(before);
  });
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

  it.each(['matching', 'partial', 'foreign'])(
    'tracks %s late creation after absent reconciliation and another run creates the root',
    async (kind) => {
      const fs = new GeneratedStorageFilesystem(),
        ensure = fs.ensure.bind(fs);
      let entered!: () => void, resume!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const hold = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let first = true;
      fs.ensure = async (input) => {
        if (!first) return ensure(input);
        first = false;
        entered();
        await hold;
        if (kind !== 'matching') {
          const path = join(input.rootPath, input.relativeName);
          mkdirSync(path, { mode: 0o700 });
          if (kind === 'foreign')
            writeFileSync(join(path, '.postbox-pool'), '{"ownerNonce":"foreign"}', { mode: 0o600 });
          throw new Error('synthetic late helper interrupted before valid marker');
        }
        const proof = await ensure(input);
        writeFileSync(join(proof.path, 'late-cache'), 'late-owned-content');
        return proof;
      };
      const f = await setup(backend, fs);
      const accepted = JSON.stringify(f.store.listReviewsForTask(`${f.run.id}:accepted`));
      const pending = f.acquire('delayed', 0);
      // Attach a rejection handler before allowing external authoritative changes.
      const settled = pending.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await started;
      const pool = f.store.getGeneratedStorageRegistry()!.pools[0]!;
      f.services.crew.cancel(f.op, f.run.id);
      const other = new GeneratedStorageService(f.store, f.clock, f.config, {
        filesystem: fs,
        resolveWorkspace: f.resolveWorkspace,
        resolveHost: f.resolveHost,
      });
      const reconciled = await other.reconcile(f.op, {
        poolId: pool.id,
        key: 'abandon-delayed',
        expectedRevision: f.store.getGeneratedStorageRegistry()!.revision,
      });
      expect(reconciled.state).toBe('accountable');
      const run = await f.services.crew.start(f.op, {
        brief: 'Distinct live owner while earlier helper is pending',
        workingContext: { repoPath: f.original },
      });
      const member = f.store.listCrewMembers(run.id)[0]!;
      f.environments.set(member.bbThreadId!, {
        hostId: 'host-fixture',
        environmentId: 'new-run-worktree',
        path: f.second,
      });
      const fresh = await other.acquire(
        { ...f.op, actorId: member.id },
        {
          runId: run.id,
          kind: 'go-build-cache',
          key: 'separate-work',
          expectedRevision: reconciled.registryRevision,
        },
      );
      resume();
      expect(await settled).toHaveProperty('error');
      const registry = f.store.getGeneratedStorageRegistry()!;
      expect(registry.pools).toHaveLength(2);
      expect(registry.requests.find((r) => r.key === 'delayed')!.state).toBe('abandoned');
      expect(registry.leases.map((l) => l.runId)).toEqual([run.id]);
      const inventory = await other.inventory(f.op),
        late = inventory.pools.find((p) => p.id === pool.id)!;
      expect(late.measurementComplete).toBe(kind === 'matching');
      if (kind === 'matching') {
        expect(late.logicalBytes).toBe(Buffer.byteLength('late-owned-content'));
        expect(
          readFileSync(join(f.config.storageRoot, pool.relativeName, 'late-cache'), 'utf8'),
        ).toBe('late-owned-content');
      } else {
        const before = JSON.stringify(registry);
        await expect(
          other.acquire(
            { ...f.op, actorId: member.id },
            {
              runId: run.id,
              kind: 'go-build-cache',
              key: 'blocked-unknown',
              expectedRevision: fresh.registryRevision,
            },
          ),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(before);
      }
      expect(f.store.getCrewRun('default', f.run.id)!.state).toBe('stopped');
      expect(f.store.getCrewMember('default', f.planner.id)!.state).toBe('finished');
      expect(JSON.stringify(f.store.listReviewsForTask(`${f.run.id}:accepted`))).toBe(accepted);
    },
    15_000,
  );

  it('reuses an accountable same-workspace reservation with a new key and preserves release capacity', async () => {
    const fs = new GeneratedStorageFilesystem(),
      ensure = fs.ensure.bind(fs);
    fs.ensure = async () => {
      throw new Error('synthetic pre-mkdir failure');
    };
    const f = await setup(backend, fs);
    await expect(f.acquire('old-intent', 0)).rejects.toBeDefined();
    f.services.crew.cancel(f.op, f.run.id);
    const old = f.store.getGeneratedStorageRegistry()!;
    const reconciled = await f.services.generatedStorage.reconcile(f.op, {
      poolId: old.pools[0]!.id,
      key: 'reconcile-new-use',
      expectedRevision: old.revision,
    });
    fs.ensure = ensure;
    const run = await f.services.crew.start(f.op, {
      brief: 'Later same workspace',
      workingContext: { repoPath: f.original },
    });
    const member = f.store.listCrewMembers(run.id)[0]!;
    f.environments.set(member.bbThreadId!, {
      hostId: 'host-fixture',
      environmentId: 'later-same-workspace',
      path: f.workspace,
    });
    const bounded = new GeneratedStorageService(f.store, f.clock, f.config, {
      filesystem: fs,
      resolveWorkspace: f.resolveWorkspace,
      resolveHost: f.resolveHost,
      limits: { maxRecords: 5 },
    });
    const next = await bounded.acquire(
      { ...f.op, actorId: member.id },
      {
        runId: run.id,
        kind: 'go-build-cache',
        key: 'new-intent',
        expectedRevision: reconciled.registryRevision,
      },
    );
    expect(next.pool.id).toBe(old.pools[0]!.id);
    expect(next.pool.ownerNonce).toBe(old.pools[0]!.ownerNonce);
    expect(f.store.getGeneratedStorageRegistry()!.pools).toHaveLength(1);
    await bounded.release(f.op, {
      leaseId: next.lease.id,
      key: 'release-new-use',
      expectedRevision: next.registryRevision,
    });
    expect(
      f.store.getGeneratedStorageRegistry()!.requests.find((r) => r.key === 'old-intent')!.state,
    ).toBe('abandoned');
    expect(f.store.getGeneratedStorageRegistry()!.leases[0]!.releasedAt).not.toBeNull();
  });

  it('checks reconciliation role, provenance, current owner state, final authority and two-instance CAS before metadata writes', async () => {
    const fs = new GeneratedStorageFilesystem(),
      inspect = fs.inspect.bind(fs);
    fs.ensure = async () => {
      throw new Error('synthetic pre-mkdir failure');
    };
    const f = await setup(backend, fs);
    await expect(f.acquire('owned-pending', 0)).rejects.toBeDefined();
    const r = f.store.getGeneratedStorageRegistry()!;
    const input = { poolId: r.pools[0]!.id, key: 'reconcile-race', expectedRevision: r.revision };
    const before = JSON.stringify(r);
    for (const member of f.members)
      await expect(
        f.services.generatedStorage.reconcile({ ...f.op, actorId: member.id }, input),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.services.generatedStorage.reconcile(f.op, input)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(before);
    // Deliberate authoritative race injection, not a supported run-resurrection procedure.
    f.store.updateCrewMember({ ...f.planner, state: 'dead' });
    let mutate = () => f.store.updateCrewMember({ ...f.planner, state: 'active' });
    fs.inspect = async (value) => {
      const proof = await inspect(value);
      mutate();
      return proof;
    };
    await expect(f.services.generatedStorage.reconcile(f.op, input)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(JSON.stringify(f.store.getGeneratedStorageRegistry())).toBe(before);
    f.services.crew.cancel(f.op, f.run.id);
    mutate = () => {};
    const other = new GeneratedStorageService(f.store, f.clock, f.config, {
      filesystem: fs,
      resolveWorkspace: f.resolveWorkspace,
      resolveHost: f.resolveHost,
    });
    const results = await Promise.allSettled([
      f.services.generatedStorage.reconcile(f.op, input),
      other.reconcile(f.op, input),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const successful = results.find((r) => r.status === 'fulfilled')!;
    expect(await other.reconcile(f.op, input)).toEqual(
      successful.status === 'fulfilled' ? successful.value : undefined,
    );
    expect(f.store.getGeneratedStorageRegistry()!.requests).toHaveLength(2);
    expect(f.store.getGeneratedStorageRegistry()!.leases).toHaveLength(0);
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

  it('retains a durable intent when its run stops during creation, then reconciles without resurrecting the owner', async () => {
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
    const recovered = await f.services.generatedStorage.reconcile(f.op, {
      poolId: retained.pools[0]!.id,
      key: 'reconcile-stopped',
      expectedRevision: retained.revision,
    });
    expect(recovered.poolId).toBe(retained.pools[0]!.id);
    expect(f.store.getGeneratedStorageRegistry()!.pools).toHaveLength(1);
    expect(f.store.getGeneratedStorageRegistry()!.leases).toHaveLength(0);
    expect(f.store.getCrewRun('default', f.run.id)!.state).toBe('stopped');
    expect(f.store.getCrewMember('default', f.planner.id)!.state).toBe('finished');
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
      resolveHost: f.resolveHost,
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
      resolveHost: f.resolveHost,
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
      resolveHost: f.resolveHost,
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
      { resolveWorkspace: f.resolveWorkspace, resolveHost: f.resolveHost },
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
