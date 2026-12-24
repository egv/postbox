import Database from 'better-sqlite3';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { DEFAULT_TENANT, type Tenant } from '../../src/domain/types';
import { BUILTIN_ROLE_PRESETS } from '../../src/services/role-presets';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const stores: Store[] = [];

function makeStore(): MemoryStore {
  const store = new MemoryStore();
  stores.push(store);
  return store;
}

function tenant(id: string, name = id): Tenant {
  return { id, name, createdAt: '2026-01-01T00:00:00Z' };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  vi.restoreAllMocks();
});

describe('MemoryStore SQLite wrapper', () => {
  it('keeps zero-argument construction and delegates Store operations to SQLite', () => {
    expectTypeOf<ConstructorParameters<typeof MemoryStore>>().toEqualTypeOf<[]>();
    expectTypeOf<MemoryStore>().toMatchTypeOf<Store>();
    const store = makeStore();

    expect(store).toBeInstanceOf(SqliteStore);
    expect(Object.getOwnPropertyNames(MemoryStore.prototype)).toEqual(['constructor']);
    expect(store.insertTenant).toBe(SqliteStore.prototype.insertTenant);
    expect(store.getTenant).toBe(SqliteStore.prototype.getTenant);
    expect(store.transaction).toBe(SqliteStore.prototype.transaction);
    expect(store.afterCommit).toBe(SqliteStore.prototype.afterCommit);
    expect(store.close).toBe(SqliteStore.prototype.close);
    store.insertTenant(tenant('delegated'));
    expect(store.getTenant('delegated')).toEqual(tenant('delegated'));
  });

  it('owns a real private in-memory database with the centralized schema', () => {
    const prepare = vi.spyOn(Database.prototype, 'prepare');
    const store = makeStore();
    const db = prepare.mock.contexts[0] as Database.Database;

    expect(db).toBeInstanceOf(Database);
    expect(db.name).toBe(':memory:');
    expect(db.memory).toBe(true);
    expect(db.open).toBe(true);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    store.insertTenant(tenant('native'));
    expect(db.prepare('SELECT name FROM tenant WHERE id = ?').get('native')).toEqual({
      name: 'native',
    });
    expect(store.attributableCrewIdentity).toBe(true);
  });

  it('seeds built-in roles independently and never shares state between instances', () => {
    const first = makeStore();
    const second = makeStore();
    const builtinKeys = BUILTIN_ROLE_PRESETS.map((role) => role.key).sort();
    for (const store of [first, second]) {
      expect(
        store
          .listRoleDefinitions(DEFAULT_TENANT)
          .map((role) => role.key)
          .sort(),
      ).toEqual(builtinKeys);
      expect(store.listRoleDefinitions(DEFAULT_TENANT, '/project')).toEqual([]);
    }

    first.insertTenant(tenant('same-id', 'first'));
    expect(second.getTenant('same-id')).toBeUndefined();
    second.insertTenant(tenant('same-id', 'second'));
    first.deleteRoleDefinition(DEFAULT_TENANT, 'worker');
    expect(second.getRoleDefinition(DEFAULT_TENANT, 'worker')).toBeDefined();
    first.close();
    expect(second.getTenant('same-id')).toEqual(tenant('same-id', 'second'));

    const replacement = makeStore();
    expect(replacement.getTenant('same-id')).toBeUndefined();
    expect(replacement.getRoleDefinition(DEFAULT_TENANT, 'worker')).toBeDefined();
  });

  it('registers one stateless date callback without retaining per-instance initialization scopes', () => {
    const register = vi.spyOn(Database.prototype, 'function');
    makeStore();
    makeStore();
    const callbacks = register.mock.calls
      .filter(([name]) => name === 'postbox_date_parse')
      .map(([, , callback]) => callback);
    expect(callbacks).toHaveLength(2);
    const first = callbacks[0]!;
    // Native registrations retain callbacks; reuse a module-level function so that
    // an initialization closure cannot keep its own Database alive through the callback.
    expect(callbacks[1]).toBe(first);
    expect(first.name).not.toBe('');
    expect(first('2026-01-01T01:00:00.1234+01:00')).toBe(Date.parse('2026-01-01T00:00:00.123Z'));
    expect(first('invalid date')).toBeNull();
    expect(first(null)).toBeNull();
  });

  it('closes the native connection and its prepared statements with repeatable cleanup', () => {
    const prepare = vi.spyOn(Database.prototype, 'prepare');
    const store = makeStore();
    const db = prepare.mock.contexts[0] as Database.Database;
    expect(db).toBeInstanceOf(Database);
    const statement = db.prepare('SELECT 1 AS value');
    expect(statement.get()).toEqual({ value: 1 });
    store.getTenant('missing');

    store.close();
    expect(db.open).toBe(false);
    expect(() => statement.get()).toThrow(/not open/);
    expect(() => store.getTenant('missing')).toThrow(/not open/);
    expect(() => store.close()).not.toThrow();
  });

  it('preserves savepoint rollback and dispatches effects only after the outer commit', () => {
    const store = makeStore();
    const events: string[] = [];
    store.transaction(() => {
      store.insertTenant(tenant('outer'));
      store.afterCommit(() => events.push('outer'));
      expect(() =>
        store.transaction(() => {
          store.insertTenant(tenant('inner'));
          store.afterCommit(() => events.push('discarded'));
          throw new Error('rollback inner');
        }),
      ).toThrow('rollback inner');
      expect(store.getTenant('inner')).toBeUndefined();
      store.transaction(() => store.afterCommit(() => events.push('nested')));
      expect(events).toEqual([]);
    });
    expect(store.getTenant('outer')).toEqual(tenant('outer'));
    expect(events).toEqual(['outer', 'nested']);

    expect(() =>
      store.transaction(() => {
        store.insertTenant(tenant('rolled-back'));
        store.afterCommit(() => events.push('discarded outer'));
        throw new Error('rollback outer');
      }),
    ).toThrow('rollback outer');
    expect(store.getTenant('rolled-back')).toBeUndefined();
    expect(events).toEqual(['outer', 'nested']);
  });

  it('rejects delayed mutations and cleanup from an ended transaction callback', async () => {
    const store = makeStore();
    const afterCommit = vi.fn();
    let continuation: Promise<void> = Promise.resolve();
    store.transaction(() => {
      store.insertTenant(tenant('kept'));
      continuation = Promise.resolve().then(() => {
        expect(() => store.insertTenant(tenant('escaped'))).toThrow(
          'crew transaction callback has ended',
        );
        expect(() => store.afterCommit(afterCommit)).toThrow('crew transaction callback has ended');
        expect(() => store.close()).toThrow('crew transaction callback has ended');
      });
    });
    await continuation;
    expect(afterCommit).not.toHaveBeenCalled();
    expect(store.getTenant('escaped')).toBeUndefined();
    expect(store.getTenant('kept')).toEqual(tenant('kept'));
    store.insertTenant(tenant('still-open'));
    expect(store.getTenant('still-open')).toBeDefined();
  });
});
