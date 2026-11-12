import { afterEach, expect, it, vi } from 'vitest';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { createOrganizerLifecycle } from '../organizer-lifecycle';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function setup() {
  const host = createFakePluginHost({ pluginId: 'postbox' });
  cleanup.push(() => host.harness.lifecycle.dispose());
  const settings = host.bb.settings.define({
    organizeCrewThreads: { type: 'boolean', default: true, label: 'Automatic organization' },
    hideCrewThreads: { type: 'boolean', default: true, label: 'Hide threads' },
  });
  return { ...host, settings };
}

it('buffers actual SDK full snapshots during a delayed initial read and applies both choices before activation', async () => {
  const { bb, harness, settings } = setup();
  const gate = deferred<void>();
  const read = deferred<void>();
  const lifecycle = createOrganizerLifecycle({
    get: async () => { const old = await settings.get(); read.resolve(); await gate.promise; return old; },
    onChange: (callback) => settings.onChange(callback),
  }, (hook) => bb.onDispose(hook));
  const loaded = lifecycle.read();
  await read.promise;
  await harness.behavior.setSettings({ organizeCrewThreads: false, hideCrewThreads: false });
  gate.resolve();
  await loaded;
  const applied: unknown[] = [];
  const controller = { setPreferences: vi.fn((value: unknown) => applied.push(value)), dispose: vi.fn(async () => undefined) };
  lifecycle.attach((initial) => { expect(initial.automatic).toBe(false); return controller; });
  expect(applied).toEqual([{ automatic: false, desiredVisibility: 'visible' }]);
  await harness.behavior.setSettings({ organizeCrewThreads: true, hideCrewThreads: true });
  expect(applied.at(-1)).toEqual({ automatic: true, desiredVisibility: 'hidden' });
});

it('uses actual SDK LIFO disposal and awaits organizer drain before closing the engine', async () => {
  const { bb, harness, settings } = setup();
  const lifecycle = createOrganizerLifecycle(settings, (hook) => bb.onDispose(hook));
  await lifecycle.read();
  const release = deferred<void>();
  const drainStarted = deferred<void>();
  const events: string[] = [];
  await lifecycle.startEngine(async () => ({ dispose: async () => { events.push('engine closed'); } }));
  lifecycle.attach(() => ({ setPreferences() {}, dispose: () => { events.push('draining'); drainStarted.resolve(); return release.promise; } }));
  let finished = false;
  const disposed = harness.lifecycle.dispose().then(() => { finished = true; });
  await drainStarted.promise;
  expect(finished).toBe(false);
  expect(events).toEqual(['draining']);
  release.resolve();
  await disposed;
  expect(events).toEqual(['draining', 'engine closed']);
  expect(() => lifecycle.attach(() => { throw new Error('must not construct'); })).toThrow('disposed');
});

it('does not construct or activate after disposal during an unresolved initial read', async () => {
  const { bb, harness, settings } = setup();
  const gate = deferred<void>();
  const lifecycle = createOrganizerLifecycle({ get: async () => { await gate.promise; return settings.get(); }, onChange: (callback) => settings.onChange(callback) }, (hook) => bb.onDispose(hook));
  const loading = lifecycle.read();
  void loading.catch(() => undefined);
  await harness.lifecycle.dispose();
  gate.resolve();
  await expect(loading).rejects.toThrow();
  const construct = vi.fn();
  expect(() => lifecycle.attach(construct)).toThrow('disposed');
  expect(construct).not.toHaveBeenCalled();
});

it('closes an engine whose bootstrap finishes during actual SDK disposal', async () => {
  const { bb, harness, settings } = setup();
  const lifecycle = createOrganizerLifecycle(settings, (hook) => bb.onDispose(hook));
  await lifecycle.read();
  const gate = deferred<{ dispose(): Promise<void> }>();
  const closing = vi.fn(async () => undefined);
  const boot = lifecycle.startEngine(() => gate.promise);
  void boot.catch(() => undefined);
  let finished = false;
  const disposed = harness.lifecycle.dispose().then(() => { finished = true; });
  await Promise.resolve();
  expect(finished).toBe(false);
  gate.resolve({ dispose: closing });
  await disposed;
  await expect(boot).rejects.toThrow('disposed');
  expect(closing).toHaveBeenCalledTimes(1);
});

it('fails closed on settings read failure and ignores subsequent SDK settings events', async () => {
  const { bb, harness, settings } = setup();
  const lifecycle = createOrganizerLifecycle<Awaited<ReturnType<typeof settings.get>>>({ get: async () => { throw new Error('read failed'); }, onChange: (callback) => settings.onChange(callback) }, (hook) => bb.onDispose(hook));
  await expect(lifecycle.read()).rejects.toThrow('read failed');
  await harness.behavior.setSettings({ organizeCrewThreads: true, hideCrewThreads: false });
  expect(() => lifecycle.attach(() => { throw new Error('must not construct'); })).toThrow('disposed');
});

it('refuses a second controller or engine instead of losing ownership of the first', async () => {
  const { bb, settings } = setup();
  const lifecycle = createOrganizerLifecycle(settings, (hook) => bb.onDispose(hook));
  await lifecycle.read();
  lifecycle.attach(() => ({ setPreferences() {}, dispose: async () => undefined }));
  const another = vi.fn(() => ({ setPreferences() {}, dispose: async () => undefined }));
  expect(() => lifecycle.attach(another)).toThrow('already');
  expect(another).not.toHaveBeenCalled();
  await lifecycle.startEngine(async () => ({ dispose: async () => undefined }));
  const nextEngine = vi.fn(async () => ({ dispose: async () => undefined }));
  await expect(lifecycle.startEngine(nextEngine)).rejects.toThrow('already');
  expect(nextEngine).not.toHaveBeenCalled();
});
