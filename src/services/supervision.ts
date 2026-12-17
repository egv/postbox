import { InputError } from '../contracts/crew-input';
import type { NativeOperation } from '../domain/crew-input';
import type { InputPrincipal } from './input-authority';
import type { CrewInputService } from './crew-input';
import { Value } from '@sinclair/typebox/value';
import type { Static, TSchema } from '@sinclair/typebox';
import {
  AdvanceHandoff,
  LinkHandoff,
  ResolveFollowup,
  SupervisionQuery,
  type AdvanceHandoffInput,
  type LinkHandoffInput,
  type ResolveFollowupInput,
  type SupervisionMode,
  type SupervisionQueryInput,
} from '../../specs/029-owned-followthrough/schemas';
import type { Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import {
  activeHandoff,
  supervisorOriginKey,
  type FollowupEvent,
  type FollowupView,
  type HandoffView,
  type SupervisorOrigin,
  type SupervisionRecord,
} from '../domain/supervision';
import { DEFAULT_TENANT, type Caller, type CrewRun, type Task } from '../domain/types';
import { logger } from '../obs/logger';
import { canonicalCrewPayload, type Store } from '../store/store';
import type { BusService } from './bus';
import {
  isSupervisorOperator,
  supervisorForbidden,
  type SupervisorBridge,
} from './supervisor-proof';

type Command = Extract<SupervisionRecord, { kind: 'command' }>;
type EventInput = Pick<FollowupEvent, 'kind' | 'triggerId' | 'nextDuty' | 'evidence'>;

export interface SupervisionCrew {
  hasUnknownDispatch(run: CrewRun): boolean;
  initialDispatch?(run: CrewRun): 'retry_scheduled' | 'deferred' | undefined;
  validateParked(run: CrewRun, task: Task): void;
  continueTask(
    caller: Caller,
    run: CrewRun,
    task: Task,
    handoff: HandoffView,
  ): NonNullable<HandoffView['continuation']>;
}

function parse<T extends TSchema>(schema: T, input: unknown): Static<T> {
  if (!Value.Check(schema, input))
    throw new PostboxError('INVALID_BODY', 'invalid supervision input');
  return input;
}

function conflict(message: string): never {
  throw new PostboxError('CONFLICT', message);
}

function readState(records: SupervisionRecord[]) {
  const followups = new Map<string, FollowupView>();
  const handoffs = new Map<string, HandoffView>();
  for (const record of records) {
    if (record.kind === 'event') {
      followups.set(record.event.id, { ...record.event, version: 1, status: 'needs_owner' });
    } else if (record.kind === 'command') {
      if (record.operation === 'resolve') {
        followups.set(record.result.id, record.result);
      } else {
        const handoff = record.result;
        handoffs.set(handoff.id, handoff);
        const duty = followups.get(handoff.eventId);
        if (duty) {
          const status = activeHandoff(handoff) ? 'needs_owner' : handoff.stage;
          followups.set(duty.id, {
            ...duty,
            version: handoff.version,
            status: status as FollowupView['status'],
          });
        }
      }
    }
  }
  return { followups, handoffs };
}

export class SupervisionService {
  private closed = false;
  private timer: NodeJS.Timeout | undefined;
  private readonly waking = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly bus: BusService,
    private readonly crew: SupervisionCrew,
    private readonly bridge?: SupervisorBridge,
    private readonly input?: CrewInputService,
  ) {}

  private authorize(
    caller: Caller,
    proof: string | undefined,
    operation: NativeOperation,
  ): SupervisorOrigin {
    if (this.closed || !this.bridge || proof === undefined || caller.tenantId !== DEFAULT_TENANT)
      throw supervisorForbidden();
    return this.bridge.verify(caller, proof, operation);
  }

  startOrigin(
    caller: Caller,
    mode: SupervisionMode | undefined,
    proof?: string,
  ): SupervisorOrigin | undefined {
    const origin = proof === undefined ? undefined : this.authorize(caller, proof, 'start');
    if (mode === 'off') return undefined;
    if (mode === 'required' && !origin) throw supervisorForbidden();
    return origin;
  }

  bind(run: CrewRun, origin: SupervisorOrigin): void {
    for (const record of this.store.listSupervisionRecords(run.tenantId, { origin })) {
      if (record.kind !== 'origin') continue;
      const boundRun = this.store.getCrewRun(run.tenantId, record.runId);
      if (boundRun && this.crew.hasUnknownDispatch(boundRun)) {
        if (this.input?.native) throw new InputError('CONFLICT', 'dispatch_unknown');
        conflict('inspect the original unknown crew dispatch before starting another run');
      }
    }
    if (!this.input?.native && !this.store.getActor(run.tenantId, origin.actorId)) {
      this.store.insertActor({
        id: origin.actorId,
        tenantId: run.tenantId,
        kind: 'agent',
        displayName: 'Postbox supervisor',
        createdAt: run.createdAt,
      });
    }
    this.store.appendSupervisionRecord({ kind: 'origin', key: run.id, runId: run.id, origin });
  }

  originFor(run: CrewRun): SupervisorOrigin | undefined {
    return this.store
      .listSupervisionRecords(run.tenantId, { runId: run.id })
      .find((record) => record.kind === 'origin')?.origin;
  }

  startView(run: CrewRun, mode?: SupervisionMode) {
    const current = this.store.getCrewRun(run.tenantId, run.id) ?? run;
    const started = { id: current.id, state: current.state, createdAt: current.createdAt };
    const initialDispatch = current.state === 'planning' && this.crew.initialDispatch?.(current);
    return this.originFor(run)
      ? {
          ...started,
          supervision: 'supervised' as const,
          ...(initialDispatch ? { initialDispatch } : {}),
        }
      : {
          ...started,
          supervision: 'unbound' as const,
          supervisionReason:
            mode === 'off' ? 'supervision_off' : 'trusted_native_origin_unavailable',
        };
  }

  /** Called in the same transaction as the review, outcome or link. */
  recordFollowup(run: CrewRun, task: Task, input: EventInput): FollowupEvent | undefined {
    const origin = this.originFor(run);
    if (!origin) return undefined;
    const event: FollowupEvent = {
      id: newId(),
      runId: run.id,
      taskId: task.id,
      attempt: task.attempt,
      createdAt: this.clock.now().toISOString(),
      ...input,
    };
    this.store.appendSupervisionRecord({
      kind: 'event',
      key: `${task.id}:${task.attempt}:${input.kind}:${input.triggerId}`,
      runId: run.id,
      origin,
      event,
    });
    // The event insert fences duplicate notices. The normal bus operation joins
    // this transaction, including both message and delivery.
    const body = {
      type: 'crew_supervisor_followup',
      runId: run.id,
      taskId: task.id,
      attempt: task.attempt,
      eventId: event.id,
    };
    if (this.input?.native) this.input.followup(run, origin, event.id, body);
    else {
      this.bus.send(origin, { destKind: 'actor', dest: origin.actorId, type: 'event', body });
      this.store.afterCommit(() => this.wake(origin));
    }
    return event;
  }

  query(caller: Caller, proof: string | undefined, body: unknown) {
    const input: SupervisionQueryInput = parse(SupervisionQuery, body);
    return this.store.transaction(() => {
      const origin = this.authorize(caller, proof, 'supervision-query');
      const records = this.store
        .listSupervisionRecords(caller.tenantId, { origin })
        .filter((record) => {
          if (!(origin as InputPrincipal).restricted) return true;
          const run = this.store.getCrewRun(caller.tenantId, record.runId);
          return !!run && !!this.input?.owns(run, origin as InputPrincipal);
        });
      const { followups, handoffs } = readState(records);
      const originRuns = records.flatMap((record) => {
        if (record.kind !== 'origin') return [];
        const run = this.store.getCrewRun(caller.tenantId, record.runId);
        const blockedMembers = run && this.input?.health.view(run);
        return run
          ? [
              {
                id: run.id,
                state: run.state,
                revision: this.store.getCrewRevision(run.tenantId, run.id),
                createdAt: run.createdAt,
                unknownDispatch: this.crew.hasUnknownDispatch(run),
                ...(blockedMembers?.length ? { blockedMembers } : {}),
              },
            ]
          : [];
      });
      const limit = input.limit ?? 50;
      const items = [
        ...[...followups.values()].map((item) => ({ cursor: `event:${item.id}`, followup: item })),
        ...[...handoffs.values()].map((item) => ({ cursor: `handoff:${item.id}`, handoff: item })),
        ...originRuns.map((item) => ({ cursor: `run:${item.id}`, run: item })),
      ].sort((a, b) => (a.cursor < b.cursor ? -1 : Number(a.cursor !== b.cursor)));
      const start =
        input.cursor === undefined
          ? 0
          : items.findIndex((item) => item.cursor === input.cursor) + 1;
      if (input.cursor !== undefined && start === 0)
        throw new PostboxError('INVALID_BODY', 'invalid supervision cursor');
      const page = items.slice(start, start + limit);
      return {
        followups: page.flatMap((item) => ('followup' in item ? [item.followup] : [])),
        handoffs: page.flatMap((item) => ('handoff' in item ? [item.handoff] : [])),
        runs: page.flatMap((item) => ('run' in item ? [item.run] : [])),
        cursor: start + limit < items.length ? page.at(-1)!.cursor : null,
      };
    });
  }

  private ownedRun(origin: SupervisorOrigin, runId: string): CrewRun {
    const run = this.store.getCrewRun(origin.tenantId, runId);
    if (!run) throw new PostboxError('NOT_FOUND', 'unknown crew run');
    const bound = this.originFor(run);
    if (!bound || supervisorOriginKey(bound) !== supervisorOriginKey(origin))
      throw supervisorForbidden();
    return run;
  }

  private replay(
    origin: SupervisorOrigin,
    operation: Command['operation'],
    input: Command['input'],
  ): Command | undefined {
    const record = this.store.getSupervisionCommand(origin, input.key);
    if (
      record &&
      (record.operation !== operation ||
        canonicalCrewPayload(record.input) !== canonicalCrewPayload(input))
    )
      conflict('supervision idempotency key already binds a different command');
    return record;
  }

  resolve(caller: Caller, proof: string | undefined, body: unknown): FollowupView {
    const input: ResolveFollowupInput = parse(ResolveFollowup, body);
    return this.store.transaction(() => {
      const origin = this.authorize(caller, proof, 'supervision-resolve');
      const run = this.ownedRun(origin, input.runId);
      const replay = this.replay(origin, 'resolve', input);
      if (replay?.operation === 'resolve') return replay.result;
      const { followups, handoffs } = readState(
        this.store.listSupervisionRecords(caller.tenantId, { origin }),
      );
      const duty = followups.get(input.eventId);
      if (!duty || duty.runId !== input.runId)
        throw new PostboxError('NOT_FOUND', 'unknown follow-up');
      if (duty.version !== input.expectedVersion) conflict('stale follow-up version');
      if (
        [...handoffs.values()].some(
          (h) => activeHandoff(h) && (h.eventId === duty.id || h.sourceEventId === duty.id),
        )
      )
        conflict('resolve the active handoff before disposing of its follow-up');
      if (duty.status !== 'needs_owner') conflict('follow-up already has a final disposition');
      const { disposition, reason, evidence } = input;
      const result: FollowupView = {
        ...duty,
        version: duty.version + 1,
        status: disposition === 'escalated' ? 'needs_owner' : disposition,
        disposition: { disposition, reason, evidence },
      };
      this.store.appendSupervisionRecord({
        kind: 'command',
        operation: 'resolve',
        key: input.key,
        runId: duty.runId,
        origin,
        input,
        result,
      });
      if (result.status !== 'needs_owner') this.input?.closeFollowup(run, result.id);
      return result;
    });
  }

  private revision(run: CrewRun, expected: number): void {
    if (this.store.getCrewRevision(run.tenantId, run.id) !== expected)
      conflict('stale crew revision');
  }

  private source(run: CrewRun, pin: LinkHandoffInput['producer']): Task {
    const task = this.store.getTask(run.tenantId, pin.taskId);
    const currentReview =
      task &&
      this.store
        .listReviewsForTask(task.id)
        .filter((review) => review.attempt === task.attempt)
        .at(-1);
    if (
      ['stopped', 'failed'].includes(run.state) ||
      this.crew.hasUnknownDispatch(run) ||
      task?.crewRunId !== run.id ||
      task.state !== 'completed' ||
      task.attempt !== pin.attempt ||
      currentReview?.id !== pin.reviewId ||
      currentReview.decision !== 'SHIP'
    )
      conflict('producer no longer has the pinned current SHIP');
    return task;
  }

  private consumer(run: CrewRun, pin: LinkHandoffInput['consumer']): Task {
    const task = this.store.getTask(run.tenantId, pin.taskId);
    if (!task || task.crewRunId !== run.id)
      throw new PostboxError('NOT_FOUND', 'unknown consumer task');
    if (task.attempt !== pin.attempt) conflict('stale consumer attempt');
    this.crew.validateParked(run, task);
    return task;
  }

  link(caller: Caller, proof: string | undefined, body: unknown): HandoffView {
    const input: LinkHandoffInput = parse(LinkHandoff, body);
    return this.store.transaction(() => {
      const origin = this.authorize(caller, proof, 'supervision-link');
      const producerRun = this.ownedRun(origin, input.producer.runId);
      const consumerRun = this.ownedRun(origin, input.consumer.runId);
      const replay = this.replay(origin, 'link', input);
      if (replay?.operation === 'link') return replay.result;
      if (producerRun.id === consumerRun.id)
        conflict('handoff requires separate producer and consumer runs');
      this.revision(producerRun, input.expectedProducerRevision);
      this.revision(consumerRun, input.expectedConsumerRevision);
      this.source(producerRun, input.producer);
      const task = this.consumer(consumerRun, input.consumer);
      const duty = readState(
        this.store.listSupervisionRecords(caller.tenantId, { runId: producerRun.id }),
      ).followups.get(input.sourceEventId);
      if (
        !duty ||
        duty.kind !== 'ship' ||
        duty.taskId !== input.producer.taskId ||
        duty.attempt !== input.producer.attempt ||
        duty.triggerId !== input.producer.reviewId
      )
        conflict('source follow-up does not match the pinned SHIP');
      if (duty.version !== input.expectedSourceEventVersion)
        conflict('stale source follow-up version');
      if (this.hasActiveHandoff(consumerRun, task.id))
        conflict('consumer already has an active handoff');
      const id = newId();
      const event = this.recordFollowup(consumerRun, task, {
        kind: 'handoff',
        triggerId: id,
        evidence: [duty.id, ...input.artifact.reviewEvidence],
        nextDuty:
          'Publish the pinned reviewed artifact under existing authority, verify the exact consumer workspace and checks, then continue the parked task.',
      })!;
      const { producer, consumer, artifact, sourceEventId, expectedSourceEventVersion } = input;
      const result: HandoffView = {
        id,
        eventId: event.id,
        version: 1,
        stage: 'open',
        producer,
        consumer,
        artifact,
        sourceEventId,
        expectedSourceEventVersion,
      };
      this.store.appendSupervisionRecord({
        kind: 'command',
        operation: 'link',
        key: input.key,
        runId: consumerRun.id,
        origin,
        input,
        result,
      });
      return result;
    });
  }

  advance(caller: Caller, proof: string | undefined, body: unknown): HandoffView {
    const input: AdvanceHandoffInput = parse(AdvanceHandoff, body);
    return this.store.transaction(() => {
      const origin = this.authorize(caller, proof, 'supervision-advance');
      const run = this.ownedRun(origin, input.consumerRunId);
      const replay = this.replay(origin, 'advance', input);
      if (replay?.operation === 'advance') return replay.result;
      const handoff = readState(
        this.store.listSupervisionRecords(caller.tenantId, { runId: run.id }),
      ).handoffs.get(input.handoffId);
      if (!handoff) throw new PostboxError('NOT_FOUND', 'unknown handoff');
      if (handoff.version !== input.expectedVersion) conflict('stale handoff version');
      if (
        !activeHandoff(handoff) ||
        (handoff.stage === 'escalated' && input.action !== 'cancelled')
      )
        conflict('handoff does not accept this transition');
      const result: HandoffView = { ...handoff, version: handoff.version + 1, stage: input.action };
      const { reason, evidence } = input;
      if (input.action === 'escalated' || input.action === 'cancelled') {
        result.disposition = { reason, evidence };
      } else {
        this.source(this.ownedRun(origin, handoff.producer.runId), handoff.producer);
        const task = this.consumer(run, handoff.consumer);
        if (input.action === 'published') {
          if (handoff.stage !== 'open' || input.patchDigest !== handoff.artifact.patchDigest)
            conflict('publication must match the open handoff artifact');
          result.publication = {
            receiptId: newId(),
            publishedCommit: input.publishedCommit,
            patchDigest: input.patchDigest,
            reason,
            evidence,
          };
        } else if (input.action === 'verified') {
          const publication = handoff.publication;
          if (
            handoff.stage !== 'published' ||
            publication?.receiptId !== input.publicationReceiptId ||
            publication.publishedCommit !== input.publishedCommit ||
            input.patchDigest !== handoff.artifact.patchDigest ||
            input.consumerWorkspace !== handoff.artifact.consumerWorkspace
          )
            conflict('verification must match the exact publication and consumer workspace');
          const {
            publicationReceiptId,
            publishedCommit,
            patchDigest,
            consumerWorkspace,
            consumerCommit,
            guidance,
            checks,
          } = input;
          result.verification = {
            receiptId: newId(),
            publicationReceiptId,
            publishedCommit,
            patchDigest,
            consumerWorkspace,
            consumerCommit,
            guidance,
            checks,
            reason,
            evidence,
          };
        } else {
          if (handoff.stage !== 'verified' || !handoff.verification)
            conflict('handoff is not verified');
          this.revision(run, input.expectedConsumerRevision);
          result.continuation = this.crew.continueTask(caller, run, task, handoff);
        }
      }
      this.store.appendSupervisionRecord({
        kind: 'command',
        operation: 'advance',
        key: input.key,
        runId: run.id,
        origin,
        input,
        result,
      });
      return result;
    });
  }

  hasActiveHandoff(run: CrewRun, taskId?: string, except?: string): boolean {
    const { handoffs } = readState(
      this.store.listSupervisionRecords(run.tenantId, { runId: run.id }),
    );
    return [...handoffs.values()].some(
      (handoff) =>
        activeHandoff(handoff) &&
        handoff.id !== except &&
        (taskId === undefined || handoff.consumer.taskId === taskId),
    );
  }

  /** An embedded grant cannot bypass an unresolved owned duty for this task. */
  hasUnsettledContinuation(run: CrewRun, taskId: string): boolean {
    const { followups } = readState(
      this.store.listSupervisionRecords(run.tenantId, { runId: run.id }),
    );
    return (
      this.hasActiveHandoff(run) ||
      [...followups.values()].some(
        (duty) => duty.taskId === taskId && duty.status === 'needs_owner' && duty.kind !== 'ship',
      )
    );
  }

  continuedTask(task: Task): HandoffView | undefined {
    const record = this.store
      .listSupervisionRecords(task.tenantId, { runId: task.crewRunId })
      .findLast(
        (record) =>
          record.kind === 'command' &&
          record.operation === 'advance' &&
          record.result.stage === 'continued' &&
          record.result.consumer.taskId === task.id &&
          record.result.continuation!.attempt <= task.attempt,
      );
    return record?.kind === 'command' && record.operation === 'advance' ? record.result : undefined;
  }

  private wake(origin: SupervisorOrigin): void {
    const bridge = this.bridge;
    if (this.closed || !bridge) return;
    const key = supervisorOriginKey(origin);
    if (this.waking.has(key)) return;
    this.waking.add(key);
    void Promise.resolve()
      .then(() => {
        if (this.closed || !isSupervisorOperator(this.store, origin)) return;
        return bridge.wake(
          origin.threadId,
          'Postbox has unresolved follow-up for your crew. Use postbox_supervision to inspect and act on your owned duties. Inspect any unknown launch before retrying or starting a replacement.',
        );
      })
      .catch(() => {
        if (!this.closed) logger.warn('supervisor wake failed; durable follow-up retained');
      })
      .finally(() => {
        this.waking.delete(key);
      });
  }

  reconcileNativeFollowups(run: CrewRun) {
    const origin = this.originFor(run);
    if (!this.input?.native || !origin) return;
    const { followups } = readState(
      this.store.listSupervisionRecords(run.tenantId, { runId: run.id }),
    );
    for (const event of followups.values()) {
      if (event.status === 'needs_owner') this.input.followup(run, origin, event.id);
      else this.input.closeFollowup(run, event.id);
    }
  }

  startMaintenance(): void {
    if (this.input?.native) {
      this.input.delivery.start();
      return;
    }
    if (this.closed || !this.bridge || this.timer) return;
    const tick = () => {
      if (this.closed) return;
      try {
        const page = this.store.transaction(() => {
          const previous = this.store.getSupervisionCursor();
          const cursor =
            previous && previous.after < previous.through
              ? previous
              : { after: 0, through: this.store.supervisionOriginUpperBound() };
          const page = this.store.listSupervisionOrigins(cursor, 100);
          this.store.setSupervisionCursor({
            after: page.length === 100 ? page.at(-1)!.sequence : cursor.through,
            through: cursor.through,
          });
          return page;
        });
        for (const { origin } of page) {
          if (this.closed) return;
          try {
            const { followups } = readState(
              this.store.listSupervisionRecords(origin.tenantId, { origin }),
            );
            if ([...followups.values()].some((duty) => duty.status === 'needs_owner'))
              this.wake(origin);
          } catch {
            logger.warn('supervisor maintenance could not inspect an origin');
          }
        }
      } catch {
        logger.warn('supervisor maintenance could not read its page');
      }
    };
    this.timer = setInterval(tick, 60_000);
    this.timer.unref();
    tick();
  }

  stopMaintenance(): void {
    this.input?.delivery.stop();
    this.closed = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
