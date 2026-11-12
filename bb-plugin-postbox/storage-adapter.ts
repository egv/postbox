import type { PluginBbSdk } from '@get-bb/plugin-sdk';
import { isAbsolute } from 'node:path';

/** Trusted observed host data inventory. This cannot grant a producer fence. */
export function createStorageHostResolver(sdk: PluginBbSdk) {
  return async () => {
    const config = await sdk.system.config();
    if (!config.primaryHostId || !config.dataDir || !isAbsolute(config.dataDir))
      throw new Error('Local host data-directory inventory unavailable');
    return { hostId: config.primaryHostId, protectedRoots: [config.dataDir] };
  };
}

/** Observed actual environment only; this is NOT a producer/cleanup fence. */
export function createStorageWorkspaceResolver(sdk: PluginBbSdk) {
  return async (threadId: string) => {
    const localHost = (await sdk.system.config()).primaryHostId;
    if (!localHost) throw new Error('Local storage host identity unavailable');
    const thread = await sdk.threads.get({ threadId });
    if (thread.id !== threadId || !thread.environmentId || thread.deletedAt || thread.archivedAt) throw new Error('Storage member environment unavailable');
    const environment = await sdk.environments.get({ environmentId: thread.environmentId });
    if (environment.id !== thread.environmentId || environment.hostId !== localHost || !environment.path || environment.status !== 'ready' || environment.hostLifecycle !== 'active') throw new Error('Storage environment identity is unknown, foreign or unavailable');
    return { hostId: environment.hostId, environmentId: environment.id, path: environment.path };
  };
}
