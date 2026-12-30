import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { SharedConfiguration } from '../../src/domain/shared';
import { CharterSnapshots } from '../../src/services/charter';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { PortalAuthService } from '../../src/services/portal-auth';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { initializePortalAuthSchema } from '../../src/store/sqlite/schema';

const NOW = '2026-12-24T12:00:00.000Z';
const TENANT = 'shared:schema-test';
const serviceTables = [
  'pool_invite',
  'pool_invite_scope',
  'pool_runner_credential',
  'pool_publication_intent',
  'pool_attempt_source',
  'portal_session',
  'portal_oauth_state',
  'portal_device_flow',
  'charter_snapshot',
] as const;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});
function databasePath() {
  const directory = mkdtempSync(join(tmpdir(), 'postbox-schema-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'store.sqlite');
}
function openDatabase(path = ':memory:') {
  const db = new Database(path);
  cleanup.push(() => {
    if (db.open) db.close();
  });
  return db;
}
function openStore(path = ':memory:') {
  const db = openDatabase(path);
  const store = new SqliteStore(path, () => db);
  return { store, db };
}
function columns(db: Database.Database, table: string) {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    ({ name }) => name,
  );
}
function schema(db: Database.Database) {
  return db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .all();
}
function expectServiceSchema(db: Database.Database) {
  const tables = (
    db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as Array<{
      name: string;
    }>
  ).map(({ name }) => name);
  expect(tables).toEqual(expect.arrayContaining([...serviceTables]));
  expect(columns(db, 'pool_invite_scope')).toContain('allowed_capabilities');
  expect(columns(db, 'crew_run')).toContain('charter_sha256');
  expect(columns(db, 'run_git_state')).toContain('charter_sha256');
  expect(columns(db, 'run_git_state')).toContain('peer_preparations');
  for (const [table, index, expectedColumns] of [
    ['pool_invite', 'ix_pool_invite_tenant', ['tenant_id', 'repo_scope']],
    ['pool_publication_intent', 'ix_pool_publication_pending', ['tenant_id', 'scope_id', 'state']],
    ['portal_session', 'ix_portal_session_expiry', ['tenant_id', 'expires_at']],
  ] as const) {
    expect(db.prepare('SELECT tbl_name FROM sqlite_schema WHERE name = ?').get(index)).toEqual({
      tbl_name: table,
    });
    expect(
      (
        db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index) as Array<{
          name: string;
        }>
      ).map(({ name }) => name),
    ).toEqual(expectedColumns);
  }
  expect(db.prepare('PRAGMA foreign_key_list(crew_run)').all()).toContainEqual(
    expect.objectContaining({ table: 'charter_snapshot', from: 'charter_sha256', to: 'sha256' }),
  );
}
function sharedConfiguration(): SharedConfiguration {
  return {
    collaborationId: 'schema-test',
    keyId: 'schema-test',
    replayKey: Buffer.alloc(32, 1),
    credentials: [],
    verifyRepository: async (repository) => repository,
  };
}

