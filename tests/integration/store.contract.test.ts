import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import type { Store } from '../../src/store/store';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import {
  DEFAULT_TENANT,
  type Actor,
  type CrewMember,
  type Message,
  type Delivery,
  type RoleDefinition,
} from '../../src/domain/types';

const stores: Array<[string, () => Store]> = [
  ['MemoryStore', () => new MemoryStore()],
  ['SqliteStore', () => new SqliteStore(':memory:')],
];

function seedTenantAndActors(store: Store): { a: Actor; b: Actor } {
  store.insertTenant({ id: DEFAULT_TENANT, name: 'default', createdAt: '2026-01-01T00:00:00Z' });
  const a: Actor = {
    id: 'actor-a',
    tenantId: DEFAULT_TENANT,
    displayName: 'A',
    kind: 'agent',
    createdAt: '2026-01-01T00:00:00Z',
  };
  const b: Actor = {
    id: 'actor-b',
    tenantId: DEFAULT_TENANT,
    displayName: 'B',
    kind: 'agent',
    createdAt: '2026-01-01T00:00:00Z',
  };
  store.insertActor(a);
  store.insertActor(b);
  return { a, b };
}

function makeMessage(id: string, idempotencyKey: string | null): Message {
  return {
    id,
    tenantId: DEFAULT_TENANT,
    correlationId: `corr-${id}`,
    senderActorId: 'actor-a',
    destKind: 'actor',
    dest: 'actor-b',
    type: 'message',
    body: { hello: id },
    headers: null,
    idempotencyKey,
    replyDeadline: null,
    createdAt: `2026-01-01T00:00:0${id.slice(-1)}Z`,
  };
}

function makeDelivery(id: string, messageId: string): Delivery {
  return {
    id,
    tenantId: DEFAULT_TENANT,
    messageId,
    recipientActorId: 'actor-b',
    state: 'pending',
    createdAt: '2026-01-01T00:00:00Z',
    ackedAt: null,
  };
}

function role(over: Partial<RoleDefinition>): RoleDefinition {
  return {
    key: 'worker',
    label: 'Worker',
    kind: 'worker',
    description: 'does work',
    prompt: 'do it',
    model: null,
    tags: [],
    ...over,
  };
}

function makeMember(id: string, crewRunId: string, state: CrewMember['state']): CrewMember {
  return {
    id,
    tenantId: DEFAULT_TENANT,
    crewRunId,
    role: 'worker',
    bbThreadId: null,
    state,
    lastHeartbeatAt: null,
    currentActivity: null,
    createdAt: '2026-01-01T00:00:00Z',
  };
}

