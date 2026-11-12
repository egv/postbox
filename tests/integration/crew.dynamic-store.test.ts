import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import type { CrewRun, Task } from '../../src/domain/types';

const now = '2026-01-01T00:00:00Z';
const run: CrewRun = {
  id: 'run',
  tenantId: 'default',
  brief: 'brief',
  workingContext: { repoPath: '/repo', isolation: 'shared' },
  config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 2, models: {} },
  state: 'executing',
  summary: null,
  createdAt: now,
  updatedAt: now,
};
const task: Task = {
  id: 'run:original',
  tenantId: 'default',
  crewRunId: 'run',
  description: 'work',
  dependsOn: [],
  state: 'ready',
  claimedBy: null,
  attempt: 0,
  createdAt: now,
  updatedAt: now,
};

describe.each([
  ['memory', () => new MemoryStore()],
  ['sqlite', () => new SqliteStore(':memory:')],
] as Array<[string, () => Store]>)('%s crew transactions', (_name, make) => {
  it('rolls back graph and revision on an exception, and fences stale changes after a claim', () => {
    const store = make();
    store.insertCrewRun(run);
    store.insertTask(task);
    const before = store.getCrewRevision('default', 'run');
    expect(() =>
      store.withCrewTransaction('default', 'run', before, () => {
        store.updateTask({ ...task, state: 'blocked' });
        throw new Error('injected failure');
      }),
    ).toThrow('injected failure');
    expect(store.getTask('default', task.id)?.state).toBe('ready');
    expect(store.getCrewRevision('default', 'run')).toBe(before);
    expect(store.claimOneReadyTask('run', 'worker', 'worker', now)?.id).toBe(task.id);
    expect(() =>
      store.withCrewTransaction('default', 'run', before, () =>
        store.updateTask({ ...task, state: 'blocked' }),
      ),
    ).toThrow(/revision/i);
    expect(store.getTask('default', task.id)?.state).toBe('claimed');
    store.close();
  });
});

describe.each([
  ['memory', () => new MemoryStore()],
  ['sqlite', () => new SqliteStore(':memory:')],
] as Array<[string, () => Store]>)('%s durable crew records', (_name, make) => {
  it('stores scoped records and rejects duplicate keys with changed payload atomically', () => {
    const store = make();
    store.insertCrewRun(run);
    const record = {
      tenantId: 'default',
      crewRunId: 'run',
      kind: 'request' as const,
      key: 'key',
      payload: { reason: 'missing dependency' },
      result: { id: 'request-1' },
    };
    const revision = store.getCrewRevision('default', 'run');
    expect(
      store.withCrewTransaction('default', 'run', revision, () => store.putCrewRecord(record)),
    ).toEqual(record);
    expect(store.getCrewRecord('default', 'run', 'request', 'key')).toEqual(record);
    expect(store.getCrewRecord('other', 'run', 'request', 'key')).toBeUndefined();
    expect(store.putCrewRecord(record)).toEqual(record);
    expect(() => store.putCrewRecord({ ...record, payload: { reason: 'changed' } })).toThrow(
      /conflict/i,
    );
    expect(store.getCrewRecord('default', 'run', 'request', 'key')).toEqual(record);
    store.close();
  });
});

describe.each([
  ['memory', () => new MemoryStore()],
  ['sqlite', () => new SqliteStore(':memory:')],
] as Array<[string, () => Store]>)('%s review fencing', (_name, make) => {
  it('rejects a second verdict on the same attempt and leaves the original verdict intact', () => {
    const store = make();
    store.insertCrewRun(run);
    store.insertTask({ ...task, state: 'completed', claimedBy: 'worker' });
    const review = {
      id: 'review-1',
      tenantId: 'default',
      crewRunId: 'run',
      taskId: task.id,
      attempt: 0,
      decision: 'SHIP' as const,
      feedback: 'accepted',
      createdAt: now,
    };
    store.insertReview(review);
    const revision = store.getCrewRevision('default', 'run');
    expect(() =>
      store.insertReview({ ...review, id: 'review-2', decision: 'NEEDS_WORK' }),
    ).toThrow();
    expect(store.listReviewsForTask(task.id)).toEqual([review]);
    expect(store.getCrewRevision('default', 'run')).toBe(revision);
    store.close();
  });
});

