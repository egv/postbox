import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { FakeSpawner } from '../../src/services/spawner';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import type { Preparation } from '../../specs/031-advisor-council/schemas';
const dirs: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(kind: 'memory' | 'sqlite') {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-031-ledger-'));
  dirs.push(dir);
  const path = join(dir, 'private.sqlite');
  const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(path);
  stores.push(store);
  const services = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    new FakeClock(),
    new FakeSpawner(),
  );
  const body = {
    key: 'prepare',
    repoPath: dir,
    mode: 'advisor',
    question: 'Q',
    scope: 'S',
    options: [],
    ruleOuts: [],
    sources: [{ path: 'actual source pin', identity: 'exact-base' }],
  };
  return { dir, path, store, services, body };
}
const owner = { tenantId: 'default', actorId: 'owner' };
for (const kind of ['memory', 'sqlite'] as const) {
  it(`${kind}: atomic admission, cap16, owner isolation, rollback, cancellation and replay before config/cap`, async () => {
    const f = fixture(kind);
    const app = buildApp(f.services);
    await app.ready();
    try {
      const headers = { 'x-postbox-actor': 'owner' };
      const first = await app.inject({
        method: 'POST',
        url: '/v1/consultations/prepare',
        headers,
        payload: f.body,
      });
      expect(first.statusCode, first.body).toBe(200);
      const view = first.json<Preparation>();
      const c = f.services.consultations;
      expect(() =>
        f.store.transaction(() => {
          c.prepare(owner, { ...f.body, key: 'insert-rollback' });
          throw new Error('insert rollback');
        }),
      ).toThrow('insert rollback');
      expect(f.store.findConsultationByKey('default', 'owner', 'insert-rollback')).toBeUndefined();
      expect(() =>
        f.store.transaction(() => {
          c.cancel(owner, { id: view.id, key: 'cancel-rollback', expectedVersion: 1, reason: 'R' });
          throw new Error('rollback');
        }),
      ).toThrow('rollback');
      expect(c.get(owner, { id: view.id })).toEqual(view);
      expect(() => c.get({ ...owner, tenantId: 'other' }, { id: view.id })).toThrow();
      expect(() => c.prepare(owner, { ...f.body, key: 'prepare', question: 'changed' })).toThrow();
      const cancelled = c.cancel(owner, {
        id: view.id,
        key: 'cancel',
        expectedVersion: 1,
        reason: 'Keep evidence',
      });
      expect(
        c.cancel(owner, {
          id: view.id,
          key: 'cancel',
          expectedVersion: 1,
          reason: 'Keep evidence',
        }),
      ).toEqual(cancelled);
      expect(() =>
        c.cancel(owner, { id: view.id, key: 'cancel', expectedVersion: 2, reason: 'Changed' }),
      ).toThrow();
      expect(() =>
        c.cancel(owner, { id: view.id, key: 'other', expectedVersion: 2, reason: 'Changed' }),
      ).toThrow();
      for (let i = 0; i < 16; i++) c.prepare(owner, { ...f.body, key: 'p' + i });
      expect(() => c.prepare(owner, { ...f.body, key: 'overflow' })).toThrow();
      mkdirSync(join(f.dir, '.postbox'));
      writeFileSync(join(f.dir, '.postbox', 'crew.yaml'), 'consultations: invalid');
      expect(c.prepare(owner, { ...f.body })).toEqual(cancelled);
      expect(() => c.start(owner, { id: view.id })).toThrow(/SDK 0.6.132/);
      expect(c.get(owner, { id: view.id })).toEqual(cancelled);
      expect(f.store.listCrewRuns('default')).toEqual([]);
      expect(f.store.listActors('default')).toEqual([]);
    } finally {
      await app.close();
    }
  });
}
it('SQLite reopened preparation preserves current cancellation, immutable receipts, rollback and lost-response replay', async () => {
  const f = fixture('sqlite');
  const app = buildApp(f.services);
  await app.ready();
  const r = await app.inject({
    method: 'POST',
    url: '/v1/consultations/prepare',
    headers: { 'x-postbox-actor': 'owner' },
    payload: f.body,
  });
  expect(r.statusCode, r.body).toBe(200);
  const original = r.json<Preparation>();
  await app.close();
  const c = f.services.consultations;
  c.cancel(owner, { id: original.id, key: 'cancel', expectedVersion: 1, reason: 'Retain packet' });
  const retained = c.get(owner, { id: original.id });
  for (let i = 0; i < 16; i++) c.prepare(owner, { ...f.body, key: 'full' + i });
  mkdirSync(join(f.dir, '.postbox'));
  writeFileSync(join(f.dir, '.postbox', 'crew.yaml'), 'consultations: invalid');
  f.store.close();
  stores.splice(stores.indexOf(f.store), 1);
  const reopened = new SqliteStore(f.path);
  stores.push(reopened);
  const service = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    reopened,
    new FakeClock(),
    new FakeSpawner(),
  );
  const replay = service.consultations.prepare(owner, f.body);
  expect(replay).toEqual(retained);
  replay.packet = 'caller mutation';
  expect(service.consultations.get(owner, { id: original.id })).toEqual(retained);
});
