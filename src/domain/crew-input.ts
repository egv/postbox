import type { SupervisorOrigin } from './supervision';

export type InputScope =
  { phase: 'planning' } | { phase: 'worker' | 'reviewer'; taskId: string; attempt: number };
export type InputOperation =
  'ask' | 'query' | 'reply' | 'ack-reply' | 'continue' | 'defer' | 'adopt';
export type NativeOperation =
  | InputOperation
  | 'start'
  | 'plan'
  | 'outcome'
  | 'review'
  | 'pause'
  | 'resume'
  | 'supervision-query'
  | 'supervision-resolve'
  | 'supervision-link'
  | 'supervision-advance';
export type InputAudience = 'owner' | 'member';
export type Diagnosis = { cause: string; nextAction: string };
export type Binding = {
  type: 'original' | 'adopted';
  origin: SupervisorOrigin;
  alias: string;
  native: boolean;
};
export type Reply = {
  replyId: string;
  disposition: 'guidance' | 'declined';
  text: string;
  evidence: string[];
  createdAt: string;
};
export type DutyKind =
  'question' | 'answer' | 'continuation' | 'notice' | 'join' | 'followup' | 'memberFailure';
export type MemberFailureCause =
  'quota_exhausted' | 'throttled' | 'provider_unavailable' | 'turn_failed';
export type MemberObservation = { threadId: string; projectId: string; seq: number } & (
  { cause: MemberFailureCause; requestId?: string; queued: boolean } | { cause?: undefined }
);
export type Duty = {
  kind: DutyKind;
  eventId: string;
  threadId: string;
  alias: string;
  attempts: number;
  rearmed: boolean;
  nextDue: number;
  itemId?: string;
  memberId?: string;
  deferredUntil?: number;
  blocked?: boolean;
  closed?: boolean;
};
export function exhausted(duty: Duty) {
  return duty.attempts >= (duty.rearmed ? 10 : 5);
}

export function isDutyDue(duty: Duty, now: number) {
  return (
    !duty.closed &&
    !duty.blocked &&
    !exhausted(duty) &&
    Math.max(duty.nextDue, duty.deferredUntil ?? 0) <= now
  );
}

export type Question = {
  kind: 'question';
  itemId: string;
  runId: string;
  version: number;
  scope: InputScope;
  askerActorId: string;
  roleKey: string;
  category: 'technical' | 'owner_decision';
  question: string;
  references: string[];
  state:
    | 'waiting_owner'
    | 'reply_pending_ack'
    | 'reply_acknowledged'
    | 'continued'
    | 'settled'
    | 'superseded'
    | 'terminated';
  recipient: 'current' | 'unavailable';
  holdActive: boolean;
  reply?: Reply;
  ackId?: string;
  continuationId?: string;
  nextAction?: 'submit_plan' | 'report_outcome' | 'submit_review';
  deferredUntil?: string;
  createdAt: string;
  updatedAt: string;
};
export type QuestionRecord = {
  question: Question;
  threadId: string;
  completionActor?: string;
  memberAlias: string;
  duties: Partial<Record<'question' | 'answer' | 'continuation', Duty>>;
};
export type NoticeRecord = {
  id: string;
  diagnosis: Diagnosis;
  roleKey?: string;
  openedAt: string;
  updatedAt: string;
  closedAt?: string;
  version: number;
  duty?: Duty;
};
export type IdentityRecord = {
  state: 'pending' | 'settled' | 'quarantined' | 'no-child' | 'ambiguous';
  threadId?: string;
  attributed?: boolean;
};
export type LaunchRecord = {
  role: string;
  lane: number;
  token: string;
  memberId: string;
  generation: number;
  session: string;
  recovery: number;
  due: number;
  state: 'reserved' | 'deferred' | 'started' | 'no-start' | 'unknown' | 'withdrawn';
  qualified?: boolean;
  failedAt?: number;
};

type InputRecords = {
  binding: Binding;
  memberRoute: { alias: string };
  question: QuestionRecord;
  phase: { questionId: string };
  command: { operation: InputOperation; payload: string; result: unknown };
  audit: { actorId: string; operation: string; at: string; itemId?: string };
  manual: { paused: boolean };
  identity: IdentityRecord;
  thread: { memberId?: string; owner?: boolean; quarantined?: boolean };
  duty: Duty;
  wakeSlot: { lastSent: number };
  reviewWake: { attempts: number; lastSent: number; progressAt: number; exhausted: boolean };
  stepbackChange: { requestKey: string | null };
  cursor: { after: number; through: number };
  cursorKey: { signer: string };
  runScan: { after: string; through: string };
  retryBudget: { used: number };
  retiredToken: { retiredAt: number };
  writer: { memberId: string; attempt: number };
  notice: NoticeRecord;
  failure: { reporter: string; blockerId?: string };
  demand: { since: number; signature: string };
  launch: LaunchRecord;
  launchHistory: LaunchRecord;
  memberHealth: {
    seq: number;
    threadId: string;
    failure?: {
      eventId: string;
      cause: MemberFailureCause;
      requestId?: string;
      queued: boolean;
      since: string;
    };
  };
};
export type InputKind = keyof InputRecords;
export type InputRecord<K extends InputKind> = {
  sequence: number;
  tenantId: string;
  runId: string;
  kind: K;
  key: string;
  index?: string;
  memberIndex?: string;
  value: InputRecords[K];
};
export type InputWrite<K extends InputKind> = Omit<InputRecord<K>, 'sequence'>;
export type InputFilter = {
  tenantId: string;
  /** Restrict a batch read to referenced records without loading the run's full history. */
  keys?: readonly string[];
  runId?: string;
  index?: string;
  /** null selects r14 notices whose episode index was lost on defer/rearm. */
  memberIndex?: string | null;
  after?: number;
  through?: number;
  limit?: number;
  /** For duty pages, include only scheduled, unexhausted work due at this time. */
  dueBy?: number;
};
