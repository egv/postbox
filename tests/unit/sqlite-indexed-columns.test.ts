import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  SharedRunRecord,
  SharedSessionRecord,
  SharedWebhookRecord,
} from '../../src/domain/shared';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const NOW = '2026-12-24T12:00:00.000Z';
const LATER = '2026-12-24T12:00:00.001Z';
const TENANT = 'tenant-a';
const SCOPE = 'scope-a';
const INTEGRATION = 'integration-a';
const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) close();
});
function run(overrides: Partial<SharedRunRecord & { updatedAt: string }> = {}) {
  return {
    tenantId: TENANT,
    runId: 'run-a',
    scopeId: SCOPE,
    parentIssueId: 'issue-a',
    planningAttempt: 0,
    planningState: 'queued',
    projectionState: 'pending',
    taskLabels: {},
    memberIdentities: [],
    ...overrides,
  } satisfies SharedRunRecord & { updatedAt?: string };
}
function session(overrides: Partial<SharedSessionRecord> = {}): SharedSessionRecord {
  return {
    tenantId: TENANT,
    sessionId: 'session-a',
    scopeId: SCOPE,
    actorId: 'actor-a',
    credentialId: 'credential-a',
    userId: 'user-a',
    poolId: 'pool-a',
    hostId: 'host-a',
    agentId: 'agent-a',
    bootId: 'boot-a',
    roles: ['worker'],
    capabilities: [],
    workspaceIds: [],
    maxConcurrent: 1,
    runnerType: 'cli',
    provider: 'provider-a',
    generation: 0,
    expiresAt: LATER,
    status: 'active',
    activity: 'ready',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}
function webhook(overrides: Partial<SharedWebhookRecord> = {}): SharedWebhookRecord {
  return {
    tenantId: TENANT,
    integrationId: INTEGRATION,
    deliveryId: 'delivery-a',
    digest: 'digest-a',
    event: 'issues',
    action: 'opened',
    installationId: 'installation-a',
    repositoryIds: ['repository-a'],
    receivedAt: NOW,
    state: 'queued',
    ...overrides,
  };
}
function openStore(path = ':memory:') {
  let db!: Database.Database;
  const store = new SqliteStore(path, (dbPath) => {
    db = new Database(dbPath);
    return db;
  });
  cleanup.push(() => {
    if (db.open) store.close();
  });
  return { store, db };
}
function expectIndexes(db: Database.Database) {
  for (const [table, columns] of [
    ['shared_run', ['tenant_id', 'scope_id', 'run_id']],
    ['shared_session', ['tenant_id', 'scope_id', 'expires_at']],
    ['shared_webhook', ['tenant_id', 'integration_id', 'state', 'received_at', 'delivery_id']],
  ] as const) {
    const indexes = db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>;
    const definitions = indexes.map(({ name }) =>
      (
        db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(name) as Array<{
          name: string;
        }>
      ).map((column) => column.name),
    );
    expect(definitions).toContainEqual(columns);
  }
}
type JsonColumn = 'payload' | 'record_json';
const legacySchema = (jsonColumn: JsonColumn, sessionColumn: JsonColumn = jsonColumn) => `
  CREATE TABLE shared_run (
    tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, ${jsonColumn} TEXT NOT NULL,
    PRIMARY KEY (tenant_id, run_id));
  CREATE TABLE shared_session (
    tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, ${sessionColumn} TEXT NOT NULL,
    PRIMARY KEY (tenant_id, session_id));
  CREATE TABLE shared_webhook (
    tenant_id TEXT NOT NULL, integration_id TEXT NOT NULL, delivery_id TEXT NOT NULL,
    ${jsonColumn} TEXT NOT NULL, PRIMARY KEY (tenant_id, integration_id, delivery_id));
`;

describe('SQLite indexed shared record columns', () => {
  it.each([
    { jsonColumn: 'payload', sessionColumn: 'payload', partial: false },
    { jsonColumn: 'payload', sessionColumn: 'payload', partial: true },
    { jsonColumn: 'record_json', sessionColumn: 'record_json', partial: false },
    { jsonColumn: 'record_json', sessionColumn: 'record_json', partial: true },
    { jsonColumn: 'record_json', sessionColumn: 'payload', partial: false },
    { jsonColumn: 'record_json', sessionColumn: 'payload', partial: true },
  ] as const)(
    'backfills and reopens $jsonColumn runs/webhooks and $sessionColumn sessions (partial columns: $partial)',
    ({ jsonColumn, sessionColumn, partial }) => {
      const directory = mkdtempSync(join(tmpdir(), 'postbox-shared-projections-'));
      cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
      const path = join(directory, 'store.sqlite');
      const legacy = new Database(path);
      cleanup.push(() => {
        if (legacy.open) legacy.close();
      });
      legacy.exec(legacySchema(jsonColumn, sessionColumn));
      const records = {
        run: run({ updatedAt: NOW }),
        runWithoutTimestamp: run({ runId: 'run-without-timestamp' }),
        session: session(),
        webhook: webhook(),
      };
      const runInsert = legacy.prepare('INSERT INTO shared_run VALUES (?, ?, ?)');
      for (const record of [records.run, records.runWithoutTimestamp])
        runInsert.run(record.tenantId, record.runId, JSON.stringify(record));
      legacy
        .prepare('INSERT INTO shared_session VALUES (?, ?, ?)')
        .run(TENANT, records.session.sessionId, JSON.stringify(records.session));
      legacy
        .prepare('INSERT INTO shared_webhook VALUES (?, ?, ?, ?)')
        .run(TENANT, INTEGRATION, records.webhook.deliveryId, JSON.stringify(records.webhook));
      if (partial) {
        legacy.exec(`
        ALTER TABLE shared_run ADD COLUMN scope_id TEXT;
        ALTER TABLE shared_session ADD COLUMN scope_id TEXT;
        ALTER TABLE shared_webhook ADD COLUMN received_at TEXT;
      `);
      }
      legacy.close();
      for (let initialization = 0; initialization < 3; initialization++) {
        const { store, db } = openStore(path);
        expectIndexes(db);
        for (const [table, names] of [
          ['shared_run', ['scope_id', 'parent_issue_id', 'updated_at']],
          ['shared_session', ['scope_id', 'expires_at']],
          ['shared_webhook', ['state', 'received_at']],
        ] as const) {
          const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
            name: string;
            type: string;
          }>;
          for (const name of names)
            expect(columns.filter((column) => column.name === name)).toEqual([
              expect.objectContaining({ name, type: 'TEXT' }),
            ]);
        }
        expect(db.prepare('SELECT * FROM shared_run ORDER BY run_id').all()).toEqual([
          {
            tenant_id: TENANT,
            run_id: records.run.runId,
            [jsonColumn]: JSON.stringify(records.run),
            scope_id: SCOPE,
            parent_issue_id: 'issue-a',
            updated_at: NOW,
          },
          {
            tenant_id: TENANT,
            run_id: records.runWithoutTimestamp.runId,
            [jsonColumn]: JSON.stringify(records.runWithoutTimestamp),
            scope_id: SCOPE,
            parent_issue_id: 'issue-a',
            updated_at: null,
          },
        ]);
        expect(db.prepare('SELECT * FROM shared_session').get()).toEqual({
          tenant_id: TENANT,
          session_id: records.session.sessionId,
          [sessionColumn]: JSON.stringify(records.session),
          scope_id: SCOPE,
          expires_at: LATER,
        });
        expect(db.prepare('SELECT * FROM shared_webhook').get()).toEqual({
          tenant_id: TENANT,
          integration_id: INTEGRATION,
          delivery_id: records.webhook.deliveryId,
          [jsonColumn]: JSON.stringify(records.webhook),
          state: 'queued',
          received_at: NOW,
        });
        expect(store.getSharedRun(TENANT, records.run.runId)).toEqual(records.run);
        expect(store.getSharedSession(TENANT, records.session.sessionId)).toEqual(records.session);
        expect(store.getSharedWebhook(TENANT, INTEGRATION, records.webhook.deliveryId)).toEqual(
          records.webhook,
        );
        expect(store.listSharedRuns(TENANT)).toEqual([records.run, records.runWithoutTimestamp]);
        expect(store.listSharedRunsByScope(TENANT, SCOPE)).toEqual([
          records.run,
          records.runWithoutTimestamp,
        ]);
        expect(store.listActiveSharedSessions(TENANT, NOW)).toEqual([records.session]);
        expect(store.listSharedSessions(TENANT, SCOPE)).toEqual([records.session]);
        expect(store.listSharedSessions(TENANT, 'missing')).toEqual([]);
        expect(store.listSharedWebhooks(TENANT, INTEGRATION)).toEqual([records.webhook]);
        if (initialization === 0) {
          // Reopening must not rewrite persisted records, including absent optional timestamps.
          for (const table of ['shared_run', 'shared_session', 'shared_webhook'])
            db.exec(`CREATE TRIGGER forbid_rewrite_${table} BEFORE UPDATE ON ${table}
            BEGIN SELECT RAISE(ABORT, 'unexpected projection rewrite'); END`);
        }
        store.close();
      }
    },
  );

  it('creates the composite indexes on a new database', () => {
    expectIndexes(openStore().db);
  });

  it('preserves public run ordering across scopes after migration and reopening', () => {
    const directory = mkdtempSync(join(tmpdir(), 'postbox-shared-run-order-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, 'store.sqlite');
    const legacy = new Database(path);
    cleanup.push(() => {
      if (legacy.open) legacy.close();
    });
    legacy.exec(legacySchema('payload'));
    const records = [
      run({ runId: 'run-a', scopeId: 'scope-z' }),
      run({ runId: 'run-z', scopeId: 'scope-a' }),
    ];
    const insert = legacy.prepare('INSERT INTO shared_run VALUES (?, ?, ?)');
    for (const record of [...records.toReversed(), run({ tenantId: 'tenant-b' })])
      insert.run(record.tenantId, record.runId, JSON.stringify(record));
    // Capture the public query's order before the scope index exists.
    const rows = legacy
      .prepare('SELECT payload FROM shared_run WHERE tenant_id = ?')
      .all(TENANT) as Array<{ payload: string }>;
    const beforeMigration = rows.map((row) => JSON.parse(row.payload) as SharedRunRecord);
    expect(beforeMigration).toEqual(records);
    legacy.close();

    for (let initialization = 0; initialization < 2; initialization++) {
      const { store, db } = openStore(path);
      expectIndexes(db);
      expect(store.listSharedRuns(TENANT)).toEqual(beforeMigration);
      expect(store.listSharedRuns('tenant-b')).toEqual([run({ tenantId: 'tenant-b' })]);
      expect(store.listSharedRuns('missing')).toEqual([]);
      store.close();
    }
    const { store } = openStore(path);
    const updated = { ...records[1]!, scopeId: 'scope-zz', updatedAt: LATER };
    store.putSharedRun(updated);
    expect(store.listSharedRuns(TENANT)).toEqual([records[0], updated]);
  });

  it.each(['new', 'payload', 'record_json', 'mixed'] as const)(
    'keeps projected columns synchronized on inserts, conflict updates, and reopening (%s schema)',
    (schema) => {
      const directory = mkdtempSync(join(tmpdir(), 'postbox-shared-upserts-'));
      cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
      const path = join(directory, 'store.sqlite');
      const jsonColumn = schema === 'record_json' || schema === 'mixed' ? 'record_json' : 'payload';
      const sessionColumn = schema === 'mixed' ? 'payload' : jsonColumn;
      if (schema !== 'new') {
        const legacy = new Database(path);
        try {
          legacy.exec(legacySchema(jsonColumn, sessionColumn));
        } finally {
          legacy.close();
        }
      }
      let { store, db } = openStore(path);
      for (const records of [
        { run: run({ updatedAt: NOW }), session: session(), webhook: webhook() },
        {
          run: run({ scopeId: 'scope-b', parentIssueId: 'issue-b', updatedAt: LATER }),
          session: session({ scopeId: 'scope-b', expiresAt: NOW, activity: 'changed' }),
          webhook: webhook({ state: 'processed', receivedAt: LATER, action: 'edited' }),
        },
        {
          run: run({ scopeId: 'scope-c', parentIssueId: 'issue-c' }),
          session: session({ scopeId: 'scope-c', expiresAt: LATER, status: 'fenced' }),
          webhook: webhook({ state: 'queued', receivedAt: NOW, action: 'reopened' }),
        },
      ]) {
        store.putSharedRun(records.run);
        store.putSharedSession(records.session);
        store.putSharedWebhook(records.webhook);
        for (const reopen of [false, true]) {
          if (reopen) {
            store.close();
            ({ store, db } = openStore(path));
          }
          expectIndexes(db);
          expect(db.prepare('SELECT * FROM shared_run').all()).toEqual([
            {
              tenant_id: TENANT,
              run_id: records.run.runId,
              [jsonColumn]: JSON.stringify(records.run),
              scope_id: records.run.scopeId,
              parent_issue_id: records.run.parentIssueId,
              updated_at: records.run.updatedAt ?? null,
            },
          ]);
          expect(db.prepare('SELECT * FROM shared_session').all()).toEqual([
            {
              tenant_id: TENANT,
              session_id: records.session.sessionId,
              [sessionColumn]: JSON.stringify(records.session),
              scope_id: records.session.scopeId,
              expires_at: records.session.expiresAt,
            },
          ]);
          expect(db.prepare('SELECT * FROM shared_webhook').all()).toEqual([
            {
              tenant_id: TENANT,
              integration_id: INTEGRATION,
              delivery_id: records.webhook.deliveryId,
              [jsonColumn]: JSON.stringify(records.webhook),
              state: records.webhook.state,
              received_at: records.webhook.receivedAt,
            },
          ]);
          expect(store.getSharedRun(TENANT, records.run.runId)).toEqual(records.run);
          expect(store.getSharedSession(TENANT, records.session.sessionId)).toEqual(
            records.session,
          );
          expect(store.getSharedWebhook(TENANT, INTEGRATION, records.webhook.deliveryId)).toEqual(
            records.webhook,
          );
          expect(store.listSharedRuns(TENANT)).toEqual([records.run]);
          expect(store.listSharedRunsByScope(TENANT, records.run.scopeId)).toEqual([records.run]);
          expect(store.listSharedSessions(TENANT, records.session.scopeId)).toEqual([
            records.session,
          ]);
          expect(store.listActiveSharedSessions(TENANT, NOW)).toEqual(
            records.session.status === 'active' &&
              Date.parse(records.session.expiresAt) > Date.parse(NOW)
              ? [records.session]
              : [],
          );
          expect(store.listSharedWebhooks(TENANT, INTEGRATION)).toEqual(
            records.webhook.state === 'queued' ? [records.webhook] : [],
          );
        }
      }
    },
  );
  it('isolates scoped runs by tenant and scope and returns full records', () => {
    const { store, db } = openStore();
    const target = run({ requiredChecks: ['test'], updatedAt: NOW });
    for (const record of [
      target,
      run({ runId: 'run-b', scopeId: 'scope-b' }),
      run({ tenantId: 'tenant-b' }),
    ])
      store.putSharedRun(record);
    const prepare = vi.spyOn(db, 'prepare');
    expect(store.listSharedRunsByScope(TENANT, SCOPE)).toEqual([target]);
    expect(store.listSharedRunsByScope(TENANT, 'missing')).toEqual([]);
    expect(store.listSharedRunsByScope('missing', SCOPE)).toEqual([]);
    expect(prepare).toHaveBeenCalledTimes(1);
    const sql = prepare.mock.calls[0]![0];
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(TENANT, SCOPE) as Array<{
      detail: string;
    }>;
    expect(plan.map(({ detail }) => detail).join(' ')).toMatch(
      /SEARCH shared_run USING INDEX .*tenant_id=\? AND scope_id=\?/,
    );
    store.putSharedRun({ ...target, scopeId: 'scope-c' });
    expect(store.listSharedRunsByScope(TENANT, SCOPE)).toEqual([]);
    expect(store.listSharedRunsByScope(TENANT, 'scope-c')).toEqual([
      { ...target, scopeId: 'scope-c' },
    ]);
  });

  it('returns only active unexpired sessions with an exclusive expiry boundary', () => {
    const { store, db } = openStore();
    const active = session();
    const otherScope = session({ sessionId: 'session-b', scopeId: 'scope-b' });
    for (const record of [
      active,
      otherScope,
      session({ sessionId: 'exact-boundary', expiresAt: NOW }),
      session({ sessionId: 'expired', expiresAt: '2026-12-24T11:59:59.999Z' }),
      session({ sessionId: 'suspect', status: 'suspect' }),
      session({ sessionId: 'fenced', status: 'fenced' }),
      session({ tenantId: 'tenant-b' }),
    ])
      store.putSharedSession(record);
    const prepare = vi.spyOn(db, 'prepare');
    expect(store.listActiveSharedSessions(TENANT, NOW)).toEqual([active, otherScope]);
    expect(store.listActiveSharedSessions('missing', NOW)).toEqual([]);
    expect(store.listActiveSharedSessions(TENANT, LATER)).toEqual([]);
    expect(prepare).toHaveBeenCalledTimes(1);
    store.putSharedSession({ ...active, expiresAt: NOW });
    expect(store.listActiveSharedSessions(TENANT, NOW)).toEqual([otherScope]);
    store.putSharedSession({ ...active, status: 'fenced' });
    expect(store.listActiveSharedSessions(TENANT, NOW)).toEqual([otherScope]);
    store.putSharedSession(active);
    expect(store.listActiveSharedSessions(TENANT, NOW)).toEqual([active, otherScope]);
    store.putSharedSession({ ...otherScope, status: 'suspect' });
    expect(store.listActiveSharedSessions(TENANT, NOW)).toEqual([active]);
  });

  it('preserves parsed ISO expiration semantics for offsets and fractional seconds', () => {
    const { store } = openStore();
    const records = [
      session({ sessionId: 'same-offset', expiresAt: '2026-12-24T15:00:00.000+03:00' }),
      session({ sessionId: 'same-seconds', expiresAt: '2026-12-24T12:00:00Z' }),
      session({ sessionId: 'future-offset', expiresAt: '2026-12-24T11:00:00.001-01:00' }),
      session({ sessionId: 'past-offset', expiresAt: '2026-12-24T15:59:59.999+04:00' }),
      session({ sessionId: 'future-seconds', expiresAt: '2026-12-24T12:00:01Z' }),
      session({ sessionId: 'same-fraction', expiresAt: '2026-12-24T12:00:00.0009Z' }),
      session({ sessionId: 'future-fraction', expiresAt: '2026-12-24T12:00:00.0011Z' }),
      session({ sessionId: 'past-fraction', expiresAt: '2026-12-24T11:59:59.9999Z' }),
      session({ sessionId: 'invalid-expiry', expiresAt: 'not-a-date' }),
    ];
    for (const record of records) store.putSharedSession(record);
    for (const now of [
      NOW,
      '2026-12-24T15:00:00+03:00',
      '2026-12-24T12:00:00.0009Z',
      '2026-12-24T12:00:00.0019Z',
      'not-a-date',
    ]) {
      const expected = records
        .filter((record) => Date.parse(record.expiresAt) > Date.parse(now))
        .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
      expect(store.listActiveSharedSessions(TENANT, now)).toEqual(expected);
    }
  });

  it('fetches only two active session blobs using an expiration range over 1,000 expired sessions', () => {
    const { store, db } = openStore();
    const expired = new Set<string>();
    const active = [
      session({ sessionId: 'active-a', expiresAt: '2026-12-24T11:00:00.001-01:00' }),
      session({ sessionId: 'active-z', scopeId: 'scope-b' }),
    ];
    store.transaction(() => {
      for (let index = 0; index < 1_000; index++) {
        const record = session({
          sessionId: `expired-${index}`,
          expiresAt: '2026-12-24T11:59:59.999Z',
        });
        expired.add(JSON.stringify(record));
        store.putSharedSession(record);
      }
      for (const record of active.toReversed()) store.putSharedSession(record);
    });
    const prepare = vi.spyOn(db, 'prepare');
    expect(store.listActiveSharedSessions(TENANT, NOW)).toEqual(active);
    const statement = prepare.mock.results[0]!.value as Database.Statement;
    const fetch = vi.spyOn(statement, 'all');
    const parse = vi.spyOn(JSON, 'parse');
    const dateParse = vi.spyOn(Date, 'parse');
    const results = store.listActiveSharedSessions(TENANT, NOW);
    const parsedBlobs = parse.mock.calls.map(([blob]) => blob);
    expect(results).toEqual(active);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.results[0]!.value).toEqual(
      active.map((record) => ({ payload: JSON.stringify(record) })),
    );
    expect(parsedBlobs.filter((blob) => expired.has(blob))).toHaveLength(0);
    expect(parsedBlobs).toEqual(active.map((record) => JSON.stringify(record)));
    // The expiration index stores parsed expiry values: reads only parse now,
    // rather than repeating timestamp work for historical sessions.
    expect(dateParse).toHaveBeenCalledTimes(1);
    expect(dateParse).toHaveBeenCalledWith(NOW);
    const sql = prepare.mock.calls[0]![0];
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(TENANT, NOW) as Array<{
      detail: string;
    }>;
    expect(plan.map(({ detail }) => detail).join(' ')).toMatch(
      /SEARCH shared_session USING INDEX .*tenant_id=\? AND <expr>>\?/,
    );
  });

  it('reads two queued webhooks without parsing any of 1,000 processed blobs', () => {
    const { store, db } = openStore();
    const processed = new Set<string>();
    const queued = [
      webhook({ deliveryId: 'queued-z', receivedAt: LATER }),
      webhook({ deliveryId: 'queued-a', receivedAt: NOW }),
    ];
    store.transaction(() => {
      for (let index = 0; index < 1_000; index++) {
        const record = webhook({ deliveryId: `processed-${index}`, state: 'processed' });
        processed.add(JSON.stringify(record));
        store.putSharedWebhook(record);
      }
      for (const record of queued) store.putSharedWebhook(record);
    });
    const parse = vi.spyOn(JSON, 'parse');
    const prepare = vi.spyOn(db, 'prepare');
    const results = store.listSharedWebhooks(TENANT, INTEGRATION);
    const parsedBlobs = parse.mock.calls.map(([blob]) => blob);
    expect(results).toEqual(queued);
    expect(parsedBlobs.filter((blob) => processed.has(blob))).toHaveLength(0);
    expect(parsedBlobs).toEqual(queued.map((record) => JSON.stringify(record)));
    const sql = prepare.mock.calls[0]![0];
    expect(sql).toMatch(/WHERE tenant_id = \? AND integration_id = \? AND state = 'queued'/);
    expect(sql).not.toContain('json_extract');
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(TENANT, INTEGRATION) as Array<{
      detail: string;
    }>;
    expect(plan.map(({ detail }) => detail).join(' ')).toMatch(
      /SEARCH shared_webhook USING INDEX .*tenant_id=\? AND integration_id=\? AND state=\?/,
    );
  });

  it('preserves queued webhook insertion order, limit, and tenant/integration isolation', () => {
    const { store } = openStore();
    store.putSharedWebhook(webhook({ tenantId: 'tenant-b' }));
    store.putSharedWebhook(webhook({ integrationId: 'integration-b' }));
    store.putSharedWebhook(webhook({ deliveryId: 'blocked', state: 'blocked' }));
    const queued = Array.from({ length: 102 }, (_, index) =>
      webhook({ deliveryId: `delivery-${102 - index}`, receivedAt: index % 2 ? NOW : LATER }),
    );
    for (const record of queued) store.putSharedWebhook(record);
    store.putSharedWebhook({ ...queued[0]!, action: 'edited' });
    expect(store.listSharedWebhooks(TENANT, INTEGRATION)).toEqual([
      { ...queued[0]!, action: 'edited' },
      ...queued.slice(1, 100),
    ]);
    expect(store.listSharedWebhooks('missing', INTEGRATION)).toEqual([]);
    expect(store.listSharedWebhooks(TENANT, 'missing')).toEqual([]);
  });
});
