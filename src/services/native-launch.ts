import { InputError, isInputId } from '../contracts/crew-input';
import type { Clock } from '../domain/clock';
import type { LaunchRecord } from '../domain/crew-input';
import { newId } from '../domain/ids';
import type { CrewMember, CrewRun } from '../domain/types';
import type { Store } from '../store/store';
import { terminalInputRun, type CrewInputService } from './crew-input';
import { reserveReviewWake } from './review-wake';
import { SpawnFailure, type Spawner, type SpawnRequest, type SpawnResult } from './spawner';

export const FIRST_PLAN = 'first-plan';
export const reviewAdmission = (role: string) => `review:${role}`;
export const taskAdmission = (id: string, attempt: number) => JSON.stringify([id, attempt]);

interface LaunchGuards {
  capacity(run: CrewRun, role: string, reservation?: CrewMember): boolean;
  slots(run: CrewRun, role: string): number;
  allows(run: CrewRun, role: string, token: string): boolean;
  tokenCurrent(run: CrewRun, role: string, token: string): boolean;
  reserve(run: CrewRun, role: string): CrewMember;
  request(run: CrewRun, member: CrewMember, token: string): SpawnRequest;
  settled(run: CrewRun, member: CrewMember): void;
}

export class NativeLaunches {
  private readonly session = newId();
  private closed = false;
  private readonly deadlines = new Map<string, () => void>();

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly spawner: Spawner,
    private readonly input: CrewInputService,
    private readonly guards: LaunchGuards,
  ) {}

  rows(run: CrewRun) {
    return this.store.listInput('launch', { tenantId: run.tenantId, runId: run.id });
  }

  private key(role: string, lane: number) {
    return JSON.stringify([role, lane]);
  }

  private save(run: CrewRun, record: LaunchRecord) {
    this.store.saveInput({
      kind: 'launch',
      tenantId: run.tenantId,
      runId: run.id,
      key: this.key(record.role, record.lane),
      value: record,
    });
  }

  private current(run: CrewRun, record: LaunchRecord) {
    return this.store.input('launch', run.tenantId, run.id, this.key(record.role, record.lane))
      ?.value;
  }

  private intentId(record: LaunchRecord) {
    return `${record.memberId}:${record.generation}`;
  }

  private archive(run: CrewRun, record: LaunchRecord) {
    this.store.saveInput({
      kind: 'launchHistory',
      tenantId: run.tenantId,
      runId: run.id,
      key: this.intentId(record),
      value: record,
    });
  }

  private journal(run: CrewRun, record: LaunchRecord, status?: string, invoked = true) {
    const id = this.intentId(record);
    const reviewId = record.token.startsWith('cap:') ? record.token.slice(4) : null;
    this.store.putCrewRecord({
      kind: 'review_recovery_dispatch',
      tenantId: run.tenantId,
      crewRunId: run.id,
      key: status ? `${id}:settled` : id,
      payload: status
        ? { type: 'settlement', reviewId, memberId: record.memberId }
        : {
            type: 'intent',
            reviewId,
            role: record.role,
            memberId: record.memberId,
            deadline: new Date(this.clock.now().getTime() + 30_000).toISOString(),
          },
      result: status ? { status, ...(invoked ? {} : { invoked: false }) } : {},
    });
  }

  private reserve(
    run: CrewRun,
    role: string,
    lane: number,
    token: string,
    recovery = 0,
    due = this.clock.now().getTime(),
  ): LaunchRecord {
    const member = this.guards.reserve(run, role);
    const record: LaunchRecord = {
      role,
      lane,
      token,
      memberId: member.id,
      recovery,
      due,
      generation: 1,
      session: this.session,
      state: 'reserved',
    };
    const previous = this.current(run, record);
    if (previous && previous.state !== 'withdrawn') this.archive(run, previous);
    this.save(run, record);
    this.input.markIdentity(run, member);
    this.journal(run, record);
    return record;
  }

  initialPlanner(run: CrewRun) {
    if (!this.guards.capacity(run, 'planner') || !this.guards.allows(run, 'planner', FIRST_PLAN))
      throw new InputError('CONFLICT', 'admission_unsettled');
    return this.reserve(run, 'planner', 0, FIRST_PLAN);
  }

  unknown(run: CrewRun) {
    return this.rows(run).some(
      ({ value }) =>
        value.state === 'unknown' || (value.state === 'reserved' && value.session !== this.session),
    );
  }

  private budget(run: CrewRun, role: string) {
    return this.store.input('retryBudget', run.tenantId, run.id, role)?.value.used ?? 0;
  }

  exhaustedCap(run: CrewRun, reviewId: string) {
    const launch = this.rows(run).find(
      ({ value }) => value.token === `cap:${reviewId}` && value.state === 'no-start',
    )?.value;
    return !!launch && (!launch.qualified || this.budget(run, launch.role) >= 2);
  }

  private tombstone(run: CrewRun, record: LaunchRecord) {
    this.store.saveInput({
      kind: 'retiredToken',
      tenantId: run.tenantId,
      runId: run.id,
      key: JSON.stringify([record.role, record.token]),
      value: { retiredAt: this.clock.now().getTime() },
    });
  }

  private retire(run: CrewRun, record: LaunchRecord) {
    this.archive(run, record);
    this.tombstone(run, record);
    this.save(run, { ...record, state: 'withdrawn' });
  }

  private releaseRetiredStarted(run: CrewRun, record: LaunchRecord) {
    const member = this.store.getCrewMember(run.tenantId, record.memberId);
    if (!member || !['dead', 'finished'].includes(member.state)) return;
    const stillClaimed = this.store
      .listTasks(run.id)
      .some(
        (task) => task.claimedBy === member.id && ['claimed', 'in_progress'].includes(task.state),
      );
    if (stillClaimed) return;
    this.archive(run, record);
    // This was a settled launch. Regular roster admission may reuse the lane;
    // it does not inherit the former member's no-start recovery eligibility.
    this.save(run, { ...record, state: 'withdrawn' });
  }

  private trim(run: CrewRun, records: LaunchRecord[]) {
    for (const record of records) {
      if (record.state === 'reserved' && record.session !== this.session) {
        this.save(run, { ...record, state: 'unknown' });
      } else if (record.state === 'started') {
        this.releaseRetiredStarted(run, record);
      } else if (
        ['deferred', 'no-start'].includes(record.state) &&
        (terminalInputRun(run) || !this.guards.tokenCurrent(run, record.role, record.token))
      ) {
        this.retire(run, record);
      }
    }
  }

  async fill(run: CrewRun, role: string, tokens: string[]) {
    if (this.closed) return;
    const reserved = this.store.withCrewTransaction(run.tenantId, run.id, null, () => {
      const current = this.store.getCrewRun(run.tenantId, run.id);
      if (!current || terminalInputRun(current) || this.unknown(current)) return;
      const slots = this.guards.slots(current, role);
      const records = this.rows(current)
        .map((row) => row.value)
        .filter((record) => record.role === role);
      this.trim(current, records);
      const active = this.rows(current)
        .map((row) => row.value)
        .filter((entry) => entry.role === role && entry.state !== 'withdrawn');
      const covered = active.filter((entry) =>
        ['started', 'reserved'].includes(entry.state),
      ).length;
      const unassigned = tokens.filter(
        (token) =>
          !active.some((entry) => entry.token === token) &&
          !this.store.input(
            'retiredToken',
            current.tenantId,
            current.id,
            JSON.stringify([role, token]),
          ),
      );
      const unsatisfiedCoverage = Math.max(
        0,
        covered -
          tokens.filter((token) =>
            active.some(
              (entry) => entry.token === token && ['started', 'reserved'].includes(entry.state),
            ),
          ).length,
      );
      const candidates = unassigned.slice(unsatisfiedCoverage);
      const placements: LaunchRecord[] = [];
      for (let lane = 0; lane < slots && candidates.length; lane += 1) {
        if (active.some((entry) => entry.lane === lane)) continue;
        const token = candidates.shift()!;
        if (!this.guards.capacity(current, role) || !this.guards.allows(current, role, token))
          break;
        placements.push(this.reserve(current, role, lane, token));
      }
      return placements;
    });
    await Promise.all((reserved ?? []).map((record) => this.invoke(run, record)));
  }

  private noInvocation(run: CrewRun, record: LaunchRecord, member: CrewMember) {
    this.journal(run, record, 'failed', false);
    this.input.noChild(run, member);
    this.store.updateCrewMember({ ...member, state: terminalInputRun(run) ? 'finished' : 'dead' });
    if (terminalInputRun(run) || !this.guards.tokenCurrent(run, record.role, record.token))
      this.retire(run, record);
    else this.save(run, { ...record, state: 'deferred' });
    this.input.changed(run);
  }

  async invoke(run: CrewRun, record: LaunchRecord) {
    // Offer committed guards and cancellation a chance to win before final authorization.
    await Promise.resolve();
    if (this.closed) return;
    const authorized = this.store.withCrewTransaction(run.tenantId, run.id, null, () => {
      const current = this.store.getCrewRun(run.tenantId, run.id);
      const member = this.store.getCrewMember(run.tenantId, record.memberId);
      const latest = this.current(run, record);
      if (
        !current ||
        !member ||
        latest?.state !== 'reserved' ||
        latest.session !== this.session ||
        latest.generation !== record.generation ||
        latest.memberId !== record.memberId
      )
        return;
      if (
        this.closed ||
        member.state !== 'spawning' ||
        !this.guards.allows(current, record.role, record.token) ||
        record.lane >= this.guards.slots(current, record.role) ||
        !this.guards.capacity(current, record.role, member) ||
        record.due > this.clock.now().getTime()
      ) {
        this.noInvocation(current, latest, member);
        return;
      }
      try {
        return { current, member, request: this.guards.request(current, member, latest.token) };
      } catch {
        // Preparation never invoked the spawner. Finalize this exact reservation
        // without granting a transient-resource recovery credit.
        this.finish(
          current,
          latest,
          member,
          undefined,
          new SpawnFailure('not_started', 'Launch preparation failed'),
          false,
        );
        return;
      }
    });
    if (!authorized) return;

    const { current, member, request } = authorized;
    let call: Promise<SpawnResult>;
    try {
      call = this.spawner.spawn(request);
    } catch (error) {
      call = Promise.reject(error);
    }
    const intent = this.intentId(record);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      const end = () => reject(new SpawnFailure('unknown', 'Member launch is unresolved'));
      timer = setTimeout(end, 30_000);
      timer.unref();
      this.deadlines.set(intent, end);
    });
    // A late ID can close its own identity uncertainty without authorizing work.
    void call
      .then(
        (result) => {
          if (this.closed || !result.bbThreadId) return;
          this.store.withCrewTransaction(run.tenantId, run.id, null, () => {
            if (this.current(run, record)?.state === 'unknown')
              this.input.settleIdentity(current, member, result.bbThreadId!, true);
          });
        },
        () => {},
      )
      .catch(() => {});
    try {
      const result = await Promise.race([call, deadline]);
      if (this.closed) return;
      this.finish(current, record, member, result);
    } catch (error) {
      if (!this.closed) this.finish(current, record, member, undefined, error);
    } finally {
      clearTimeout(timer);
      this.deadlines.delete(intent);
    }
  }

  private finish(
    run: CrewRun,
    record: LaunchRecord,
    originalMember: CrewMember,
    result?: SpawnResult,
    error?: unknown,
    invoked = true,
  ) {
    this.store.withCrewTransaction(run.tenantId, run.id, null, () => {
      const current = this.store.getCrewRun(run.tenantId, run.id);
      const member = this.store.getCrewMember(run.tenantId, originalMember.id);
      const latest = this.current(run, record);
      if (
        !current ||
        !member ||
        latest?.state !== 'reserved' ||
        latest.generation !== record.generation ||
        latest.memberId !== record.memberId
      )
        return;
      const threadId = result?.bbThreadId;
      const noChild = error instanceof SpawnFailure && error.dispatch === 'not_started';
      if (noChild) {
        this.input.noChild(current, member);
        this.journal(current, record, 'failed', invoked);
        this.save(current, {
          ...record,
          state: 'no-start',
          qualified: error.prestartReason === 'EAGAIN' || error.prestartReason === 'ENOMEM',
          failedAt: this.clock.now().getTime(),
        });
      } else if (threadId && isInputId(threadId)) {
        let settled = this.input.settleIdentity(current, member, threadId);
        if (result?.host || result?.environmentId) {
          const patch = {
            ...(result.host ? { host: result.host } : {}),
            ...(result.environmentId ? { environmentId: result.environmentId } : {}),
          };
          if (settled) {
            settled = { ...settled, ...patch };
            this.store.updateCrewMember(settled);
          } else {
            const base = this.store.getCrewMember(run.tenantId, member.id) ?? member;
            this.store.updateCrewMember({ ...base, ...patch });
          }
        }
        const observed = this.store.input(
          'identity',
          current.tenantId,
          current.id,
          member.id,
        )?.value;
        const known =
          !!settled || (observed?.state === 'quarantined' && !terminalInputRun(current));
        this.journal(current, record, known ? 'joined' : 'unknown');
        this.save(current, { ...record, state: known ? 'started' : 'unknown' });
        if (settled) {
          if (record.token.startsWith('cap:')) {
            // The first turn already carries the Step-Back cue. Give it the same
            // quiet window as a wake before the mandatory join duty can steer it.
            const now = this.clock.now().getTime();
            this.input.delivery.recordWake(current.tenantId, threadId, now);
            reserveReviewWake(this.store, current, record.token.slice(4), settled, now, null);
            // A separate change request can arrive while this coordinator is starting.
            this.store.saveInput({
              kind: 'stepbackChange',
              tenantId: current.tenantId,
              runId: current.id,
              key: settled.id,
              value: { requestKey: null },
            });
          }
          this.guards.settled(current, settled);
        }
      } else {
        this.input.unresolved(current, member);
        this.journal(current, record, 'unknown');
        this.save(current, { ...record, state: 'unknown' });
      }
      if (
        (!result || this.current(run, record)?.state === 'unknown') &&
        ['spawning', 'active'].includes(member.state)
      )
        this.store.updateCrewMember({ ...member, state: 'dead' });
      this.input.changed(current);
    });
  }

  reconcile(observed: CrewRun) {
    if (this.closed) return;
    const reservations = this.store.withCrewTransaction(
      observed.tenantId,
      observed.id,
      null,
      () => {
        const run = this.store.getCrewRun(observed.tenantId, observed.id);
        if (!run) return [];
        this.trim(
          run,
          this.rows(run).map((row) => row.value),
        );
        if (terminalInputRun(run) || this.unknown(run)) return [];
        const rows = this.rows(run).map((row) => row.value);
        const now = this.clock.now().getTime();
        const active: LaunchRecord[] = [];
        const roles = new Set(rows.map((record) => record.role));
        for (const role of roles) {
          const candidates = rows.filter((entry) => entry.role === role);
          const deferred = candidates.filter(
            (entry) => entry.state === 'deferred' && entry.due <= now,
          );
          for (const entry of deferred) {
            if (
              !this.guards.allows(run, role, entry.token) ||
              entry.lane >= this.guards.slots(run, role) ||
              !this.guards.capacity(run, role)
            )
              continue;
            const member = this.store.getCrewMember(run.tenantId, entry.memberId);
            if (!member || member.state !== 'dead') continue;
            const next = {
              ...entry,
              generation: entry.generation + 1,
              session: this.session,
              state: 'reserved' as const,
            };
            this.store.updateCrewMember({
              ...member,
              state: 'spawning',
              createdAt: this.clock.now().toISOString(),
            });
            this.input.markIdentity(run, member);
            this.archive(run, entry);
            this.save(run, next);
            this.journal(run, next);
            active.push(next);
          }
          const used = this.budget(run, role);
          if (
            used >= 2 ||
            candidates.some(
              (entry) => entry.recovery > 0 && ['reserved', 'deferred'].includes(entry.state),
            )
          )
            continue;
          const backoff = used === 0 ? 60_000 : 300_000;
          const due = candidates
            .filter(
              (entry) =>
                entry.state === 'no-start' &&
                entry.qualified &&
                (entry.failedAt ?? Infinity) + backoff <= now &&
                entry.lane < this.guards.slots(run, role) &&
                this.guards.allows(run, role, entry.token),
            )
            .sort((a, b) => a.failedAt! - b.failedAt! || a.lane - b.lane)[0];
          if (due && this.guards.capacity(run, role)) {
            this.store.saveInput({
              kind: 'retryBudget',
              tenantId: run.tenantId,
              runId: run.id,
              key: role,
              value: { used: used + 1 },
            });
            active.push(
              this.reserve(run, role, due.lane, due.token, used + 1, due.failedAt! + backoff),
            );
          }
        }
        return active;
      },
    );
    if (reservations.length)
      this.store.afterCommit(() => {
        for (const record of reservations) void this.invoke(observed, record).catch(() => {});
      });
  }

  plannerReceipt(run: CrewRun): 'retry_scheduled' | 'deferred' | undefined {
    const planner = this.rows(run).find(({ value }) => value.token === FIRST_PLAN)?.value;
    return planner?.state === 'deferred'
      ? 'deferred'
      : planner?.state === 'no-start' && planner.qualified && this.budget(run, 'planner') < 2
        ? 'retry_scheduled'
        : undefined;
  }

  stop() {
    this.closed = true;
    for (const end of this.deadlines.values()) end();
  }
}
