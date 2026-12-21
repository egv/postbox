import { createHmac, randomBytes } from 'node:crypto';
import {
  InputError,
  isInputId,
  neutralInputActor,
  validateInput,
  validInputReceipt,
} from '../contracts/crew-input';
import type { Clock } from '../domain/clock';
import type {
  Binding,
  Diagnosis,
  Duty,
  InputAudience,
  InputFilter,
  InputKind,
  InputOperation,
  InputScope,
  InputWrite,
  NativeOperation,
  NoticeRecord,
  QuestionRecord,
} from '../domain/crew-input';
import { recordOwnerDecision } from '../domain/decisions';
import { newId } from '../domain/ids';
import { supervisorOriginKey, type SupervisorOrigin } from '../domain/supervision';
import {
  DEFAULT_TENANT,
  type Caller,
  type CrewMember,
  type CrewRun,
  type Task,
} from '../domain/types';
import { canonicalCrewPayload, type Store } from '../store/store';
import {
  hasPriorInputBinding,
  type InputPrincipal,
  type NativeInputBridge,
} from './input-authority';
import { InputDelivery, type Eligibility } from './input-delivery';
import { MemberHealth } from './member-health';

type Query = { runId?: string; itemId?: string; limit?: number; cursor?: string };
type Command = { runId: string; key: string; expectedRevision: number };
type ItemCommand = Command & { itemId: string; expectedVersion: number };
type Ask = Command & {
  scope: InputScope;
  category: 'technical' | 'owner_decision';
  question: string;
  references: string[];
};
type Reply = ItemCommand & {
  disposition: 'guidance' | 'declined';
  text: string;
  evidence: string[];
};
type Ack = ItemCommand & { replyId: string };
type Continue = Ack & { ackId: string };
type Defer = ItemCommand & { reason: string; action?: 'defer' | 'rearm' | 'dismiss' };
export type InputProofs = { owner?: string; member?: string };

interface CrewGuards {
  original(run: CrewRun): SupervisorOrigin | undefined;
  unknown(run: CrewRun): boolean;
  writerUncertain(run: CrewRun): boolean;
  coordination(run: CrewRun, task: Task): boolean;
  awaitingReview(task: Task): boolean;
  observe(run: CrewRun): boolean;
  publish(): void;
  maintenance(): void;
}

export const terminalInputRun = (run: CrewRun) => ['stopped', 'failed', 'done'].includes(run.state);
const live = (member: CrewMember) => ['active', 'spawning'].includes(member.state);
const closedQuestion = (record: QuestionRecord) =>
  ['settled', 'terminated', 'superseded'].includes(record.question.state);
const conflict = (detail: string): never => {
  throw new InputError('CONFLICT', detail);
};
const deny = (): never => {
  throw new InputError('FORBIDDEN');
};
const missing = (): never => {
  throw new InputError('NOT_FOUND');
};
const scopeKey = (scope: InputScope) =>
  scope.phase === 'planning' ? 'planning' : JSON.stringify([scope.taskId, scope.attempt]);
const nextAction = {
  planning: 'submit_plan',
  worker: 'report_outcome',
  reviewer: 'submit_review',
} as const;

