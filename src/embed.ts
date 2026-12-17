import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { OrdinaryConsultationRuntime } from './domain/ordinary-consultation';
import { loadConfig } from './config/config';
import { systemClock } from './domain/clock';
import { BbCliSpawner, FakeSpawner } from './services/spawner';
import { BbCliWaker, NoopWaker } from './services/waker';
import { buildServices } from './services/container';
import type {
  EmbeddedApproval,
  EmbeddedApprovalResult,
  UiScopedApprovalInput,
} from './services/crew';
import type { Caller, Task } from './domain/types';
import { buildApp } from './http/app';
import type { onRequestHookHandler } from 'fastify';
import { SqliteStore, type OpenSqliteDatabase } from './store/sqlite/sqlite-store';
import {
  createInputAuthority,
  type HostThreadSnapshot,
  type RegisterNativeInput,
  type ResolveConventionalOutput,
} from './services/input-authority';
import type { SupervisorBridge } from './services/supervisor-proof';
import type { GeneratedStorageOptions } from './services/generated-storage';

/** A running embedded engine: the loopback base URL to call, and teardown. */
// Use the engine's own merge rules when checking a legacy external editor projection.
export { mergeCrewConfig, validateCrewFileConfig } from './services/project-config';

export interface EmbeddedEngine {
  baseUrl: string;
  identity?: Readonly<{ engineBuildId: string; dataPath: string }>;
  dispose: () => Promise<void>;
  onActivity: (listener: () => void) => () => void;
  registerNativeInput?: RegisterNativeInput;
  resolveConventionalOutput?: ResolveConventionalOutput;
  needsHostLineageReconciliation?: () => boolean;
  reconcileHostThreads?: (threads: ReadonlyArray<HostThreadSnapshot>) => void;
  activate(memberLimit: number): void;
  getGlobalMemberLimit(): number;
  setGlobalMemberLimit(value: number): Promise<void>;
  continueApproval(request: EmbeddedApproval): EmbeddedApprovalResult;
  continueUiApproval(caller: Caller, request: UiScopedApprovalInput): Promise<Task>;
}

export interface EmbeddedEngineOptions {
  watchMembers?: (health: import('./services/member-health').MemberMonitor) => () => void;
  /** Explicit plugin-local SQLite constructor; avoid BB's host module redirect. */
  openDatabase?: OpenSqliteDatabase;
  memberLimit?: number;
  deferActivation?: boolean;
  signal?: AbortSignal;
  storageOptions?: Pick<
    GeneratedStorageOptions,
    'resolveWorkspace' | 'resolveHost' | 'protectedRoots'
  >;
}

function inheritedLimit(raw: string | undefined): number {
  const value = raw?.trim() ?? '';
  const n = /^\d+$/.test(value) ? Number(value) : 0;
  return n >= 1 && n <= 256 ? n : 16;
}

