import { loadConfig } from './config/config';
import { systemClock } from './domain/clock';
import { BbCliSpawner, FakeSpawner } from './services/spawner';
import { BbCliWaker, NoopWaker } from './services/waker';
import { buildServices } from './services/container';
import { buildApp } from './http/app';
import { SqliteStore } from './store/sqlite/sqlite-store';
import {
  createInputAuthority,
  type RegisterNativeInput,
  type ResolveConventionalOutput,
} from './services/input-authority';
import type { SupervisorBridge } from './services/supervisor-proof';

/** A running embedded engine: the loopback base URL to call, and teardown. */
export interface EmbeddedEngine {
  baseUrl: string;
  dispose: () => Promise<void>;
  onActivity: (listener: () => void) => () => void;
  registerNativeInput?: RegisterNativeInput;
  resolveConventionalOutput?: ResolveConventionalOutput;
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
  wakeSupervisor?: SupervisorBridge['wake'],
): Promise<EmbeddedEngine> {
  const config = loadConfig({ ...process.env, AUTH_MODE: 'local', POSTBOX_DB: dbPath });
  const store = new SqliteStore(config.dbPath);
  const authority = wakeSupervisor
    ? createInputAuthority(store, systemClock, wakeSupervisor)
    : undefined;
  const fake = process.env.POSTBOX_SPAWNER === 'none';
  const services = buildServices(
    config,
    store,
    systemClock,
    fake ? new FakeSpawner() : new BbCliSpawner(),
    fake ? new NoopWaker() : new BbCliWaker(),
    undefined,
    undefined,
    authority?.bridge,
  );
  const app = buildApp(services);
  let addr: string;
  try {
    addr = await app.listen({ port: 0, host: '127.0.0.1' });
  } catch (error) {
    authority?.close();
    store.close();
    throw error;
  }
  services.reaper.start(config.heartbeatIntervalMs);
  services.retention.start(Math.max(config.retentionMs, 60_000));
  services.crew.startReviewRecoveryLoop(config.heartbeatIntervalMs);
  services.crew.supervision.startMaintenance();
  const dispose = async (): Promise<void> => {
    authority?.close();
    services.crew.supervision.stopMaintenance();
    services.reaper.stop();
    services.retention.stop();
    await services.crew.stopReviewRecoveryLoop();
    await app.close();
    store.close();
  };
  return {
    baseUrl: addr.replace(/\/+$/, ''),
    dispose,
    onActivity: (listener) => services.crew.onActivity(listener),
    registerNativeInput: authority?.register,
    resolveConventionalOutput: authority ? services.crew.conventionalNativeOutput : undefined,
  };
}