describe.each(stores)('Store contract: %s', (_name, make) => {
  it('round-trips tenants and actors scoped by tenant', () => {
    const store = make();
    const { a } = seedTenantAndActors(store);
    expect(store.getTenant(DEFAULT_TENANT)?.name).toBe('default');
    expect(store.getActor(DEFAULT_TENANT, a.id)?.displayName).toBe('A');
    expect(store.getActor('other-tenant', a.id)).toBeUndefined();
    store.close();
  });

  it('persists and looks up messages, including by idempotency key', () => {
    const store = make();
    seedTenantAndActors(store);
    const m = makeMessage('m1', 'key-1');
    store.insertMessage(m);
    expect(store.getMessage(DEFAULT_TENANT, 'm1')?.body).toEqual({ hello: 'm1' });
    expect(store.getMessageByIdempotencyKey(DEFAULT_TENANT, 'key-1')?.id).toBe('m1');
    expect(store.getMessageByIdempotencyKey(DEFAULT_TENANT, 'missing')).toBeUndefined();
    store.close();
  });

  it('lists pending inbox entries ordered by id and respects limit', () => {
    const store = make();
    seedTenantAndActors(store);
    store.insertMessage(makeMessage('m1', null));
    store.insertMessage(makeMessage('m2', null));
    store.insertDelivery(makeDelivery('d2', 'm2'));
    store.insertDelivery(makeDelivery('d1', 'm1'));
    const inbox = store.listPendingInbox(DEFAULT_TENANT, 'actor-b', 10);
    expect(inbox.map((e) => e.delivery.id)).toEqual(['d1', 'd2']);
    expect(store.listPendingInbox(DEFAULT_TENANT, 'actor-b', 1)).toHaveLength(1);
    store.close();
  });

  it('acknowledges a delivery so it leaves the pending inbox (idempotent)', () => {
    const store = make();
    seedTenantAndActors(store);
    store.insertMessage(makeMessage('m1', null));
    store.insertDelivery(makeDelivery('d1', 'm1'));
    const d = store.getDeliveryForMessageAndRecipient(DEFAULT_TENANT, 'm1', 'actor-b');
    expect(d?.state).toBe('pending');
    store.setDeliveryState('d1', 'acknowledged', '2026-01-01T00:01:00Z');
    expect(store.listPendingInbox(DEFAULT_TENANT, 'actor-b', 10)).toHaveLength(0);
    // idempotent re-ack
    store.setDeliveryState('d1', 'acknowledged', '2026-01-01T00:01:00Z');
    expect(store.messageHasAnyDelivery(DEFAULT_TENANT, 'm1')).toBe(true);
    expect(store.messageHasAnyDelivery(DEFAULT_TENANT, 'absent')).toBe(false);
    store.close();
  });

  // ---- Feature 009: project-scoped roles, crew_project CRUD, live worker count ----

  it('scopes role definitions by project_path; a project row overrides a global key', () => {
    const store = make();
    const proj = '/repo/alpha';
    // Built-ins are seeded at global scope only, never leaking into a project.
    expect(store.listRoleDefinitions(DEFAULT_TENANT, proj)).toHaveLength(0);
    expect(store.listRoleDefinitions(DEFAULT_TENANT).map((r) => r.key)).toContain('worker');

    // A global custom role and a project override coexist under the same key.
    store.upsertRoleDefinition(
      DEFAULT_TENANT,
      role({ key: 'doc-writer', prompt: 'global prompt' }),
    );
    store.upsertRoleDefinition(
      DEFAULT_TENANT,
      role({ key: 'doc-writer', prompt: 'project prompt' }),
      proj,
    );
    expect(store.getRoleDefinition(DEFAULT_TENANT, 'doc-writer')?.prompt).toBe('global prompt');
    expect(store.getRoleDefinition(DEFAULT_TENANT, 'doc-writer', proj)?.prompt).toBe(
      'project prompt',
    );
    expect(store.listRoleDefinitions(DEFAULT_TENANT, proj).map((r) => r.key)).toEqual([
      'doc-writer',
    ]);

    // Revert (delete at project scope) falls back to the global value.
    store.deleteRoleDefinition(DEFAULT_TENANT, 'doc-writer', proj);
    expect(store.getRoleDefinition(DEFAULT_TENANT, 'doc-writer', proj)).toBeUndefined();
    expect(store.getRoleDefinition(DEFAULT_TENANT, 'doc-writer')?.prompt).toBe('global prompt');
    store.close();
  });

  it('keys role scopes by exact project_path string (canonical keying is stable)', () => {
    const store = make();
    store.upsertRoleDefinition(DEFAULT_TENANT, role({ key: 'doc-writer', prompt: 'a' }), '/repo/a');
    store.upsertRoleDefinition(DEFAULT_TENANT, role({ key: 'doc-writer', prompt: 'b' }), '/repo/b');
    // Distinct paths land on distinct rows; neither leaks into the other.
    expect(store.getRoleDefinition(DEFAULT_TENANT, 'doc-writer', '/repo/a')?.prompt).toBe('a');
    expect(store.getRoleDefinition(DEFAULT_TENANT, 'doc-writer', '/repo/b')?.prompt).toBe('b');
    expect(store.listRoleDefinitions(DEFAULT_TENANT, '/repo/a')).toHaveLength(1);
    store.close();
  });

  it('round-trips crew_project settings keyed by (tenant, project_path)', () => {
    const store = make();
    expect(store.getProject(DEFAULT_TENANT, '/repo/alpha')).toBeUndefined();
    store.upsertProject({
      tenantId: DEFAULT_TENANT,
      projectPath: '/repo/alpha',
      maxParallelWorkers: 8,
    });
    expect(store.getProject(DEFAULT_TENANT, '/repo/alpha')?.maxParallelWorkers).toBe(8);
    // Upsert overwrites; null means "use the global default".
    store.upsertProject({
      tenantId: DEFAULT_TENANT,
      projectPath: '/repo/alpha',
      maxParallelWorkers: null,
    });
    expect(store.getProject(DEFAULT_TENANT, '/repo/alpha')?.maxParallelWorkers).toBeNull();
    store.upsertProject({
      tenantId: DEFAULT_TENANT,
      projectPath: '/repo/beta',
      maxParallelWorkers: 2,
    });
    expect(store.listProjects(DEFAULT_TENANT).map((p) => p.projectPath)).toEqual([
      '/repo/alpha',
      '/repo/beta',
    ]);
    expect(store.getProject('other-tenant', '/repo/alpha')).toBeUndefined();
    store.close();
  });

  it('counts live crew workers across ALL runs, excluding dead/finished members', () => {
    const store = make();
    expect(store.countLiveCrewWorkers(DEFAULT_TENANT)).toBe(0);
    store.insertCrewMember(makeMember('m1', 'run-1', 'spawning'));
    store.insertCrewMember(makeMember('m2', 'run-1', 'active'));
    store.insertCrewMember(makeMember('m3', 'run-2', 'active')); // different run
    store.insertCrewMember(makeMember('m4', 'run-2', 'dead'));
    store.insertCrewMember(makeMember('m5', 'run-2', 'finished'));
    expect(store.countLiveCrewWorkers(DEFAULT_TENANT)).toBe(3);
    store.close();
  });
});