function memberLimit(value: number, fallback: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 256)
    throw new RangeError('member limit must be an integer from 0 through 256');
  return value || fallback;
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
  ordinaryRuntime?: OrdinaryConsultationRuntime,
  options: EmbeddedEngineOptions = {},
): Promise<EmbeddedEngine> {
  options.signal?.throwIfAborted();
  const config = loadConfig({ ...process.env, AUTH_MODE: 'local', POSTBOX_DB: dbPath });
  const baseline = inheritedLimit(process.env.POSTBOX_MAX_WORKERS);
  config.maxWorkers = memberLimit(options.memberLimit ?? 0, baseline);
  config.embeddedAdmission = true;
  let dataPath: string | undefined;
  if (config.dbPath !== ':memory:') {
    try {
      dataPath = realpathSync(config.dbPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      dataPath = join(realpathSync(dirname(config.dbPath)), basename(config.dbPath));
    }
  }
  const store = new SqliteStore(dataPath ?? config.dbPath, options.openDatabase);
  let authority: ReturnType<typeof createInputAuthority> | undefined;
  let services: ReturnType<typeof buildServices>;
  let app: ReturnType<typeof buildApp>;
  try {
    authority = wakeSupervisor
      ? createInputAuthority(store, systemClock, wakeSupervisor)
      : undefined;
    const fake = process.env.POSTBOX_SPAWNER === 'none';
    services = buildServices(
      config,
      store,
      systemClock,
      fake ? new FakeSpawner() : new BbCliSpawner(),
      fake ? new NoopWaker() : new BbCliWaker(),
      undefined,
      undefined,
      authority?.bridge,
      fake ? undefined : ordinaryRuntime,
      options.storageOptions,
    );
    // A detached or partial upload must not prevent serial handover. The
    // services independently fence already-admitted application work.
    app = buildApp(services, { forceCloseConnections: true });
  } catch (error) {
    authority?.close();
    store.close();
    throw error;
  }
  let state: 'starting' | 'ready' | 'closed' = 'starting';
  let disposal: Promise<void> | undefined;
  let stopWatching: (() => void) | undefined;
  const revoke = () => {
    stopWatching?.();
    stopWatching = undefined;
    services.wakeup.close();
    services.crew.revokeAdmission();
    services.consultations.revokeAdmission();
  };
  options.signal?.addEventListener('abort', revoke, { once: true });
  const admit: onRequestHookHandler = (_request, reply, done) => {
    if (state !== 'ready' || options.signal?.aborted) {
      void reply.code(503).send({ code: 'UNAVAILABLE', message: 'Postbox engine is not ready' });
      return;
    }
    done();
  };
  app.addHook('onRequest', admit);
  // A request may have passed onRequest and then blocked on its body.
  app.addHook('preHandler', admit);
  function dispose(): Promise<void> {
    if (disposal) return disposal;
    state = 'closed';
    revoke();
    options.signal?.removeEventListener('abort', revoke);
    return (disposal = (async () => {
      authority?.close();
      services.crew.supervision.stopMaintenance();
      services.reaper.stop();
      services.retention.stop();
      const drain = services.crew.stopReviewRecoveryLoop();
      try {
        services.consultations.dispose();
      } finally {
        try {
          const results = await Promise.allSettled([drain, app.close()]);
          for (const result of results) if (result.status === 'rejected') throw result.reason;
        } finally {
          store.close();
        }
      }
    })());
  }
  function activate(value: number): void {
    options.signal?.throwIfAborted();
    if (state !== 'starting') throw new Error('Postbox engine cannot activate twice');
    config.maxWorkers = memberLimit(value, baseline);
    state = 'ready';
    if (authority) stopWatching = options.watchMembers?.(services.crew.input.health);
    services.reaper.start(config.heartbeatIntervalMs);
    services.retention.start(Math.max(config.retentionMs, 60_000));
    services.crew.startReviewRecoveryLoop(config.heartbeatIntervalMs);
    services.crew.supervision.startMaintenance();
  }
  try {
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    options.signal?.throwIfAborted();
    if (!options.deferActivation) activate(options.memberLimit ?? 0);
    return {
      baseUrl: addr.replace(/\/+$/, ''),
      identity: dataPath
        ? Object.freeze({
            engineBuildId: 'postbox-engine-0.2.0-r15-supervision-2f176e04df',
            dataPath,
          })
        : undefined,
      dispose,
      activate,
      getGlobalMemberLimit: () => config.maxWorkers,
      setGlobalMemberLimit: async (value) => {
        options.signal?.throwIfAborted();
        if (state !== 'ready') throw new Error('Postbox engine is not ready');
        await services.crew.setEmbeddedMemberLimit(memberLimit(value, baseline));
      },
      continueApproval: (request) => {
        options.signal?.throwIfAborted();
        if (state !== 'ready') throw new Error('Postbox engine is not ready');
        return services.crew.continueEmbeddedApproval(request);
      },
      continueUiApproval: async (caller, request) => {
        options.signal?.throwIfAborted();
        if (state !== 'ready') throw new Error('Postbox engine is not ready');
        return services.crew.continueUiApproval(caller, request);
      },
      onActivity: (listener) => services.crew.onActivity(listener),
      registerNativeInput: authority?.register,
      resolveConventionalOutput: authority ? services.crew.conventionalNativeOutput : undefined,
      needsHostLineageReconciliation: authority?.needsHostReconciliation,
      reconcileHostThreads: authority?.reconcileHostThreads,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
