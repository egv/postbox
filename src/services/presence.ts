import { assertLegacyAccess } from './shared-access';
import type { Clock } from '../domain/clock';
import type { Caller, Presence } from '../domain/types';
import type { Store } from '../store/store';

export interface PresenceView {
  actorId: string;
  online: boolean;
  currentActivity?: string;
  lastHeartbeatAt: string;
}

export class PresenceService {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    /** How long since the last heartbeat before an actor is considered offline. */
    private readonly livenessWindowMs: number,
  ) {}

  heartbeat(caller: Caller, currentActivity?: string): void {
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId);
    const now = this.clock.now().toISOString();
    const presence: Presence = {
      actorId: caller.actorId,
      tenantId: caller.tenantId,
      online: true,
      currentActivity: currentActivity ?? null,
      lastHeartbeatAt: now,
      updatedAt: now,
    };
    this.store.upsertPresence(presence);
  }

  /** List peers currently online (liveness computed against the clock). */
  list(tenantId: string): PresenceView[] {
    assertLegacyAccess(this.store, tenantId);
    const nowMs = this.clock.now().getTime();
    return this.store
      .listPresence(tenantId)
      .filter((p) => this.isLive(p, nowMs))
      .map((p) => ({
        actorId: p.actorId,
        online: true,
        ...(p.currentActivity ? { currentActivity: p.currentActivity } : {}),
        lastHeartbeatAt: p.lastHeartbeatAt,
      }));
  }

  private isLive(p: Presence, nowMs: number): boolean {
    return nowMs - new Date(p.lastHeartbeatAt).getTime() <= this.livenessWindowMs;
  }
}