export class CrewInputService {
  readonly delivery: InputDelivery;
  readonly health: MemberHealth;
  private readonly cursors: string;

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    bus: ConstructorParameters<typeof InputDelivery>[2],
    private readonly guards: CrewGuards,
    private readonly bridge?: NativeInputBridge,
  ) {
    this.cursors = bridge
      ? store.transaction(() => {
          const key = {
            kind: 'cursorKey' as const,
            tenantId: DEFAULT_TENANT,
            runId: '',
            key: 'input-query',
          };
          const existing = store.input(key.kind, key.tenantId, key.runId, key.key)?.value.signer;
          if (existing) return existing;
          const signer = randomBytes(32).toString('base64url');
          store.saveInput({ ...key, value: { signer } });
          return signer;
        })
      : randomBytes(32).toString('base64url');
    this.delivery = new InputDelivery(
      store,
      clock,
      bus,
      bridge,
      (run, duty) => this.dutyEligibility(run, duty),
      () => this.guards.maintenance(),
    );
    this.health = new MemberHealth(store, clock, this.delivery, bridge, guards.publish);
  }

  get native() {
    return !!this.bridge;
  }

  private save<K extends InputKind>(
    run: CrewRun,
    kind: K,
    key: string,
    value: InputWrite<K>['value'],
    index?: string,
    memberIndex?: string,
  ) {
    this.store.saveInput({
      kind,
      key,
      value,
      index,
      memberIndex,
      tenantId: run.tenantId,
      runId: run.id,
    });
  }

  private get<K extends InputKind>(run: CrewRun, kind: K, key: string) {
    return this.store.input(kind, run.tenantId, run.id, key)?.value;
  }

  private audit(run: CrewRun, actorId: string, operation: string, itemId?: string) {
    this.save(run, 'audit', newId(), {
      actorId,
      operation,
      at: this.clock.now().toISOString(),
      itemId,
    });
  }

  binding(run: CrewRun): Binding | undefined {
    const entry = this.get(run, 'binding', 'owner');
    if (entry) return entry;
    const origin = this.guards.original(run);
    return origin && { type: 'original', origin, alias: '', native: false };
  }

  private routeBinding(run: CrewRun, binding: Binding): Binding {
    if (binding.alias) return binding;
    const routed = { ...binding, alias: this.delivery.alias(run.tenantId) };
    this.save(run, 'binding', 'owner', routed, supervisorOriginKey(binding.origin));
    return routed;
  }

  bindOriginal(run: CrewRun, origin: SupervisorOrigin) {
    this.bind(run, origin, 'original');
    this.audit(run, origin.actorId, 'start');
  }

  private bind(run: CrewRun, origin: SupervisorOrigin, type: Binding['type']) {
    this.routeBinding(run, { type, origin, alias: '', native: type === 'original' });
    this.store.saveInput({
      kind: 'thread',
      tenantId: run.tenantId,
      runId: '',
      key: origin.threadId,
      value: { owner: true },
    });
  }

  verify(
    caller: Caller,
    proof: string | undefined,
    audience: InputAudience,
    operation: NativeOperation,
  ) {
    return this.bridge?.authorize(caller, proof, audience, operation) ?? deny();
  }

  identifyNativeMember(context: Parameters<NativeInputBridge['identifiedMember']>[0]) {
    return this.bridge?.identifiedMember(context) ?? deny();
  }

  startSignal(caller: Caller, proof: string) {
    return this.bridge?.signal(caller, proof, 'start') ?? deny();
  }

  owns(run: CrewRun, principal: InputPrincipal) {
    const binding = this.binding(run);
    if (!binding || supervisorOriginKey(binding.origin) !== supervisorOriginKey(principal))
      return false;
    return !principal.restricted || hasPriorInputBinding(this.store, principal, run.id);
  }

  private requireRun(caller: Caller, runId: string): CrewRun {
    return this.store.getCrewRun(caller.tenantId, runId) ?? missing();
  }

  private getQuestion(run: CrewRun, itemId: string) {
    return this.get(run, 'question', itemId);
  }

  private questions(run: CrewRun) {
    return this.store.listInput('question', { tenantId: run.tenantId, runId: run.id });
  }

  private phase(run: CrewRun, scope: InputScope) {
    const ref = this.get(run, 'phase', scopeKey(scope));
    return ref && this.getQuestion(run, ref.questionId);
  }

  private saveQuestion(run: CrewRun, record: QuestionRecord) {
    const binding = this.binding(run)!;
    this.save(
      run,
      'question',
      record.question.itemId,
      record,
      supervisorOriginKey(binding.origin),
      closedQuestion(record) ? undefined : record.question.askerActorId,
    );
  }

  private currentMember(run: CrewRun, actorId: string, scope: InputScope): CrewMember | undefined {
    const member = this.store.getCrewMember(run.tenantId, actorId);
    if (
      !member ||
      member.crewRunId !== run.id ||
      !member.bbThreadId ||
      !live(member) ||
      terminalInputRun(run)
    )
      return;
    const identity = this.store.input('thread', run.tenantId, '', member.bbThreadId)?.value;
    if (!identity || identity.quarantined || identity.memberId !== member.id) return;
    if (scope.phase === 'planning')
      return member.role === 'planner' &&
        run.state === 'planning' &&
        this.store.listTasks(run.id).length === 0
        ? member
        : undefined;
    const task = this.store.getTask(run.tenantId, scope.taskId);
    if (!task || task.crewRunId !== run.id || task.attempt !== scope.attempt) return;
    const role = run.config.roles?.find((entry) => entry.key === member.role)?.kind ?? member.role;
    if (scope.phase === 'worker')
      return role === 'worker' &&
        member.role === (task.role ?? 'worker') &&
        task.state === 'claimed' &&
        task.claimedBy === actorId
        ? member
        : undefined;
    return role === 'reviewer' && task.claimedBy !== actorId && this.guards.awaitingReview(task)
      ? member
      : undefined;
  }

  private recipient(run: CrewRun, record: QuestionRecord) {
    const { askerActorId, scope } = record.question;
    const member = this.currentMember(run, askerActorId, scope);
    if (!member || member.bbThreadId !== record.threadId) return;
    if (
      scope.phase === 'reviewer' &&
      this.store.getTask(run.tenantId, scope.taskId)?.claimedBy !== record.completionActor
    )
      return;
    return member;
  }

  private projected(run: CrewRun, record: QuestionRecord): QuestionRecord {
    if (record.question.state === 'settled' || record.question.state === 'terminated')
      return record;
    if (terminalInputRun(run))
      return {
        ...record,
        question: {
          ...record.question,
          state: 'terminated',
          holdActive: false,
          recipient: 'unavailable',
        },
      };
    if (!this.recipient(run, record)) {
      const scope = record.question.scope;
      const task =
        scope.phase === 'planning' ? undefined : this.store.getTask(run.tenantId, scope.taskId);
      const open =
        scope.phase === 'planning' ? run.state === 'planning' : task?.attempt === scope.attempt;
      return {
        ...record,
        question: {
          ...record.question,
          state: 'superseded',
          holdActive: open,
          recipient: 'unavailable',
        },
      };
    }
    return record;
  }

  private publicQuestion(run: CrewRun, record: QuestionRecord) {
    const value = this.projected(run, record);
    const delivery = Object.fromEntries(
      Object.entries(value.duties).map(([kind, duty]) => [kind, this.delivery.status(run, duty)]),
    );
    return { ...value.question, delivery };
  }

  private publicNotice(run: CrewRun, notice: NoticeRecord) {
    return {
      kind: 'notice',
      itemId: notice.id,
      runId: run.id,
      version: notice.version,
      diagnosis: notice.diagnosis,
      ...(notice.roleKey && isInputId(notice.roleKey) ? { roleKey: notice.roleKey } : {}),
      state: notice.closedAt ? 'closed' : 'open',
      createdAt: notice.openedAt,
      updatedAt: notice.updatedAt,
      delivery:
        notice.closedAt && !notice.duty
          ? { state: 'closed', attempts: 0, rearmed: false, nextDue: null }
          : this.delivery.status(run, notice.duty),
      ...(!notice.closedAt && notice.duty?.deferredUntil
        ? { deferredUntil: new Date(notice.duty.deferredUntil).toISOString() }
        : {}),
    };
  }

  call(operation: InputOperation, caller: Caller, proofs: InputProofs, body: unknown) {
    validateInput(operation, body);
    if (proofs.owner !== undefined && proofs.member !== undefined) deny();
    const memberOperation =
      ['ask', 'ack-reply', 'continue'].includes(operation) ||
      (operation === 'query' && proofs.member !== undefined);
    const audience = memberOperation ? 'member' : 'owner';
    return this.store.transaction(() => {
      const principal = this.verify(caller, proofs[audience], audience, operation);
      if (operation === 'query') return this.query(principal, body as Query);
      if (operation === 'adopt') return this.adopt(principal, proofs.owner, body as Command);
      return this.mutate(operation, principal, body as ItemCommand);
    });
  }

  private cursorSignature(filter: string, fields: string) {
    return createHmac('sha256', this.cursors).update(filter).update(fields).digest('base64url');
  }

  private query(principal: InputPrincipal, input: Query) {
    if (principal.audience === 'member' && !input.runId) throw new InputError('INVALID_BODY');
    if (principal.restricted && !input.runId) deny();
    const run = input.runId ? this.requireRun(principal, input.runId) : undefined;
    if (run && principal.audience === 'owner' && !this.owns(run, principal)) missing();
    if (
      run &&
      principal.audience === 'member' &&
      this.store.getCrewMember(principal.tenantId, principal.actorId)?.crewRunId !== run.id
    )
      missing();
    const revision = (itemRun: CrewRun) => this.store.getCrewRevision(itemRun.tenantId, itemRun.id);
    const questionResult = (itemRun: CrewRun, question: QuestionRecord) => ({
      revision: revision(itemRun),
      item: this.publicQuestion(itemRun, question),
    });
    const noticeResult = (itemRun: CrewRun, notice: NoticeRecord) => ({
      revision: revision(itemRun),
      item: this.publicNotice(itemRun, notice),
    });
    const visible = (itemRun: CrewRun, record: QuestionRecord) =>
      principal.audience === 'owner'
        ? this.owns(itemRun, principal)
        : principal.actorId === record.question.askerActorId &&
          !closedQuestion(record) &&
          !!this.recipient(itemRun, record);
    if (input.itemId && run) {
      const record = this.getQuestion(run, input.itemId);
      if (record && visible(run, record))
        return { items: [questionResult(run, record)], nextCursor: null };
      const notice = principal.audience === 'owner' && this.get(run, 'notice', input.itemId);
      if (notice) return { items: [noticeResult(run, notice)], nextCursor: null };
      missing();
    }
    const filter = JSON.stringify([
      principal.audience,
      supervisorOriginKey(principal),
      input.runId,
    ]);
    let after = 0;
    let through = this.store.inputHighWater();
    if (input.cursor) {
      const match = /^(\d+)\.(\d+)\.([A-Za-z0-9_-]{43})$/.exec(input.cursor);
      if (!match || this.cursorSignature(filter, `${match[1]}.${match[2]}`) !== match[3])
        throw new InputError('INVALID_BODY', 'invalid_cursor');
      after = Number(match[1]);
      through = Number(match[2]);
    }
    const limit = input.limit ?? 20;
    const owner = principal.audience === 'owner';
    const search: InputFilter = {
      tenantId: principal.tenantId,
      runId: input.runId,
      through,
      after,
      limit: limit + 1,
      ...(owner ? { index: supervisorOriginKey(principal) } : { memberIndex: principal.actorId }),
    };
    const matches: Array<{
      sequence: number;
      receipt: ReturnType<typeof questionResult> | ReturnType<typeof noticeResult>;
    }> = [];
    for (const row of this.store.listInput('question', search)) {
      const itemRun = this.store.getCrewRun(row.tenantId, row.runId);
      if (itemRun && visible(itemRun, row.value))
        matches.push({ sequence: row.sequence, receipt: questionResult(itemRun, row.value) });
    }
    if (owner)
      for (const row of this.store.listInput('notice', search)) {
        const itemRun = this.store.getCrewRun(row.tenantId, row.runId);
        if (itemRun && this.owns(itemRun, principal))
          matches.push({ sequence: row.sequence, receipt: noticeResult(itemRun, row.value) });
      }
    matches.sort((a, b) => a.sequence - b.sequence);
    const items = matches.slice(0, limit).map(({ receipt }) => receipt);
    const fields = `${matches[limit - 1]?.sequence}.${through}`;
    return {
      items,
      nextCursor:
        matches.length > limit ? `${fields}.${this.cursorSignature(filter, fields)}` : null,
    };
  }

  private replay(run: CrewRun, actor: string, operation: InputOperation, input: Command) {
    const previous = this.get(run, 'command', JSON.stringify([actor, input.key]));
    if (!previous) return undefined;
    if (previous.operation !== operation || previous.payload !== canonicalCrewPayload(input))
      conflict('key_reuse');
    return previous.result;
  }

  private checkRevision(run: CrewRun, input: Command) {
    if (this.store.getCrewRevision(run.tenantId, run.id) !== input.expectedRevision)
      conflict('revision_changed');
  }

  private commit(
    run: CrewRun,
    actor: string,
    operation: InputOperation,
    input: Command,
    item: () => unknown,
  ) {
    this.store.updateCrewRun(run);
    const revision = this.store.getCrewRevision(run.tenantId, run.id);
    const data =
      operation === 'adopt'
        ? { runId: run.id, binding: 'adopted', revision }
        : { revision, item: item() };
    if (!validInputReceipt(operation, data)) throw new InputError('INTERNAL');
    this.save(run, 'command', JSON.stringify([actor, input.key]), {
      operation,
      payload: canonicalCrewPayload(input),
      result: data,
    });
    this.store.afterCommit(() => this.guards.publish());
    return data;
  }

  private adopt(principal: InputPrincipal, proof: string | undefined, input: Command) {
    const run = this.requireRun(principal, input.runId);
    if (
      run.workingContext.bbProject !== principal.projectId ||
      !this.bridge?.adoptionGranted({
        tenantId: run.tenantId,
        runId: run.id,
        projectId: principal.projectId,
        threadId: principal.threadId,
      })
    )
      deny();
    this.verify(principal, proof, 'owner', 'adopt');
    const binding = this.binding(run);
    if (terminalInputRun(run)) conflict('run_terminal');
    if (binding) {
      if (binding.type !== 'adopted' || !this.owns(run, principal)) conflict('already_bound');
      const replay = this.replay(run, principal.actorId, 'adopt', input);
      if (replay) return replay;
      conflict('already_bound');
    }
    this.checkRevision(run, input);
    this.bind(run, principal, 'adopted');
    this.audit(run, principal.actorId, 'adopt');
    return this.commit(run, principal.actorId, 'adopt', input, () => undefined);
  }

  private mutate(
    operation: Exclude<InputOperation, 'query' | 'adopt'>,
    principal: InputPrincipal,
    input: ItemCommand,
  ) {
    const run = this.requireRun(principal, input.runId);
    const actor = principal.actorId;
    const binding = this.binding(run);
    const record = operation === 'ask' ? undefined : this.getQuestion(run, input.itemId);
    const notice =
      operation === 'defer' && !record ? this.get(run, 'notice', input.itemId) : undefined;
    if (!binding) deny();
    if (principal.audience === 'owner' && (!this.owns(run, principal) || (!record && !notice)))
      missing();
    if (operation === 'ask') {
      const { scope } = input as unknown as Ask;
      if (scope.phase !== 'planning' && !isInputId(scope.taskId))
        throw new InputError('INVALID_BODY', 'task_identity_unsupported');
    }
    if (principal.audience === 'member') {
      const scope = operation === 'ask' ? (input as unknown as Ask).scope : record?.question.scope;
      const member = scope && this.currentMember(run, actor, scope);
      if (
        !member ||
        member.bbThreadId !== principal.threadId ||
        (operation !== 'ask' &&
          (!record ||
            record.question.askerActorId !== actor ||
            closedQuestion(record) ||
            !this.recipient(run, record)))
      )
        deny();
    }
    if (operation === 'reply' && record && !this.recipient(run, record)) conflict('scope_changed');
    const replay = this.replay(run, actor, operation, input);
    if (replay) {
      if (operation === 'ask') {
        const receipt = replay as { item: { itemId: string } };
        const original = this.getQuestion(run, receipt.item.itemId);
        if (!original || closedQuestion(original) || !this.recipient(run, original)) deny();
      }
      return replay;
    }
    this.checkRevision(run, input);
    if (operation === 'ask') {
      const asked = this.ask(
        run,
        principal,
        input as unknown as Ask,
        this.routeBinding(run, binding!),
      );
      return this.commit(run, actor, operation, input, () => this.publicQuestion(run, asked));
    }
    if (notice) {
      if (notice.version !== input.expectedVersion) conflict('version_changed');
      if (notice.closedAt) conflict('scope_changed');
      const command = input as Defer;
      const now = this.clock.now().toISOString();
      if (command.action === 'dismiss') {
        this.delivery.close(run, notice.duty);
        notice.closedAt = now;
        this.audit(run, actor, 'dismiss', notice.id);
      } else {
        if (this.silentDiagnostics(run)) conflict('scope_changed');
        notice.duty = this.deferDuty(run, notice.duty, command);
      }
      notice.version += 1;
      notice.updatedAt = now;
      // 'open' tracks the observed predicate, not whether the owner dismissed
      // its notification. Losing it here turns every snooze into a fresh wake.
      this.save(run, 'notice', notice.id, notice, supervisorOriginKey(binding!.origin), 'open');
      return this.commit(run, actor, operation, input, () => this.publicNotice(run, notice));
    }
    if (!record) return missing();
    const question = record.question;
    if (question.version !== input.expectedVersion) conflict('version_changed');
    if (closedQuestion(this.projected(run, record))) conflict('scope_changed');
    const now = this.clock.now().toISOString();
    switch (operation) {
      case 'reply': {
        if (question.state === 'continued') conflict('scope_changed');
        const { disposition, text, evidence } = input as Reply;
        this.delivery.close(run, record.duties.question);
        this.delivery.close(run, record.duties.answer);
        this.delivery.close(run, record.duties.continuation);
        delete record.duties.continuation;
        delete question.ackId;
        delete question.deferredUntil;
        question.state = 'reply_pending_ack';
        const replyId = newId();
        question.reply = { replyId, disposition, text, evidence, createdAt: now };
        if (disposition === 'guidance') {
          const scope = question.scope.phase === 'planning' ? undefined : question.scope;
          this.store.appendTaskDecisions(run.tenantId, [
            recordOwnerDecision(
              {
                id: replyId,
                tenantId: run.tenantId,
                crewRunId: run.id,
                taskId: scope?.taskId ?? null,
                attempt: scope?.attempt,
                decidedBy: actor,
                createdAt: now,
              },
              { question: question.question, choice: text, rationale: evidence.join('\n') },
            ),
          ]);
        }
        this.saveQuestion(run, record);
        record.duties.answer = this.delivery.create(
          run,
          'answer',
          record.threadId,
          record.memberAlias,
          question.itemId,
          question.askerActorId,
        );
        break;
      }
      case 'ack-reply':
        if (question.reply?.replyId !== (input as Ack).replyId) conflict('reply_changed');
        if (question.ackId) conflict('duplicate_ack');
        if (question.state !== 'reply_pending_ack') conflict('scope_changed');
        this.delivery.close(run, record.duties.answer);
        question.ackId = newId();
        question.state = 'reply_acknowledged';
        this.saveQuestion(run, record);
        if (question.reply?.disposition === 'guidance')
          record.duties.continuation = this.delivery.create(
            run,
            'continuation',
            record.threadId,
            record.memberAlias,
            question.itemId,
            question.askerActorId,
          );
        break;
      case 'continue':
        if (question.reply?.replyId !== (input as Continue).replyId) conflict('reply_changed');
        if (question.ackId !== (input as Continue).ackId || question.state !== 'reply_acknowledged')
          conflict('scope_changed');
        if (question.reply?.disposition !== 'guidance') conflict('declined');
        this.workGuard(run, question.scope);
        question.continuationId = newId();
        question.nextAction = nextAction[question.scope.phase];
        question.state = 'continued';
        question.holdActive = false;
        this.delivery.close(run, record.duties.continuation);
        break;
      case 'defer': {
        const kind =
          question.state === 'waiting_owner'
            ? 'question'
            : question.state === 'reply_pending_ack'
              ? 'answer'
              : 'continuation';
        const command = input as Defer;
        if (command.action === 'dismiss' || (command.action !== 'rearm' && kind !== 'question'))
          conflict('scope_changed');
        record.duties[kind] = this.deferDuty(run, record.duties[kind], command);
        if (command.action !== 'rearm')
          question.deferredUntil = new Date(record.duties[kind]!.deferredUntil!).toISOString();
        break;
      }
    }
    question.version += 1;
    question.updatedAt = now;
    this.saveQuestion(run, record);
    this.audit(run, actor, operation, question.itemId);
    return this.commit(run, actor, operation, input, () => this.publicQuestion(run, record));
  }

  private deferDuty(run: CrewRun, reference: Duty | undefined, command: Defer): Duty {
    if (!reference) return conflict('delivery_not_rearmable');
    const duty = this.delivery.current(run, reference);
    if (command.action === 'rearm') {
      if (duty.rearmed || this.delivery.status(run, duty).state !== 'exhausted')
        conflict('delivery_not_rearmable');
      duty.rearmed = true;
      duty.blocked = false;
      delete duty.deferredUntil;
      duty.nextDue = this.clock.now().getTime();
    } else {
      duty.deferredUntil = this.clock.now().getTime() + 86_400_000;
    }
    this.delivery.save(run, duty);
    if (command.action === 'rearm') this.delivery.request(run, duty);
    return duty;
  }

  private ask(run: CrewRun, principal: InputPrincipal, input: Ask, binding: Binding) {
    this.workGuard(run, input.scope);
    const existing = this.phase(run, input.scope);
    if (existing) {
      const { question } = this.projected(run, existing);
      if (question.holdActive) conflict('existing_hold');
      if (question.state === 'continued') this.invalidate(run, existing, 'superseded', false);
    }
    const member = this.currentMember(run, principal.actorId, input.scope)!;
    if (!isInputId(member.role)) throw new InputError('INVALID_BODY');
    const now = this.clock.now().toISOString();
    let alias = this.get(run, 'memberRoute', member.id)?.alias;
    if (!alias) {
      alias = this.delivery.alias(run.tenantId);
      this.save(run, 'memberRoute', member.id, { alias });
    }
    const question: QuestionRecord['question'] = {
      kind: 'question',
      itemId: newId(),
      runId: run.id,
      version: 1,
      scope: input.scope,
      askerActorId: member.id,
      roleKey: member.role,
      category: input.category,
      question: input.question,
      references: input.references,
      state: 'waiting_owner',
      recipient: 'current',
      holdActive: true,
      createdAt: now,
      updatedAt: now,
    };
    const record: QuestionRecord = {
      question,
      threadId: principal.threadId,
      memberAlias: alias,
      duties: {},
      ...(input.scope.phase === 'reviewer'
        ? {
            completionActor:
              this.store.getTask(run.tenantId, input.scope.taskId)?.claimedBy ?? undefined,
          }
        : {}),
    };
    this.saveQuestion(run, record);
    this.save(run, 'phase', scopeKey(input.scope), { questionId: question.itemId });
    record.duties.question = this.delivery.create(
      run,
      'question',
      binding.origin.threadId,
      binding.alias,
      question.itemId,
    );
    this.saveQuestion(run, record);
    this.closeJoin(run, member.id);
    this.audit(run, principal.actorId, 'ask', question.itemId);
    return record;
  }

  private workGuard(run: CrewRun, scope: InputScope) {
    if (terminalInputRun(run)) conflict('run_terminal');
    if (this.manual(run) || run.state === 'paused') conflict('manual_pause');
    if (this.guards.unknown(run)) conflict('dispatch_unknown');
    if (this.guards.writerUncertain(run)) conflict('writer_uncertain');
    if (scope.phase === 'planning') {
      if (run.state !== 'planning') conflict('scope_changed');
      return;
    }
    const task = this.store.getTask(run.tenantId, scope.taskId);
    if (!task || task.crewRunId !== run.id || task.attempt !== scope.attempt)
      return conflict('scope_changed');
    if (this.guards.coordination(run, task)) conflict('coordination_hold');
    if (
      scope.phase === 'worker'
        ? run.state !== 'executing'
        : !['executing', 'reviewing'].includes(run.state)
    )
      conflict('scope_changed');
  }

  manual(run: CrewRun) {
    return this.get(run, 'manual', 'intent')?.paused ?? false;
  }

  planningProtected(run: CrewRun) {
    return this.binding(run)?.native || !!this.phase(run, { phase: 'planning' });
  }

  verifyControl(
    caller: Caller,
    run: CrewRun,
    proof: string | undefined,
    operation: 'pause' | 'resume',
  ) {
    if (!this.owns(run, this.verify(caller, proof, 'owner', operation))) deny();
  }

  planningControl(caller: Caller, run: CrewRun, proof: string | undefined, paused: boolean) {
    if (run.state !== 'planning') conflict('scope_changed');
    const operation = paused ? 'pause' : 'resume';
    if (this.planningProtected(run)) {
      this.verifyControl(caller, run, proof, operation);
    }
    if (!paused) {
      if (!this.manual(run)) conflict('no_manual_pause');
      if (this.guards.unknown(run)) conflict('dispatch_unknown');
    }
    this.setManual(run, paused);
    this.store.updateCrewRun(run);
    this.audit(run, caller.actorId, operation);
    this.changed(run);
    return neutralInputActor;
  }

  setManual(run: CrewRun, paused: boolean) {
    this.save(run, 'manual', 'intent', { paused });
  }

  held(run: CrewRun, task?: Task) {
    const phase = this.phase(
      run,
      task ? { phase: 'worker', taskId: task.id, attempt: task.attempt } : { phase: 'planning' },
    );
    return !!phase && this.projected(run, phase).question.holdActive;
  }

  fenced(run: CrewRun, task: Task) {
    const current = this.phase(run, { phase: 'worker', taskId: task.id, attempt: task.attempt });
    return (
      !!current &&
      (this.projected(run, current).question.holdActive || current.question.state === 'continued')
    );
  }

  hasTaskHistory(run: CrewRun, taskId: string) {
    return this.questions(run).some(
      ({
        value: {
          question: { scope },
        },
      }) => scope.phase !== 'planning' && scope.taskId === taskId,
    );
  }

  protectedOutput(run: CrewRun, scope: InputScope) {
    if (scope.phase === 'planning') return !!this.planningProtected(run);
    return this.hasTaskHistory(run, scope.taskId);
  }

  verifyOutput(
    caller: Caller,
    run: CrewRun,
    scope: InputScope,
    proof?: string,
    continuationId?: string,
    expectedAttempt?: number,
  ) {
    const reference = this.phase(run, scope);
    const record = reference && this.projected(run, reference);
    const exactPhase = record?.question.scope.phase === scope.phase;
    const requiresProof =
      (scope.phase === 'planning' && this.planningProtected(run)) ||
      record?.question.holdActive ||
      (exactPhase && record?.question.state !== 'superseded');
    if (requiresProof || proof !== undefined) {
      const operation =
        scope.phase === 'planning' ? 'plan' : scope.phase === 'worker' ? 'outcome' : 'review';
      const principal = this.verify(caller, proof, 'member', operation);
      if (!this.currentMember(run, principal.actorId, scope)) deny();
    }
    if (
      scope.phase !== 'planning' &&
      this.hasTaskHistory(run, scope.taskId) &&
      expectedAttempt === undefined
    )
      conflict('attempt_required');
    if (record?.question.holdActive) conflict('existing_hold');
    if (requiresProof || proof !== undefined) this.workGuard(run, scope);
    if (exactPhase && record?.question.state === 'continued') {
      if (record.question.continuationId !== continuationId) conflict('continuation_required');
      if (record.question.askerActorId !== caller.actorId || !this.recipient(run, record)) deny();
      return record;
    }
    if (exactPhase && record?.question.state === 'settled') conflict('scope_changed');
    if (continuationId !== undefined) conflict('continuation_invalid');
    return undefined;
  }

  outputCommitted(run: CrewRun, caller: Caller, record?: QuestionRecord, proof?: string) {
    if (record) this.invalidate(run, record, 'settled', false);
    if (proof !== undefined) this.closeJoin(run, caller.actorId);
    this.health.recovered(run, caller.actorId);
  }

  expectedWait(memberId: string, tenantId: string, includeFailedTurn = true) {
    const member = this.store.getCrewMember(tenantId, memberId);
    const run = member && this.store.getCrewRun(tenantId, member.crewRunId);
    return (
      !!run &&
      !terminalInputRun(run) &&
      ((includeFailedTurn && !!member && this.health.blocked(member)) ||
        this.store
          .listInput('question', { tenantId, runId: run.id, memberIndex: memberId })
          .some(({ value }) => !closedQuestion(value) && !!this.recipient(run, value)))
    );
  }

  private invalidate(
    run: CrewRun,
    record: QuestionRecord,
    state: 'settled' | 'superseded' | 'terminated',
    holdActive: boolean,
  ) {
    record.question = {
      ...record.question,
      state,
      holdActive,
      recipient: state === 'settled' ? 'current' : 'unavailable',
      updatedAt: this.clock.now().toISOString(),
      version: record.question.version + 1,
    };
    for (const duty of Object.values(record.duties)) this.delivery.close(run, duty);
    this.audit(run, 'system', state, record.question.itemId);
    this.saveQuestion(run, record);
  }

  changed(run: CrewRun, refreshDeliveries = true) {
    const current = this.store.getCrewRun(run.tenantId, run.id);
    if (!current) return;
    let invalidated = false;
    for (const row of this.questions(current)) {
      const record = this.projected(current, row.value);
      if (record.question.state !== row.value.question.state) {
        const state = terminalInputRun(current) ? 'terminated' : 'superseded';
        this.invalidate(current, row.value, state, record.question.holdActive);
        invalidated = true;
      }
    }
    let changed = false;
    try {
      changed = this.store.transaction(() => this.guards.observe(current));
    } catch {
      // Observation can be repeated. Preserve the already-authorized command.
    }
    if (refreshDeliveries) this.delivery.refreshRun(current);
    return changed || invalidated;
  }

  dispatchPending(run: CrewRun, member: CrewMember) {
    return this.store.input('identity', run.tenantId, run.id, member.id)?.index === 'unresolved';
  }

  publicActor(run: CrewRun, actorId: string, operation: string) {
    const binding = this.binding(run);
    if (binding?.origin.actorId !== actorId || (!binding.native && binding.type !== 'adopted'))
      return actorId;
    this.audit(run, actorId, operation);
    return neutralInputActor;
  }

  markIdentity(run: CrewRun, member: CrewMember) {
    this.save(run, 'identity', member.id, { state: 'pending', attributed: true }, 'unresolved');
  }

  noChild(run: CrewRun, member: CrewMember) {
    this.save(run, 'identity', member.id, { state: 'no-child', attributed: true });
  }

  unresolved(run: CrewRun, member: CrewMember) {
    this.save(run, 'identity', member.id, { state: 'ambiguous', attributed: true }, 'unresolved');
  }

  settleIdentity(run: CrewRun, member: CrewMember, threadId: string, late = false) {
    const existing = this.store.input('thread', run.tenantId, '', threadId)?.value;
    const mapped = this.store.getCrewMemberByThreadId(run.tenantId, threadId);
    const legacyOwner = this.store.hasSupervisionThread(run.tenantId, threadId);
    const duplicate =
      (existing && existing.memberId !== member.id) ||
      (mapped && mapped.id !== member.id) ||
      legacyOwner;
    if (!isInputId(threadId) || duplicate) {
      if (duplicate)
        this.store.saveInput({
          kind: 'thread',
          tenantId: run.tenantId,
          runId: '',
          key: threadId,
          value: { ...existing, quarantined: true },
        });
      this.save(
        run,
        'identity',
        member.id,
        { state: 'ambiguous', attributed: true, threadId },
        'unresolved',
      );
      return undefined;
    }
    const quarantine = late || terminalInputRun(run) || !live(member);
    this.store.saveInput({
      kind: 'thread',
      tenantId: run.tenantId,
      runId: '',
      key: threadId,
      value: { memberId: member.id, quarantined: quarantine },
    });
    this.save(run, 'identity', member.id, {
      state: quarantine ? 'quarantined' : 'settled',
      attributed: true,
      threadId,
    });
    if (quarantine) return undefined;
    const mappedMember = { ...member, bbThreadId: threadId };
    this.store.updateCrewMember(mappedMember);
    if (this.native) {
      this.delivery.create(run, 'join', threadId, '', undefined, member.id);
    }
    return mappedMember;
  }

  /** Called in the same transaction as the authenticated member's accepted role action. */
  closeJoin(run: CrewRun, memberId: string) {
    for (const { value: duty } of this.store.listInput('duty', {
      tenantId: run.tenantId,
      runId: run.id,
      index: 'pending',
    })) {
      if (duty.kind === 'join' && duty.memberId === memberId) this.delivery.close(run, duty);
    }
  }

  private silentDiagnostics(run: CrewRun) {
    return run.state === 'done' || run.state === 'stopped';
  }

  private dutyEligibility(run: CrewRun, duty: Duty): Eligibility {
    if (duty.kind === 'followup') return 'eligible';
    if (duty.kind === 'notice') {
      if (this.silentDiagnostics(run)) return 'closed';
      // A delivery page can precede this run's maintenance page on restart.
      const row = duty.itemId && this.store.input('notice', run.tenantId, run.id, duty.itemId);
      if (row && row.value.closedAt) return 'closed';
      if (row && !row.memberIndex) return 'blocked';
      return 'eligible';
    }
    if (duty.kind === 'memberFailure') {
      const health = duty.itemId ? this.get(run, 'memberHealth', duty.itemId) : undefined;
      return health?.failure?.eventId === duty.eventId &&
        this.health.lookup(health.threadId)?.owner.origin.threadId === duty.threadId
        ? 'eligible'
        : 'closed';
    }
    if (
      duty.memberId &&
      !terminalInputRun(run) &&
      this.get(run, 'memberHealth', duty.memberId)?.failure
    )
      return 'blocked';
    if (duty.kind === 'join') {
      const member = duty.memberId && this.store.getCrewMember(run.tenantId, duty.memberId);
      return member && live(member) && member.bbThreadId === duty.threadId && !terminalInputRun(run)
        ? 'eligible'
        : 'closed';
    }
    const record = duty.itemId && this.getQuestion(run, duty.itemId);
    if (!record || closedQuestion(record) || !this.recipient(run, record)) return 'closed';
    if (duty.kind === 'question')
      return record.question.state === 'waiting_owner' ? 'eligible' : 'closed';
    const expected = duty.kind === 'answer' ? 'reply_pending_ack' : 'reply_acknowledged';
    if (record.question.state !== expected) return 'closed';
    try {
      this.workGuard(run, record.question.scope);
    } catch {
      return 'blocked';
    }
    return 'eligible';
  }

  projection(run: CrewRun, diagnoses: Diagnosis[], demand?: object) {
    const inputCounts = {
      waitingOwner: 0,
      waitingMemberAck: 0,
      acknowledgedHeld: 0,
      needsOperator: 0,
    };
    let planningBlocked = false;
    for (const row of this.questions(run)) {
      const { question } = this.projected(run, row.value);
      if (!question.holdActive) continue;
      if (question.scope.phase === 'planning') planningBlocked = true;
      const key =
        question.state === 'waiting_owner'
          ? 'waitingOwner'
          : question.state === 'reply_pending_ack'
            ? 'waitingMemberAck'
            : question.state === 'reply_acknowledged'
              ? 'acknowledgedHeld'
              : 'needsOperator';
      inputCounts[key] = Math.min(1000, inputCounts[key] + 1);
    }
    const all = [...diagnoses];
    if (inputCounts.waitingOwner || inputCounts.waitingMemberAck || inputCounts.acknowledgedHeld)
      all.unshift({ cause: 'waiting_input', nextAction: 'inspect_input' });
    if (inputCounts.needsOperator)
      all.unshift({ cause: 'input_receiver_unavailable', nextAction: 'inspect_input' });
    return {
      binding: this.binding(run)?.type ?? 'unbound',
      phase: planningBlocked ? 'planning_blocked' : run.state,
      inputCounts,
      diagnoses: [...new Map(all.map((diagnosis) => [diagnosis.cause, diagnosis])).values()].slice(
        0,
        17,
      ),
      ...(demand ? { demand } : {}),
    };
  }

  observeNotices(run: CrewRun, episodes: Map<string, { diagnosis: Diagnosis; roleKey?: string }>) {
    const filter = { tenantId: run.tenantId, runId: run.id };
    const binding = this.binding(run);
    const owner = binding && this.routeBinding(run, binding);
    const originKey = owner && supervisorOriginKey(owner.origin);
    const now = this.clock.now().toISOString();
    let changed = false;
    // Keep diagnostics visible in status, but only a silent stop record in the inbox.
    if (this.silentDiagnostics(run)) {
      for (const [key, episode] of episodes) {
        if (episode.diagnosis.cause !== 'terminal_stopped') episodes.delete(key);
      }
    }
    // Prefer the canonical episode; repair r14 deferred rows with a missing
    // index, keeping the newest only when no canonical episode survived.
    const tracked = this.store.listInput('notice', { ...filter, memberIndex: 'open' });
    const detached = this.store.listInput('notice', { ...filter, memberIndex: null });
    for (const row of [...tracked, ...detached.reverse()]) {
      const notice = row.value;
      const key = this.get(run, 'audit', notice.id)?.operation;
      if (!key || !episodes.delete(key)) {
        this.delivery.close(run, notice.duty);
        notice.closedAt ??= now;
        notice.updatedAt = now;
        notice.version += 1;
        this.save(run, 'notice', notice.id, notice, originKey, 'closed');
        changed = true;
        continue;
      }
      if (
        (notice.closedAt || this.silentDiagnostics(run)) &&
        notice.duty &&
        !this.delivery.current(run, notice.duty).closed
      ) {
        this.delivery.close(run, notice.duty);
      }
      if (!row.memberIndex) {
        this.save(run, 'notice', notice.id, notice, originKey, 'open');
        changed = true;
      }
      if (owner && !notice.closedAt && !notice.duty) {
        notice.duty = this.delivery.create(
          run,
          'notice',
          owner.origin.threadId,
          owner.alias,
          notice.id,
        );
        this.save(run, 'notice', notice.id, notice, originKey, 'open');
      }
    }
    for (const [key, episode] of episodes) {
      const notice: NoticeRecord = {
        id: newId(),
        ...episode,
        openedAt: now,
        updatedAt: now,
        version: 1,
      };
      this.save(run, 'audit', notice.id, { actorId: '', operation: key, at: now });
      if (owner)
        notice.duty = this.delivery.create(
          run,
          'notice',
          owner.origin.threadId,
          owner.alias,
          notice.id,
        );
      this.save(run, 'notice', notice.id, notice, originKey, 'open');
      changed = true;
    }
    return changed;
  }

  followup(run: CrewRun, origin: SupervisorOrigin, eventId: string, body?: object) {
    if (this.get(run, 'duty', eventId)) return;
    const binding = this.binding(run);
    const alias = binding?.native ? binding.alias : origin.actorId;
    if (body) {
      if (binding?.native) this.delivery.sendFollowup(run, alias, body);
      else this.delivery.sendConventionalFollowup(run, origin.actorId, body);
    }
    this.delivery.create(run, 'followup', origin.threadId, alias, undefined, undefined, eventId);
  }

  closeFollowup(run: CrewRun, eventId: string) {
    this.delivery.close(run, this.get(run, 'duty', eventId));
  }

  globalTenant() {
    return DEFAULT_TENANT;
  }
}
