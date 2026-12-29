import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SharedScopeAuthorizationRecord, SharedScopeRecord } from '../../src/domain/shared';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const createdAt = '2026-12-28T10:00:00.000Z';
const updatedAt = '2026-12-28T11:00:00.000Z';

function authorization(
  overrides: Partial<SharedScopeAuthorizationRecord> = {},
): SharedScopeAuthorizationRecord {
  return {
    tenantId: 'shared:tenant-a',
    scopeId: 'scope-a',
    installationId: '10',
    repositoryId: '20',
    operatorUserId: 'operator-a',
    automationCredentialId: 'automation-a',
    acceptedDesignReceiptId: 'design-a',
    requestId: 'request-a',
    correlationId: 'correlation-a',
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function read(store: Store, record = authorization()) {
  return store.getSharedScopeAuthorization(
    record.tenantId,
    record.scopeId,
    record.installationId,
    record.repositoryId,
  );
}

describe.each(['memory', 'sqlite'] as const)('%s scope authorization storage', (adapter) => {
  let store: Store;
  beforeEach(() => {
    store = adapter === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
  });
  afterEach(() => store.close());

  it('round trips the operator subject, designated credential, receipt and audit provenance', () => {
    const record = authorization();
    expect(read(store)).toBeUndefined();
    store.transaction(() => store.putSharedScopeAuthorization(record));
    expect(read(store)).toEqual(record);

    const changed = authorization({
      operatorUserId: 'operator-b',
      automationCredentialId: 'automation-b',
      acceptedDesignReceiptId: 'design-b',
      requestId: 'request-b',
      correlationId: 'correlation-b',
      updatedAt,
    });
    store.transaction(() => store.putSharedScopeAuthorization(changed));
    expect(read(store)).toEqual(changed);
  });

  it('isolates identical scope and repository IDs across tenants on reads and writes', () => {
    const first = authorization();
    const other = authorization({ tenantId: 'shared:tenant-b', operatorUserId: 'operator-b' });
    store.putSharedScopeAuthorization(first);
    expect(read(store, other)).toBeUndefined();
    store.putSharedScopeAuthorization(other);
    expect(read(store, first)).toEqual(first);
    expect(read(store, other)).toEqual(other);
    store.putSharedScopeAuthorization({ ...other, automationCredentialId: 'automation-b' });
    expect(read(store, first)).toEqual(first);
    expect(read(store, authorization({ tenantId: 'missing' }))).toBeUndefined();
  });

  it.each([
    { scopeId: 'scope-b' },
    { installationId: '11' },
    { repositoryId: '21' },
    { installationId: '010' },
    { repositoryId: '020' },
  ])('requires an exact scope, installation and repository binding: %j', (binding) => {
    const first = authorization();
    const other = authorization({ ...binding, automationCredentialId: 'automation-b' });
    store.putSharedScopeAuthorization(first);
    expect(read(store, other)).toBeUndefined();
    store.putSharedScopeAuthorization(other);
    expect(read(store, first)).toEqual(first);
    expect(read(store, other)).toEqual(other);
  });

  it('rolls back insertion together with other Store writes', () => {
    expect(() =>
      store.transaction(() => {
        store.insertTenant({ id: 'new-tenant', name: 'New tenant', createdAt });
        store.putSharedScopeAuthorization(authorization());
        expect(read(store)).toEqual(authorization());
        throw new Error('forced rollback');
      }),
    ).toThrow('forced rollback');
    expect(read(store)).toBeUndefined();
    expect(store.getTenant('new-tenant')).toBeUndefined();
  });

  it('rolls back changes to an existing authorization and its audit provenance', () => {
    const original = authorization();
    store.putSharedScopeAuthorization(original);
    expect(() =>
      store.transaction(() => {
        store.putSharedScopeAuthorization(
          authorization({
            operatorUserId: 'operator-b',
            automationCredentialId: 'automation-b',
            acceptedDesignReceiptId: 'design-b',
            requestId: 'request-b',
            correlationId: 'correlation-b',
            updatedAt,
          }),
        );
        throw new Error('forced rollback');
      }),
    ).toThrow('forced rollback');
    expect(read(store)).toEqual(original);
  });

  it('uses nested savepoints and rolls back an inner commit when the outer transaction fails', () => {
    const original = authorization();
    const other = authorization({ scopeId: 'scope-b' });
    store.transaction(() => {
      store.putSharedScopeAuthorization(original);
      expect(() =>
        store.transaction(() => {
          store.putSharedScopeAuthorization({ ...original, automationCredentialId: 'changed' });
          store.putSharedScopeAuthorization(other);
          throw new Error('inner rollback');
        }),
      ).toThrow('inner rollback');
      expect(read(store)).toEqual(original);
    });
    expect(read(store, other)).toBeUndefined();
    expect(() =>
      store.transaction(() => {
        store.transaction(() => store.putSharedScopeAuthorization(other));
        throw new Error('outer rollback');
      }),
    ).toThrow('outer rollback');
    expect(read(store)).toEqual(original);
    expect(read(store, other)).toBeUndefined();
  });

  it('stores only identifiers and audit fields even when callers supply credential material', () => {
    const record = authorization();
    const input = {
      ...record,
      bearerToken: 'test-bearer-must-not-be-stored',
      token: 'test-token-must-not-be-stored',
      tokenHash: 'test-hash-must-not-be-stored',
      permissions: ['operator', 'watch'],
      credential: { token: 'test-nested-token', permissions: ['operator'] },
    };
    store.putSharedScopeAuthorization(input);
    expect(read(store)).toEqual(record);
    input.operatorUserId = 'mutated-input';
    const result = read(store)!;
    result.automationCredentialId = 'mutated-output';
    expect(read(store)).toEqual(record);
  });
});

describe('durable scope authorization initialization', () => {
  const cleanup: Array<() => void> = [];
  afterEach(() => {
    for (const close of cleanup.splice(0).reverse()) close();
  });

  it.each(['new', 'legacy'] as const)(
    'preserves committed records and legacy data through repeated database reopen (%s)',
    (schema) => {
      const directory = mkdtempSync(join(tmpdir(), 'postbox-scope-authorization-'));
      cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
      const path = join(directory, 'store.sqlite');
      const scope: SharedScopeRecord = {
        tenantId: 'shared:tenant-a',
        scopeId: 'scope-a',
        installationId: '10',
        repositoryId: '20',
        owner: 'owner',
        repository: 'repository',
        integrationId: 'integration-a',
        eligibleLabel: 'ready',
        allowedPoolIds: [],
        plannerPoolIds: [],
        requiredChecks: ['test'],
        maxConcurrent: 1,
        enabled: true,
        acceptedDesignReceiptId: 'design-a',
        revision: 1,
        createdAt,
        updatedAt: createdAt,
      };
      if (schema === 'legacy') {
        const legacy = new Database(path);
        try {
          legacy.exec(`CREATE TABLE shared_scope (
            tenant_id TEXT NOT NULL, scope_id TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY (tenant_id, scope_id)
          )`);
          legacy
            .prepare('INSERT INTO shared_scope VALUES (?, ?, ?)')
            .run(scope.tenantId, scope.scopeId, JSON.stringify(scope));
        } finally {
          legacy.close();
        }
      }

      const record = authorization();
      const rolledBack = authorization({ scopeId: 'rolled-back' });
      for (let opening = 0; opening < 3; opening++) {
        const store = new SqliteStore(path);
        try {
          if (opening === 0) {
            expect(read(store)).toBeUndefined();
            if (schema === 'new') store.putSharedScope(scope);
            store.transaction(() =>
              store.putSharedScopeAuthorization({
                ...record,
                ...{ bearerToken: 'test-bearer-must-not-be-stored', permissions: ['operator'] },
              }),
            );
            expect(() =>
              store.transaction(() => {
                store.putSharedScopeAuthorization({ ...record, operatorUserId: 'rolled-back' });
                store.putSharedScopeAuthorization(rolledBack);
                throw new Error('rollback before reopen');
              }),
            ).toThrow('rollback before reopen');
          }
          expect(read(store)).toEqual(record);
          expect(read(store, rolledBack)).toBeUndefined();
          expect(read(store, authorization({ repositoryId: '21' }))).toBeUndefined();
          expect(read(store, authorization({ tenantId: 'shared:tenant-b' }))).toBeUndefined();
          expect(store.getSharedScope(scope.tenantId, scope.scopeId)).toEqual(scope);
        } finally {
          store.close();
        }
      }

      const db = new Database(path);
      try {
        const rows = db.prepare('SELECT * FROM shared_scope_authorization').all();
        expect(rows).toHaveLength(1);
        const stored = JSON.stringify(rows);
        expect(stored).not.toContain('test-bearer-must-not-be-stored');
        expect(stored).not.toContain('permissions');
        expect(stored).not.toContain('token');
        expect(db.prepare('SELECT payload FROM shared_scope').get()).toEqual({
          payload: JSON.stringify(scope),
        });
      } finally {
        db.close();
      }
    },
  );
});
