import { isInputId } from '../contracts/crew-input';
import type { Clock } from '../domain/clock';
import type { MemberObservation } from '../domain/crew-input';
import { newId } from '../domain/ids';
import { DEFAULT_TENANT, type CrewMember, type CrewRun } from '../domain/types';
import type { Store } from '../store/store';
import type { NativeInputBridge } from './input-authority';
import type { InputDelivery } from './input-delivery';

// Host-only observations. Never register these as HTTP/RPC commands or turn them into verdicts.
export type MemberMonitor = Pick<MemberHealth, 'page' | 'lookup' | 'observe' | 'onBound'>;

export class MemberHealth {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly delivery: InputDelivery,
    private readonly bridge: NativeInputBridge | undefined,
    private readonly publish: () => void,
  ) {}

  onBound(listener?: (threadId: string) => Promise<void>) {
    this.delivery.beforeJoin = listener;
  }

  page(after: string, limit: number) {
    return this.store.listLiveMemberThreads(DEFAULT_TENANT, after, limit);
  }

  lookup(threadId: string) {
    if (!this.bridge) return;
    const member = this.store.getUniqueCrewMemberByThreadId(DEFAULT_TENANT, threadId);
    if (!member || !['active', 'spawning'].includes(member.state)) return;
    const run = this.store.getCrewRun(DEFAULT_TENANT, member.crewRunId);
    if (!run || ['done', 'failed', 'stopped'].includes(run.state)) return;
    const owner = this.store.input('binding', DEFAULT_TENANT, run.id, 'owner')?.value;
    if (!owner?.native) return;
    const identity = this.store.input('identity', DEFAULT_TENANT, run.id, member.id)?.value;
    if (identity?.state !== 'settled' || identity.threadId !== threadId) return;
    return { member, run, owner, blocked: this.blocked(member) };
  }

  blocked(member: CrewMember) {
    const row = this.store.input('memberHealth', member.tenantId, member.crewRunId, member.id);
    return !!row?.value.failure && row.value.threadId === member.bbThreadId;
  }

  observe(event: MemberObservation) {
    const { threadId, projectId, seq } = event;
    const bridge = this.bridge;
    if (!bridge || !Number.isSafeInteger(seq) || seq < 1) return;
    const candidate = this.lookup(threadId);
    if (!candidate) return;
    this.store.withCrewTransaction(DEFAULT_TENANT, candidate.run.id, null, () => {
      const current = this.lookup(threadId);
      if (!current || current.member.id !== candidate.member.id) return;
      const { member, run, owner } = current;
      try {
        if (
          bridge.identifiedMember({
            threadId,
            projectId,
            signal: new AbortController().signal,
          }).id !== member.id
        )
          return;
      } catch {
        return; // foreign, retired or quarantined thread
      }
      const key = {
        kind: 'memberHealth' as const,
        tenantId: run.tenantId,
        runId: run.id,
        key: member.id,
      };
      const previous = this.store.input(key.kind, key.tenantId, key.runId, key.key)?.value;
      if (previous && (previous.threadId !== threadId || seq < previous.seq)) return;
      const prior = previous?.failure;
      const replay = previous?.seq === seq;
      if (replay && (!prior || !event.cause)) return;
      if (!event.cause) {
        this.recovered(run, member.id, seq);
        return;
      }
      // The structured turn.failed hint can arrive after a generic thread.failed.
      // Enrich the same sequence, but never downgrade quota evidence on a scan.
      const same = replay ? prior : undefined;
      const cause =
        same && same.cause !== 'turn_failed' && event.cause !== 'quota_exhausted'
          ? same.cause
          : event.cause;
      const requestId =
        event.requestId && isInputId(event.requestId) ? event.requestId : same?.requestId;
      if (
        same &&
        same.cause === cause &&
        same.requestId === requestId &&
        same.queued === event.queued
      )
        return;
      const failure = {
        eventId: prior?.eventId ?? newId(),
        since: prior?.since ?? this.clock.now().toISOString(),
        cause,
        queued: event.queued,
        requestId,
      };
      this.store.saveInput({ ...key, index: 'blocked', value: { threadId, seq, failure } });
      if (!prior) {
        // Do not send stale join reminders after the operator resumes this exact thread.
        for (const { value } of this.store.listInput('duty', {
          tenantId: run.tenantId,
          runId: run.id,
          memberIndex: threadId,
          index: 'pending',
        })) {
          if (value.kind === 'join' && value.memberId === member.id)
            this.delivery.close(run, value);
        }
        this.delivery.create(
          run,
          'memberFailure',
          owner.origin.threadId,
          owner.alias,
          member.id,
          undefined,
          failure.eventId,
        );
      }
      this.store.afterCommit(this.publish);
    });
  }

  // Successful same-thread completion or an accepted native output. Retain the sequence fence.
  recovered(run: CrewRun, memberId: string, seq?: number) {
    const previous = this.store.input('memberHealth', run.tenantId, run.id, memberId)?.value;
    if (!previous?.failure) return;
    this.delivery.close(
      run,
      this.store.input('duty', run.tenantId, run.id, previous.failure.eventId)?.value,
    );
    this.store.saveInput({
      kind: 'memberHealth',
      tenantId: run.tenantId,
      runId: run.id,
      key: memberId,
      value: { threadId: previous.threadId, seq: seq ?? previous.seq },
    });
    this.store.afterCommit(this.publish);
  }

  /** Resolve tasks at read time: a reviewer may have joined before any task was submitted. */
  view(run: CrewRun) {
    if (['done', 'failed', 'stopped'].includes(run.state)) return [];
    const filter = { tenantId: run.tenantId, runId: run.id };
    const incidents = this.store.listInput('memberHealth', { ...filter, index: 'blocked' });
    if (!incidents.length) return [];
    const allTasks = this.store.listTasks(run.id);
    const reviewed = new Set(
      this.store.listReviewsForRun(run.id).map((review) => `${review.taskId}:${review.attempt}`),
    );
    return incidents.flatMap(({ key, value }) => {
      const { threadId, failure } = value;
      const current = this.lookup(threadId);
      if (!failure || !current || current.member.id !== key || current.run.id !== run.id) return [];
      const { member } = current;
      const def = run.config.roles?.find((r) => r.key === member.role);
      const role = def?.kind ?? member.role;
      const scopes = this.store
        .listInput('question', { ...filter, memberIndex: key })
        .map(({ value }) => value.question.scope)
        .filter((scope) => scope.phase !== 'planning');
      const tasks = allTasks.filter((task) => {
        if (scopes.length)
          return scopes.some((s) => s.taskId === task.id && s.attempt === task.attempt);
        if (role === 'worker') return task.state === 'claimed' && task.claimedBy === key;
        if (
          role !== 'reviewer' ||
          task.state !== 'completed' ||
          reviewed.has(`${task.id}:${task.attempt}`)
        )
          return false;
        const host = task.workerHost ?? task.host ?? def?.host ?? run.workingContext.defaultHost;
        return (
          (member.host ?? undefined) === (host ?? undefined) &&
          (!host ||
            run.workingContext.isolation !== 'worktree' ||
            !task.workerEnvironmentId ||
            task.workerEnvironmentId === member.environmentId)
        );
      });
      return [
        {
          ...failure,
          memberId: key,
          threadId,
          role: member.role,
          tasks: tasks.slice(0, 20).map(({ id: taskId, attempt }) => ({ taskId, attempt })),
          taskCount: tasks.length,
          nextAction: failure.queued
            ? 'inspect_pending_retry'
            : failure.cause === 'quota_exhausted'
              ? 'restore_quota_or_change_model_then_retry_same_thread'
              : failure.cause === 'throttled'
                ? 'wait_for_backoff_then_retry_same_thread'
                : 'inspect_then_retry_same_thread',
        },
      ];
    });
  }
}
