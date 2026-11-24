import type { BbPluginApi } from '@get-bb/plugin-sdk';
interface Budget {
  pending: number;
  optional: Set<string>;
}
const budgets = new WeakMap<BbPluginApi, Budget>();
/** Count actual SDK promises through settlement, even after a local wait expires. */
export function consultationSdkReads(bb: BbPluginApi) {
  let budget = budgets.get(bb);
  if (!budget) {
    budget = { pending: 0, optional: new Set() };
    budgets.set(bb, budget);
  }
  const shared = budget;
  async function read<T>(
    signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    if (shared.pending >= 8) throw new Error('Consultation SDK read capacity occupied.');
    shared.pending++;
    try {
      return await operation(signal);
    } finally {
      shared.pending--;
    }
  }
  async function bounded<T>(
    signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    const task = read(abort.signal, operation);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abort.abort();
            reject(new Error('Consultation SDK read timed out.'));
          }, 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }
  async function optional<T>(
    key: string,
    signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
    maxWaitMs = 250,
  ): Promise<T | null> {
    if (
      shared.optional.has(key) ||
      shared.optional.size >= 2 ||
      shared.pending >= 8 ||
      signal.aborted ||
      maxWaitMs <= 0
    )
      return null;
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    shared.optional.add(key);
    const task = read(abort.signal, operation)
      .catch(() => null)
      .finally(() => shared.optional.delete(key));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task,
        new Promise<null>((resolve) => {
          timer = setTimeout(
            () => {
              abort.abort();
              resolve(null);
            },
            Math.min(250, maxWaitMs),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }
  return { read, bounded, optional };
}