it('persists records and fences a stale patch after another SQLite connection claims work', () => {
  const path = join(tmpdir(), `postbox-023-${randomUUID()}.sqlite`);
  const first = new SqliteStore(path);
  const second = new SqliteStore(path);
  try {
    first.insertCrewRun(run);
    first.insertTask(task);
    const old = first.getCrewRevision('default', 'run');
    second.claimOneReadyTask('run', 'worker', 'worker', now);
    expect(() =>
      first.withCrewTransaction('default', 'run', old, () =>
        first.updateTask({ ...task, state: 'blocked' }),
      ),
    ).toThrow(/revision/);
    const record = {
      tenantId: 'default',
      crewRunId: 'run',
      kind: 'request' as const,
      key: 'persist',
      payload: { reason: 'test' },
      result: { requestId: 'one' },
    };
    first.putCrewRecord(record);
    const revision = first.getCrewRevision('default', 'run');
    first.close();
    const reopened = new SqliteStore(path);
    try {
      expect(reopened.getCrewRecord('default', 'run', 'request', 'persist')).toEqual(record);
      expect(reopened.getCrewRevision('default', 'run')).toBe(revision);
      expect(reopened.getTask('default', task.id)?.state).toBe('claimed');
    } finally {
      reopened.close();
    }
  } finally {
    second.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
  }
});

describe.each([
  ['memory', () => new MemoryStore()],
  ['sqlite', () => new SqliteStore(':memory:')],
] as Array<[string, () => Store]>)('%s review and audit transaction', (_name, make) => {
  it('fences stale patch after a review and rolls back records with task changes', () => {
    const store = make();
    store.insertCrewRun(run);
    store.insertTask({ ...task, state: 'completed', claimedBy: 'worker' });
    const beforeReview = store.getCrewRevision('default', 'run');
    store.insertReview({
      id: 'r1',
      tenantId: 'default',
      crewRunId: 'run',
      taskId: task.id,
      attempt: 0,
      decision: 'SHIP',
      feedback: 'accepted',
      createdAt: now,
    });
    expect(() =>
      store.withCrewTransaction('default', 'run', beforeReview, () =>
        store.updateTask({ ...task, state: 'blocked' }),
      ),
    ).toThrow(/revision/);
    const beforeFailure = store.getCrewRevision('default', 'run');
    expect(() =>
      store.withCrewTransaction('default', 'run', beforeFailure, () => {
        store.putCrewRecord({
          tenantId: 'default',
          crewRunId: 'run',
          kind: 'amendment',
          key: 'bad',
          payload: {},
          result: {},
        });
        store.insertTask({ ...task, id: 'run:new' });
        throw new Error('injected');
      }),
    ).toThrow('injected');
    expect(store.getCrewRecord('default', 'run', 'amendment', 'bad')).toBeUndefined();
    expect(store.getTask('default', 'run:new')).toBeUndefined();
    expect(store.getCrewRevision('default', 'run')).toBe(beforeFailure);
    expect(store.listReviewsForTask(task.id)).toHaveLength(1);
    store.close();
  });
});

describe.each([
  ['memory', () => new MemoryStore()],
  ['sqlite', () => new SqliteStore(':memory:')],
] as Array<[string, () => Store]>)('%s run state fencing', (_name, make) => {
  it('rejects a stale amendment after a pause', () => {
    const store = make();
    store.insertCrewRun(run);
    const before = store.getCrewRevision('default', 'run');
    store.updateCrewRun({ ...run, state: 'paused' });
    expect(() =>
      store.withCrewTransaction('default', 'run', before, () => store.insertTask(task)),
    ).toThrow(/revision/);
    expect(store.getTask('default', task.id)).toBeUndefined();
    store.close();
  });
});

