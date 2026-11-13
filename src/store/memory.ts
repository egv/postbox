import type {
  SharedWebhookRecord,
  SharedReconcileLease,
  SharedScopeRecord,
  SharedGrantRecord,
  SharedSessionRecord,
  SharedRequestRecord,
  SharedRunRecord,
} from '../domain/shared';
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
import { DEFAULT_TENANT } from '../domain/types';
import { PostboxError } from '../domain/errors';
import {
  assertCrewMutationAllowed,
  assertSynchronousCrewCallback,
  runSynchronousCrewCallback,
  canonicalCrewPayload,
  type InboxEntry,
  type Store,
} from './store';
import { TransactionEffects } from './transaction-effects';
import { BUILTIN_ROLE_PRESETS } from '../services/role-presets';

/** Match SQLite's JSON columns, including its handling of shared binary buffers. */
function jsonSnapshot<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function snapshotMessage(message: Message): Message {
  return {
    ...structuredClone(message),
    body: jsonSnapshot(message.body ?? null),
    headers: message.headers === null ? null : jsonSnapshot(message.headers),
  };
}

function snapshotRun(run: CrewRun): CrewRun {
  return {
    ...structuredClone(run),
    workingContext: jsonSnapshot(run.workingContext),
    config: jsonSnapshot(run.config),
    summary: run.summary === null ? null : jsonSnapshot(run.summary),
    ...(run.territory === undefined ? {} : { territory: jsonSnapshot(run.territory) }),
  };
}

function snapshotRecord(record: CrewChangeRecord): CrewChangeRecord {
  return {
    ...structuredClone(record),
    payload: jsonSnapshot(record.payload),
    result: jsonSnapshot(record.result),
  };
}

/** In-memory Store for fast tests. Not durable. */
export class MemoryStore implements Store {
  private sharedReconcileLeases = new Map<string, SharedReconcileLease>();
  private sharedWebhooks = new Map<string, SharedWebhookRecord>();
  private sharedScopes = new Map<string, SharedScopeRecord>();
  private sharedGrants = new Map<string, SharedGrantRecord>();
  private sharedSessions = new Map<string, SharedSessionRecord>();
  private sharedRequests = new Map<string, SharedRequestRecord>();
  private sharedRuns = new Map<string, SharedRunRecord>();
  private tenants = new Map<string, Tenant>();
  private actors = new Map<string, Actor>();
  private credentials = new Map<string, Credential>();
  private messages = new Map<string, Message>();
  private deliveries = new Map<string, Delivery>();
  private presences = new Map<string, Presence>();
  private reservations = new Map<string, Reservation>();
  private crewRuns = new Map<string, CrewRun>();
  private crewMembers = new Map<string, CrewMember>();
  private tasks = new Map<string, Task>();
  private crewRevisions = new Map<string, number>();
  private crewRecords = new Map<string, CrewChangeRecord>();
  private reviews = new Map<string, Review>();
  private crewActivity: CrewActivityEvent[] = [];
  private topics = new Map<string, Topic>();
  private subscriptions = new Map<string, Subscription>();
  private roleDefinitions = new Map<string, RoleDefinition>();
  private projects = new Map<string, ProjectSettings>();

  constructor() {
    // Seed the built-in role presets for the default tenant at global scope
    // (feature 006; feature 009 global scope = '').
    for (const def of BUILTIN_ROLE_PRESETS) {
      this.roleDefinitions.set(this.roleKey(DEFAULT_TENANT, '', def.key), structuredClone(def));
    }
  }

  private readonly effects = new TransactionEffects();

