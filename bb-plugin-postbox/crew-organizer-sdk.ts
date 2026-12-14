import type { PluginBbSdk } from '@get-bb/plugin-sdk';
import { createCrewOrganizer, type NativeAdapter, type ThreadView, type RunSource, type CrewThreadVisibility } from './crew-organizer';

export interface CachedNativeAdapter extends NativeAdapter {
  withThreadListCache<T>(work: () => Promise<T>): Promise<T>;
}

export function createNativeAdapter(sdk: PluginBbSdk, fence?: { signal: AbortSignal; assertCurrent(): void }): CachedNativeAdapter {
  async function read<T>(call: (options: { signal?: AbortSignal }) => Promise<T>): Promise<T> {
    fence?.assertCurrent();
    const result = await call(fence ? { signal: fence.signal } : {});
    fence?.assertCurrent();
    return result;
  }
  type ListedThread = Awaited<ReturnType<PluginBbSdk['threads']['list']>>[number];
  let threadListCache: Promise<ListedThread[]> | null = null;
  let cacheDepth = 0;

  async function fetchAllThreads(): Promise<ListedThread[]> {
    const all: ListedThread[] = [];
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += 100) {
        const page = await read(options => sdk.threads.list({ archived, includeHidden: true, limit: 100, offset, ...options }));
        all.push(...page);
        if (page.length < 100) break;
        if (offset >= 100000) throw new Error('Thread list too large');
      }
    }
    return all;
  }

  function listAllThreads(): Promise<ListedThread[]> {
    if (cacheDepth > 0) {
      if (!threadListCache) threadListCache = fetchAllThreads();
      return threadListCache;
    }
    return fetchAllThreads();
  }

  return {
    async withThreadListCache<T>(work: () => Promise<T>): Promise<T> {
      cacheDepth++;
      try {
        return await work();
      } finally {
        cacheDepth--;
        if (cacheDepth === 0) threadListCache = null;
      }
    },
    async get(id): Promise<ThreadView> {
      const t = await read(options => sdk.threads.get({ threadId: id, ...options }));
      return { visibility: t.visibility, id: t.id, title: t.title, parentThreadId: t.parentThreadId, archivedAt: t.archivedAt, deletedAt: t.deletedAt, pinnedAt: t.pinnedAt, status: t.status, runtimeStatus: t.runtime.displayStatus, background: t.activeBackgroundAgentCount, queued: t.queuedMessageCount, environmentId: t.environmentId };
    },
    async setVisibility(id, visibility) {
      const result = await sdk.threads.update({ threadId: id, visibility });
      if (result.visibility !== visibility) throw new Error('Visibility update not applied');
    },
    async metadata(id) {
      const value = await read(options => sdk.threads.getPluginMetadata({ threadId: id, pluginId: 'postbox', ...options }));
      return value.organization ?? null;
    },
    async setMetadata(id, value) {
      await sdk.threads.updatePluginMetadata({ threadId: id, pluginId: 'postbox', set: { organization: value } });
    },
    async update(id, field, value) {
      const result = await sdk.threads.update({ threadId: id, ...(field === 'title' ? { title: value } : { parentThreadId: value, parentNotifications: 'off' as const }) });
      if ((field === 'title' ? result.title : result.parentThreadId) !== value) throw new Error('Update not applied');
    },
    async safe(id) {
      const thread = await read(options => sdk.threads.get({ threadId: id, ...options }));
      if (thread.deletedAt || thread.archivedAt) return 'Thread unavailable';
      if (thread.pinnedAt !== null) return 'Pinned';
      if (!['idle', 'error'].includes(thread.status) || !['idle', 'error'].includes(thread.runtime.displayStatus) || thread.activeBackgroundAgentCount > 0) return 'Active work';
      const row = (await read(options => sdk.threads.list({ threadIds: [id], includeHidden: true, ...options }))).find(item => item.id === id);
      if (!row || !row.activity || typeof row.hasPendingInteraction !== 'boolean' || !['none', 'waiting', 'failed'].includes(row.queuedWork)) return 'Unknown activity';
      if (row.environmentId !== thread.environmentId) return 'Environment changed';
      if (row.archivedAt !== null || row.deletedAt !== null) return 'Thread unavailable';
      if (row.pinnedAt !== null) return 'Pinned';
      if (!['idle', 'error'].includes(row.status) || !['idle', 'error'].includes(row.runtime?.displayStatus)) return 'Active work';
      const counts = [row.activity.activeBackgroundAgentCount, row.activity.activeBackgroundCommandCount, row.activity.activePlanModeCount, row.activity.activeWorkflowCount];
      if (counts.some(count => typeof count !== 'number' || !Number.isFinite(count) || count < 0)) return 'Unknown activity';
      if (counts.some(count => count > 0)) return 'Active work';
      if (row.queuedWork !== 'none') return 'Queued work';
      if (row.hasPendingInteraction) return 'Pending interaction';
      if (thread.queuedMessageCount > 0 || (await read(options => sdk.threads.queuedMessages.list({ threadId: id, ...options }))).length) return 'Queued work';
      if ((await read(options => sdk.threads.interactions.list({ threadId: id, ...options }))).some(x => x.status === 'pending' || x.status === 'resolving')) return 'Pending interaction';
      const environmentId = thread.environmentId;
      if (!environmentId) return 'Unknown environment';
      const env = await read(options => sdk.environments.get({ environmentId, ...options }));
      if (env.managed !== false || env.workspaceProvisionType !== 'unmanaged') return 'Managed or unknown environment';
      return null;
    },
    async descendants(id) {
      const descendants = await read(options => sdk.threads.experimental_listDescendants({ threadIds: [id], includeArchived: true, includeHidden: true, ...options }));
      const cascade = await read(options => sdk.threads.experimental_listCascade({ threadIds: [id], action: 'archive', ...options }));
      const row = descendants.threads.find(x => x.threadId === id);
      const cascadeRow = cascade.threads.find(x => x.threadId === id);
      if (!row || !cascadeRow) throw new Error('Incomplete cascade');
      const all = await listAllThreads();
      const closure = new Set([id, ...row.descendantIds, ...cascadeRow.cascadeThreadIds]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const t of all) if (!closure.has(t.id) && ((t.parentThreadId && closure.has(t.parentThreadId)) || (t.lifecycleOwnerThreadId && closure.has(t.lifecycleOwnerThreadId)))) { closure.add(t.id); changed = true; }
      }
      closure.delete(id); return [...closure];
    },
    async archive(id) {
      const thread = await sdk.threads.update({ threadId: id, parentNotifications: 'off' });
      if (thread.parentNotifications !== 'off') throw new Error('Could not disable parent notifications');
      const result = await sdk.threads.archive({ threadId: id });
      if (!result.ok) throw new Error('Archive failed');
      return result.archivedThreadIds;
    },
  };
}