describe.each([
  ['memory', () => new MemoryStore()],
  ['sqlite', () => new SqliteStore(':memory:')],
] as Array<[string, () => Store]>)('%s tenant boundary', (_name, make) => {
  it('refuses a cross-tenant transaction before its callback can write', () => {
    const store = make();
    store.insertCrewRun(run);
    let called = false;
    expect(() =>
      store.withCrewTransaction('other', 'run', null, () => {
        called = true;
        store.insertTask(task);
      }),
    ).toThrow();
    expect(called).toBe(false);
    expect(store.listTasks('run')).toEqual([]);
    store.close();
  });
});

describe.each([
  ['memory', () => new MemoryStore()],
  ['sqlite', () => new SqliteStore(':memory:')],
] as Array<[string, () => Store]>)('%s synchronous transaction boundary', (_name, make) => {
  it('rejects an async callback before it can mutate after an await', async () => {
    const store = make();
    store.insertCrewRun(run);
    const revision = store.getCrewRevision('default', 'run');
    expect(() =>
      // @ts-expect-error async callbacks are deliberately rejected at the type boundary
      store.withCrewTransaction('default', 'run', revision, async () => {
        await Promise.resolve();
        store.insertTask(task);
      }),
    ).toThrow(/synchronous/i);
    await Promise.resolve();
    expect(store.getTask('default', task.id)).toBeUndefined();
    expect(store.getCrewRevision('default', 'run')).toBe(revision);
    store.close();
  });
  it('prevents a returned promise from mutating the store after rollback', async () => {
    const store = make();
    store.insertCrewRun(run);
    const revision = store.getCrewRevision('default', 'run');
    expect(() =>
      store.withCrewTransaction('default', 'run', revision, () =>
        // @ts-expect-error Promise-returning callbacks are forbidden
        Promise.resolve().then(() => store.insertTask(task)),
      ),
    ).toThrow(/synchronous/i);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getTask('default', task.id)).toBeUndefined();
    expect(store.getCrewRevision('default', 'run')).toBe(revision);
    store.close();
  });
  it('rolls back writes if a regular callback returns a thenable', () => {
    const store = make();
    store.insertCrewRun(run);
    const revision = store.getCrewRevision('default', 'run');
    expect(() =>
      store.withCrewTransaction('default', 'run', revision, () => {
        store.insertTask(task);
        return { then: () => undefined };
      }),
    ).toThrow(/synchronous/i);
    expect(store.getTask('default', task.id)).toBeUndefined();
    expect(store.getCrewRevision('default', 'run')).toBe(revision);
    store.close();
  });
});

it('serializes a competing SQLite transaction and detects the revision committed under its lock', async () => {
  const path = join(tmpdir(), `postbox-023-lock-${randomUUID()}.sqlite`);
  const store = new SqliteStore(path);
  store.insertCrewRun(run);
  store.insertTask(task);
  const revision = store.getCrewRevision('default', 'run');
  const worker = new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    const Database = require(workerData.modulePath);
    const db = new Database(workerData.path);
    db.exec('BEGIN IMMEDIATE');
    db.prepare("UPDATE task SET state = 'claimed', claimed_by = 'worker' WHERE id = 'run:original'").run();
    parentPort.postMessage('locked');
    setTimeout(() => { db.exec('COMMIT'); db.close(); parentPort.postMessage('committed'); }, 100);
  `,
    {
      eval: true,
      workerData: { path, modulePath: createRequire(import.meta.url).resolve('better-sqlite3') },
    },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      worker.once('message', () => resolve());
      worker.once('error', reject);
    });
    expect(() =>
      store.withCrewTransaction('default', 'run', revision, () =>
        store.updateTask({ ...task, state: 'blocked' }),
      ),
    ).toThrow(/revision/i);
    expect(store.getTask('default', task.id)?.state).toBe('claimed');
    await new Promise<void>((resolve, reject) => {
      worker.once('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`worker exit ${code}`)),
      );
      worker.once('error', reject);
    });
  } finally {
    await worker.terminate();
    store.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
  }
});
