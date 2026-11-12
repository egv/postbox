import { loadConfig } from './config/config';
import { systemClock } from './domain/clock';
import { BbCliSpawner } from './services/spawner';
import { BbCliWaker } from './services/waker';
import { buildServices } from './services/container';
import { buildApp } from './http/app';
import { SqliteStore } from './store/sqlite/sqlite-store';
import type { GeneratedStorageOptions } from './services/generated-storage';

/** A running embedded engine: the loopback base URL to call, and teardown. */
export interface EmbeddedEngine {
  baseUrl: string;
  dispose: () => Promise<void>;
  onActivity: (listener: () => void) => () => void;
}

/**
 * Feature 013: run the engine embedded in the caller's process (the bb-managed
 * plugin server) instead of as a standalone daemon. Builds config → store →
 * services → HTTP app, listens on an ephemeral loopback port, and starts the
 * background sweepers. Returns the in-process base URL the panel RPCs and crew
 * tools talk to, plus a `dispose` to stop the sweepers and close the server and
 * store (wire it to the host's reload/shutdown hook).
 *
 * Always local (unauthenticated) and loopback-only: it is reachable solely from
 * the hosting process. An external/remote engine remains a separate opt-in.
 */
export async function startEmbeddedEngine(
  dbPath: string,
  storageOptions: Pick<
    GeneratedStorageOptions,
    'resolveWorkspace' | 'resolveHost' | 'protectedRoots'
  > = {},
): Promise<EmbeddedEngine> {
  const config = loadConfig({ ...process.env, AUTH_MODE: 'local', POSTBOX_DB: dbPath });
  const store = new SqliteStore(config.dbPath);
  const services = buildServices(
    config,
    store,
    systemClock,
    new BbCliSpawner(),
    new BbCliWaker(),
    undefined,
    undefined,
    storageOptions,
  );
  const app = buildApp(services);
  const addr = await app.listen({ port: 0, host: '127.0.0.1' });
  services.reaper.start(config.heartbeatIntervalMs);
  services.retention.start(Math.max(config.retentionMs, 60_000));
  const dispose = async (): Promise<void> => {
    services.reaper.stop();
    services.retention.stop();
    await app.close();
    store.close();
  };
  return {
    baseUrl: addr.replace(/\/+$/, ''),
    dispose,
    onActivity: (listener) => services.crew.onActivity(listener),
  };
}
