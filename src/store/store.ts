import type { ConsultationRecord } from '../domain/consultation';
import type { OrdinaryRecord } from '../domain/ordinary-consultation';
import type { IssueMetadataKey, IssueMetadataRecord } from '../domain/issue-metadata';
import type { InputFilter, InputKind, InputRecord, InputWrite } from '../domain/crew-input';
import type {
  CrossCrewDependency,
  CrossCrewDependencyState,
  CrossCrewPact,
  CrossCrewPactState,
} from '../domain/cross-crew';
import type {
  SupervisorOrigin,
  SupervisionCursor,
  SupervisionOriginPageEntry,
  SupervisionRecord,
} from '../domain/supervision';
import type {
  SharedWebhookRecord,
  SharedReconcileLease,
  SharedScopeRecord,
  SharedScopeAuthorizationRecord,
  SharedGrantRecord,
  SharedSessionRecord,
  SharedRequestRecord,
  SharedRunRecord,
} from '../domain/shared';
import { AsyncLocalStorage } from 'node:async_hooks';
import { PostboxError } from '../domain/errors';
import type { GeneratedStorageRegistry } from '../storage/types';
import type {
  ProviderDriverId,
  QuotaWindowState,
  RunGitState,
  TaskAttemptGitRecord,
  TaskDecisionEntry,
  TaskDecisionRecord,
} from '../domain/wave1-types';
import type {
  Actor,
  Credential,
  CrewMember,
  CrewChangeRecord,
  CrewRun,
  Delivery,
  DeliveryState,
  Message,
  Presence,
  ProjectSettings,
  Reservation,
  Review,
  CrewActivityEvent,
  RoleDefinition,
  Subscription,
  Task,
  Tenant,
  Topic,
} from '../domain/types';

/** A pending inbox entry joined with its message. */
export interface InboxEntry {
  delivery: Delivery;
  message: Message;
}

export type StoredRunGitState = RunGitState & { charterSha256: string | null };
export interface StoredAttemptSource {
  assignmentId: string;
  sourceDigest: string;
  reviewedSha: string;
}
export interface StoredPublication {
  scopeId: string;
  runId: string;
  taskId: string;
  attempt: number;
  assignmentId: string;
  sourceDigest: string;
  baseSha: string;
  reviewedSha: string;
  integratedSha: string | null;
  state: 'intent' | 'published' | 'conflict' | 'retired';
  updatedAt: string;
}
export type StoredSlotQuota = QuotaWindowState & {
  tenantId: string;
  nodeId: string;
  provider: ProviderDriverId;
};

/**
 * Persistence boundary. The only caller is the services layer. v1 has a SQLite
 * implementation (durable) and an in-memory implementation (tests). The
 * interface grows per user story; this slice covers Foundational + messaging.
 */
export interface RunTaskCounts {
  tasks: number;
  shipped: number;
  needsHuman: number;
  failed: number;
  blocked: number;
}

export interface HistoryCrewRunsPage {
  runs: CrewRun[];
  nextCursor: string | null;
  total: number;
}

export interface CrossCrewPactFilter {
  state?: CrossCrewPactState;
  /** Match either the proposer or target run within the requested tenant and scope. */
  runId?: string;
}

/** All supplied filters must match within the requested tenant and scope. */
export interface CrossCrewDependencyFilter {
  state?: CrossCrewDependencyState;
  dependentRunId?: string;
  upstreamRunId?: string;
}

