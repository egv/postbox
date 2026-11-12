import { expect, it, vi } from 'vitest';
import { registerCrewThreadOrganizer } from '../../bb-plugin-postbox/crew-organizer-sdk';
import type { PluginBbSdk } from '../../bb-plugin-postbox/node_modules/@get-bb/plugin-sdk';

it('awaits begun work, rejects queued work and shares one settled disposal boundary', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  const listRuns = vi.fn(async () => {
    started();
    await pending;
    return [];
  });
  const offNative = vi.fn();
  const offEngine = vi.fn();
  let wake!: () => void;
  const controller = registerCrewThreadOrganizer({
    sdk: {} as PluginBbSdk,
    runs: {
      listRuns,
      getRun: async () => {
        throw new Error('unused');
      },
    },
    subscribeNative(next) {
      wake = next;
      return offNative;
    },
    subscribeEngine: () => offEngine,
    logError() {},
  });
  await begun;
  const queued = controller.reconcile();
  void queued.catch(() => undefined);
  const first = controller.dispose();
  let finished = false;
  const waited = Promise.resolve(first).then(() => {
    finished = true;
  });
  try {
    expect(first).toBeInstanceOf(Promise);
    expect(controller.dispose()).toBe(first);
    wake();
    controller.setDesiredVisibility('visible');
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(offNative).toHaveBeenCalledTimes(1);
    expect(offEngine).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await waited;
  }
  await expect(queued).rejects.toThrow('disposed');
  await expect(controller.cleanup()).rejects.toThrow('disposed');
  expect(listRuns).toHaveBeenCalledTimes(1);
});

it('drains a failed operation without reporting a permanent shutdown failure', async () => {
  let fail!: () => void;
  const blocked = new Promise<never>((_, reject) => {
    fail = () => reject(new Error('native failure'));
  });
  let started!: () => void;
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  const controller = registerCrewThreadOrganizer({
    sdk: {} as PluginBbSdk,
    runs: {
      listRuns: async () => {
        started();
        return blocked;
      },
      getRun: async () => {
        throw new Error('unused');
      },
    },
    subscribeNative: () => () => undefined,
    subscribeEngine: () => () => undefined,
    logError() {},
  });
  await begun;
  const disposed = controller.dispose();
  fail();
  expect(disposed).toBeInstanceOf(Promise);
  await expect(disposed).resolves.toBeUndefined();
});

it('starts disabled, keeps manual preview, and reconciles latest visibility on fresh enable', async () => {
  const listRuns = vi.fn(async () => []);
  const controller = registerCrewThreadOrganizer({
    sdk: {} as PluginBbSdk,
    automatic: false,
    desiredVisibility: 'hidden',
    runs: {
      listRuns,
      getRun: async () => {
        throw new Error('unused');
      },
    },
    subscribeNative: () => () => undefined,
    subscribeEngine: () => () => undefined,
    logError() {},
  });
  try {
    await Promise.resolve();
    await Promise.resolve();
    expect(listRuns).not.toHaveBeenCalled();
    await controller.previewCleanup();
    expect(listRuns).toHaveBeenCalledTimes(1);
    controller.setPreferences({ automatic: false, desiredVisibility: 'visible' });
    await Promise.resolve();
    expect(listRuns).toHaveBeenCalledTimes(1);
    controller.setAutomatic(true);
    await controller.previewCleanup();
    await controller.previewCleanup();
    expect(listRuns.mock.calls.length).toBeGreaterThan(3);
  } finally {
    await controller.dispose();
  }
});

it('invalidates old queued automatic epochs across disable and re-enable', async () => {
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  let start!: () => void;
  const began = new Promise<void>((resolve) => {
    start = resolve;
  });
  const listRuns = vi.fn(async () => {
    if (listRuns.mock.calls.length === 1) {
      start();
      await barrier;
    }
    return [];
  });
  const controller = registerCrewThreadOrganizer({
    sdk: {} as PluginBbSdk,
    automatic: false,
    runs: {
      listRuns,
      getRun: async () => {
        throw new Error('unused');
      },
    },
    subscribeNative: () => () => undefined,
    subscribeEngine: () => () => undefined,
    logError() {},
  });
  const manual = controller.previewCleanup();
  await began;
  controller.setAutomatic(true);
  await Promise.resolve();
  controller.setAutomatic(false);
  controller.setAutomatic(true);
  await Promise.resolve();
  release();
  await manual;
  await controller.previewCleanup();
  await controller.dispose();
  // One begun manual + one fresh reconcile/cleanup + one explicit preview.
  // An older queued automatic epoch must not be revived by re-enabling.
  expect(listRuns).toHaveBeenCalledTimes(4);
});
