import type {
  SharedWebhookRecord,
  SharedReconcileLease,
  SharedScopeRecord,
  SharedGrantRecord,
  SharedSessionRecord,
  SharedRequestRecord,
  SharedRunRecord,
} from '../domain/shared';
import { AsyncLocalStorage } from 'node:async_hooks';
import { PostboxError } from '../domain/errors';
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

/**
 * Persistence boundary. The only caller is the services layer. v1 has a SQLite
 * implementation (durable) and an in-memory implementation (tests). The
 * interface grows per user story; this slice covers Foundational + messaging.
 */
export interface Store {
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

  /** Metadata-only isolation probe; never returns private payloads. */
  isSharedResourceId(id: string): boolean;
  getSharedScope(tenantId: string, scopeId: string): SharedScopeRecord | undefined;
  putSharedScope(record: SharedScopeRecord): void;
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
  getHeldReservationByPath(tenantId: string, path: string): Reservation | undefined;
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

  // Crew members (member id === its actor id)
  insertCrewMember(member: CrewMember): void;
  getCrewMember(tenantId: string, id: string): CrewMember | undefined;
  listCrewMembers(crewRunId: string): CrewMember[];
  updateCrewMember(member: CrewMember): void;
  /** Resolve a crew member by its bb thread id (feature 003 identity). */
  getCrewMemberByThreadId(tenantId: string, bbThreadId: string): CrewMember | undefined;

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

  // Tasks
  insertTask(task: Task): void;
  getTask(tenantId: string, id: string): Task | undefined;
  listTasks(crewRunId: string): Task[];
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