export interface Store {
  getIssueMetadata(key: IssueMetadataKey): IssueMetadataRecord | undefined;
  /** Upsert a snapshot by its full scoped key, bounding bodyExcerpt before persistence. */
  putIssueMetadata(record: IssueMetadataRecord): void;
  /**
   * Read-only refresh batch with nextRefreshAt <= dueBy, ordered by deadline then
   * installation, repository, and issue number. Requires a nonnegative safe integer
   * limit, capped at MAX_ISSUE_METADATA_DUE_LIMIT; zero returns an empty batch.
   */
  listDueIssueMetadata(
    tenantId: string,
    integrationId: string,
    dueBy: string,
    limit: number,
  ): IssueMetadataRecord[];
  getConsultation(tenantId: string, actorId: string, id: string): ConsultationRecord | undefined;
  getOrdinary(id: string): OrdinaryRecord | undefined;
  activeOrdinary(): OrdinaryRecord[];
  saveOrdinary(record: OrdinaryRecord): void;
  bindOrdinaryThread(threadId: string, intentId: string): boolean;
  findConsultationByKey(
    tenantId: string,
    actorId: string,
    key: string,
  ): ConsultationRecord | undefined;
  countPreparedConsultations(tenantId: string, actorId: string): number;
  insertConsultation(record: ConsultationRecord): void;
  replaceConsultation(record: ConsultationRecord, expectedVersion: number): void;
  getSharedReconcileLease(
    tenantId: string,
    integrationId: string,
  ): SharedReconcileLease | undefined;
  putSharedReconcileLease(record: SharedReconcileLease): void;
  listSharedScopes(tenantId: string): SharedScopeRecord[];
  getSharedWebhook(
    tenantId: string,
    integrationId: string,
    deliveryId: string,
  ): SharedWebhookRecord | undefined;
  putSharedWebhook(record: SharedWebhookRecord): void;
  listSharedWebhooks(tenantId: string, integrationId: string): SharedWebhookRecord[];
  /** Complete synchronous transaction, with nested savepoint semantics. */
  transaction<T>(operation: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T;
  /** Run after outer commit; rollback discards queued callbacks. */
  afterCommit(callback: () => void): void;
  getGeneratedStorageRegistry(): GeneratedStorageRegistry | undefined;
  saveGeneratedStorageRegistry(
    expectedRevision: number,
    value: GeneratedStorageRegistry,
  ): GeneratedStorageRegistry;

  /** True only for a database created or host-reconciled under the native identity-marker protocol. */
  readonly attributableCrewIdentity: boolean;
  /** Persist verified host lineage cutover once all ambiguous historical spawns are reconciled. */
  blessCrewIdentityLineage(): void;
  saveInput<K extends InputKind>(record: InputWrite<K>): void;
  input<K extends InputKind>(
    kind: K,
    tenantId: string,
    runId: string,
    key: string,
  ): InputRecord<K> | undefined;
  listInput<K extends InputKind>(kind: K, filter: InputFilter): InputRecord<K>[];
  inputHighWater(): number;

  /** Metadata-only isolation probe; never returns private payloads. */
  isSharedResourceId(id: string): boolean;
  getSharedScope(tenantId: string, scopeId: string): SharedScopeRecord | undefined;
  putSharedScope(record: SharedScopeRecord): void;
  /** Exact binding lookup; no tenant, scope, installation, or repository fallback. */
  getSharedScopeAuthorization(
    tenantId: string,
    scopeId: string,
    installationId: string,
    repositoryId: string,
  ): SharedScopeAuthorizationRecord | undefined;
  /** Upsert only this binding, participating in the current Store transaction. */
  putSharedScopeAuthorization(record: SharedScopeAuthorizationRecord): void;
  getSharedGrant(tenantId: string, scopeId: string, poolId: string): SharedGrantRecord | undefined;
  putSharedGrant(record: SharedGrantRecord): void;
  getSharedSession(tenantId: string, sessionId: string): SharedSessionRecord | undefined;
  putSharedSession(record: SharedSessionRecord): void;
  getSharedRequest(
    tenantId: string,
    credentialId: string,
    operation: string,
    requestId: string,
  ): SharedRequestRecord | undefined;
  putSharedRequest(record: SharedRequestRecord): void;
  listSharedRuns(tenantId: string): SharedRunRecord[];
  getSharedRun(tenantId: string, runId: string): SharedRunRecord | undefined;
  putSharedRun(record: SharedRunRecord): void;
  getCrossCrewPact(tenantId: string, scopeId: string, pactId: string): CrossCrewPact | undefined;
  listCrossCrewPacts(
    tenantId: string,
    scopeId: string,
    filter?: CrossCrewPactFilter,
  ): CrossCrewPact[];
  /** Upsert a globally identified pact; its tenant, scope, and run pair cannot change. */
  putCrossCrewPact(record: CrossCrewPact): void;
  getCrossCrewDependency(
    tenantId: string,
    scopeId: string,
    depId: string,
  ): CrossCrewDependency | undefined;
  /** Complete scoped ledger, ordered by dependency ID; no state is excluded by default. */
  listCrossCrewDependencies(
    tenantId: string,
    scopeId: string,
    filter?: CrossCrewDependencyFilter,
  ): CrossCrewDependency[];
  /** Upsert by global ID; tenant, scope, and run/task endpoints cannot change. */
  putCrossCrewDependency(record: CrossCrewDependency): void;
  listSharedGrants(tenantId: string, scopeId: string): SharedGrantRecord[];
  listSharedSessions(tenantId: string, scopeId?: string): SharedSessionRecord[];

  // Tenants
  getTenant(id: string): Tenant | undefined;
  insertTenant(tenant: Tenant): void;

  // Actors
  getActor(tenantId: string, id: string): Actor | undefined;
  insertActor(actor: Actor): void;
  /** List a tenant's actors (feature 002 read). */
  listActors(tenantId: string): Actor[];
  /** A given actor's deliveries joined with messages, all states, newest-first, bounded (feature 002 read). */
  listInboxForActor(tenantId: string, actorId: string, limit: number): InboxEntry[];

  // Credentials
  insertCredential(credential: Credential): void;
  getCredentialByTokenHash(tokenHash: string): Credential | undefined;

  // Messages
  insertMessage(message: Message): void;
  getMessage(tenantId: string, id: string): Message | undefined;
  getMessageByIdempotencyKey(tenantId: string, idempotencyKey: string): Message | undefined;

  // Deliveries
  insertDelivery(delivery: Delivery): void;
  listPendingInbox(tenantId: string, recipientActorId: string, limit: number): InboxEntry[];
  getDeliveryForMessageAndRecipient(
    tenantId: string,
    messageId: string,
    recipientActorId: string,
  ): Delivery | undefined;
  /** True if any delivery exists for the message (used to distinguish FORBIDDEN vs NOT_FOUND). */
  messageHasAnyDelivery(tenantId: string, messageId: string): boolean;
  countDeliveriesForMessage(tenantId: string, messageId: string): number;
  setDeliveryState(id: string, state: DeliveryState, ackedAt: string | null): void;
  /** Age out pending deliveries created before the cutoff; returns the count (FR-035). */
  ageOutDeliveriesBefore(cutoffIso: string): number;

  // Presence
  upsertPresence(presence: Presence): void;
  getPresence(tenantId: string, actorId: string): Presence | undefined;
  listPresence(tenantId: string): Presence[];
  /** All presence rows currently flagged online, across tenants (reaper input). */
  listOnlinePresenceAllTenants(): Presence[];
  setPresenceOnline(actorId: string, online: boolean, updatedAt: string): void;

  // Reservations
  insertReservation(reservation: Reservation): void;
  getReservation(tenantId: string, id: string): Reservation | undefined;
  /** A held reservation for this path within the given crew-run scope (feature
   *  017). `crewRunId` null/undefined is the non-crew (bus) scope. Reservations in
   *  other runs' scopes do not count — isolated worktrees don't collide. */
  getHeldReservationByPath(
    tenantId: string,
    path: string,
    crewRunId?: string | null,
  ): Reservation | undefined;
  listHeldReservations(tenantId: string): Reservation[];
  releaseReservation(id: string, releasedAt: string): void;
  /** Release every held reservation for a holder; returns the released paths. */
  releaseHeldReservationsByHolder(holderActorId: string, releasedAt: string): string[];

  // Crew runs
  insertCrewRun(run: CrewRun): void;
  getCrewRun(tenantId: string, id: string): CrewRun | undefined;
  updateCrewRun(run: CrewRun): void;
  /** List a tenant's crew runs, newest-first (feature 002 read). */
  listCrewRuns(tenantId: string): CrewRun[];
  /** List non-terminal, recent terminal, or unacknowledged failed runs (feature 053). */
  listActiveAndRecentCrewRuns(tenantId: string, cutoffIso: string): CrewRun[];
  /** Paginated historical terminal runs (feature 053). */
  listHistoryCrewRuns(
    tenantId: string,
    cutoffIso: string,
    options: { limit: number; cursor?: string },
  ): HistoryCrewRunsPage;
  /** Count of historical terminal runs (feature 053). */
  countHistoryCrewRuns(tenantId: string, cutoffIso: string): number;
  newestCrewRunId(tenantId: string): string | undefined;
  listCrewRunsAfter(tenantId: string, after: string, through: string, limit: number): CrewRun[];
  /** Internal maintenance only; never expose cross-tenant results to a caller. */
  listExecutingCrewRuns(): CrewRun[];
  listCapacityCandidates(afterRunId: string, limit: number): CrewRun[];

  // Crew members (member id === its actor id)
  insertCrewMember(member: CrewMember): void;
  getCrewMember(tenantId: string, id: string): CrewMember | undefined;
  listCrewMembers(crewRunId: string): CrewMember[];
  listLiveMemberThreads(tenantId: string, after: string, limit: number): string[];
  updateCrewMember(member: CrewMember): void;
  /** Resolve a crew member by its bb thread id (feature 003 identity). */
  getCrewMemberByThreadId(tenantId: string, bbThreadId: string): CrewMember | undefined;
  getUniqueCrewMemberByThreadId(tenantId: string, threadId: string): CrewMember | undefined;

  /** Synchronous atomic run mutation; callbacks must not await. Revision and
   * all reads/writes are protected by the same immediate transaction. */
  withCrewTransaction<T>(
    tenantId: string,
    runId: string,
    expectedRevision: number | null,
    operation: () => T & (T extends PromiseLike<unknown> ? never : unknown),
  ): T;
  getCrewRevision(tenantId: string, runId: string): number;

  putCrewRecord(record: CrewChangeRecord): CrewChangeRecord;
  getCrewRecord(
    tenantId: string,
    runId: string,
    kind: CrewChangeRecord['kind'],
    key: string,
  ): CrewChangeRecord | undefined;
  listCrewRecords(tenantId: string, runId: string): CrewChangeRecord[];

  // Mission Control observability & Wave 2 Decision Ledger (036, 043, 045)
  insertTaskDecision(record: TaskDecisionRecord): void;
  appendTaskDecisions(entries: readonly TaskDecisionEntry[]): void;
  appendTaskDecisions(tenantId: string, entries: readonly TaskDecisionEntry[]): void;
  listTaskDecisions(
    tenantId: string,
    crewRunId: string,
    taskId?: string | null,
  ): TaskDecisionRecord[];
  /** Omit the charter hash to preserve an existing pin, or pass null to clear it. */
  upsertRunGitState(state: RunGitState & { charterSha256?: string | null }): void;
  getRunGitState(tenantId: string, crewRunId: string): StoredRunGitState | undefined;
  upsertTaskAttemptGit(record: TaskAttemptGitRecord): void;
  getTaskAttemptGit(
    tenantId: string,
    crewRunId: string,
    taskId: string,
    attempt: number,
  ): TaskAttemptGitRecord | undefined;
  listTaskAttemptGit(tenantId: string, crewRunId: string): TaskAttemptGitRecord[];
  getAttemptSource(
    tenantId: string,
    runId: string,
    taskId: string,
    attempt: number,
  ): StoredAttemptSource | undefined;
  putAttemptSource(
    tenantId: string,
    runId: string,
    taskId: string,
    attempt: number,
    source: Pick<StoredAttemptSource, 'assignmentId' | 'sourceDigest'>,
  ): void;
  getPublication(
    tenantId: string,
    runId: string,
    taskId: string,
    attempt: number,
  ): StoredPublication | undefined;
  putPublication(tenantId: string, record: StoredPublication): void;
  listPublications(tenantId: string): StoredPublication[];
  upsertSlotQuotaState(tenantId: string, nodeId: string, quota: QuotaWindowState): void;
  listSlotQuotaStates(tenantId: string, nodeId?: string): StoredSlotQuota[];

  hasSupervisionThread(tenantId: string, threadId: string): boolean;
  appendSupervisionRecord(record: SupervisionRecord): void;
  listSupervisionRecords(
    tenantId: string,
    filter: { runId: string } | { origin: SupervisorOrigin },
  ): SupervisionRecord[];
  getSupervisionCommand(
    origin: SupervisorOrigin,
    key: string,
  ): Extract<SupervisionRecord, { kind: 'command' }> | undefined;
  supervisionOriginUpperBound(): number;
  listSupervisionOrigins(cursor: SupervisionCursor, limit: number): SupervisionOriginPageEntry[];
  getSupervisionCursor(): SupervisionCursor | undefined;
  setSupervisionCursor(cursor: SupervisionCursor): void;

  // Tasks
  insertTask(task: Task): void;
  getTask(tenantId: string, id: string): Task | undefined;
  /** null = untouched legacy; empty = invalidated; otherwise exact event ID. */
  getTaskFailureProof(tenantId: string, id: string): string | null;
  setTaskFailureProof(tenantId: string, id: string, eventId: string): void;
  listTasks(crewRunId: string): Task[];
  /** Aggregate per-run task counts for a tenant, preserving current-attempt SHIP semantics (feature 053). */
  getTaskCountsByRun(tenantId: string): Map<string, RunTaskCounts>;
  updateTask(task: Task): void;
  /**
   * Atomically claim the lowest-id ready task whose role matches the worker's
   * role key (a task with no role is claimable only by the built-in `worker`
   * role); none → undefined (feature 006 FR-005).
   */
  claimOneReadyTask(
    crewRunId: string,
    workerActorId: string,
    roleKey: string,
    now: string,
    excluded?: string[],
    memberHost?: string | null,
    memberEnvironmentId?: string | null,
  ): Task | undefined;

  // Crew role definitions (feature 006; editable per-tenant role config).
  // Feature 009: an optional `projectPath` scopes the row; '' (default) is the
  // global scope, a canonical repo path is a project override.
  listRoleDefinitions(tenantId: string, projectPath?: string): RoleDefinition[];
  getRoleDefinition(
    tenantId: string,
    key: string,
    projectPath?: string,
  ): RoleDefinition | undefined;
  upsertRoleDefinition(tenantId: string, def: RoleDefinition, projectPath?: string): void;
  deleteRoleDefinition(tenantId: string, key: string, projectPath?: string): void;

  // Crew projects (feature 009; per-project knobs keyed by canonical repo path)
  getProject(tenantId: string, projectPath: string): ProjectSettings | undefined;
  upsertProject(project: ProjectSettings): void;
  listProjects(tenantId: string): ProjectSettings[];
  /**
   * Total live (`spawning`/`active`) crew members across ALL of a tenant's runs
   * — the input to the global `POSTBOX_MAX_WORKERS` cap (feature 009 FR-007).
   */
  countLiveCrewWorkers(tenantId: string): number;

  // Reviews
  insertReview(review: Review): void;
  listReviewsForTask(taskId: string): Review[];
  listReviewsForRun(crewRunId: string): Review[];

  // Crew activity timeline (append-only, feature 004)
  insertCrewActivity(event: CrewActivityEvent): void;
  /** A run's activity events in chronological (insertion) order. */
  listCrewActivity(crewRunId: string): CrewActivityEvent[];

  // Topics & subscriptions
  getTopicByName(tenantId: string, name: string): Topic | undefined;
  insertTopic(topic: Topic): void;
  insertSubscription(subscription: Subscription): void;
  deleteSubscription(topicId: string, actorId: string): void;
  listSubscribedTopicNames(tenantId: string, actorId: string): string[];
  listSubscriberActorIds(tenantId: string, topicName: string): string[];

  /** Release resources (e.g. close the DB handle). */
  close(): void;
}

/** Keep both adapters subject to the same ledger constraints, without applying policy. */
export function validateCrossCrewPact(record: CrossCrewPact): void {
  const textFields = [
    'pactId',
    'tenantId',
    'scopeId',
    'proposerRunId',
    'targetRunId',
    'expiresAt',
    'createdAt',
    'updatedAt',
  ] as const;
  if (
    textFields.some((field) => typeof record[field] !== 'string') ||
    !['hybrid', 'team_lead'].includes(record.arbiterMode) ||
    !['partition', 'sequence', 'deduplicate', 'shared_contract', 'escalate'].includes(
      record.kind,
    ) ||
    !['proposed', 'countered', 'accepted', 'rejected', 'escalated', 'superseded'].includes(
      record.state,
    ) ||
    (record.round !== 1 && record.round !== 2) ||
    record.terms === null ||
    typeof record.terms !== 'object' ||
    Array.isArray(record.terms) ||
    (record.decidedBy !== undefined && typeof record.decidedBy !== 'string')
  ) {
    throw new PostboxError('INVALID_BODY', 'invalid cross-crew pact ledger record');
  }
}

/** Validate ledger fields only; dependency scheduling and transitions are caller-owned. */
export function validateCrossCrewDependency(record: CrossCrewDependency): void {
  const textFields = [
    'depId',
    'tenantId',
    'scopeId',
    'dependentRunId',
    'upstreamRunId',
    'createdAt',
    'updatedAt',
  ] as const;
  const optionalTextFields = [
    'dependentTaskId',
    'upstreamTaskId',
    'satisfiedBranch',
    'satisfiedSha',
  ] as const;
  if (
    textFields.some((field) => typeof record[field] !== 'string') ||
    optionalTextFields.some(
      (field) => record[field] !== undefined && typeof record[field] !== 'string',
    ) ||
    !['wait_only', 'rebase_onto_peer'].includes(record.gitMode) ||
    !['waiting', 'satisfied', 'upstream_failed', 'cancelled'].includes(record.state)
  ) {
    throw new PostboxError('INVALID_BODY', 'invalid cross-crew dependency ledger record');
  }
}

/** Stable representation of a JSON payload for idempotency comparison. */
export function canonicalCrewPayload(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === 'object')
      return Object.fromEntries(
        Object.entries(item)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, entry]) => [key, normalize(entry)]),
      );
    return item;
  };
  return JSON.stringify(normalize(value));
}

