import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { buildServices, type Services } from '../../src/services/container';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeWaker } from '../helpers';
import {
  DEFAULT_TENANT,
  type Caller,
  type CrewMember,
  type RoleDefinition,
} from '../../src/domain/types';

/**
 * Feature 007 on the real sqlite store. These assert the orchestration path that
 * the in-memory suite cannot: that a crew member carrying a CUSTOM role key
 * persists (the dropped `crew_member.role` CHECK, FR-003), that the planner is
 * handed a tag-annotated roster (FR-002), and that the table-rebuild migration
 * fixes a pre-007 database. No engine code scores tags — selection is the
 * planner's (FR-005), so these only exercise persistence + routing.
 */

function caller(actorId: string): Caller {
  return { tenantId: DEFAULT_TENANT, actorId };
}

const customRole = (over: Partial<RoleDefinition>): RoleDefinition => ({
  key: 'doc-writer',
  label: 'Doc Writer',
  kind: 'worker',
  description: 'writes docs',
  prompt: 'do the docs',
  model: null,
  tags: [],
  ...over,
});

interface SqliteHarness {
  services: Services;
  spawner: FakeSpawner;
  store: SqliteStore;
}

function makeSqliteHarness(dbPath = ':memory:'): SqliteHarness {
  const config = loadConfig({ AUTH_MODE: 'local' });
  const clock = new FakeClock();
  const store = new SqliteStore(dbPath);
  const spawner = new FakeSpawner();
  const waker = new FakeWaker();
  const services = buildServices(config, store, clock, spawner, waker);
  return { services, spawner, store };
}

/** Member actor ids whose role key equals `roleKey`, read back from sqlite. */
function membersByRoleKey(store: SqliteStore, runId: string, roleKey: string): string[] {
  return store
    .listCrewMembers(runId)
    .filter((m) => m.role === roleKey)
    .map((m) => m.id);
}

describe('custom-role orchestration on the sqlite store (007 FR-002, FR-003)', () => {
  it('runs a custom-role plan to done on sqlite and hands the planner a tag-annotated roster', async () => {
    const { services, spawner, store } = makeSqliteHarness();
    const op = caller('operator');
    services.crewRoles.upsert(
      DEFAULT_TENANT,
      customRole({ key: 'doc-writer', kind: 'worker', tags: ['docs'] }),
    );

    const run = await services.crew.start(op, {
      brief: 'ship it',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3 },
    });

    // FR-002: the planner's roster lists the custom role with its tags.
    const plannerReq = spawner.requests.find((r) => r.role === 'planner');
    expect(plannerReq?.roleRoster).toContain('doc-writer');
    expect(plannerReq?.roleRoster).toContain('tags: [docs]');

    const planner = membersByRoleKey(store, run.id, 'planner')[0]!;
    await services.crew.submitPlan(caller(planner), run.id, [
      { id: 'docs', description: 'write docs', dependsOn: [], role: 'doc-writer' },
    ]);

    // FR-003: a member with a custom role key persisted on sqlite (the old
    // CHECK (role IN ('planner','worker','reviewer')) would have rejected this).
    const docWriter = membersByRoleKey(store, run.id, 'doc-writer')[0]!;
    expect(docWriter).toBeDefined();
    expect(store.getCrewMember(DEFAULT_TENANT, docWriter)?.role).toBe('doc-writer');

    // The custom-role worker claims only its tagged task and drives it to done.
    const docs = services.crew.claimTask(caller(docWriter), run.id)!;
    expect(docs.id).toBe(`${run.id}:docs`);
    await services.crew.reportOutcome(caller(docWriter), run.id, docs.id, 'completed');

    const reviewer = membersByRoleKey(store, run.id, 'reviewer')[0]!;
    await services.crew.submitReview(caller(reviewer), run.id, docs.id, 'SHIP', 'ok');

    const final = services.crew.getRunDetail(op, run.id);
    expect(final.run.state).toBe('done');
    expect(final.tasks.every((t) => t.state === 'completed')).toBe(true);
    store.close();
  });

  it('hands the planner an empty roster when only built-in roles exist (byte-equal brief)', async () => {
    const { services, spawner, store } = makeSqliteHarness();
    await services.crew.start(caller('operator'), {
      brief: 'b',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3 },
    });
    const plannerReq = spawner.requests.find((r) => r.role === 'planner');
    expect(plannerReq?.roleRoster).toBe('');
    store.close();
  });
});

describe('sqlite migration drops the crew_member.role CHECK (007 FR-003)', () => {
  it('rebuilds a pre-007 crew_member table so custom-role members persist', () => {
    const dbPath = join(tmpdir(), `postbox-mig-${randomUUID()}.db`);
    try {
      // Seed a database with the pre-007 crew_member schema: role is constrained
      // to the three built-in slots by a CHECK, exactly as it shipped in 006.
      const raw = new Database(dbPath);
      raw.exec(
        `CREATE TABLE crew_member (
           id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
           role TEXT NOT NULL CHECK (role IN ('planner','worker','reviewer')), bb_thread_id TEXT,
           state TEXT NOT NULL CHECK (state IN ('spawning','active','dead','finished')),
           last_heartbeat_at TEXT, current_activity TEXT, created_at TEXT NOT NULL
         );`,
      );
      raw.close();

      // Opening the store runs the idempotent table-rebuild migration.
      const store = new SqliteStore(dbPath);
      const member: CrewMember = {
        id: 'm1',
        tenantId: DEFAULT_TENANT,
        crewRunId: 'r1',
        role: 'doc-writer',
        bbThreadId: null,
        state: 'spawning',
        lastHeartbeatAt: null,
        currentActivity: null,
        createdAt: '2026-01-01T00:00:00Z',
      };
      // Would throw a CHECK-constraint error before the migration.
      store.insertCrewMember(member);
      expect(store.getCrewMember(DEFAULT_TENANT, 'm1')?.role).toBe('doc-writer');
      store.close();
    } finally {
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
    }
  });
});