/**
 * Feature 009 FR-001 migration: a database created before `crew_role.project_path`
 * existed must gain the column + rebuilt PK on open, with its existing rows left
 * global (project_path = ''). Only the sqlite store carries a migration.
 */
describe('SqliteStore crew_role project_path migration', () => {
  it('adds project_path to a pre-009 crew_role, leaving existing rows global', () => {
    const path = join(tmpdir(), `postbox-009-${randomUUID()}.db`);
    try {
      // Build a pre-009 crew_role (no project_path, old PK) and seed a row.
      const raw = new Database(path);
      raw.exec(`
        CREATE TABLE crew_role (
          tenant_id TEXT NOT NULL, key TEXT NOT NULL, label TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('coordinator','worker','reviewer')),
          description TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT,
          tags TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          PRIMARY KEY (tenant_id, key)
        );
      `);
      raw
        .prepare(
          `INSERT INTO crew_role (tenant_id, key, label, kind, description, prompt, model, tags)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(DEFAULT_TENANT, 'legacy', 'Legacy', 'worker', 'old', 'old prompt', null, '[]');
      raw.close();

      const store = new SqliteStore(path);
      // The column now exists and the legacy row reads back at global scope.
      expect(store.getRoleDefinition(DEFAULT_TENANT, 'legacy')?.prompt).toBe('old prompt');
      expect(store.listRoleDefinitions(DEFAULT_TENANT).map((r) => r.key)).toContain('legacy');
      // Re-opening is idempotent (migration guard does not re-run / error).
      store.close();
      const reopened = new SqliteStore(path);
      expect(reopened.getRoleDefinition(DEFAULT_TENANT, 'legacy')?.prompt).toBe('old prompt');
      reopened.close();
    } finally {
      rmSync(path, { force: true });
      rmSync(`${path}-wal`, { force: true });
      rmSync(`${path}-shm`, { force: true });
    }
  });
});