/** Bounded retries for a creation event that may precede engine linkage. */
export function createEarlyEventWake(wake: () => void) {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;
  return {
    schedule() {
      if (disposed) return;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const delay of [250, 1000, 3000, 10000]) {
        const timer = setTimeout(() => { timers.delete(timer); if (!disposed) wake(); }, delay);
        timers.add(timer);
      }
    },
    dispose() { disposed = true; for (const timer of timers) clearTimeout(timer); timers.clear(); },
  };
}

export function registerCrewThreadOrganizer(deps: {
  runs: RunSource; sdk: PluginBbSdk; desiredVisibility?: CrewThreadVisibility; automatic?: boolean;
  subscribeNative(wake: () => void): () => void;
  subscribeEngine(wake: () => void): () => void; logError(message: string): void;
}) {
  const native = createNativeAdapter(deps.sdk);
  let visibility = deps.desiredVisibility;
  let automatic = deps.automatic ?? true;
  let policy = createCrewOrganizer(deps.runs, native, visibility);
  let tail: Promise<unknown> = Promise.resolve();
  let disposed = false;
  let epoch = 0;
  let scheduledEpoch: number | undefined;
  let drain: Promise<void> | undefined;
  const log = (message: string) => { try { deps.logError(message); } catch { /* disposal must still drain */ } };
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.then(() => { if (disposed) throw new Error('Organizer disposed'); return work(); });
    tail = next.catch(() => undefined);
    return next;
  }
  function wake() {
    if (disposed || !automatic || scheduledEpoch === epoch) return;
    const token = epoch;
    scheduledEpoch = token;
    queueMicrotask(() => {
      if (disposed || !automatic || token !== epoch) return;
      void serial(async () => {
        if (disposed || !automatic || token !== epoch) return;
        if (scheduledEpoch === token) scheduledEpoch = undefined;
        const organized = await policy.reconcile();
        if (organized.errors) log(`Crew thread organization failed for ${organized.errors} thread(s)`);
        if (!disposed && automatic && token === epoch) {
          const cleaned = await native.withThreadListCache(() => policy.cleanup());
          if (cleaned.errors) log(`Crew thread cleanup failed for ${cleaned.errors} thread(s)`);
        }
      }).catch(() => { if (!disposed) log('Crew thread reconciliation failed'); });
    });
  }
  function setPreferences(next: { automatic: boolean; desiredVisibility?: CrewThreadVisibility }) {
    if (disposed) return;
    if (automatic === next.automatic && visibility === next.desiredVisibility) return;
    automatic = next.automatic;
    visibility = next.desiredVisibility;
    policy = createCrewOrganizer(deps.runs, native, visibility);
    epoch++;
    scheduledEpoch = undefined;
    wake();
  }
  const offNative = deps.subscribeNative(wake);
  const offEngine = deps.subscribeEngine(wake);
  wake();
  return {
    setPreferences,
    setAutomatic(value: boolean) { setPreferences({ automatic: value, desiredVisibility: visibility }); },
    setDesiredVisibility(value: CrewThreadVisibility | undefined) { setPreferences({ automatic, desiredVisibility: value }); },
    reconcile: () => serial(() => policy.reconcile()),
    previewCleanup: () => serial(() => native.withThreadListCache(() => policy.previewCleanup())),
    cleanup: () => serial(() => native.withThreadListCache(() => policy.cleanup())),
    dispose(): Promise<void> {
      if (drain) return drain;
      disposed = true;
      epoch++;
      scheduledEpoch = undefined;
      drain = tail.then(() => undefined, () => undefined);
      try { offNative(); } catch { log('Organizer native unsubscribe failed'); }
      try { offEngine(); } catch { log('Organizer engine unsubscribe failed'); }
      return drain;
    },
  };
}
