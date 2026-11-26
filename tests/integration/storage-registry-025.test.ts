import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

describe.each([
  ['memory', () => new MemoryStore()],
  ['sqlite', () => new SqliteStore(':memory:')],
] as const)('generated storage registry (%s)', (_name, create) => {
  it('confines nested replay snapshots including shared buffers to match SQLite JSON storage', () => {
    const store = create();
    try {
      const bytes = new SharedArrayBuffer(1);
      store.saveGeneratedStorageRegistry(0, {
        revision: 0,
        rootPath: '/private/tmp/owned-fixture',
        hostId: 'fixture-host',
        ownerNonce: 'fixture-owner',
        pools: [],
        leases: [],
        pins: [],
        requests: [
          {
            key: 'fixture',
            tenantId: 'default',
            actorId: 'operator',
            operation: 'pin',
            payload: '{}',
            state: 'complete',
            result: { bytes },
          },
        ],
      });
      const value = () => {
        const payload = store.getGeneratedStorageRegistry()!.requests[0]!.result as {
          bytes: unknown;
        };
        return payload.bytes instanceof SharedArrayBuffer
          ? [...new Uint8Array(payload.bytes)]
          : payload.bytes;
      };
      const before = value();
      new Uint8Array(bytes)[0] = 1;
      expect(value()).toEqual(before);
      expect(store.getGeneratedStorageRegistry()!.revision).toBe(1);
    } finally {
      store.close();
    }
  });
  it('CAS conflicts, detaches both boundaries and participates in caught savepoint/outer rollback', () => {
    const store = create();
    try {
      expect(store.getGeneratedStorageRegistry()).toBeUndefined();
      const input = {
        revision: 0,
        rootPath: '/private/tmp/fixture-owned',
        hostId: 'synthetic-host',
        ownerNonce: 'fixture-owner',
        pools: [],
        leases: [],
        pins: [],
        requests: [],
      };
      const first = store.saveGeneratedStorageRegistry(0, input);
      expect(first.revision).toBe(1);
      input.hostId = 'caller-mutated';
      first.hostId = 'result-mutated';
      expect(store.getGeneratedStorageRegistry()!.hostId).toBe('synthetic-host');
      expect(() => store.saveGeneratedStorageRegistry(0, input)).toThrow('stale storage revision');
      store.transaction(() => {
        store.saveGeneratedStorageRegistry(1, {
          ...store.getGeneratedStorageRegistry()!,
          hostId: 'outer',
        });
        try {
          store.transaction(() => {
            store.saveGeneratedStorageRegistry(2, {
              ...store.getGeneratedStorageRegistry()!,
              hostId: 'inner',
            });
            throw new Error('rollback inner');
          });
        } catch {
          /* outer proceeds */
        }
        expect(store.getGeneratedStorageRegistry()!.hostId).toBe('outer');
        expect(store.getGeneratedStorageRegistry()!.revision).toBe(2);
      });
      expect(() =>
        store.transaction(() => {
          store.saveGeneratedStorageRegistry(2, {
            ...store.getGeneratedStorageRegistry()!,
            hostId: 'rollback',
          });
          throw new Error('outer failure');
        }),
      ).toThrow();
      expect(store.getGeneratedStorageRegistry()).toMatchObject({ hostId: 'outer', revision: 2 });
    } finally {
      store.close();
    }
  });
});