// These populated tables predate allowed_capabilities and the two charter columns.
// Keep this fixture independent of the current production schema.
const legacyInviteSchema = `
  CREATE TABLE pool_invite (
    invite_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, code_hash TEXT NOT NULL UNIQUE,
    repo_scope TEXT NOT NULL, allowed_roles TEXT NOT NULL DEFAULT '[]',
    max_slots_ceiling INTEGER NOT NULL, expires_at TEXT NOT NULL, max_uses INTEGER NOT NULL,
    used_count INTEGER NOT NULL DEFAULT 0, created_by_actor_id TEXT NOT NULL,
    created_at TEXT NOT NULL, revoked_at TEXT);
  CREATE TABLE pool_invite_scope (
    invite_id TEXT PRIMARY KEY REFERENCES pool_invite(invite_id) ON DELETE CASCADE,
    scope_id TEXT NOT NULL, installation_id TEXT NOT NULL, repository_id TEXT NOT NULL);
`;
const legacySchema = `${legacyInviteSchema}
  CREATE TABLE crew_run (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, brief TEXT NOT NULL,
    working_context TEXT NOT NULL, config TEXT NOT NULL, state TEXT NOT NULL,
    summary TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE run_git_state (
    tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL, base_branch TEXT NOT NULL,
    base_sha TEXT NOT NULL, integration_branch TEXT NOT NULL, integration_sha TEXT NOT NULL,
    updated_at TEXT NOT NULL, PRIMARY KEY (tenant_id, crew_run_id));
  CREATE TABLE charter_snapshot (
    sha256 TEXT PRIMARY KEY, content TEXT NOT NULL, sources_json TEXT NOT NULL,
    created_at TEXT NOT NULL);
  CREATE TABLE pool_runner_credential (
    tenant_id TEXT NOT NULL, credential_id TEXT NOT NULL, expires_at TEXT NOT NULL,
    payload TEXT NOT NULL, PRIMARY KEY (tenant_id, credential_id));
  CREATE TABLE pool_publication_intent (
    tenant_id TEXT NOT NULL, scope_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
    task_id TEXT NOT NULL, attempt INTEGER NOT NULL, assignment_id TEXT NOT NULL,
    source_digest TEXT NOT NULL, base_sha TEXT NOT NULL, reviewed_sha TEXT NOT NULL,
    integrated_sha TEXT, state TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, crew_run_id, task_id, attempt));
  CREATE TABLE pool_attempt_source (
    tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL, task_id TEXT NOT NULL,
    attempt INTEGER NOT NULL, assignment_id TEXT NOT NULL, source_digest TEXT NOT NULL,
    PRIMARY KEY (tenant_id, crew_run_id, task_id, attempt));
  CREATE TABLE portal_session (
    tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, github_user_id TEXT NOT NULL,
    github_login TEXT NOT NULL, role TEXT NOT NULL, scopes TEXT NOT NULL,
    token_ciphertext TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    verified_at TEXT NOT NULL, revoked_at TEXT, PRIMARY KEY (tenant_id, session_id));
  CREATE TABLE portal_oauth_state (
    tenant_id TEXT NOT NULL, state_id TEXT NOT NULL, state_hash TEXT NOT NULL,
    nonce_hash TEXT NOT NULL, verifier_ciphertext TEXT NOT NULL, created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL, consumed_at TEXT, PRIMARY KEY (tenant_id, state_id));
  CREATE TABLE portal_device_flow (
    tenant_id TEXT NOT NULL, handle_hash TEXT NOT NULL, device_code_ciphertext TEXT NOT NULL,
    interval INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    consumed_at TEXT, PRIMARY KEY (tenant_id, handle_hash));
`;

function seedLegacy(db: Database.Database) {
  db.exec(legacySchema);
  db.prepare('INSERT INTO pool_invite VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'invite-a',
    TENANT,
    'code-hash',
    'owner/repo',
    '["worker"]',
    3,
    '2099-01-01T00:00:00.000Z',
    5,
    2,
    'actor-a',
    NOW,
    null,
  );
  db.prepare('INSERT INTO pool_invite_scope VALUES (?, ?, ?, ?)').run(
    'invite-a',
    'scope-a',
    'installation-a',
    'repository-a',
  );
  db.prepare('INSERT INTO crew_run VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'run-a',
    TENANT,
    'legacy brief',
    '{}',
    '{}',
    'executing',
    null,
    NOW,
    NOW,
  );
  db.prepare('INSERT INTO run_git_state VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    TENANT,
    'run-a',
    'main',
    'base-sha',
    'integration',
    'integration-sha',
    NOW,
  );
  db.prepare('INSERT INTO charter_snapshot VALUES (?, ?, ?, ?)').run(
    'charter-a',
    'existing charter',
    '["legacy.md"]',
    NOW,
  );
}

function serviceRows(db: Database.Database) {
  return Object.fromEntries(
    serviceTables.map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]),
  );
}

