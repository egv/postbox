import { randomBytes } from 'node:crypto';
import type { EmbeddedEngine } from '../vendor/engine.mjs';
import { captureIdentity, type IdentitySnapshot } from './runtime-identity';

export const ENGINE_NOT_READY = 'Postbox engine is not ready; retry after startup.';
export const ENGINE_RESPONSE_UNCERTAIN = 'The engine lost readiness after admission; the operation may have committed. Inspect current state or replay only an existing idempotency key.';

export interface EngineSettings {
  engineBaseUrl: string;
  engineToken: string;
  consultationHostId: string;
  globalMemberLimit: number;
}
export interface EngineConnection {
  readonly baseUrl: string;
  readonly token: string;
  readonly ordinaryAvailable: boolean;
  readonly embedded?: EmbeddedEngine;
  readonly identity?: IdentitySnapshot;
  readonly epoch: string;
  readonly catalogPath: string;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  settingsStamp(): number;
}
export type GetConnection = (signal?: AbortSignal) => EngineConnection | undefined;

/** Recheck the bound connection at the final application response boundary. */
export function engineIsCurrent(guard?: { assertCurrent?(): void; signal?: AbortSignal }): boolean {
  try {
    guard?.assertCurrent?.();
    return !guard?.signal?.aborted;
  } catch { return false; }
}

interface Epoch {
  readonly id: string;
  readonly signal: AbortSignal;
  settingsVersion: number;
  settingsReadPending: boolean;
  connection?: Omit<EngineConnection, 'assertCurrent' | 'settingsStamp' | 'signal'>;
}

/** A pending read may be fenced on abort; it must never publish a stale value. */
export function readUntilAbort<T>(value: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    value.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort)).catch(() => {});
  });
}

export function createEngineService<T extends EngineSettings>(
  settings: { get(): Promise<T>; onChange(listener: (next: T) => void): void },
  boot: (settings: T, signal: AbortSignal) => Promise<EmbeddedEngine>,
  getCatalogPath: () => string,
  report: (message: string) => void,
) {
  let active: Epoch | undefined;
  const current = (epoch: Epoch) => active === epoch && !epoch.signal.aborted;
  const assertCurrent = (epoch: Epoch) => { if (!current(epoch)) throw new Error(ENGINE_NOT_READY); };

  async function read(epoch: Epoch) {
    for (;;) {
      assertCurrent(epoch);
      const version = epoch.settingsVersion;
      const value = await readUntilAbort(settings.get(), epoch.signal);
      assertCurrent(epoch);
      if (epoch.settingsVersion === version) return { value, version };
    }
  }

  function refreshSettings(epoch: Epoch): void {
    if (!current(epoch) || epoch.settingsReadPending || !epoch.connection?.embedded) return;
    epoch.settingsReadPending = true;
    void (async () => {
      try {
        let snapshot: Awaited<ReturnType<typeof read>>;
        do { snapshot = await read(epoch); } while (snapshot.version !== epoch.settingsVersion);
        assertCurrent(epoch);
        // Clamp synchronously. A later decrease does not wait behind healing.
        void epoch.connection!.embedded!.setGlobalMemberLimit(snapshot.value.globalMemberLimit).catch(() => {
          if (current(epoch)) report('Postbox could not reconcile member capacity.');
        });
      } catch {
        if (current(epoch)) report('Postbox could not read the latest member limit.');
      } finally { epoch.settingsReadPending = false; }
    })();
  }
  settings.onChange(() => {
    const epoch = active;
    if (!epoch || !current(epoch)) return;
    epoch.settingsVersion++;
    refreshSettings(epoch);
  });

  const getConnection: GetConnection = (callSignal) => {
    const epoch = active;
    if (!epoch?.connection || !current(epoch) || callSignal?.aborted) return undefined;
    const signal = callSignal ? AbortSignal.any([epoch.signal, callSignal]) : epoch.signal;
    return { ...epoch.connection, signal, assertCurrent() { assertCurrent(epoch); signal.throwIfAborted(); },
      settingsStamp() { assertCurrent(epoch); return epoch.settingsVersion; } };
  };

  async function start(signal: AbortSignal) {
    signal.throwIfAborted();
    if (active) throw new Error('A Postbox engine epoch still owns the service.');
    const epoch: Epoch = { id: randomBytes(16).toString('hex'), signal, settingsVersion: 0, settingsReadPending: false };
    active = epoch;
    let embedded: EmbeddedEngine | undefined;
    try {
      for (;;) {
        const initial = await read(epoch);
        const override = initial.value.engineBaseUrl.trim();
        const hostId = initial.value.consultationHostId.trim();
        const ordinary = !override && Boolean(hostId) && process.env.POSTBOX_SPAWNER !== 'none';
        if (!override) embedded = await boot(initial.value, signal);
        assertCurrent(epoch);
        const catalogPath = getCatalogPath();
        let snapshot: Awaited<ReturnType<typeof read>>;
        do { snapshot = await read(epoch); } while (epoch.settingsVersion !== snapshot.version);
        if (snapshot.value.engineBaseUrl.trim() !== override || (!override && snapshot.value.consultationHostId.trim() !== hostId)) {
          await embedded?.dispose();
          embedded = undefined;
          continue;
        }
        // No await after validating the snapshot and before admission. The
        // bootstrap clamp and the activation issue zero increase-driven heals.
        assertCurrent(epoch);
        embedded?.activate(snapshot.value.globalMemberLimit);
        epoch.connection = {
          baseUrl: embedded?.baseUrl ?? override.replace(/\/+$/, ''), token: snapshot.value.engineToken,
          ordinaryAvailable: ordinary, embedded, identity: embedded ? captureIdentity(embedded, epoch.id) : undefined,
          epoch: epoch.id, catalogPath,
        };
        break;
      }
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      epoch.connection = undefined;
      try { await embedded?.dispose(); }
      finally { if (active === epoch) active = undefined; }
    }
  }
  return { start, getConnection };
}
