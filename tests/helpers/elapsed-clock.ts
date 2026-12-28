import type { FakeClock } from '../../src/domain/clock';

/** Real subprocesses must not lose lease time merely because an assertion polls frequently. */
export function createElapsedClockAdvance(
  clock: Pick<FakeClock, 'advanceMs'>,
  monotonicNow: () => number = () => performance.now(),
): () => void {
  const startedAt = monotonicNow();
  let advancedMs = 0;
  return () => {
    // Measure the total duration so sub-millisecond polls retain their fractional remainder.
    const elapsedMs = Math.floor(monotonicNow() - startedAt);
    if (elapsedMs <= advancedMs) return;
    clock.advanceMs(elapsedMs - advancedMs);
    advancedMs = elapsedMs;
  };
}
