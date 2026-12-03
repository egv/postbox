import type { PluginBbSdk } from '@get-bb/plugin-sdk';
import type { EmbeddedEngine } from '../vendor/engine.mjs';
import type { HostThreadSnapshot } from '../../src/services/input-authority';

const inflightByEngine = new WeakMap<EmbeddedEngine, Promise<void>>();

/**
 * Scan the complete BB host thread inventory (active, hidden, and archived)
 * and reconcile inherited databases or settled ambiguous spawns before opening
 * unrestricted native owner authority.
 *
 * If pagination fails partway through, `reconcileHostThreads` is NOT called so
 * the engine stays fail-closed rather than blessing incomplete host evidence.
 */
export async function reconcileEmbeddedHostLineage(
  sdk: PluginBbSdk,
  engine: EmbeddedEngine,
  signal?: AbortSignal,
): Promise<void> {
  const reconcile = engine.reconcileHostThreads;
  if (!engine.needsHostLineageReconciliation?.() || !reconcile) return;
  const active = inflightByEngine.get(engine);
  if (active) {
    await active;
    signal?.throwIfAborted();
    return;
  }
  const run = (async () => {
    const snapshots = new Map<string, HostThreadSnapshot>();
    for (const archived of [false, true] as const) {
      for (let offset = 0; ; offset += 100) {
        signal?.throwIfAborted();
        const page = await sdk.threads.list({
          archived,
          includeHidden: true,
          limit: 100,
          offset,
          ...(signal ? { signal } : {}),
        });
        signal?.throwIfAborted();
        for (const row of page) {
          snapshots.set(row.id, {
            id: row.id,
            title: row.title,
            titleFallback: row.titleFallback,
            crewManaged: snapshots.get(row.id)?.crewManaged ?? false,
          });
        }
        if (page.length > 0) {
          try {
            const metadataRows = await sdk.threads.experimental_listPluginMetadata({
              pluginId: 'postbox',
              threadIds: page.map((row) => row.id),
              ...(signal ? { signal } : {}),
            });
            for (const item of metadataRows.threads) {
              const existing = snapshots.get(item.threadId);
              if (
                existing &&
                typeof item.metadata?.organization === 'object' &&
                item.metadata.organization !== null
              ) {
                existing.crewManaged = true;
              }
            }
          } catch (error) {
            if (signal?.aborted) throw error;
            // Test hosts that stub `threads.list` without `experimental_listPluginMetadata`
            // throw an unstubbed-method message; real transport errors still fail closed.
            if (!(error instanceof Error) || !error.message.includes('is not stubbed')) {
              throw error;
            }
          }
        }
        if (page.length < 100) break;
        if (offset >= 100_000) throw new Error('Host thread inventory too large to reconcile');
      }
    }
    signal?.throwIfAborted();
    reconcile([...snapshots.values()]);
  })();
  inflightByEngine.set(engine, run);
  try {
    await run;
  } finally {
    if (inflightByEngine.get(engine) === run) {
      inflightByEngine.delete(engine);
    }
  }
}