function seedServiceRows(db: Database.Database) {
  db.prepare('INSERT INTO pool_runner_credential VALUES (?, ?, ?, ?)').run(
    TENANT,
    'credential-a',
    '2099-01-01T00:00:00.000Z',
    '{"legacy":true}',
  );
  db.prepare('INSERT INTO pool_publication_intent VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    TENANT,
    'scope-a',
    'run-a',
    'task-a',
    2,
    'assignment-a',
    'source-digest',
    'base-sha',
    'reviewed-sha',
    'integrated-sha',
    'published',
    NOW,
  );
  db.prepare('INSERT INTO pool_attempt_source VALUES (?, ?, ?, ?, ?, ?)').run(
    TENANT,
    'run-a',
    'task-a',
    2,
    'assignment-a',
    'source-digest',
  );
  db.prepare('INSERT INTO portal_session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    TENANT,
    'session-a',
    'user-a',
    'login-a',
    'contributor',
    '[]',
    'opaque-ciphertext',
    NOW,
    '2099-01-01T00:00:00.000Z',
    NOW,
    null,
  );
  db.prepare('INSERT INTO portal_oauth_state VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    TENANT,
    'state-a',
    'state-hash',
    'nonce-hash',
    'opaque-verifier',
    NOW,
    '2099-01-01T00:00:00.000Z',
    null,
  );
  db.prepare('INSERT INTO portal_device_flow VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    TENANT,
    'handle-hash',
    'opaque-device-code',
    5,
    NOW,
    '2099-01-01T00:00:00.000Z',
    null,
  );
}