  transaction<T>(operation: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T {
    assertCrewMutationAllowed();
    assertSynchronousCrewCallback(operation);
    const snapshot = structuredClone({
      sharedReconcileLeases: this.sharedReconcileLeases,
      sharedWebhooks: this.sharedWebhooks,
      sharedScopes: this.sharedScopes,
      sharedGrants: this.sharedGrants,
      sharedSessions: this.sharedSessions,
      sharedRequests: this.sharedRequests,
      sharedRuns: this.sharedRuns,
      tenants: this.tenants,
      actors: this.actors,
      credentials: this.credentials,
      messages: this.messages,
      deliveries: this.deliveries,
      presences: this.presences,
      reservations: this.reservations,
      crewRuns: this.crewRuns,
      crewMembers: this.crewMembers,
      tasks: this.tasks,
      crewRevisions: this.crewRevisions,
      crewRecords: this.crewRecords,
      reviews: this.reviews,
      crewActivity: this.crewActivity,
      topics: this.topics,
      subscriptions: this.subscriptions,
      roleDefinitions: this.roleDefinitions,
      projects: this.projects,
    });
    this.effects.begin();
    let result: T;
    try {
      result = runSynchronousCrewCallback(operation);
    } catch (error) {
      this.sharedReconcileLeases = snapshot.sharedReconcileLeases;
      this.sharedWebhooks = snapshot.sharedWebhooks;
      this.sharedScopes = snapshot.sharedScopes;
      this.sharedGrants = snapshot.sharedGrants;
      this.sharedSessions = snapshot.sharedSessions;
      this.sharedRequests = snapshot.sharedRequests;
      this.sharedRuns = snapshot.sharedRuns;
      this.tenants = snapshot.tenants;
      this.actors = snapshot.actors;
      this.credentials = snapshot.credentials;
      this.messages = snapshot.messages;
      this.deliveries = snapshot.deliveries;
      this.presences = snapshot.presences;
      this.reservations = snapshot.reservations;
      this.crewRuns = snapshot.crewRuns;
      this.crewMembers = snapshot.crewMembers;
      this.tasks = snapshot.tasks;
      this.crewRevisions = snapshot.crewRevisions;
      this.crewRecords = snapshot.crewRecords;
      this.reviews = snapshot.reviews;
      this.crewActivity = snapshot.crewActivity;
      this.topics = snapshot.topics;
      this.subscriptions = snapshot.subscriptions;
      this.roleDefinitions = snapshot.roleDefinitions;
      this.projects = snapshot.projects;
      this.effects.rollback();
      throw error;
    }
    this.effects.commit();
    return result;
  }

  afterCommit(callback: () => void): void {
    assertCrewMutationAllowed();
    this.effects.afterCommit(callback);
  }

  // Composite map key: tenant + project scope ('' = global) + role key. Tenant
  // ids and role keys are slugs (no spaces), so the space-delimited prefix used
  // by listRoleDefinitions ends on a delimiter and cannot collide across scopes.
  private roleKey(tenantId: string, projectPath: string, key: string): string {
    return `${tenantId} ${projectPath} ${key}`;
  }

  private projectKey(tenantId: string, projectPath: string): string {
    return `${tenantId} ${projectPath}`;
  }

  private actorKey(tenantId: string, id: string): string {
    return `${tenantId} ${id}`;
  }

  isSharedResourceId(id: string): boolean {
    if (id.startsWith('shared:')) return true;
    return [
      this.actors,
      this.crewRuns,
      this.crewMembers,
      this.tasks,
      this.messages,
      this.reservations,
    ].some((rows) =>
      [...rows.values()].some((row) => row.id === id && row.tenantId.startsWith('shared:')),
    );
  }
  getSharedScope(tenantId: string, scopeId: string): SharedScopeRecord | undefined {
    return structuredClone(this.sharedScopes.get(JSON.stringify([tenantId, scopeId])));
  }
  listSharedScopes(tenantId: string): SharedScopeRecord[] {
    return [...this.sharedScopes.values()]
      .filter((r) => r.tenantId === tenantId)
      .map((r) => structuredClone(r));
  }
  getSharedReconcileLease(
    tenantId: string,
    integrationId: string,
  ): SharedReconcileLease | undefined {
    return structuredClone(
      this.sharedReconcileLeases.get(JSON.stringify([tenantId, integrationId])),
    );
  }
  putSharedReconcileLease(record: SharedReconcileLease): void {
    assertCrewMutationAllowed();
    this.sharedReconcileLeases.set(
      JSON.stringify([record.tenantId, record.integrationId]),
      structuredClone(record),
    );
  }
  getSharedWebhook(
    tenantId: string,
    integrationId: string,
    deliveryId: string,
  ): SharedWebhookRecord | undefined {
    return structuredClone(
      this.sharedWebhooks.get(JSON.stringify([tenantId, integrationId, deliveryId])),
    );
  }
  putSharedWebhook(record: SharedWebhookRecord): void {
    assertCrewMutationAllowed();
    this.sharedWebhooks.set(
      JSON.stringify([record.tenantId, record.integrationId, record.deliveryId]),
      structuredClone(record),
    );
  }
  listSharedWebhooks(tenantId: string, integrationId: string): SharedWebhookRecord[] {
    return [...this.sharedWebhooks.values()]
      .filter(
        (r) => r.tenantId === tenantId && r.integrationId === integrationId && r.state === 'queued',
      )
      .slice(0, 100)
      .map((r) => structuredClone(r));
  }
  putSharedScope(record: SharedScopeRecord): void {
    assertCrewMutationAllowed();
    this.sharedScopes.set(
      JSON.stringify([record.tenantId, record.scopeId]),
      structuredClone(record),
    );
  }
  getSharedGrant(tenantId: string, scopeId: string, poolId: string): SharedGrantRecord | undefined {
    return structuredClone(this.sharedGrants.get(JSON.stringify([tenantId, scopeId, poolId])));
  }
  putSharedGrant(record: SharedGrantRecord): void {
    assertCrewMutationAllowed();
    this.sharedGrants.set(
      JSON.stringify([record.tenantId, record.scopeId, record.poolId]),
      structuredClone(record),
    );
  }
  getSharedSession(tenantId: string, sessionId: string): SharedSessionRecord | undefined {
    return structuredClone(this.sharedSessions.get(JSON.stringify([tenantId, sessionId])));
  }
  putSharedSession(record: SharedSessionRecord): void {
    assertCrewMutationAllowed();
    this.sharedSessions.set(
      JSON.stringify([record.tenantId, record.sessionId]),
      structuredClone(record),
    );
  }
  getSharedRequest(
    tenantId: string,
    credentialId: string,
    operation: string,
    requestId: string,
  ): SharedRequestRecord | undefined {
    return structuredClone(
      this.sharedRequests.get(JSON.stringify([tenantId, credentialId, operation, requestId])),
    );
  }
  putSharedRequest(record: SharedRequestRecord): void {
    assertCrewMutationAllowed();
    this.sharedRequests.set(
      JSON.stringify([record.tenantId, record.credentialId, record.operation, record.requestId]),
      structuredClone(record),
    );
  }
  listSharedRuns(tenantId: string): SharedRunRecord[] {
    return [...this.sharedRuns.values()]
      .filter((record) => record.tenantId === tenantId)
      .map((record) => structuredClone(record));
  }
  getSharedRun(tenantId: string, runId: string): SharedRunRecord | undefined {
    return structuredClone(this.sharedRuns.get(JSON.stringify([tenantId, runId])));
  }
  putSharedRun(record: SharedRunRecord): void {
    assertCrewMutationAllowed();
    this.sharedRuns.set(JSON.stringify([record.tenantId, record.runId]), structuredClone(record));
  }
  listSharedGrants(tenantId: string, scopeId: string): SharedGrantRecord[] {
    return [...this.sharedGrants.values()]
      .filter((row) => row.tenantId === tenantId && row.scopeId === scopeId)
      .map((row) => structuredClone(row));
  }
  listSharedSessions(tenantId: string, scopeId?: string): SharedSessionRecord[] {
    return [...this.sharedSessions.values()]
      .filter(
        (row) => row.tenantId === tenantId && (scopeId === undefined || row.scopeId === scopeId),
      )
      .map((row) => structuredClone(row));
  }

  getTenant(id: string): Tenant | undefined {
    return structuredClone(this.tenants.get(id));
  }
  insertTenant(tenant: Tenant): void {
    assertCrewMutationAllowed();
    this.tenants.set(tenant.id, structuredClone(tenant));
  }

  getActor(tenantId: string, id: string): Actor | undefined {
    return structuredClone(this.actors.get(this.actorKey(tenantId, id)));
  }
  insertActor(actor: Actor): void {
    assertCrewMutationAllowed();
    this.actors.set(this.actorKey(actor.tenantId, actor.id), structuredClone(actor));
  }
  listActors(tenantId: string): Actor[] {
    return [...this.actors.values()]
      .filter((a) => a.tenantId === tenantId)
      .map((a) => structuredClone(a));
  }
  listInboxForActor(tenantId: string, actorId: string, limit: number): InboxEntry[] {
    const rows = [...this.deliveries.values()]
      .filter((d) => d.tenantId === tenantId && d.recipientActorId === actorId)
      .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)); // newest-first
    const out: InboxEntry[] = [];
    for (const d of rows) {
      const message = this.messages.get(d.messageId);
      if (message) out.push(structuredClone({ delivery: d, message }));
      if (out.length >= limit) break;
    }
    return out;
  }

  insertCredential(credential: Credential): void {
    assertCrewMutationAllowed();
    this.credentials.set(credential.tokenHash, structuredClone(credential));
  }
  getCredentialByTokenHash(tokenHash: string): Credential | undefined {
    return structuredClone(this.credentials.get(tokenHash));
  }

  insertMessage(message: Message): void {
    assertCrewMutationAllowed();
    this.messages.set(message.id, snapshotMessage(message));
  }
  getMessage(tenantId: string, id: string): Message | undefined {
    const m = this.messages.get(id);
    return m && m.tenantId === tenantId ? structuredClone(m) : undefined;
  }
  getMessageByIdempotencyKey(tenantId: string, idempotencyKey: string): Message | undefined {
    for (const m of this.messages.values()) {
      if (m.tenantId === tenantId && m.idempotencyKey === idempotencyKey) return structuredClone(m);
    }
    return undefined;
  }

  insertDelivery(delivery: Delivery): void {
    assertCrewMutationAllowed();
    this.deliveries.set(delivery.id, structuredClone(delivery));
  }
  listPendingInbox(tenantId: string, recipientActorId: string, limit: number): InboxEntry[] {
    const out: InboxEntry[] = [];
    const pending = [...this.deliveries.values()]
      .filter(
        (d) =>
          d.tenantId === tenantId &&
          d.recipientActorId === recipientActorId &&
          d.state === 'pending',
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const d of pending) {
      const message = this.messages.get(d.messageId);
      if (message) out.push(structuredClone({ delivery: d, message }));
      if (out.length >= limit) break;
    }
    return out;
  }
  getDeliveryForMessageAndRecipient(
    tenantId: string,
    messageId: string,
    recipientActorId: string,
  ): Delivery | undefined {
    for (const d of this.deliveries.values()) {
      if (
        d.tenantId === tenantId &&
        d.messageId === messageId &&
        d.recipientActorId === recipientActorId
      ) {
        return structuredClone(d);
      }
    }
    return undefined;
  }
  messageHasAnyDelivery(tenantId: string, messageId: string): boolean {
    for (const d of this.deliveries.values()) {
      if (d.tenantId === tenantId && d.messageId === messageId) return true;
    }
    return false;
  }
  countDeliveriesForMessage(tenantId: string, messageId: string): number {
    let n = 0;
    for (const d of this.deliveries.values()) {
      if (d.tenantId === tenantId && d.messageId === messageId) n += 1;
    }
    return n;
  }
  setDeliveryState(id: string, state: DeliveryState, ackedAt: string | null): void {
    assertCrewMutationAllowed();
    const d = this.deliveries.get(id);
    if (d) this.deliveries.set(id, { ...d, state, ackedAt });
  }
  ageOutDeliveriesBefore(cutoffIso: string): number {
    assertCrewMutationAllowed();
    let n = 0;
    for (const d of this.deliveries.values()) {
      if (!d.tenantId.startsWith('shared:') && d.state === 'pending' && d.createdAt < cutoffIso) {
        this.deliveries.set(d.id, { ...d, state: 'aged_out' });
        n += 1;
      }
    }
    return n;
  }

  upsertPresence(presence: Presence): void {
    assertCrewMutationAllowed();
    this.presences.set(presence.actorId, structuredClone(presence));
  }
  getPresence(tenantId: string, actorId: string): Presence | undefined {
    const p = this.presences.get(actorId);
    return p && p.tenantId === tenantId ? structuredClone(p) : undefined;
  }
  listPresence(tenantId: string): Presence[] {
    return [...this.presences.values()]
      .filter((p) => p.tenantId === tenantId)
      .map((p) => structuredClone(p));
  }
  listOnlinePresenceAllTenants(): Presence[] {
    return [...this.presences.values()].filter((p) => p.online).map((p) => structuredClone(p));
  }
  setPresenceOnline(actorId: string, online: boolean, updatedAt: string): void {
    assertCrewMutationAllowed();
    const p = this.presences.get(actorId);
    if (p) this.presences.set(actorId, { ...p, online, updatedAt });
  }

  insertReservation(reservation: Reservation): void {
    assertCrewMutationAllowed();
    this.reservations.set(reservation.id, structuredClone(reservation));
  }
  getReservation(tenantId: string, id: string): Reservation | undefined {
    const r = this.reservations.get(id);
    return r && r.tenantId === tenantId ? structuredClone(r) : undefined;
  }
  getHeldReservationByPath(tenantId: string, path: string): Reservation | undefined {
    for (const r of this.reservations.values()) {
      if (r.tenantId === tenantId && r.path === path && r.state === 'held')
        return structuredClone(r);
    }
    return undefined;
  }
  listHeldReservations(tenantId: string): Reservation[] {
    return [...this.reservations.values()]
      .filter((r) => r.tenantId === tenantId && r.state === 'held')
      .map((r) => structuredClone(r));
  }
  releaseReservation(id: string, releasedAt: string): void {
    assertCrewMutationAllowed();
    const r = this.reservations.get(id);
    if (r) this.reservations.set(id, { ...r, state: 'released', releasedAt });
  }
  releaseHeldReservationsByHolder(holderActorId: string, releasedAt: string): string[] {
    assertCrewMutationAllowed();
    const paths: string[] = [];
    for (const r of this.reservations.values()) {
      if (r.holderActorId === holderActorId && r.state === 'held') {
        this.reservations.set(r.id, { ...r, state: 'released', releasedAt });
        paths.push(r.path);
      }
    }
    return paths;
  }

  insertCrewRun(run: CrewRun): void {
    assertCrewMutationAllowed();
    this.crewRuns.set(run.id, snapshotRun(run));
    this.crewRevisions.set(run.id, 0);
  }
  getCrewRun(tenantId: string, id: string): CrewRun | undefined {
    const r = this.crewRuns.get(id);
    return r && r.tenantId === tenantId ? structuredClone(r) : undefined;
  }
  updateCrewRun(run: CrewRun): void {
    assertCrewMutationAllowed();
    this.crewRuns.set(run.id, snapshotRun(run));
    this.bumpCrewRevision(run.id);
  }
  listCrewRuns(tenantId: string): CrewRun[] {
    return [...this.crewRuns.values()]
      .filter((r) => r.tenantId === tenantId)
      .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .map((r) => structuredClone(r));
  }

  insertCrewMember(member: CrewMember): void {
    assertCrewMutationAllowed();
    this.crewMembers.set(member.id, structuredClone(member));
  }
  getCrewMember(tenantId: string, id: string): CrewMember | undefined {
    const m = this.crewMembers.get(id);
    return m && m.tenantId === tenantId ? structuredClone(m) : undefined;
  }
  listCrewMembers(crewRunId: string): CrewMember[] {
    return [...this.crewMembers.values()]
      .filter((m) => m.crewRunId === crewRunId)
      .map((m) => structuredClone(m));
  }
  getCrewMemberByThreadId(tenantId: string, bbThreadId: string): CrewMember | undefined {
    for (const m of this.crewMembers.values()) {
      if (m.tenantId === tenantId && m.bbThreadId === bbThreadId) return structuredClone(m);
    }
    return undefined;
  }
  updateCrewMember(member: CrewMember): void {
    assertCrewMutationAllowed();
    this.crewMembers.set(member.id, structuredClone(member));
  }

  getCrewRevision(tenantId: string, runId: string): number {
    if (!this.getCrewRun(tenantId, runId)) throw new PostboxError('NOT_FOUND', 'unknown run');
    return this.crewRevisions.get(runId) ?? 0;
  }
  private bumpCrewRevision(runId: string): void {
    if (this.crewRuns.has(runId))
      this.crewRevisions.set(runId, (this.crewRevisions.get(runId) ?? 0) + 1);
  }
  withCrewTransaction<T>(
    tenantId: string,
    runId: string,
    expectedRevision: number | null,
    operation: () => T & (T extends PromiseLike<unknown> ? never : unknown),
  ): T {
    assertSynchronousCrewCallback(operation);
    return this.transaction(() => {
      const revision = this.getCrewRevision(tenantId, runId);
      if (expectedRevision !== null && expectedRevision !== revision)
        throw new PostboxError('CONFLICT', 'stale crew revision');
      return runSynchronousCrewCallback(operation);
    });
  }

  getCrewRecord(
    tenantId: string,
    runId: string,
    kind: CrewChangeRecord['kind'],
    key: string,
  ): CrewChangeRecord | undefined {
    const record = this.crewRecords.get(JSON.stringify([tenantId, runId, kind, key]));
    return record ? structuredClone(record) : undefined;
  }
  listCrewRecords(tenantId: string, runId: string): CrewChangeRecord[] {
    return [...this.crewRecords.values()]
      .filter((r) => r.tenantId === tenantId && r.crewRunId === runId)
      .map((r) => structuredClone(r));
  }
  putCrewRecord(record: CrewChangeRecord): CrewChangeRecord {
    assertCrewMutationAllowed();
    this.getCrewRevision(record.tenantId, record.crewRunId);
    const previous = this.getCrewRecord(record.tenantId, record.crewRunId, record.kind, record.key);
    if (previous) {
      if (canonicalCrewPayload(previous.payload) !== canonicalCrewPayload(record.payload))
        throw new PostboxError('CONFLICT', 'idempotency conflict');
      return previous;
    }
    this.crewRecords.set(
      JSON.stringify([record.tenantId, record.crewRunId, record.kind, record.key]),
      snapshotRecord(record),
    );
    this.bumpCrewRevision(record.crewRunId);
    return structuredClone(record);
  }

  insertTask(task: Task): void {
    assertCrewMutationAllowed();
    this.tasks.set(task.id, structuredClone(task));
    this.bumpCrewRevision(task.crewRunId);
  }
  getTask(tenantId: string, id: string): Task | undefined {
    const t = this.tasks.get(id);
    return t && t.tenantId === tenantId ? structuredClone(t) : undefined;
  }
  listTasks(crewRunId: string): Task[] {
    return [...this.tasks.values()]
      .filter((t) => t.crewRunId === crewRunId)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((t) => structuredClone(t));
  }
  updateTask(task: Task): void {
    assertCrewMutationAllowed();
    this.tasks.set(task.id, structuredClone(task));
    this.bumpCrewRevision(task.crewRunId);
  }
  claimOneReadyTask(
    crewRunId: string,
    workerActorId: string,
    roleKey: string,
    now: string,
  ): Task | undefined {
    assertCrewMutationAllowed();
    // A task with no role is a plain `worker` task; a tagged task is claimable
    // only by a member whose role key matches (feature 006 FR-005).
    const ready = [...this.tasks.values()]
      .filter(
        (t) =>
          t.crewRunId === crewRunId &&
          t.state === 'ready' &&
          (t.role ? t.role === roleKey : roleKey === 'worker'),
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const task = ready[0];
    if (!task) return undefined;
    const claimed: Task = { ...task, state: 'claimed', claimedBy: workerActorId, updatedAt: now };
    this.tasks.set(task.id, claimed);
    this.bumpCrewRevision(crewRunId);
    return structuredClone(claimed);
  }

  insertReview(review: Review): void {
    assertCrewMutationAllowed();
    if (this.listReviewsForTask(review.taskId).some((r) => r.attempt === review.attempt))
      throw new PostboxError('CONFLICT', 'review already recorded for attempt');
    this.reviews.set(review.id, structuredClone(review));
    this.bumpCrewRevision(review.crewRunId);
  }
  listReviewsForTask(taskId: string): Review[] {
    return [...this.reviews.values()]
      .filter((r) => r.taskId === taskId)
      .map((r) => structuredClone(r));
  }

  listRoleDefinitions(tenantId: string, projectPath = ''): RoleDefinition[] {
    const prefix = `${tenantId} ${projectPath} `;
    return [...this.roleDefinitions.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([, def]) => structuredClone(def))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
  getRoleDefinition(tenantId: string, key: string, projectPath = ''): RoleDefinition | undefined {
    const def = this.roleDefinitions.get(this.roleKey(tenantId, projectPath, key));
    return def ? structuredClone(def) : undefined;
  }
  upsertRoleDefinition(tenantId: string, def: RoleDefinition, projectPath = ''): void {
    assertCrewMutationAllowed();
    this.roleDefinitions.set(this.roleKey(tenantId, projectPath, def.key), structuredClone(def));
  }
  deleteRoleDefinition(tenantId: string, key: string, projectPath = ''): void {
    assertCrewMutationAllowed();
    this.roleDefinitions.delete(this.roleKey(tenantId, projectPath, key));
  }

  getProject(tenantId: string, projectPath: string): ProjectSettings | undefined {
    const p = this.projects.get(this.projectKey(tenantId, projectPath));
    return p ? structuredClone(p) : undefined;
  }
  upsertProject(project: ProjectSettings): void {
    assertCrewMutationAllowed();
    this.projects.set(
      this.projectKey(project.tenantId, project.projectPath),
      structuredClone(project),
    );
  }
  listProjects(tenantId: string): ProjectSettings[] {
    return [...this.projects.values()]
      .filter((p) => p.tenantId === tenantId)
      .sort((a, b) => (a.projectPath < b.projectPath ? -1 : a.projectPath > b.projectPath ? 1 : 0))
      .map((p) => structuredClone(p));
  }
  countLiveCrewWorkers(tenantId: string): number {
    return [...this.crewMembers.values()].filter(
      (m) => m.tenantId === tenantId && (m.state === 'spawning' || m.state === 'active'),
    ).length;
  }

  insertCrewActivity(event: CrewActivityEvent): void {
    assertCrewMutationAllowed();
    this.crewActivity.push(structuredClone(event));
  }
  listCrewActivity(crewRunId: string): CrewActivityEvent[] {
    return this.crewActivity
      .filter((e) => e.crewRunId === crewRunId)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((e) => structuredClone(e));
  }

  getTopicByName(tenantId: string, name: string): Topic | undefined {
    for (const t of this.topics.values()) {
      if (t.tenantId === tenantId && t.name === name) return structuredClone(t);
    }
    return undefined;
  }
  insertTopic(topic: Topic): void {
    assertCrewMutationAllowed();
    this.topics.set(topic.id, structuredClone(topic));
  }
  insertSubscription(subscription: Subscription): void {
    assertCrewMutationAllowed();
    const existing = [...this.subscriptions.values()].find(
      (s) => s.topicId === subscription.topicId && s.actorId === subscription.actorId,
    );
    if (!existing) this.subscriptions.set(subscription.id, structuredClone(subscription));
  }
  deleteSubscription(topicId: string, actorId: string): void {
    assertCrewMutationAllowed();
    for (const [id, s] of this.subscriptions) {
      if (s.topicId === topicId && s.actorId === actorId) this.subscriptions.delete(id);
    }
  }
  listSubscribedTopicNames(tenantId: string, actorId: string): string[] {
    const names: string[] = [];
    for (const s of this.subscriptions.values()) {
      if (s.tenantId === tenantId && s.actorId === actorId) {
        const topic = this.topics.get(s.topicId);
        if (topic) names.push(topic.name);
      }
    }
    return names;
  }
  listSubscriberActorIds(tenantId: string, topicName: string): string[] {
    const topic = this.getTopicByName(tenantId, topicName);
    if (!topic) return [];
    return [...this.subscriptions.values()]
      .filter((s) => s.topicId === topic.id)
      .map((s) => s.actorId);
  }

  close(): void {
    assertCrewMutationAllowed();
    // no-op
  }
}
