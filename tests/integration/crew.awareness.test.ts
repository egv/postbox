import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { buildServices } from '../../src/services/container';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { FakeWaker } from '../helpers';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStore } from '../../src/store/memory';
import { makeHarness, type TestHarness } from '../helpers';
import { DEFAULT_TENANT, type Caller } from '../../src/domain/types';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});
const operator: Caller = { tenantId: DEFAULT_TENANT, actorId: 'operator' };

describe('crew awareness', () => {
  it('declares, discovers and updates territory with paired events', async () => {
    h = await makeHarness();
    const start = (brief: string, territory?: string[]) =>
      h.services.crew.start(operator, {
        brief,
        workingContext: { repoPath: '/tmp/awareness-test' },
        territory,
      });
    const a = await start('a', ['src/auth/']);
    const b = await start('b', ['src/auth/login.ts']);
    const c = await start('c');
    const registry = await h.app.inject({
      method: 'GET',
      url: '/v1/crew/projects/registry?repoPath=/tmp/awareness-test',
      headers: { 'x-postbox-actor': 'operator' },
    });
    expect(registry.statusCode).toBe(200);
    expect(registry.json().map((r: { id: string }) => r.id)).toEqual(
      expect.arrayContaining([a.id, b.id, c.id]),
    );
    const overlaps = await h.app.inject({
      method: 'GET',
      url: `/v1/crew/runs/${a.id}/overlaps`,
      headers: { 'x-postbox-actor': 'operator' },
    });
    expect(overlaps.json()).toEqual([
      expect.objectContaining({
        id: b.id,
        overlaps: [{ left: 'src/auth', right: 'src/auth/login.ts' }],
      }),
    ]);
    for (const run of [a, b])
      expect(
        h.services.crew
          .listActivity(operator, run.id)
          .filter((e) => e.kind === 'territory_overlap'),
      ).toHaveLength(1);
    const aPlanner = h.services.store.listCrewMembers(a.id).find((m) => m.role === 'planner')!;
    const aCaller = { tenantId: DEFAULT_TENANT, actorId: aPlanner.id };
    await h.services.crew.submitPlan(aCaller, a.id, [{ id: 'a-task', description: 'work' }]);
    h.services.crew.setTerritory(aCaller, a.id, ['src/auth/login.ts']);
    expect(
      h.services.crew.listActivity(operator, a.id).filter((e) => e.kind === 'territory_overlap'),
    ).toHaveLength(1);
    const invalid = await h.app.inject({
      method: 'POST',
      url: '/v1/crew/runs',
      headers: { 'x-postbox-actor': 'operator' },
      payload: {
        brief: 'bad',
        workingContext: { repoPath: '/tmp/awareness-test' },
        territory: ['/absolute'],
      },
    });
    expect(invalid.statusCode).toBe(400);
    const planner = h.services.store.listCrewMembers(c.id).find((m) => m.role === 'planner')!;
    await h.services.crew.submitPlan({ tenantId: DEFAULT_TENANT, actorId: planner.id }, c.id, [
      { id: 'one', description: 'work' },
    ]);
    const put = (actor: string, territory: string[]) =>
      h.app.inject({
        method: 'PUT',
        url: `/v1/crew/runs/${c.id}/territory`,
        headers: { 'x-postbox-actor': actor },
        payload: { territory },
      });
    expect((await put('operator', ['src/auth'])).statusCode).toBe(403);
    expect((await put(planner.id, ['../escape'])).statusCode).toBe(400);
    expect((await put(planner.id, ['src/auth'])).statusCode).toBe(200);
    expect((await put(planner.id, [])).statusCode).toBe(409);
    expect(
      h.services.crew.listActivity(operator, c.id).filter((e) => e.kind === 'territory_overlap'),
    ).toHaveLength(2);
  });
});

