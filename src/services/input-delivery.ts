import { randomBytes } from 'node:crypto';
import type { Clock } from '../domain/clock';
import { exhausted, isDutyDue, type Duty, type DutyKind } from '../domain/crew-input';
import { newId } from '../domain/ids';
import { DEFAULT_TENANT, type CrewRun } from '../domain/types';
import type { Store } from '../store/store';
import type { BusService } from './bus';
import type { NativeInputBridge } from './input-authority';

const offsets = [0, 1, 5, 30, 120].map((minutes) => minutes * 60_000);
const hintTypes = {
  question: 'crew_input_question',
  answer: 'crew_input_answer',
  continuation: 'crew_input_continue',
  notice: 'crew_input_stall',
  memberFailure: 'crew_member_failure',
} as const;

export type Eligibility = 'eligible' | 'blocked' | 'closed';

export class InputDelivery {
  beforeJoin?: (threadId: string) => Promise<void>;
  private closed = false;
  private timer?: NodeJS.Timeout;
  private queued = false;
  private readonly inFlight = new Map<
    string,
    { controller: AbortController; timer: NodeJS.Timeout }
  >();

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly bus: BusService,
    private readonly bridge: NativeInputBridge | undefined,
    private readonly eligibility: (run: CrewRun, duty: Duty) => Eligibility,
    private readonly reconcile: () => void,
  ) {}

  alias(tenantId: string): string {
    let alias: string;
    do alias = `pbx-input-${randomBytes(24).toString('base64url')}`;
    while (this.store.input('audit', tenantId, '', alias));
    this.store.saveInput({
      kind: 'audit',
      tenantId,
      runId: '',
      key: alias,
      value: {
        actorId: '',
        operation: 'route-allocation',
        at: this.clock.now().toISOString(),
      },
    });
    return alias;
  }

  create(
    run: CrewRun,
    kind: DutyKind,
    threadId: string,
    alias: string,
    itemId?: string,
    memberId?: string,
    eventId = newId(),
  ): Duty {
    const duty: Duty = {
      kind,
      eventId,
      threadId,
      alias,
      itemId,
      memberId,
      attempts: 0,
      rearmed: false,
      nextDue: this.clock.now().getTime(),
    };
    const eligibility = this.eligibility(run, duty);
    duty.blocked = eligibility === 'blocked';
    // Terminal diagnostics retain a private inbox record but never wake a thread.
    if (kind === 'notice' && eligibility === 'closed') duty.closed = true;
    this.save(run, duty);
    if (!duty.blocked || kind !== 'continuation') this.hint(run, duty, eventId);
    this.request(run, duty);
    return duty;
  }

  sendFollowup(run: CrewRun, alias: string, body: object) {
    this.bus.sendPrivateHint(run.tenantId, alias, body);
  }

  sendConventionalFollowup(run: CrewRun, actorId: string, body: object) {
    this.bus.send(
      { tenantId: run.tenantId, actorId },
      { destKind: 'actor', dest: actorId, type: 'event', body },
    );
  }

  private hint(run: CrewRun, duty: Duty, eventId: string) {
    if (duty.kind === 'join' || duty.kind === 'followup' || !duty.itemId) return;
    this.bus.sendPrivateHint(run.tenantId, duty.alias, {
      type: hintTypes[duty.kind],
      eventId,
      runId: run.id,
      itemId: duty.itemId,
    });
  }

  save(run: CrewRun, duty: Duty) {
    const index = duty.closed ? 'closed' : exhausted(duty) ? 'exhausted' : 'pending';
    this.store.saveInput({
      kind: 'duty',
      tenantId: run.tenantId,
      runId: run.id,
      key: duty.eventId,
      index,
      memberIndex: duty.threadId,
      value: duty,
    });
  }

  current(run: CrewRun, duty: Duty) {
    return this.store.input('duty', run.tenantId, run.id, duty.eventId)?.value ?? duty;
  }

  close(run: CrewRun, duty?: Duty) {
    if (duty) this.save(run, { ...this.current(run, duty), closed: true });
  }

  status(run: CrewRun, reference?: Duty) {
    if (!reference) return { state: 'blocked', attempts: 0, rearmed: false, nextDue: null };
    const duty = this.current(run, reference);
    const eligibility = this.eligibility(run, duty);
    const state =
      duty.closed || eligibility === 'closed'
        ? 'closed'
        : eligibility === 'blocked' || this.inFlight.has(duty.threadId)
          ? 'blocked'
          : exhausted(duty)
            ? 'exhausted'
            : (duty.deferredUntil ?? 0) > this.clock.now().getTime()
              ? 'deferred'
              : 'pending';
    return {
      state,
      attempts: duty.attempts,
      rearmed: duty.rearmed,
      nextDue:
        state === 'deferred' || state === 'pending'
          ? new Date(Math.max(duty.nextDue, duty.deferredUntil ?? 0)).toISOString()
          : null,
    };
  }

  private refresh(run: CrewRun, duty: Duty): Duty {
    const eligibility = this.eligibility(run, duty);
    if (duty.closed || eligibility === 'closed') {
      if (!duty.closed) this.close(run, duty);
      return { ...duty, closed: true };
    }
    const blocked = eligibility === 'blocked';
    if (blocked === !!duty.blocked) return duty;
    const current = { ...duty, blocked };
    if (!blocked && duty.kind === 'continuation') this.hint(run, current, newId());
    this.save(run, current);
    return current;
  }

  refreshRun(run: CrewRun) {
    for (const row of this.store.listInput('duty', {
      tenantId: run.tenantId,
      runId: run.id,
      index: 'pending',
    })) {
      const duty = this.refresh(run, row.value);
      if (duty !== row.value && !duty.blocked && !duty.closed) this.request(run, duty);
    }
  }

  request(run: CrewRun, duty: Duty) {
    if (!this.bridge || this.closed || this.queued || duty.closed) return;
    this.store.afterCommit(() =>
      queueMicrotask(() => {
        if (this.closed) return;
        const send = () => {
          try {
            this.tryDelivery(run.tenantId, run.id, duty.eventId);
          } catch {
            /* Durable pending duty remains. */
          }
        };
        // A first turn may have failed before the host returned its spawn receipt.
        // Read it before a join nudge could obscure the original failed turn.
        if (duty.kind === 'join' && this.beforeJoin)
          void this.beforeJoin(duty.threadId).then(send, send);
        else send();
      }),
    );
  }

  /** Native sends and Step-Back cues share one thread slot. Check and reserve in one transaction. */
  wakeAvailable(tenantId: string, threadId: string, now: number): boolean {
    const slot = this.store.input('wakeSlot', tenantId, '', threadId)?.value;
    return !slot || now - slot.lastSent >= 60_000;
  }

  recordWake(tenantId: string, threadId: string, now: number): void {
    this.store.saveInput({
      kind: 'wakeSlot',
      tenantId,
      runId: '',
      key: threadId,
      value: { lastSent: now },
    });
  }

  /** Charge all currently due eligible duties represented by a single native send. */
  private tryDelivery(tenantId: string, runId: string, eventId: string) {
    if (!this.bridge || this.closed) return;
    const target = this.store.input('duty', tenantId, runId, eventId)?.value;
    if (!target || this.inFlight.has(target.threadId)) return;
    const now = this.clock.now().getTime();
    let memberFailure = false;
    const eligible = this.store.transaction(() => {
      if (!this.wakeAvailable(tenantId, target.threadId, now)) return false;
      const run = this.store.getCrewRun(tenantId, runId);
      const current = this.store.input('duty', tenantId, runId, eventId)?.value;
      if (!run || !current || current.threadId !== target.threadId) return false;
      const due = (candidate: CrewRun, input: Duty) => {
        const duty = this.refresh(candidate, input);
        if (!isDutyDue(duty, now)) return false;
        // One durable send reservation per incident, including when coalesced with another duty.
        if (duty.kind === 'memberFailure') {
          memberFailure = true;
          this.save(candidate, { ...duty, attempts: 1, closed: true });
          return true;
        }
        const attempt = duty.attempts % 5;
        const delay =
          offsets[attempt + 1] === undefined ? 0 : offsets[attempt + 1]! - offsets[attempt]!;
        this.save(candidate, {
          ...duty,
          attempts: duty.attempts + 1,
          nextDue: now + delay,
          deferredUntil: undefined,
        });
        return true;
      };
      if (!due(run, current)) return false;
      for (const row of this.store.listInput('duty', {
        tenantId,
        index: 'pending',
        memberIndex: target.threadId,
        dueBy: now,
        limit: 100,
      })) {
        if (row.key === eventId) continue;
        const candidate = this.store.getCrewRun(tenantId, row.runId);
        if (candidate) due(candidate, row.value);
      }
      this.recordWake(tenantId, target.threadId, now);
      return true;
    });
    if (!eligible) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    timer.unref();
    const reservation = { controller, timer };
    this.inFlight.set(target.threadId, reservation);
    const text = memberFailure
      ? 'A Postbox crew member turn failed. Inspect blockedMembers in postbox_supervision (paginate all pages). Check the same thread and pending retries before recovery; do not replace the member or resubmit work.'
      : target.kind === 'join'
        ? 'Postbox has recorded your crew membership. Retry your intended role action once.'
        : target.memberId
          ? 'Postbox has a crew input update. Query once with crew_input_query and follow the current phase instructions.'
          : 'Postbox has a crew update. Use postbox_input_query or postbox_supervision to inspect your duties.';
    let sending: Promise<void>;
    try {
      sending = this.bridge.wake(target.threadId, text, controller.signal);
    } catch (error) {
      sending = Promise.reject(error);
    }
    void sending
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer);
        if (this.inFlight.get(target.threadId) === reservation)
          this.inFlight.delete(target.threadId);
      });
  }

  tick() {
    if (this.closed || !this.bridge || this.queued) return;
    this.queued = true;
    try {
      try {
        this.reconcile();
      } catch {
        /* Keep journaled duties deliverable if reconciliation fails. */
      }
      const page = this.store.transaction(() => {
        const cursorKey = {
          tenantId: DEFAULT_TENANT,
          runId: '',
          key: 'native-delivery',
          kind: 'cursor' as const,
        };
        const previous = this.store.input('cursor', DEFAULT_TENANT, '', cursorKey.key)?.value;
        const cursor =
          previous && previous.after < previous.through
            ? previous
            : { after: 0, through: this.store.inputHighWater() };
        const rows = this.store.listInput('duty', {
          tenantId: DEFAULT_TENANT,
          index: 'pending',
          ...cursor,
          limit: 100,
        });
        this.store.saveInput({
          ...cursorKey,
          value: {
            through: cursor.through,
            after: rows.length === 100 ? rows.at(-1)!.sequence : cursor.through,
          },
        });
        return rows;
      });
      for (const row of page) {
        try {
          const due = this.store.transaction(() => {
            const run = this.store.getCrewRun(row.tenantId, row.runId);
            const duty = this.store.input('duty', row.tenantId, row.runId, row.key)?.value;
            if (!run || !duty) return false;
            const current = this.refresh(run, duty);
            // Lazily retire legacy exhausted rows in this bounded page, without
            // clearing the stored attempts or the owner's one rearm allowance.
            if (!current.closed && exhausted(current)) this.save(run, current);
            return isDutyDue(current, this.clock.now().getTime());
          });
          if (due) this.tryDelivery(row.tenantId, row.runId, row.key);
        } catch {
          /* Other recipients must still be considered. */
        }
      }
    } catch {
      /* Retry a failed maintenance transaction on the next tick. */
    } finally {
      this.queued = false;
    }
  }

  start() {
    if (this.timer || !this.bridge || this.closed) return;
    this.timer = setInterval(() => this.tick(), 60_000);
    this.timer.unref();
    this.tick();
  }

  stop() {
    this.closed = true;
    clearInterval(this.timer);
    for (const { controller, timer } of this.inFlight.values()) {
      clearTimeout(timer);
      controller.abort();
    }
    this.inFlight.clear();
  }
}
