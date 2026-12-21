import { assertLegacyAccess } from './shared-access';
import type { HeartbeatInput } from '../contracts/coordination';
import type { Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import type { Caller, Presence } from '../domain/types';
import type { SlotProgressPulse, WaitReason } from '../domain/wave1-types';
import type { Store } from '../store/store';

export interface PresenceView {
  actorId: string;
  online: boolean;
  currentActivity?: string;
  lastHeartbeatAt: string;
}

export class PresenceService {
  private readonly pulses = new Map<
    string,
    Pick<SlotProgressPulse, 'phase' | 'summary'> & { lastProgressAt: string; reported: boolean }
  >();

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    /** How long since the last heartbeat before an actor is considered offline. */
    private readonly livenessWindowMs: number,
  ) {}

  /** Ordinary tool calls refresh liveness without changing the member heartbeat snapshot. */
  touch(caller: Caller): void {
    this.writePresence(caller, this.clock.now().toISOString());
  }

  heartbeat(
    caller: Caller,
    currentActivity?: string,
    { phase, summary, lastProgressAt }: Omit<HeartbeatInput, 'currentActivity'> = {},
  ): void {
    const { tenantId, actorId } = caller;
    const now = this.clock.now();
    const heartbeatAt = now.toISOString();
    const reportedMs = lastProgressAt === undefined ? now.getTime() : Date.parse(lastProgressAt);
    if (!Number.isFinite(reportedMs))
      throw new PostboxError('INVALID_BODY', 'lastProgressAt must be a valid timestamp');
    const legacyActivity = currentActivity?.trim() || undefined;
    const { member, previousPresence } = this.store.transaction(() => {
      const { activity, previousPresence } = this.writePresence(
        caller,
        heartbeatAt,
        legacyActivity,
      );
      const member = this.store.getCrewMember(tenantId, actorId);
      if (member && (member.state === 'active' || member.state === 'spawning'))
        this.store.updateCrewMember({
          ...member,
          lastHeartbeatAt: heartbeatAt,
          currentActivity: activity,
        });
      return { member, previousPresence };
    });

    const key = JSON.stringify([tenantId, actorId]);
    const previous = this.pulses.get(key);
    const legacyChanged =
      legacyActivity !== undefined && legacyActivity !== previousPresence?.currentActivity?.trim();
    const legacySummary =
      (legacyActivity ?? previousPresence?.currentActivity)?.slice(0, 120) ?? null;
    const structured = phase !== undefined || summary !== undefined || lastProgressAt !== undefined;
    if (!structured) {
      if (legacyChanged || !previous) {
        this.pulses.set(key, {
          phase: 'idle',
          summary: legacySummary,
          reported: legacyChanged,
          lastProgressAt: legacyChanged
            ? heartbeatAt
            : (previousPresence?.lastHeartbeatAt ??
              member?.lastHeartbeatAt ??
              member?.createdAt ??
              heartbeatAt),
        });
      }
      return;
    }
    const nextPhase = phase ?? previous?.phase ?? 'idle';
    const nextSummary =
      summary ?? (legacyChanged ? legacySummary : (previous?.summary ?? legacySummary));
    const progressAt = new Date(Math.min(reportedMs, now.getTime())).toISOString();
    if (previous && progressAt < previous.lastProgressAt) return;
    const reported =
      lastProgressAt !== undefined ||
      legacyChanged ||
      nextPhase !== (previous?.phase ?? 'idle') ||
      nextSummary !== (previous ? previous.summary : legacySummary);
    if (previous && !reported) return;
    this.pulses.set(key, {
      phase: nextPhase,
      summary: nextSummary,
      lastProgressAt: progressAt,
      reported,
    });
  }

  private writePresence(
    { tenantId, actorId }: Caller,
    heartbeatAt: string,
    currentActivity?: string,
  ): { activity: string | null; previousPresence: Presence | undefined } {
    assertLegacyAccess(this.store, tenantId, actorId);
    const previousPresence = this.store.getPresence(tenantId, actorId);
    const activity = currentActivity ?? previousPresence?.currentActivity ?? null;
    this.store.upsertPresence({
      actorId,
      tenantId,
      online: true,
      currentActivity: activity,
      lastHeartbeatAt: heartbeatAt,
      updatedAt: heartbeatAt,
    });
    return { activity, previousPresence };
  }

  /** Only reported progress, not the dashboard's fallback to ordinary tool-call liveness. */
  reportedProgressAt(tenantId: string, actorId: string): string | null {
    assertLegacyAccess(this.store, tenantId, actorId);
    const pulse = this.pulses.get(JSON.stringify([tenantId, actorId]));
    return pulse?.reported ? pulse.lastProgressAt : null;
  }

  getPulse(
    tenantId: string,
    actorId: string,
    nowMs: number,
    waitReason: WaitReason = 'none',
  ): SlotProgressPulse {
    assertLegacyAccess(this.store, tenantId, actorId);
    const pulse = this.pulses.get(JSON.stringify([tenantId, actorId]));
    const presence = this.store.getPresence(tenantId, actorId);
    const member = this.store.getCrewMember(tenantId, actorId);
    const lastProgressAt =
      pulse?.lastProgressAt ??
      presence?.lastHeartbeatAt ??
      member?.lastHeartbeatAt ??
      member?.createdAt ??
      null;
    const silentSeconds = lastProgressAt
      ? Math.max(0, Math.floor((nowMs - Date.parse(lastProgressAt)) / 1000))
      : 0;
    const isSilent = silentSeconds >= 300;
    return {
      phase: pulse?.phase ?? 'idle',
      summary: pulse ? pulse.summary : (presence?.currentActivity?.slice(0, 120) ?? null),
      lastProgressAt,
      silentSeconds,
      isSilent,
      waitReason: isSilent && waitReason === 'none' ? 'silent_member' : waitReason,
    };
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