it('scopes registry to tenant and active runs', async () => {
  h = await makeHarness();
  const input = {
    brief: 'scope',
    workingContext: { repoPath: '/tmp/awareness-scope' },
    territory: ['src'],
  };
  const a = await h.services.crew.start(operator, input);
  const other = await h.services.crew.start({ tenantId: 'other', actorId: 'operator' }, input);
  expect(
    h.services.crew.registry(operator, input.workingContext.repoPath).map((r) => r.id),
  ).toEqual([a.id]);
  expect(
    h.services.crew
      .registry({ tenantId: 'other', actorId: 'operator' }, input.workingContext.repoPath)
      .map((r) => r.id),
  ).toEqual([other.id]);
  h.services.crew.cancel(operator, a.id);
  expect(h.services.crew.registry(operator, input.workingContext.repoPath)).toEqual([]);
});

it('discovers linked worktrees regardless of bbProject and excludes other repositories', async () => {
  h = await makeHarness();
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'awareness-fixture-'));
  try {
    const repo = join(root, 'repo');
    const linked = join(root, 'linked');
    const other = join(root, 'other');
    execFileSync('git', ['init', repo], { stdio: 'ignore' });
    execFileSync(
      'git',
      [
        '-C',
        repo,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'init',
      ],
      { stdio: 'ignore' },
    );
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'fixture', linked], {
      stdio: 'ignore',
    });
    execFileSync('git', ['init', other], { stdio: 'ignore' });
    const a = await h.services.crew.start(operator, {
      brief: 'a',
      territory: ['src'],
      workingContext: { repoPath: repo, bbProject: 'first' },
    });
    const b = await h.services.crew.start(operator, {
      brief: 'b',
      territory: ['src/a'],
      workingContext: { repoPath: linked, bbProject: 'second' },
    });
    await h.services.crew.start(operator, {
      brief: 'other',
      territory: ['src'],
      workingContext: { repoPath: other },
    });
    expect(h.services.crew.registry(operator, linked).map((r) => r.id)).toEqual(
      expect.arrayContaining([a.id, b.id]),
    );
    expect(h.services.crew.registry(operator, linked)).toHaveLength(2);
    expect(h.services.crew.overlaps(operator, a.id).map((r) => r.id)).toEqual([b.id]);
    expect(h.services.store.getCrewRun(DEFAULT_TENANT, b.id)?.workingContext.repoPath).toBe(linked);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('upgrades old SQLite runs idempotently and persists territory', () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'awareness-db-'));
  const path = join(root, 'old.sqlite');
  try {
    const raw = new Database(path);
    try {
      raw.exec(`CREATE TABLE crew_run (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, brief TEXT NOT NULL, working_context TEXT NOT NULL, config TEXT NOT NULL, state TEXT NOT NULL, summary TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO crew_run VALUES ('old', 'default', 'old', '{"repoPath":"/tmp/old","isolation":"shared"}', '{}', 'planning', NULL, 'a', 'a');`);
    } finally {
      raw.close();
    }
    const store = new SqliteStore(path);
    try {
      const old = store.getCrewRun(DEFAULT_TENANT, 'old')!;
      expect(old.territory).toEqual([]);
      expect(old.territoryUpdated).toBe(false);
      old.territory = ['src'];
      old.territoryUpdated = true;
      store.updateCrewRun(old);
    } finally {
      store.close();
    }
    const reopened = new SqliteStore(path);
    try {
      expect(reopened.getCrewRun(DEFAULT_TENANT, 'old')).toMatchObject({
        territory: ['src'],
        territoryUpdated: true,
      });
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('records overlap and enforces one update through SQLite', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const services = buildServices(
      loadConfig({ AUTH_MODE: 'local' }),
      store,
      new FakeClock(),
      new FakeSpawner(),
      new FakeWaker(),
      new FakeThreadResolver(),
      new FakeProjectResolver(),
    );
    const a = await services.crew.start(operator, {
      brief: 'a',
      workingContext: { repoPath: '/tmp/sqlite-awareness' },
      territory: ['src'],
    });
    const b = await services.crew.start(operator, {
      brief: 'b',
      workingContext: { repoPath: '/tmp/sqlite-awareness' },
    });
    const planner = store.listCrewMembers(b.id).find((m) => m.role === 'planner')!;
    const caller = { tenantId: DEFAULT_TENANT, actorId: planner.id };
    await services.crew.submitPlan(caller, b.id, [{ id: 'task', description: 'work' }]);
    expect(services.crew.setTerritory(caller, b.id, ['src/file'])).toEqual(['src/file']);
    expect(() => services.crew.setTerritory(caller, b.id, [])).toThrow();
    expect(services.crew.overlaps(operator, a.id).map((r) => r.id)).toEqual([b.id]);
    for (const run of [a, b])
      expect(
        store.listCrewActivity(run.id).filter((e) => e.kind === 'territory_overlap'),
      ).toHaveLength(1);
  } finally {
    store.close();
  }
});

