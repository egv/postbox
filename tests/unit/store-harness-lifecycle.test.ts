import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { makeHarness } from '../helpers';
import { makeParityHarness } from '../contract/harness';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
});

it('releases the harness-owned MemoryStore when app.close disposes the fixture', async () => {
  const prepare = vi.spyOn(Database.prototype, 'prepare');
  const harness = await makeHarness();
  cleanup.push(() => harness.app.close());
  const db = prepare.mock.contexts[0] as Database.Database;
  expect(db).toBeInstanceOf(Database);
  expect(db.memory).toBe(true);
  expect(db.open).toBe(true);
  const actorId = await harness.registerActor('cleanup regression');
  expect(db.prepare('SELECT id FROM actor WHERE id = ?').get(actorId)).toEqual({ id: actorId });

  await harness.app.close();
  expect(db.open).toBe(false);
  await expect(harness.app.close()).resolves.toBeUndefined();
});

it('releases the parity harness-owned MemoryStore through repeatable closeAll cleanup', async () => {
  const prepare = vi.spyOn(Database.prototype, 'prepare');
  const harness = await makeParityHarness();
  cleanup.push(() => harness.closeAll());
  const db = prepare.mock.contexts[0] as Database.Database;
  expect(db).toBeInstanceOf(Database);
  expect(db.memory).toBe(true);
  expect(db.open).toBe(true);

  await harness.closeAll();
  expect(db.open).toBe(false);
  await expect(harness.closeAll()).resolves.toBeUndefined();
});
