import { PostboxError } from '../domain/errors';

/**
 * In-process per-actor wakeup registry. A long-poll fetch waits here; a delivery
 * to that actor signals it to return promptly (research D6). Correctness never
 * depends on the signal — a cold fetch still works — it only reduces latency.
 */
export class WakeupRegistry {
  private waiters = new Map<string, Set<() => void>>();
  private closed = false;

  assertOpen(): void {
    if (this.closed)
      throw new PostboxError('CONFLICT', 'This Postbox engine epoch no longer serves bus waits.');
  }

  /** Wake all pending callers without letting them resume work under the old owner. */
  close(): void {
    this.closed = true;
    for (const waiters of this.waiters.values()) for (const done of waiters) done();
    this.waiters.clear();
  }

  signal(actorId: string): void {
    const set = this.waiters.get(actorId);
    if (!set) return;
    for (const resolve of [...set]) resolve();
  }

  /** Resolve when the actor is signalled or after timeoutMs, whichever first. */
  wait(actorId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.closed || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const pending = this.waiters.get(actorId);
        pending?.delete(done);
        if (pending?.size === 0) this.waiters.delete(actorId);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      let set = this.waiters.get(actorId);
      if (!set) {
        set = new Set();
        this.waiters.set(actorId, set);
      }
      set.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}