const crewTransactionContext = new AsyncLocalStorage<{ active: boolean }>();

/** A continuation created by a transaction cannot mutate the store after it ends. */
export function assertCrewMutationAllowed(): void {
  const context = crewTransactionContext.getStore();
  if (context && !context.active)
    throw new PostboxError('CONFLICT', 'crew transaction callback has ended');
}

export function runSynchronousCrewCallback<T>(operation: () => T): T {
  const context = { active: true };
  return crewTransactionContext.run(context, () => {
    try {
      return assertSynchronousCrewResult(operation());
    } finally {
      context.active = false;
    }
  });
}

/** Reject declared async callbacks before invocation, and roll back returned thenables. */
export function assertSynchronousCrewCallback(operation: () => unknown): void {
  if (Object.prototype.toString.call(operation) === '[object AsyncFunction]') {
    throw new PostboxError('INVALID_BODY', 'crew transaction callback must be synchronous');
  }
}
export function assertSynchronousCrewResult<T>(result: T): T {
  if ((typeof result === 'object' && result !== null) || typeof result === 'function') {
    if (typeof (result as { then?: unknown }).then === 'function') {
      if (result instanceof Promise) void result.catch(() => undefined);
      throw new PostboxError('INVALID_BODY', 'crew transaction callback must be synchronous');
    }
  }
  return result;
}
