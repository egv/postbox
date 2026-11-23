import { loadConfig } from './config/config';
import { systemClock } from './domain/clock';
import {
  reopenReviewed,
  resolveWorkerDecision,
  type WorkerDecision,
  type ReviewReopen,
} from './services/reopen-reviewed';
import { DEFAULT_TENANT } from './domain/types';
import { BbCliSpawner } from './services/spawner';
import { BbCliWaker } from './services/waker';
import { buildServices } from './services/container';
import { buildApp } from './http/app';
import { SqliteStore } from './store/sqlite/sqlite-store';

/** A running embedded engine: the loopback base URL to call, and teardown. */
export interface EmbeddedEngine {
  baseUrl: string;
  reopenReview(request: ReviewReopen): Promise<void>;
  resolveDecision(request: WorkerDecision): Promise<void>;
  dispose: () => Promise<void>;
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
export async function startEmbeddedEngine(dbPath: string): Promise<EmbeddedEngine> {
  const config = loadConfig({ ...process.env, AUTH_MODE: 'local', POSTBOX_DB: dbPath });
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
  return {
    baseUrl: addr.replace(/\/+$/, ''),
    dispose,
    async resolveDecision(request) {
      resolveWorkerDecision(store, request);
      await services.crew.resume(
        { tenantId: DEFAULT_TENANT, actorId: request.threadId },
        request.runId,
      );
    },
    async reopenReview(request) {
      reopenReviewed(store, request);
      // An interruption here leaves a durable ready task; normal Resume can finish the handoff.
      await services.crew.resume(
        { tenantId: DEFAULT_TENANT, actorId: request.threadId },
        request.runId,
      );
    },
  };
}
