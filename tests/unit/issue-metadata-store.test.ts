import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IssueMetadataKey, IssueMetadataRecord } from '../../src/domain/issue-metadata';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const fetchedAt = '2026-12-28T10:00:00.000Z';
const dueAt = '2026-12-28T10:05:00.000Z';
const later = '2026-12-28T11:00:00.000Z';

function metadata(overrides: Partial<IssueMetadataRecord> = {}): IssueMetadataRecord {
  return {
    tenantId: 'tenant-a',
    integrationId: 'integration-a',
    installationId: 'installation-a',
    repositoryId: 'repository-a',
    issueNumber: 7,
    issueId: 'issue-100',
    title: 'Cache issue details',
    state: 'open',
    htmlUrl: 'https://github.com/example/repo/issues/7',
    labels: ['postbox', 'storage'],
    bodyExcerpt: 'Persist a bounded summary.',
    fetchedAt,
    nextRefreshAt: dueAt,
    ...overrides,
  };
}

function key(record: IssueMetadataRecord): IssueMetadataKey {
  const { tenantId, integrationId, installationId, repositoryId, issueNumber } = record;
  return { tenantId, integrationId, installationId, repositoryId, issueNumber };
}

describe.each(['sqlite', 'memory'] as const)('%s issue metadata cache', (adapter) => {
  let store: Store;
  beforeEach(() => {
    store = adapter === 'sqlite' ? new SqliteStore(':memory:') : new MemoryStore();
  });
  afterEach(() => store.close());

  function due(cutoff = dueAt, limit = 100): IssueMetadataRecord[] {
    return store.listDueIssueMetadata('tenant-a', 'integration-a', cutoff, limit);
  }

  it('round trips metadata and upserts display fields and refresh scheduling in place', () => {
    const original = metadata();
    expect(store.getIssueMetadata(key(original))).toBeUndefined();
    store.putIssueMetadata(original);
    expect(store.getIssueMetadata(key(original))).toStrictEqual(original);
    const updated = metadata({
      title: 'New title',
      state: 'closed',
      htmlUrl: 'https://github.com/example/renamed/issues/7',
      labels: [],
      bodyExcerpt: '',
      fetchedAt: dueAt,
      nextRefreshAt: later,
    });
    store.putIssueMetadata(updated);
    store.putIssueMetadata(updated);
    expect(store.getIssueMetadata(key(original))).toStrictEqual(updated);
    expect(due()).toEqual([]);
    expect(due(later)).toEqual([updated]);
  });

  it.each(['tenantId', 'integrationId', 'installationId', 'repositoryId', 'issueNumber'] as const)(
    'isolates records that differ only by %s',
    (field) => {
      const original = metadata();
      const other = metadata({
        [field]: field === 'issueNumber' ? 8 : `${original[field]}-other`,
        issueId: 'other-issue',
        title: 'Other issue',
      });
      store.putIssueMetadata(original);
      expect(store.getIssueMetadata(key(other))).toBeUndefined();
      store.putIssueMetadata(other);
      expect(store.getIssueMetadata(key(original))).toEqual(original);
      expect(store.getIssueMetadata(key(other))).toEqual(other);
      expect(due()).toEqual(
        field === 'tenantId' || field === 'integrationId' ? [original] : [original, other],
      );
      store.putIssueMetadata({ ...other, title: 'Updated other issue' });
      expect(store.getIssueMetadata(key(original))).toEqual(original);
    },
  );

  it('selects a bounded, deterministic due batch across repositories with an inclusive cutoff', () => {
    const oldest = metadata({ issueNumber: 90, nextRefreshAt: fetchedAt });
    const first = metadata({ issueNumber: 2, state: 'closed' });
    const second = metadata({ issueNumber: 10 });
    const otherRepository = metadata({ repositoryId: 'repository-b', issueNumber: 1 });
    const otherInstallation = metadata({ installationId: 'installation-b', issueNumber: 1 });
    const future = metadata({ issueNumber: 100, nextRefreshAt: later });
    for (const record of [
      otherInstallation,
      future,
      otherRepository,
      second,
      oldest,
      first,
      metadata({ tenantId: 'tenant-b', nextRefreshAt: fetchedAt }),
      metadata({ integrationId: 'integration-b', nextRefreshAt: fetchedAt }),
    ])
      store.putIssueMetadata(record);
    expect(due(dueAt, 3)).toEqual([oldest, first, second]);
    expect(due(dueAt, 3)).toEqual([oldest, first, second]);
    expect(due()).toEqual([oldest, first, second, otherRepository, otherInstallation]);
    expect(due(dueAt, 0)).toEqual([]);
    expect(due('2026-12-28T09:00:00.000Z')).toEqual([]);
    expect(store.listDueIssueMetadata('missing', 'integration-a', later, 10)).toEqual([]);
    expect(store.listDueIssueMetadata('tenant-a', 'missing', later, 10)).toEqual([]);
  });

  it('caps batch size and rejects limits that could bypass SQL bounding', () => {
    store.transaction(() => {
      for (let issueNumber = 1; issueNumber <= 1002; issueNumber++) {
        store.putIssueMetadata(metadata({ issueNumber }));
      }
    });
    expect(due(dueAt, 1002)).toHaveLength(1000);
    for (const limit of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => due(dueAt, limit)).toThrow(expect.objectContaining({ code: 'INVALID_BODY' }));
    }
  });

  it('bounds persisted excerpts without mutating callers or splitting surrogate pairs', () => {
    const record = metadata({ bodyExcerpt: 'a'.repeat(4095) + '😀' + 'x'.repeat(5000) });
    const original = structuredClone(record);
    store.putIssueMetadata(record);
    expect(record).toEqual(original);
    expect(store.getIssueMetadata(key(record))).toEqual({
      ...original,
      bodyExcerpt: 'a'.repeat(4095),
    });
    store.putIssueMetadata(metadata({ bodyExcerpt: 'x'.repeat(5000) }));
    expect(store.getIssueMetadata(key(record))?.bodyExcerpt).toBe('x'.repeat(4096));
  });

  it('copies labels on both reads and writes', () => {
    const record = metadata();
    const original = structuredClone(record);
    store.putIssueMetadata(record);
    record.labels.push('mutated input');
    store.getIssueMetadata(key(record))!.labels.push('mutated read');
    due()[0]!.labels.push('mutated selection');
    expect(store.getIssueMetadata(key(record))).toEqual(original);
  });

  it('normalizes timestamps so offset spellings do not change due ordering', () => {
    store.putIssueMetadata(
      metadata({
        fetchedAt: '2026-12-28T11:00:00+01:00',
        nextRefreshAt: '2026-12-28T11:05:00+01:00',
      }),
    );
    expect(due('2026-12-28T05:05:00-05:00')).toEqual([metadata()]);
    expect(() => due('invalid')).toThrow(expect.objectContaining({ code: 'INVALID_BODY' }));
    for (const field of ['fetchedAt', 'nextRefreshAt'] as const) {
      expect(() => store.putIssueMetadata(metadata({ [field]: 'invalid' }))).toThrow();
    }
    expect(store.getIssueMetadata(key(metadata()))).toEqual(metadata());
  });

  it('rolls back metadata updates, schedule changes, and new records together', () => {
    const original = metadata();
    store.putIssueMetadata(original);
    expect(() =>
      store.transaction(() => {
        store.putIssueMetadata(metadata({ title: 'Rolled back', nextRefreshAt: later }));
        store.putIssueMetadata(metadata({ issueNumber: 8 }));
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(store.getIssueMetadata(key(original))).toEqual(original);
    expect(store.getIssueMetadata(key(metadata({ issueNumber: 8 })))).toBeUndefined();
    expect(due()).toEqual([original]);
  });

  it('preserves nested transaction savepoints', () => {
    const original = metadata();
    const committed = metadata({ title: 'Outer update' });
    store.putIssueMetadata(original);
    store.transaction(() => {
      store.putIssueMetadata(committed);
      expect(() =>
        store.transaction(() => {
          store.putIssueMetadata(metadata({ title: 'Inner update', nextRefreshAt: later }));
          store.putIssueMetadata(metadata({ issueNumber: 8 }));
          throw new Error('inner rollback');
        }),
      ).toThrow('inner rollback');
      expect(due()).toEqual([committed]);
    });
    expect(() =>
      store.transaction(() => {
        store.transaction(() => store.putIssueMetadata(original));
        throw new Error('outer rollback');
      }),
    ).toThrow('outer rollback');
    expect(due()).toEqual([committed]);
  });
});

it('additively initializes a legacy database and persists metadata across repeated reopen', () => {
  const directory = mkdtempSync(join(tmpdir(), 'postbox-issue-metadata-'));
  const path = join(directory, 'store.sqlite');
  let db: Database.Database | undefined;
  let store: Store | undefined;
  try {
    db = new Database(path);
    db.exec(`
      CREATE TABLE shared_run (
        tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (tenant_id, run_id)
      );
    `);
    const legacy = JSON.stringify({ tenantId: 'tenant-a', runId: 'run-a', parentIssueId: '100' });
    db.prepare('INSERT INTO shared_run VALUES (?, ?, ?)').run('tenant-a', 'run-a', legacy);
    db.close();
    const record = metadata({ bodyExcerpt: 'x'.repeat(5000) });
    for (let reopen = 0; reopen < 3; reopen++) {
      db = new Database(path);
      store = new SqliteStore(path, () => db!);
      expect(db.prepare('SELECT payload FROM shared_run').get()).toEqual({ payload: legacy });
      if (reopen === 0) {
        expect(store.getIssueMetadata(key(record))).toBeUndefined();
        store.transaction(() => store!.putIssueMetadata(record));
        expect(() =>
          store!.transaction(() => {
            store!.putIssueMetadata(metadata({ title: 'Not persisted', nextRefreshAt: later }));
            store!.putIssueMetadata(metadata({ issueNumber: 8 }));
            throw new Error('rollback');
          }),
        ).toThrow('rollback');
      }
      const expected = { ...record, bodyExcerpt: 'x'.repeat(4096) };
      expect(store.getIssueMetadata(key(record))).toEqual(expected);
      expect(store.getIssueMetadata(key(metadata({ issueNumber: 8 })))).toBeUndefined();
      expect(store.listDueIssueMetadata('tenant-a', 'integration-a', dueAt, 10)).toEqual([
        expected,
      ]);
      store.close();
      store = undefined;
    }
  } finally {
    store?.close();
    if (db?.open) db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
