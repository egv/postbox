import type { Clock } from '../domain/clock';
import { logger } from '../obs/logger';
import type { Store } from '../store/store';

/**
 * Ages out deliveries left undrained beyond the retention window (FR-035).
 * Aging out is recorded (count logged), never a silent drop.
 */
export class RetentionService {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly retentionMs: number,
  ) {}

  sweep(): { agedOut: number } {
    const cutoff = new Date(this.clock.now().getTime() - this.retentionMs).toISOString();
    const agedOut = this.store.ageOutDeliveriesBefore(cutoff);
    if (agedOut > 0)
      logger.info({ agedOut, cutoff }, 'aged out undelivered messages past retention');
    return { agedOut };
  }

  start(intervalMs: number): void {
    this.timer = setInterval(() => this.sweep(), intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
