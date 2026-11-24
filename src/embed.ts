import { loadConfig } from './config/config';
import { systemClock } from './domain/clock';
import { BbCliSpawner } from './services/spawner';
import { BbCliWaker } from './services/waker';
import { buildServices } from './services/container';
import { buildApp } from './http/app';
import { SqliteStore } from './store/sqlite/sqlite-store';
import { DEFAULT_TENANT } from './domain/types';

/** A running embedded engine: the loopback base URL to call, and teardown. */
export interface EmbeddedEngine {
  baseUrl: string;
  dispose: () => Promise<void>;
  setGlobalMemberLimit: (value: number) => Promise<void>;
  getGlobalMemberLimit: () => number;
}

/** Zero means inherit the existing environment-based default. */
export function resolveEmbeddedMemberLimit(value: number, inherited: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 256) {
    throw new RangeError('global member limit must be an integer from 0 to 256');
  }
  return value === 0 ? inherited : value;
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
  memberLimit = 0,
): Promise<EmbeddedEngine> {
  const config = loadConfig({ ...process.env, AUTH_MODE: 'local', POSTBOX_DB: dbPath });
  const inheritedLimit = config.maxWorkers;
  config.maxWorkers = resolveEmbeddedMemberLimit(memberLimit, inheritedLimit);
  const store = new SqliteStore(config.dbPath);
  const services = buildServices(config, store, systemClock, new BbCliSpawner(), new BbCliWaker());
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
  const setGlobalMemberLimit = async (value: number): Promise<void> => {
    await services.crew.setGlobalMemberLimit(
      DEFAULT_TENANT,
      resolveEmbeddedMemberLimit(value, inheritedLimit),
    );
  };
  return {
    baseUrl: addr.replace(/\/+$/, ''),
    dispose,
    setGlobalMemberLimit,
    getGlobalMemberLimit: () => config.maxWorkers,
  };
}
