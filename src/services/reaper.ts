import { isSharedTenant } from './shared-access';
import type { Clock } from '../domain/clock';
import { logger } from '../obs/logger';
import type { Store } from '../store/store';

/** Called when an actor is detected dead, so dependents (crew) can recover. */
export type OnActorDead = (actorId: string, tenantId: string) => void;

/**
 * Periodically detects actors/crew members that have stopped heartbeating,
 * marks them offline, and releases their held reservations (FR-027). Registered
 * handlers let the crew orchestrator re-queue a dead worker's claimed task
 * (FR-025). Correctness does not depend on the timer — `sweep()` can be invoked
 * directly (and is, in tests with a controllable clock).
 */
export class LivenessReaper {
  private handlers: OnActorDead[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly livenessWindowMs: number,
  ) {}

  onActorDead(handler: OnActorDead): void {
    this.handlers.push(handler);
  }

  sweep(): { deadActors: string[] } {
    const nowMs = this.clock.now().getTime();
    const now = this.clock.now().toISOString();
    const deadActors: string[] = [];
    for (const p of this.store.listOnlinePresenceAllTenants()) {
      if (isSharedTenant(p.tenantId)) continue;
      const stale = nowMs - new Date(p.lastHeartbeatAt).getTime() > this.livenessWindowMs;
      if (!stale) continue;
      this.store.setPresenceOnline(p.actorId, false, now);
      const releasedPaths = this.store.releaseHeldReservationsByHolder(p.actorId, now);
      logger.info(
        { actorId: p.actorId, tenantId: p.tenantId, releasedPaths },
        'reaped dead actor: presence offline, reservations released',
      );
      for (const handler of this.handlers) handler(p.actorId, p.tenantId);
      deadActors.push(p.actorId);
    }
    return { deadActors };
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
