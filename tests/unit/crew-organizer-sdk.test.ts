import { describe, expect, it, vi } from 'vitest';
import {
  createEarlyEventWake,
  createNativeAdapter,
  registerCrewThreadOrganizer,
} from '../../bb-plugin-postbox/crew-organizer-sdk';
import type { PluginBbSdk } from '../../bb-plugin-postbox/node_modules/@get-bb/plugin-sdk';

describe('native organizer adapter', () => {
  it('disables parent notifications before archive while preserving the parent', async () => {
    const update = vi.fn(async () => ({
      parentThreadId: 'user-parent',
      parentNotifications: 'off',
    }));
    const archive = vi.fn(async () => ({ ok: true, archivedThreadIds: ['member'] }));
    const sdk = { threads: { update, archive } } as unknown as PluginBbSdk;
    expect(await createNativeAdapter(sdk).archive('member')).toEqual(['member']);
    expect(update).toHaveBeenCalledWith({ threadId: 'member', parentNotifications: 'off' });
    expect(update.mock.invocationCallOrder[0]!).toBeLessThan(archive.mock.invocationCallOrder[0]!);
  });
  it('does not archive if disabling parent notifications fails or is not applied', async () => {
    for (const update of [
      vi.fn(async () => {
        throw new Error('failed');
      }),
      vi.fn(async () => ({ parentNotifications: 'auto' })),
    ]) {
      const archive = vi.fn();
      const sdk = { threads: { update, archive } } as unknown as PluginBbSdk;
      await expect(createNativeAdapter(sdk).archive('member')).rejects.toThrow();
      expect(archive).not.toHaveBeenCalled();
    }
  });
  it('bounds and coalesces early event retries and cancels them on disposal', async () => {
    vi.useFakeTimers();
    try {
      const wake = vi.fn();
      const retry = createEarlyEventWake(wake);
      retry.schedule();
      retry.schedule();
      await vi.advanceTimersByTimeAsync(1000);
      expect(wake).toHaveBeenCalledTimes(2);
      retry.dispose();
      await vi.advanceTimersByTimeAsync(20000);
      retry.schedule();
      expect(wake).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('includes hidden lifecycle-owned non-child work in the safety closure', async () => {
    const sdk = {
      threads: {
        experimental_listDescendants: async () => ({
          threads: [{ threadId: 'root', descendantIds: [] }],
        }),
        experimental_listCascade: async () => ({
          threads: [{ threadId: 'root', cascadeThreadIds: [] }],
        }),
        list: async ({ offset }: { offset: number }) =>
          offset === 0
            ? [
                {
                  id: 'side',
                  parentThreadId: null,
                  lifecycleOwnerThreadId: 'root',
                  visibility: 'hidden',
                },
              ]
            : [],
      },
    } as unknown as PluginBbSdk;
    expect(await createNativeAdapter(sdk).descendants('root')).toContain('side');
  });
  it('examines archived owners when discovering active hidden dependents', async () => {
    const sdk = {
      threads: {
        experimental_listDescendants: async () => ({
          threads: [{ threadId: 'root', descendantIds: [] }],
        }),
        experimental_listCascade: async () => ({
          threads: [{ threadId: 'root', cascadeThreadIds: [] }],
        }),
        list: async ({ archived }: { archived?: boolean }) =>
          archived === true
            ? [{ id: 'old', parentThreadId: null, lifecycleOwnerThreadId: 'root' }]
            : [{ id: 'side', parentThreadId: null, lifecycleOwnerThreadId: 'old' }],
      },
    } as unknown as PluginBbSdk;
    expect(await createNativeAdapter(sdk).descendants('root')).toContain('side');
  });
  it('registers a reusable controller and disposes event subscriptions', async () => {
    let disposed = 0;
    let nativeWake: (() => void) | undefined;
    let calls = 0;
    const controller = registerCrewThreadOrganizer({
      sdk: {} as PluginBbSdk,
      runs: {
        async listRuns() {
          calls++;
          return [];
        },
        async getRun() {
          throw new Error('unused');
        },
      },
      subscribeNative(wake) {
        nativeWake = wake;
        return () => {
          disposed++;
        };
      },
      subscribeEngine() {
        return () => {
          disposed++;
        };
      },
      logError() {},
    });
    await controller.reconcile();
    expect(calls).toBeGreaterThan(0);
    controller.dispose();
    nativeWake?.();
    expect(disposed).toBe(2);
  });
  it('does not execute queued reconciliation after disposal', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const controller = registerCrewThreadOrganizer({
      sdk: {} as PluginBbSdk,
      runs: {
        async listRuns() {
          calls++;
          await gate;
          return [];
        },
        async getRun() {
          throw new Error('unused');
        },
      },
      subscribeNative() {
        return () => {};
      },
      subscribeEngine() {
        return () => {};
      },
      logError() {},
    });
    const first = controller.reconcile();
    const queued = controller.reconcile().catch(() => undefined);
    await Promise.resolve();
    controller.dispose();
    release();
    await Promise.all([first, queued]);
    expect(calls).toBe(1);
  });
  it('logs automatic partial failures and retries on a later event', async () => {
    let wake!: () => void;
    let failures = 1;
    const logs: string[] = [];
    let metadataReads = 0;
    const thread = {
      id: 'p',
      title: 'custom',
      parentThreadId: null,
      archivedAt: null,
      deletedAt: null,
      pinnedAt: null,
      status: 'idle',
      runtime: { displayStatus: 'idle' },
      activeBackgroundAgentCount: 0,
      queuedMessageCount: 0,
      environmentId: 'env',
    };
    const sdk = {
      threads: {
        get: async () => thread,
        getPluginMetadata: async () => {
          metadataReads++;
          if (failures-- > 0) throw new Error('temporary');
          return {};
        },
      },
    } as unknown as PluginBbSdk;
    const run = {
      id: 'r',
      title: 'Crew',
      state: 'executing',
      members: [{ id: 'p', role: 'planner', bbThreadId: 'p' }],
      tasks: [],
    };
    const controller = registerCrewThreadOrganizer({
      sdk,
      runs: {
        async listRuns() {
          return [run] as never;
        },
        async getRun() {
          return run as never;
        },
      },
      subscribeNative(fn) {
        wake = fn;
        return () => {};
      },
      subscribeEngine() {
        return () => {};
      },
      logError(message) {
        logs.push(message);
      },
    });
    await Promise.resolve();
    await controller.reconcile();
    expect(logs.length).toBeGreaterThan(0);
    const before = metadataReads;
    wake();
    await Promise.resolve();
    await controller.reconcile();
    expect(metadataReads).toBeGreaterThan(before);
    controller.dispose();
  });
  it.each(['status', 'runtime', 'pinnedAt', 'archivedAt', 'deletedAt'] as const)(
    'rejects a newer unsafe list row %s',
    async (field) => {
      const thread = {
        id: 'x',
        archivedAt: null,
        deletedAt: null,
        pinnedAt: null,
        status: 'idle',
        runtime: { displayStatus: 'idle' },
        activeBackgroundAgentCount: 0,
        queuedMessageCount: 0,
        environmentId: 'env',
      };
      const row = {
        ...thread,
        activity: {
          activeBackgroundAgentCount: 0,
          activeBackgroundCommandCount: 0,
          activePlanModeCount: 0,
          activeWorkflowCount: 0,
        },
        queuedWork: 'none',
        hasPendingInteraction: false,
        [field]:
          field === 'status' ? 'active' : field === 'runtime' ? { displayStatus: 'active' } : 1,
      };
      const sdk = {
        threads: {
          get: async () => thread,
          list: async () => [row],
          queuedMessages: { list: async () => [] },
          interactions: { list: async () => [] },
        },
        environments: {
          get: async () => ({ managed: false, workspaceProvisionType: 'unmanaged' }),
        },
      } as unknown as PluginBbSdk;
      expect(await createNativeAdapter(sdk).safe('x')).not.toBeNull();
    },
  );
  it('rejects an environment that changes between thread and list reads', async () => {
    const thread = {
      id: 'x',
      archivedAt: null,
      deletedAt: null,
      pinnedAt: null,
      status: 'idle',
      runtime: { displayStatus: 'idle' },
      activeBackgroundAgentCount: 0,
      queuedMessageCount: 0,
      environmentId: 'old',
    };
    const row = {
      ...thread,
      environmentId: 'new',
      activity: {
        activeBackgroundAgentCount: 0,
        activeBackgroundCommandCount: 0,
        activePlanModeCount: 0,
        activeWorkflowCount: 0,
      },
      queuedWork: 'none',
      hasPendingInteraction: false,
    };
    const sdk = {
      threads: {
        get: async () => thread,
        list: async () => [row],
        queuedMessages: { list: async () => [] },
        interactions: { list: async () => [] },
      },
      environments: { get: async () => ({ managed: false, workspaceProvisionType: 'unmanaged' }) },
    } as unknown as PluginBbSdk;
    expect(await createNativeAdapter(sdk).safe('x')).not.toBeNull();
  });
  it.each(['pinned', 'active', 'queued', 'interaction', 'managed', 'unknown'] as const)(
    'rejects %s safety state',
    async (state) => {
      const thread = {
        id: 'x',
        archivedAt: null,
        deletedAt: null,
        pinnedAt: state === 'pinned' ? 1 : null,
        status: state === 'active' ? 'running' : 'idle',
        runtime: { displayStatus: 'idle' },
        activeBackgroundAgentCount: 0,
        queuedMessageCount: 0,
        environmentId: state === 'unknown' ? null : 'env',
      };
      const row = {
        ...thread,
        activity: {
          activeBackgroundAgentCount: 0,
          activeBackgroundCommandCount: 0,
          activePlanModeCount: 0,
          activeWorkflowCount: 0,
        },
        queuedWork: state === 'queued' ? 'waiting' : 'none',
        hasPendingInteraction: state === 'interaction',
      };
      const sdk = {
        threads: {
          get: async () => thread,
          list: async () => [row],
          queuedMessages: { list: async () => [] },
          interactions: { list: async () => [] },
        },
        environments: {
          get: async () => ({ managed: state === 'managed', workspaceProvisionType: 'unmanaged' }),
        },
      } as unknown as PluginBbSdk;
      expect(await createNativeAdapter(sdk).safe('x')).not.toBeNull();
    },
  );
  it('rejects failed native archive responses', async () => {
    const sdk = {
      threads: {
        update: async () => ({ parentNotifications: 'off' }),
        archive: async () => ({ ok: false, archivedThreadIds: [] }),
      },
    } as unknown as PluginBbSdk;
    await expect(createNativeAdapter(sdk).archive('x')).rejects.toThrow('Archive failed');
  });
  it.each(['activeBackgroundCommandCount', 'activePlanModeCount', 'activeWorkflowCount'] as const)(
    'skips idle threads with %s',
    async (field) => {
      const activity = {
        activeBackgroundAgentCount: 0,
        activeBackgroundCommandCount: 0,
        activePlanModeCount: 0,
        activeWorkflowCount: 0,
        [field]: 1,
      };
      const sdk = {
        threads: {
          get: async () => ({
            id: 'x',
            archivedAt: null,
            deletedAt: null,
            pinnedAt: null,
            status: 'idle',
            runtime: { displayStatus: 'idle' },
            activeBackgroundAgentCount: 0,
            queuedMessageCount: 0,
            environmentId: 'env',
          }),
          list: async () => [
            {
              id: 'x',
              environmentId: 'env',
              archivedAt: null,
              deletedAt: null,
              pinnedAt: null,
              status: 'idle',
              runtime: { displayStatus: 'idle' },
              activity,
              queuedWork: 'none',
              hasPendingInteraction: false,
            },
          ],
          queuedMessages: { list: async () => [] },
          interactions: { list: async () => [] },
        },
        environments: {
          get: async () => ({ managed: false, workspaceProvisionType: 'unmanaged' }),
        },
      } as unknown as PluginBbSdk;
      expect(await createNativeAdapter(sdk).safe('x')).not.toBeNull();
    },
  );
});

describe('native visibility adapter', () => {
  it('patches only visibility and verifies the SDK response', async () => {
    const update = vi.fn(async () => ({ visibility: 'visible' }));
    const adapter = createNativeAdapter({
      threads: { update },
    } as unknown as PluginBbSdk) as unknown as {
      setVisibility(id: string, value: string): Promise<void>;
    };
    await expect(adapter.setVisibility('member', 'hidden')).rejects.toThrow();
    expect(update).toHaveBeenCalledWith({ threadId: 'member', visibility: 'hidden' });
  });
});