describe('SQLite schema initialization', () => {
  it('creates pool, publication, portal authentication, and charter storage before any services', () => {
    const { store, db } = openStore();
    expectServiceSchema(db);
    expect(store.attributableCrewIdentity).toBe(true);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.inTransaction).toBe(false);
  });

  it('migrates populated legacy columns on open and preserves service records on repeated reopen', () => {
    const path = databasePath();
    const legacy = openDatabase(path);
    seedLegacy(legacy);
    seedServiceRows(legacy);
    const originalServiceRows = serviceRows(legacy);
    const originalInvite = legacy.prepare('SELECT * FROM pool_invite').get();
    const originalScope = legacy.prepare('SELECT * FROM pool_invite_scope').get() as object;
    const originalRun = legacy.prepare('SELECT * FROM crew_run').get() as object;
    const originalGit = legacy.prepare('SELECT * FROM run_git_state').get() as object;
    const originalCharter = legacy.prepare('SELECT * FROM charter_snapshot').get();
    legacy.close();
    let persistedRows: ReturnType<typeof serviceRows> | undefined;
    let initializedSchema: ReturnType<typeof schema> | undefined;
    for (let reopen = 0; reopen < 3; reopen++) {
      const { store, db } = openStore(path);
      expectServiceSchema(db);
      expect(store.attributableCrewIdentity).toBe(false);
      expect(db.prepare('SELECT * FROM pool_invite').get()).toEqual(originalInvite);
      expect(db.prepare('SELECT * FROM pool_invite_scope').get()).toEqual({
        ...originalScope,
        allowed_capabilities: reopen === 0 ? null : '["typescript"]',
      });
      expect(db.prepare('SELECT * FROM crew_run').get()).toEqual({
        ...originalRun,
        territory: '[]',
        territory_updated: 0,
        charter_sha256: reopen === 0 ? null : 'charter-a',
      });
      expect(db.prepare('SELECT * FROM run_git_state').get()).toEqual({
        ...originalGit,
        charter_sha256: reopen === 0 ? null : 'charter-a',
        peer_preparations: null,
      });
      expect(store.getRunGitState(TENANT, 'run-a')).toMatchObject({
        baseSha: 'base-sha',
        integrationSha: 'integration-sha',
        charterSha256: reopen === 0 ? null : 'charter-a',
      });
      expect(db.prepare('SELECT * FROM charter_snapshot').get()).toEqual(originalCharter);
      if (reopen === 0) {
        for (const table of serviceTables) {
          if (table === 'portal_session')
            expect(db.prepare('SELECT * FROM portal_session').all()).toEqual(
              (originalServiceRows.portal_session as object[]).map((row) => ({
                ...row,
                checked_scopes: '[]',
              })),
            );
          else if (table !== 'pool_invite_scope')
            expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(originalServiceRows[table]);
        }
        db.exec(`
          UPDATE pool_invite_scope SET allowed_capabilities = '["typescript"]';
          UPDATE crew_run SET charter_sha256 = 'charter-a';
          UPDATE run_git_state SET charter_sha256 = 'charter-a';
          UPDATE portal_session SET checked_scopes = '["scope-a"]';
        `);
        persistedRows = serviceRows(db);
        initializedSchema = schema(db);
      } else {
        expect(serviceRows(db)).toEqual(persistedRows);
        expect(schema(db)).toEqual(initializedSchema);
      }
      store.close();
    }
  });

  it('preserves confirmed preparation through publication updates and restart', () => {
    const path = databasePath();
    const { store } = openStore(path);
    const pin = {
      tenantId: TENANT,
      crewRunId: 'run-a',
      baseBranch: 'main',
      baseSha: 'a'.repeat(40),
      integrationBranch: 'postbox/run-run-a',
      integrationSha: 'b'.repeat(40),
      updatedAt: NOW,
    };
    const preparation = {
      depId: 'peer-dependency',
      satisfiedSha: 'c'.repeat(40),
      expectedIntegrationSha: pin.integrationSha,
      state: 'confirmed' as const,
      integratedSha: 'd'.repeat(40),
      updatedAt: NOW,
    };
    store.upsertRunGitState({ ...pin, peerPreparations: [preparation] });
    store.upsertRunGitState({ ...pin, integrationSha: 'e'.repeat(40) });
    store.upsertRunGitState({ ...pin, tenantId: 'another-tenant', peerPreparations: [] });
    store.upsertRunGitState({ ...pin, crewRunId: 'another-run', peerPreparations: [] });
    store.close();

    const restarted = openStore(path).store;
    expect(restarted.getRunGitState(TENANT, pin.crewRunId)).toMatchObject({
      integrationSha: 'e'.repeat(40),
      peerPreparations: [preparation],
    });
    expect(restarted.getRunGitState('another-tenant', pin.crewRunId)?.peerPreparations).toEqual([]);
    expect(restarted.getRunGitState(TENANT, 'another-run')?.peerPreparations).toEqual([]);
  });

  it('persists conflict details and rolls back a failed preparation transition', () => {
    const path = databasePath();
    const { store } = openStore(path);
    const pin = {
      tenantId: TENANT,
      crewRunId: 'run-a',
      baseBranch: 'main',
      baseSha: 'a'.repeat(40),
      integrationBranch: 'postbox/run-run-a',
      integrationSha: 'b'.repeat(40),
      updatedAt: NOW,
    };
    const conflict = {
      depId: 'peer-dependency',
      satisfiedSha: 'c'.repeat(40),
      expectedIntegrationSha: pin.integrationSha,
      state: 'conflict' as const,
      conflictingPaths: ['src/change.ts'],
      updatedAt: NOW,
    };
    store.upsertRunGitState({ ...pin, peerPreparations: [conflict] });
    expect(() =>
      store.transaction(() => {
        store.upsertRunGitState({ ...pin, peerPreparations: [] });
        throw new Error('transition failed');
      }),
    ).toThrow('transition failed');
    store.close();
    expect(openStore(path).store.getRunGitState(TENANT, pin.crewRunId)?.peerPreparations).toEqual([
      conflict,
    ]);
  });

  it('keeps the initialized schema when services use the injected store connection', () => {
    const { store, db } = openStore();
    expectServiceSchema(db);
    const before = schema(db);
    const shared = sharedConfiguration();
    const pool = new PoolInvitesService({
      coordinatorUrl: 'https://coordinator.example',
      binaryBaseUrl: 'https://artifacts.example/releases',
      verifyGitHubIdentity: async () => null,
      shared,
      store,
      database: db,
    });
    expect(pool).toBeInstanceOf(PoolInvitesService);
    const portal = new PortalAuthService({
      coordinatorUrl: 'https://coordinator.example',
      portal: { githubClientId: 'client-a', sessionSigningKey: Buffer.alloc(32, 2) },
      fetch: async () => {
        throw new Error('unexpected network request');
      },
      shared,
      store,
      database: db,
    });
    portal.startOAuth();
    expect(db.prepare('SELECT tenant_id FROM portal_oauth_state').all()).toEqual([
      { tenant_id: TENANT },
    ]);
    expect(new CharterSnapshots(db).get(TENANT, 'missing')).toBeNull();
    expect(schema(db)).toEqual(before);
    expect(db.open).toBe(true);
  });

  it('migrates completed portal checks on standalone legacy connections and preserves them on reinitialization', () => {
    const db = openDatabase();
    seedLegacy(db);
    seedServiceRows(db);
    const original = db.prepare('SELECT * FROM portal_session').get() as object;
    initializePortalAuthSchema(db);
    expect(db.prepare('SELECT * FROM portal_session').get()).toEqual({
      ...original,
      checked_scopes: '[]',
    });
    db.prepare('UPDATE portal_session SET checked_scopes = ?').run('["scope-a"]');
    initializePortalAuthSchema(db);
    expect(db.prepare('SELECT * FROM portal_session').get()).toEqual({
      ...original,
      checked_scopes: '["scope-a"]',
    });
    expect(db.inTransaction).toBe(false);
  });

  it('supports standalone charter initialization on a caller-owned legacy connection', () => {
    const db = openDatabase();
    db.exec('CREATE TABLE crew_run (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)');
    db.prepare('INSERT INTO crew_run VALUES (?, ?)').run('run-a', TENANT);
    for (let initialization = 0; initialization < 2; initialization++) {
      const snapshots = new CharterSnapshots(db);
      expect(columns(db, 'crew_run')).toEqual(['id', 'tenant_id', 'charter_sha256']);
      expect(snapshots.get(TENANT, 'run-a')).toBeNull();
      expect(db.prepare('SELECT id, tenant_id FROM crew_run').all()).toEqual([
        { id: 'run-a', tenant_id: TENANT },
      ]);
      expect(db.open).toBe(true);
      expect(db.inTransaction).toBe(false);
    }
  });

  it('initializes standalone pool and portal services using the caller store transaction', () => {
    const db = openDatabase();
    db.exec(legacyInviteSchema);
    const store = new MemoryStore();
    store.transaction = (operation) => db.transaction(operation).immediate();
    const shared = sharedConfiguration();
    for (let initialization = 0; initialization < 2; initialization++) {
      new PoolInvitesService({
        coordinatorUrl: 'https://coordinator.example',
        binaryBaseUrl: 'https://artifacts.example/releases',
        verifyGitHubIdentity: async () => null,
        shared,
        store,
        database: db,
      });
      const portal = new PortalAuthService({
        coordinatorUrl: 'https://coordinator.example',
        portal: { githubClientId: 'client-a', sessionSigningKey: Buffer.alloc(32, 2) },
        fetch: async () => {
          throw new Error('unexpected network request');
        },
        shared,
        store,
        database: db,
      });
      portal.startOAuth();
      expect(db.prepare('SELECT tenant_id FROM portal_oauth_state').all()).toHaveLength(
        initialization + 1,
      );
      expect(columns(db, 'pool_invite_scope')).toContain('allowed_capabilities');
      for (const table of serviceTables.filter((table) => table !== 'charter_snapshot'))
        expect(columns(db, table).length).toBeGreaterThan(0);
      expect(db.open).toBe(true);
      expect(db.inTransaction).toBe(false);
    }
  });

  it('rejects pool and portal connections outside the store transaction before creating tables', () => {
    const db = openDatabase();
    const options = {
      coordinatorUrl: 'https://coordinator.example',
      shared: sharedConfiguration(),
      store: new MemoryStore(),
      database: db,
    };
    expect(
      () =>
        new PoolInvitesService({
          ...options,
          binaryBaseUrl: 'https://artifacts.example/releases',
          verifyGitHubIdentity: async () => null,
        }),
    ).toThrow('pool invite storage must share the coordinator store database connection');
    expect(
      () =>
        new PortalAuthService({
          ...options,
          portal: { githubClientId: 'client-a', sessionSigningKey: Buffer.alloc(32, 2) },
        }),
    ).toThrow('portal storage must share the coordinator store database connection');
    expect(schema(db)).toEqual([]);
    expect(db.open).toBe(true);
  });
});