it('serializes concurrent coordinator updates and records one new pair', async () => {
  h = await makeHarness();
  const context = { repoPath: '/tmp/concurrent-awareness' };
  const a = await h.services.crew.start(operator, {
    brief: 'a',
    workingContext: context,
    territory: ['src'],
  });
  const b = await h.services.crew.start(operator, { brief: 'b', workingContext: context });
  const planner = h.services.store.listCrewMembers(b.id).find((m) => m.role === 'planner')!;
  await h.services.crew.submitPlan({ tenantId: DEFAULT_TENANT, actorId: planner.id }, b.id, [
    { id: 't', description: 'work' },
  ]);
  const update = () =>
    h.app.inject({
      method: 'PUT',
      url: `/v1/crew/runs/${b.id}/territory`,
      headers: { 'x-postbox-actor': planner.id },
      payload: { territory: ['src/file'] },
    });
  const results = await Promise.all([update(), update()]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  for (const run of [a, b])
    expect(
      h.services.store.listCrewActivity(run.id).filter((e) => e.kind === 'territory_overlap'),
    ).toHaveLength(1);
});

describe.each(['memory', 'sqlite'] as const)('%s awareness atomicity', (kind) => {
  it('allows one concurrent update and rolls back both events and the allowance on failure', async () => {
    const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
    try {
      const services = buildServices(
        loadConfig({ AUTH_MODE: 'local' }),
        store,
        new FakeClock(),
        new FakeSpawner(),
        new FakeWaker(),
        new FakeThreadResolver(),
        new FakeProjectResolver(),
      );
      const context = { repoPath: '/tmp/atomic-awareness' };
      const a = await services.crew.start(operator, {
        brief: 'a',
        workingContext: context,
        territory: ['src'],
      });
      const b = await services.crew.start(operator, { brief: 'b', workingContext: context });
      const planner = store.listCrewMembers(b.id).find((m) => m.role === 'planner')!;
      const caller = { tenantId: DEFAULT_TENANT, actorId: planner.id };
      await services.crew.submitPlan(caller, b.id, [{ id: 't', description: 'work' }]);
      const beforeA = store.listCrewActivity(a.id);
      const beforeB = store.listCrewActivity(b.id);
      const insert = store.insertCrewActivity.bind(store);
      let calls = 0;
      const spy = vi.spyOn(store, 'insertCrewActivity').mockImplementation((event) => {
        if (++calls === 2) throw new Error('injected second event failure');
        insert(event);
      });
      expect(() => services.crew.setTerritory(caller, b.id, ['src/file'])).toThrow(
        'injected second event failure',
      );
      spy.mockRestore();
      expect(store.getCrewRun(DEFAULT_TENANT, b.id)).toMatchObject({
        territory: [],
        territoryUpdated: false,
      });
      expect(store.listCrewActivity(a.id)).toEqual(beforeA);
      expect(store.listCrewActivity(b.id)).toEqual(beforeB);
      const results = await Promise.allSettled([
        Promise.resolve().then(() => services.crew.setTerritory(caller, b.id, ['src/file'])),
        Promise.resolve().then(() => services.crew.setTerritory(caller, b.id, ['src/file'])),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      for (const run of [a, b])
        expect(
          store.listCrewActivity(run.id).filter((e) => e.kind === 'territory_overlap'),
        ).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it.each([
    ['src/file', 'src/file'],
    ['src/file', 'src/another'],
  ])(
    'consumes a successful update %s to %s without duplicate pair events',
    async (initial, updated) => {
      const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
      try {
        const services = buildServices(
          loadConfig({ AUTH_MODE: 'local' }),
          store,
          new FakeClock(),
          new FakeSpawner(),
          new FakeWaker(),
          new FakeThreadResolver(),
          new FakeProjectResolver(),
        );
        const context = { repoPath: '/tmp/noop-awareness' };
        const a = await services.crew.start(operator, {
          brief: 'a',
          workingContext: context,
          territory: ['src'],
        });
        const b = await services.crew.start(operator, {
          brief: 'b',
          workingContext: context,
          territory: [initial],
        });
        const planner = store.listCrewMembers(b.id).find((m) => m.role === 'planner')!;
        const caller = { tenantId: DEFAULT_TENANT, actorId: planner.id };
        await services.crew.submitPlan(caller, b.id, [{ id: 't', description: 'work' }]);
        services.crew.setTerritory(caller, b.id, [updated]);
        expect(store.getCrewRun(DEFAULT_TENANT, b.id)).toMatchObject({
          territory: [updated],
          territoryUpdated: true,
        });
        expect(() => services.crew.setTerritory(caller, b.id, [])).toThrow();
        for (const run of [a, b])
          expect(
            store.listCrewActivity(run.id).filter((e) => e.kind === 'territory_overlap'),
          ).toHaveLength(1);
      } finally {
        store.close();
      }
    },
  );

  it('consumes empty updates, rejects invalid and cross-tenant calls, and excludes terminal runs', async () => {
    const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
    try {
      const services = buildServices(
        loadConfig({ AUTH_MODE: 'local' }),
        store,
        new FakeClock(),
        new FakeSpawner(),
        new FakeWaker(),
        new FakeThreadResolver(),
        new FakeProjectResolver(),
      );
      const context = { repoPath: '/tmp/edge-awareness' };
      const a = await services.crew.start(operator, {
        brief: 'a',
        workingContext: context,
        territory: ['src'],
      });
      const b = await services.crew.start(operator, {
        brief: 'b',
        workingContext: context,
        territory: ['src/file'],
      });
      const planner = store.listCrewMembers(b.id).find((m) => m.role === 'planner')!;
      const caller = { tenantId: DEFAULT_TENANT, actorId: planner.id };
      await services.crew.submitPlan(caller, b.id, [{ id: 't', description: 'work' }]);
      const before = store.getCrewRun(DEFAULT_TENANT, b.id);
      const eventsA = store.listCrewActivity(a.id),
        eventsB = store.listCrewActivity(b.id);
      expect(() => services.crew.setTerritory(caller, b.id, ['../bad'])).toThrow();
      expect(() =>
        services.crew.setTerritory({ tenantId: 'other', actorId: planner.id }, b.id, ['src']),
      ).toThrow();
      expect(() =>
        services.crew.overlaps({ tenantId: 'other', actorId: 'operator' }, b.id),
      ).toThrow();
      expect(store.getCrewRun(DEFAULT_TENANT, b.id)).toEqual(before);
      expect(store.listCrewActivity(a.id)).toEqual(eventsA);
      expect(store.listCrewActivity(b.id)).toEqual(eventsB);
      services.crew.setTerritory(caller, b.id, []);
      expect(() => services.crew.setTerritory(caller, b.id, ['src'])).toThrow();
      expect(store.getCrewRun(DEFAULT_TENANT, b.id)).toMatchObject({
        territory: [],
        territoryUpdated: true,
      });
      for (const state of ['done', 'stopped', 'failed'] as const) {
        const terminal = store.getCrewRun(DEFAULT_TENANT, a.id)!;
        store.updateCrewRun({ ...terminal, state });
        expect(services.crew.registry(operator, context.repoPath).map((r) => r.id)).not.toContain(
          a.id,
        );
        expect(services.crew.overlaps(operator, a.id)).toEqual([]);
      }
    } finally {
      store.close();
    }
  });
});
