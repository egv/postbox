import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const NOW = '2026-12-24T12:00:00.000Z';
const cleanup: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) close();
});

function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'postbox-schema-upgrades-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'store.sqlite');
}

function rawDatabase(path: string): Database.Database {
  const db = new Database(path);
  cleanup.push(() => {
    if (db.open) db.close();
  });
  return db;
}

function openStore(path: string) {
  const db = rawDatabase(path);
  const store = new SqliteStore(path, () => db);
  return { db, store };
}

const legacyRunSchema = `
  CREATE TABLE crew_run (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, brief TEXT NOT NULL,
    working_context TEXT NOT NULL, config TEXT NOT NULL, state TEXT NOT NULL,
    summary TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  INSERT INTO crew_run VALUES ('run', 'default', 'preserved brief', '{}', '{}',
    'executing', NULL, '${NOW}', '${NOW}');
`;

describe('SQLite schema legacy upgrades', () => {
  it.each([false, true])(
    'preserves populated legacy members and all indexes after rebuilding (host columns: %s)',
    (hasHostColumns) => {
      const path = databasePath();
      const legacy = rawDatabase(path);
      legacy.exec(`
        CREATE TABLE crew_member (
          id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('planner','worker','reviewer')), bb_thread_id TEXT,
          state TEXT NOT NULL CHECK (state IN ('spawning','active','dead','finished')),
          last_heartbeat_at TEXT, current_activity TEXT, created_at TEXT NOT NULL
          ${hasHostColumns ? ', host TEXT, environment_id TEXT' : ''}
        );
      `);
      const member = {
        id: 'member',
        tenant_id: 'default',
        crew_run_id: 'run',
        role: 'worker',
        bb_thread_id: 'thread',
        state: 'active',
        last_heartbeat_at: NOW,
        current_activity: 'preserved activity',
        created_at: NOW,
        ...(hasHostColumns ? { host: 'mac-builder', environment_id: 'environment' } : {}),
      };
      legacy
        .prepare(
          `INSERT INTO crew_member (${Object.keys(member).join(', ')})
           VALUES (${Object.keys(member)
             .map((column) => `@${column}`)
             .join(', ')})`,
        )
        .run(member);
      legacy.close();

      for (let reopen = 0; reopen < 2; reopen++) {
        const { db, store } = openStore(path);
        expect(db.prepare('SELECT * FROM crew_member').get()).toEqual({
          ...member,
          host: hasHostColumns ? 'mac-builder' : null,
          environment_id: hasHostColumns ? 'environment' : null,
        });
        const indexes = db.prepare('PRAGMA index_list(crew_member)').all() as Array<{
          name: string;
        }>;
        expect(indexes.map(({ name }) => name)).toEqual(
          expect.arrayContaining([
            'ix_crew_member_run',
            'ix_crew_input_member_thread',
            'ix_live_member_thread',
          ]),
        );
        expect(() =>
          db.prepare("UPDATE crew_member SET role = 'custom-worker'").run(),
        ).not.toThrow();
        db.prepare("UPDATE crew_member SET role = 'worker'").run();
        store.close();
      }
    },
  );

  it('preserves edited roles and a partially migrated host while adding project scope', () => {
    const path = databasePath();
    const legacy = rawDatabase(path);
    legacy.exec(`
      CREATE TABLE crew_role (
        tenant_id TEXT NOT NULL, key TEXT NOT NULL, label TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('coordinator','worker','reviewer')),
        description TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT,
        tags TEXT NOT NULL DEFAULT '[]', host TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, key)
      );
    `);
    const role = {
      tenant_id: 'default',
      key: 'planner',
      label: 'Edited planner',
      kind: 'coordinator',
      description: 'Preserved description',
      prompt: 'Preserved prompt',
      model: 'pinned-model',
      tags: '["planning"]',
      host: 'planning-host',
      created_at: NOW,
      updated_at: NOW,
    };
    legacy
      .prepare(
        `INSERT INTO crew_role VALUES
         (@tenant_id, @key, @label, @kind, @description, @prompt, @model, @tags, @host,
          @created_at, @updated_at)`,
      )
      .run(role);
    legacy.close();

    for (let reopen = 0; reopen < 2; reopen++) {
      const { db, store } = openStore(path);
      expect(
        db.prepare("SELECT * FROM crew_role WHERE key = 'planner' AND project_path = ''").get(),
      ).toEqual({ ...role, project_path: '' });
      const primaryKey = db.prepare('PRAGMA table_info(crew_role)').all() as Array<{
        name: string;
        pk: number;
      }>;
      expect(
        primaryKey
          .filter(({ pk }) => pk > 0)
          .sort((a, b) => a.pk - b.pk)
          .map(({ name }) => name),
      ).toEqual(['tenant_id', 'project_path', 'key']);
      store.close();
    }
  });

  it.each(['all updates', 'public columns'] as const)(
    'upgrades legacy revision triggers and preserves private evidence behavior (%s)',
    (triggerVersion) => {
      const path = databasePath();
      const legacy = rawDatabase(path);
      legacy.exec(`
        ${legacyRunSchema}
        CREATE TABLE task (
          id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
          description TEXT NOT NULL, depends_on TEXT NOT NULL DEFAULT '[]', role TEXT,
          state TEXT NOT NULL, claimed_by TEXT, attempt INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, worker_failure_proof TEXT
        );
        INSERT INTO task VALUES ('task', 'default', 'run', 'preserved task', '[]', 'worker',
          'ready', NULL, 0, '${NOW}', '${NOW}', NULL);
        CREATE TABLE crew_revision (
          tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, revision INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, run_id)
        );
        INSERT INTO crew_revision VALUES ('default', 'run', 7);
        CREATE TABLE crew_change_record (
          tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
          payload TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (tenant_id, run_id, kind, key)
        );
        CREATE TRIGGER crew_record_revision_insert AFTER INSERT ON crew_change_record BEGIN
          UPDATE crew_revision SET revision = revision + 1
          WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id;
        END;
        CREATE TRIGGER task_revision_update
        AFTER UPDATE ${triggerVersion === 'public columns' ? 'OF description, depends_on, role, state, claimed_by, attempt, updated_at' : ''} ON task BEGIN
          UPDATE crew_revision SET revision = revision + 1
          WHERE tenant_id = NEW.tenant_id AND run_id = NEW.crew_run_id;
        END;
      `);
      legacy.close();

      for (let reopen = 0; reopen < 2; reopen++) {
        const { db, store } = openStore(path);
        const before = 7 + reopen * 3;
        expect(store.getCrewRevision('default', 'run')).toBe(before);
        expect(store.getCrewRun('default', 'run')?.brief).toBe('preserved brief');
        expect(store.getTask('default', 'task')?.description).toBe('preserved task');
        db.prepare('UPDATE task SET worker_failure_proof = ? WHERE id = ?').run(
          `private-${reopen}`,
          'task',
        );
        const record = db.prepare('INSERT INTO crew_change_record VALUES (?, ?, ?, ?, ?, ?)');
        record.run('default', 'run', 'embedded_capacity', `private-${reopen}`, '{}', '{}');
        expect(store.getCrewRevision('default', 'run')).toBe(before);
        record.run('default', 'run', 'request', `public-${reopen}`, '{}', '{}');
        expect(store.getCrewRevision('default', 'run')).toBe(before + 1);
        db.prepare('UPDATE task SET host = ?, worker_host = ?, worker_environment_id = ?').run(
          `host-${reopen}`,
          `worker-${reopen}`,
          `environment-${reopen}`,
        );
        expect(store.getCrewRevision('default', 'run')).toBe(before + 2);
        db.prepare("UPDATE task SET state = 'in_progress'").run();
        expect(store.getCrewRevision('default', 'run')).toBe(before + 3);
        store.close();
      }
    },
  );

  it.each(['fresh', 'legacy', 'blessed legacy'] as const)(
    'preserves crew identity lineage across schema initialization and reopen (%s)',
    (kind) => {
      const path = databasePath();
      if (kind !== 'fresh') {
        const legacy = rawDatabase(path);
        legacy.exec(legacyRunSchema);
        if (kind === 'blessed legacy')
          legacy.exec(`
            CREATE TABLE crew_input_lineage (id INTEGER PRIMARY KEY CHECK (id = 1));
            INSERT INTO crew_input_lineage VALUES (1);
          `);
        legacy.close();
      }
      for (let reopen = 0; reopen < 2; reopen++) {
        const { store } = openStore(path);
        expect(store.attributableCrewIdentity).toBe(kind !== 'legacy');
        store.close();
      }
      const { store } = openStore(path);
      store.blessCrewIdentityLineage();
      store.close();
      const reopened = openStore(path);
      expect(reopened.store.attributableCrewIdentity).toBe(true);
    },
  );

  it('rolls back schema changes and closes the injected connection when initialization fails', () => {
    const path = databasePath();
    const legacy = rawDatabase(path);
    legacy.exec(`
      CREATE TABLE shared_run (
        tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (tenant_id, run_id)
      );
      INSERT INTO shared_run VALUES ('default', 'run', 'invalid legacy json');
    `);
    const close = vi.spyOn(legacy, 'close');
    expect(() => new SqliteStore(path, () => legacy)).toThrow(/malformed JSON/);
    expect(close).toHaveBeenCalledOnce();
    expect(legacy.open).toBe(false);

    const persisted = rawDatabase(path);
    expect(persisted.prepare('SELECT * FROM shared_run').all()).toEqual([
      { tenant_id: 'default', run_id: 'run', payload: 'invalid legacy json' },
    ]);
    expect(
      persisted.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all(),
    ).toEqual([{ name: 'shared_run' }]);
  });
});
