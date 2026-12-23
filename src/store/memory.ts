import { isAbsolute } from 'node:path';
import type { ConsultationRecord } from '../domain/consultation';
import { terminal, type OrdinaryRecord } from '../domain/ordinary-consultation';
import type { CrossCrewDependency, CrossCrewPact } from '../domain/cross-crew';
import {
  isDutyDue,
  type Duty,
  type InputFilter,
  type InputKind,
  type InputRecord,
  type InputWrite,
} from '../domain/crew-input';
import {
  supervisorOriginKey,
  type SupervisorOrigin,
  type SupervisionCursor,
  type SupervisionOriginPageEntry,
  type SupervisionRecord,
} from '../domain/supervision';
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
import type {
  QuotaWindowState,
  RunGitState,
  TaskAttemptGitRecord,
  TaskDecisionRecord,
} from '../domain/wave1-types';
import { isCurrentAttemptShipped } from '../domain/taskgraph';
import {
  assertCrewMutationAllowed,
  assertSynchronousCrewCallback,
  runSynchronousCrewCallback,
  canonicalCrewPayload,
  validateCrossCrewDependency,
  validateCrossCrewPact,
  type CrossCrewDependencyFilter,
  type CrossCrewPactFilter,
  type HistoryCrewRunsPage,
  type InboxEntry,
  type RunTaskCounts,
  type Store,
  type StoredRunGitState,
  type StoredSlotQuota,
} from './store';
import { TransactionEffects } from './transaction-effects';
import { BUILTIN_ROLE_PRESETS } from '../services/role-presets';
import type { GeneratedStorageRegistry } from '../storage/types';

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

/** Match SQLite's default BINARY ordering for persisted text. */
function compareText(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** In-memory Store for fast tests. Not durable. */
export class MemoryStore implements Store {
  readonly attributableCrewIdentity = true;

  blessCrewIdentityLineage(): void {
    assertCrewMutationAllowed();
  }
  private inputRows = new Map<string, InputRecord<InputKind>>();
  private inputSequence = 0;
  private generatedStorageRegistry: GeneratedStorageRegistry | undefined;
  private sharedReconcileLeases = new Map<string, SharedReconcileLease>();
  private sharedWebhooks = new Map<string, SharedWebhookRecord>();
  private sharedScopes = new Map<string, SharedScopeRecord>();
  private sharedGrants = new Map<string, SharedGrantRecord>();
  private sharedSessions = new Map<string, SharedSessionRecord>();
  private sharedRequests = new Map<string, SharedRequestRecord>();
  private sharedRuns = new Map<string, SharedRunRecord>();
  private crossCrewPacts = new Map<string, CrossCrewPact>();
  private crossCrewDependencies = new Map<string, CrossCrewDependency>();

  saveInput<K extends InputKind>(record: InputWrite<K>): void {
    assertCrewMutationAllowed();
    const key = JSON.stringify([record.kind, record.tenantId, record.runId, record.key]);
    const sequence = this.inputRows.get(key)?.sequence ?? ++this.inputSequence;
    this.inputRows.set(key, structuredClone({ ...record, sequence }));
  }

  input<K extends InputKind>(
    kind: K,
    tenantId: string,
    runId: string,
    key: string,
  ): InputRecord<K> | undefined {
    return structuredClone(this.inputRows.get(JSON.stringify([kind, tenantId, runId, key]))) as
      InputRecord<K> | undefined;
  }

  listInput<K extends InputKind>(kind: K, filter: InputFilter): InputRecord<K>[] {
    const keys = filter.keys && new Set(filter.keys);
    return structuredClone(
      [...this.inputRows.values()]
        .filter(
          (row) =>
            row.kind === kind &&
            row.tenantId === filter.tenantId &&
            (!keys || keys.has(row.key)) &&
            (filter.runId === undefined || row.runId === filter.runId) &&
            (filter.index === undefined || row.index === filter.index) &&
            (filter.memberIndex === undefined ||
              (row.memberIndex ?? null) === filter.memberIndex) &&
            (filter.dueBy === undefined ||
              (row.kind === 'duty' && isDutyDue(row.value as Duty, filter.dueBy))) &&
            row.sequence > (filter.after ?? 0) &&
            row.sequence <= (filter.through ?? Infinity),
        )
        .slice(0, filter.limit),
    ) as InputRecord<K>[];
  }

  inputHighWater(): number {
    return this.inputSequence;
  }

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
  private taskFailureProofs = new Map<string, string>();
  private crewRevisions = new Map<string, number>();
  private supervisionRecords: SupervisionRecord[] = [];
  private supervisionCursor: SupervisionCursor | undefined;
  private crewRecords = new Map<string, CrewChangeRecord>();
  private taskDecisions = new Map<string, TaskDecisionRecord>();
  private runGitStates = new Map<string, StoredRunGitState>();
  private taskAttemptGit = new Map<string, TaskAttemptGitRecord>();
  private slotQuotas = new Map<string, StoredSlotQuota>();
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

  private consultationPreparations = new Map<string, ConsultationRecord>();
  private ordinary = new Map<string, OrdinaryRecord>();
  private ordinaryThreads = new Map<string, string>();
  getOrdinary(id: string) {
    return structuredClone(this.ordinary.get(id));
  }
  activeOrdinary() {
    return [...this.ordinary.values()]
      .filter((record) => !terminal(record.view))
      .map((record) => structuredClone(record));
  }
  saveOrdinary(record: OrdinaryRecord) {
    assertCrewMutationAllowed();
    this.ordinary.set(record.view.id, structuredClone(record));
  }
  bindOrdinaryThread(threadId: string, intentId: string) {
    assertCrewMutationAllowed();
    if (this.ordinaryThreads.has(threadId)) return false;
    this.ordinaryThreads.set(threadId, intentId);
    return true;
  }
  getConsultation(tenantId: string, actorId: string, id: string): ConsultationRecord | undefined {
    const record = this.consultationPreparations.get(id);
    return record?.tenantId === tenantId && record.actorId === actorId
      ? structuredClone(record)
      : undefined;
  }
  findConsultationByKey(
    tenantId: string,
    actorId: string,
    key: string,
  ): ConsultationRecord | undefined {
    const record = [...this.consultationPreparations.values()].find(
      (r) => r.tenantId === tenantId && r.actorId === actorId && r.key === key,
    );
    return record ? structuredClone(record) : undefined;
  }
  countPreparedConsultations(tenantId: string, actorId: string): number {
    return [...this.consultationPreparations.values()].filter(
      (r) => r.tenantId === tenantId && r.actorId === actorId && r.view.state === 'prepared',
    ).length;
  }
  insertConsultation(record: ConsultationRecord): void {
    assertCrewMutationAllowed();
    if (
      this.consultationPreparations.has(record.view.id) ||
      this.findConsultationByKey(record.tenantId, record.actorId, record.key)
    )
      throw new PostboxError('CONFLICT', 'consultation preparation already exists');
    this.consultationPreparations.set(record.view.id, structuredClone(record));
  }
  replaceConsultation(record: ConsultationRecord, expectedVersion: number): void {
    assertCrewMutationAllowed();
    const current = this.getConsultation(record.tenantId, record.actorId, record.view.id);
    if (!current || current.view.version !== expectedVersion)
      throw new PostboxError('CONFLICT', 'consultation version changed');
    this.consultationPreparations.set(record.view.id, structuredClone(record));
  }

  private readonly effects = new TransactionEffects();

  transaction<T>(operation: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T {
    assertCrewMutationAllowed();
    assertSynchronousCrewCallback(operation);
    const snapshot = structuredClone({
      consultationPreparations: this.consultationPreparations,
      ordinary: this.ordinary,
      ordinaryThreads: this.ordinaryThreads,
      generatedStorageRegistry: this.generatedStorageRegistry,
      sharedReconcileLeases: this.sharedReconcileLeases,
      sharedWebhooks: this.sharedWebhooks,
      sharedScopes: this.sharedScopes,
      sharedGrants: this.sharedGrants,
      sharedSessions: this.sharedSessions,
      sharedRequests: this.sharedRequests,
      sharedRuns: this.sharedRuns,
      crossCrewPacts: this.crossCrewPacts,
      crossCrewDependencies: this.crossCrewDependencies,
      tenants: this.tenants,
      inputRows: this.inputRows,
      inputSequence: this.inputSequence,
      actors: this.actors,
      credentials: this.credentials,
      messages: this.messages,
      deliveries: this.deliveries,
      presences: this.presences,
      reservations: this.reservations,
      crewRuns: this.crewRuns,
      crewMembers: this.crewMembers,
      tasks: this.tasks,
      taskFailureProofs: this.taskFailureProofs,
      crewRevisions: this.crewRevisions,
      crewRecords: this.crewRecords,
      taskDecisions: this.taskDecisions,
      runGitStates: this.runGitStates,
      taskAttemptGit: this.taskAttemptGit,
      slotQuotas: this.slotQuotas,
      supervisionRecords: this.supervisionRecords,
      supervisionCursor: this.supervisionCursor,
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
      this.consultationPreparations = snapshot.consultationPreparations;
      this.ordinary = snapshot.ordinary;
      this.ordinaryThreads = snapshot.ordinaryThreads;
      this.generatedStorageRegistry = snapshot.generatedStorageRegistry;
      this.sharedReconcileLeases = snapshot.sharedReconcileLeases;
      this.sharedWebhooks = snapshot.sharedWebhooks;
      this.sharedScopes = snapshot.sharedScopes;
      this.sharedGrants = snapshot.sharedGrants;
      this.sharedSessions = snapshot.sharedSessions;
      this.sharedRequests = snapshot.sharedRequests;
      this.sharedRuns = snapshot.sharedRuns;
      this.crossCrewPacts = snapshot.crossCrewPacts;
      this.crossCrewDependencies = snapshot.crossCrewDependencies;
      this.tenants = snapshot.tenants;
      this.inputRows = snapshot.inputRows;
      this.inputSequence = snapshot.inputSequence;
      this.actors = snapshot.actors;
      this.credentials = snapshot.credentials;
      this.messages = snapshot.messages;
      this.deliveries = snapshot.deliveries;
      this.presences = snapshot.presences;
      this.reservations = snapshot.reservations;
      this.crewRuns = snapshot.crewRuns;
      this.crewMembers = snapshot.crewMembers;
      this.tasks = snapshot.tasks;
      this.taskFailureProofs = snapshot.taskFailureProofs;
      this.crewRevisions = snapshot.crewRevisions;
      this.crewRecords = snapshot.crewRecords;
      this.taskDecisions = snapshot.taskDecisions;
      this.runGitStates = snapshot.runGitStates;
      this.taskAttemptGit = snapshot.taskAttemptGit;
      this.slotQuotas = snapshot.slotQuotas;
      this.supervisionRecords = snapshot.supervisionRecords;
      this.supervisionCursor = snapshot.supervisionCursor;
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

  getGeneratedStorageRegistry(): GeneratedStorageRegistry | undefined {
    return structuredClone(this.generatedStorageRegistry);
  }
  saveGeneratedStorageRegistry(
    expectedRevision: number,
    value: GeneratedStorageRegistry,
  ): GeneratedStorageRegistry {
    assertCrewMutationAllowed();
    if ((this.generatedStorageRegistry?.revision ?? 0) !== expectedRevision)
      throw new PostboxError('CONFLICT', 'stale storage revision');
    this.generatedStorageRegistry = jsonSnapshot({ ...value, revision: expectedRevision + 1 });
    return structuredClone(this.generatedStorageRegistry);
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
  getCrossCrewPact(tenantId: string, scopeId: string, pactId: string): CrossCrewPact | undefined {
    const record = this.crossCrewPacts.get(pactId);
    return record?.tenantId === tenantId && record.scopeId === scopeId
      ? structuredClone(record)
      : undefined;
  }
  listCrossCrewPacts(
    tenantId: string,
    scopeId: string,
    filter: CrossCrewPactFilter = {},
  ): CrossCrewPact[] {
    return [...this.crossCrewPacts.values()]
      .filter(
        (record) =>
          record.tenantId === tenantId &&
          record.scopeId === scopeId &&
          (filter.state === undefined || record.state === filter.state) &&
          (filter.runId === undefined ||
            record.proposerRunId === filter.runId ||
            record.targetRunId === filter.runId),
      )
      .sort((a, b) => (a.pactId < b.pactId ? -1 : a.pactId > b.pactId ? 1 : 0))
      .map((record) => structuredClone(record));
  }
  putCrossCrewPact(record: CrossCrewPact): void {
    assertCrewMutationAllowed();
    validateCrossCrewPact(record);
    const existing = this.crossCrewPacts.get(record.pactId);
    if (
      existing &&
      (existing.tenantId !== record.tenantId ||
        existing.scopeId !== record.scopeId ||
        existing.proposerRunId !== record.proposerRunId ||
        existing.targetRunId !== record.targetRunId)
    ) {
      throw new PostboxError('CONFLICT', 'cross-crew pact identity cannot change');
    }
    this.crossCrewPacts.set(record.pactId, jsonSnapshot(record));
  }
  getCrossCrewDependency(
    tenantId: string,
    scopeId: string,
    depId: string,
  ): CrossCrewDependency | undefined {
    const record = this.crossCrewDependencies.get(depId);
    return record?.tenantId === tenantId && record.scopeId === scopeId
      ? structuredClone(record)
      : undefined;
  }
  listCrossCrewDependencies(
    tenantId: string,
    scopeId: string,
    filter: CrossCrewDependencyFilter = {},
  ): CrossCrewDependency[] {
    return [...this.crossCrewDependencies.values()]
      .filter(
        (record) =>
          record.tenantId === tenantId &&
          record.scopeId === scopeId &&
          (filter.state === undefined || record.state === filter.state) &&
          (filter.dependentRunId === undefined ||
            record.dependentRunId === filter.dependentRunId) &&
          (filter.upstreamRunId === undefined || record.upstreamRunId === filter.upstreamRunId),
      )
      .sort((a, b) => compareText(a.depId, b.depId))
      .map((record) => structuredClone(record));
  }
  putCrossCrewDependency(record: CrossCrewDependency): void {
    assertCrewMutationAllowed();
    validateCrossCrewDependency(record);
    const existing = this.crossCrewDependencies.get(record.depId);
    if (
      existing &&
      (existing.tenantId !== record.tenantId ||
        existing.scopeId !== record.scopeId ||
        existing.dependentRunId !== record.dependentRunId ||
        existing.dependentTaskId !== record.dependentTaskId ||
        existing.upstreamRunId !== record.upstreamRunId ||
        existing.upstreamTaskId !== record.upstreamTaskId)
    ) {
      throw new PostboxError('CONFLICT', 'cross-crew dependency identity cannot change');
    }
    this.crossCrewDependencies.set(record.depId, jsonSnapshot(record));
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
  getHeldReservationByPath(
    tenantId: string,
    path: string,
    crewRunId?: string | null,
  ): Reservation | undefined {
    const globalScope = isAbsolute(path);
    const scope = crewRunId ?? '';
    for (const r of this.reservations.values()) {
      if (
        r.tenantId === tenantId &&
        r.path === path &&
        (globalScope || (r.crewRunId ?? '') === scope) &&
        r.state === 'held'
      ) {
        return structuredClone(r);
      }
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

  private isActiveOrRecentCrewRun(run: CrewRun, cutoffIso: string): boolean {
    if (run.state !== 'done' && run.state !== 'stopped' && run.state !== 'failed') return true;
    if (run.updatedAt >= cutoffIso) return true;
    if (run.state === 'failed') {
      return run.summary?.acknowledged !== true && typeof run.summary?.acknowledgedAt !== 'string';
    }
    return false;
  }

  private isHistoryCrewRun(run: CrewRun, cutoffIso: string): boolean {
    if (run.state === 'done' || run.state === 'stopped') return run.updatedAt < cutoffIso;
    if (run.state === 'failed') {
      return run.summary?.acknowledged === true || typeof run.summary?.acknowledgedAt === 'string';
    }
    return false;
  }

  private compareRunsByUpdatedDesc(a: CrewRun, b: CrewRun): number {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  }

  listActiveAndRecentCrewRuns(tenantId: string, cutoffIso: string): CrewRun[] {
    return [...this.crewRuns.values()]
      .filter((r) => r.tenantId === tenantId && this.isActiveOrRecentCrewRun(r, cutoffIso))
      .sort((a, b) => this.compareRunsByUpdatedDesc(a, b))
      .map((r) => structuredClone(r));
  }

  countHistoryCrewRuns(tenantId: string, cutoffIso: string): number {
    let count = 0;
    for (const run of this.crewRuns.values()) {
      if (run.tenantId === tenantId && this.isHistoryCrewRun(run, cutoffIso)) count++;
    }
    return count;
  }

  listHistoryCrewRuns(
    tenantId: string,
    cutoffIso: string,
    options: { limit: number; cursor?: string },
  ): HistoryCrewRunsPage {
    const limit = Math.max(1, Math.floor(options.limit));
    const all = [...this.crewRuns.values()]
      .filter((r) => r.tenantId === tenantId && this.isHistoryCrewRun(r, cutoffIso))
      .sort((a, b) => this.compareRunsByUpdatedDesc(a, b));
    const total = all.length;
    let filtered = all;
    if (options.cursor) {
      const sep = options.cursor.indexOf('|');
      if (sep > 0) {
        const cursorUpdatedAt = options.cursor.slice(0, sep);
        const cursorId = options.cursor.slice(sep + 1);
        filtered = all.filter(
          (r) =>
            r.updatedAt < cursorUpdatedAt || (r.updatedAt === cursorUpdatedAt && r.id < cursorId),
        );
      }
    }
    const page = filtered.slice(0, limit).map((r) => structuredClone(r));
    const hasMore = filtered.length > limit;
    const last = page.at(-1);
    return {
      runs: page,
      nextCursor: hasMore && last ? `${last.updatedAt}|${last.id}` : null,
      total,
    };
  }

  newestCrewRunId(tenantId: string): string | undefined {
    let newest: string | undefined;
    for (const run of this.crewRuns.values()) {
      if (run.tenantId === tenantId && (!newest || run.id > newest)) newest = run.id;
    }
    return newest;
  }

  listCrewRunsAfter(tenantId: string, after: string, through: string, limit: number): CrewRun[] {
    return [...this.crewRuns.values()]
      .filter((run) => run.tenantId === tenantId && run.id > after && run.id <= through)
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map(snapshotRun);
  }

  listExecutingCrewRuns(): CrewRun[] {
    return [...this.crewRuns.values()]
      .filter((r) => r.state === 'executing')
      .map((r) => structuredClone(r));
  }

  listCapacityCandidates(afterRunId: string, limit: number): CrewRun[] {
    return [...this.crewRuns.values()]
      .filter((r) => r.id > afterRunId && ['executing', 'reviewing', 'paused'].includes(r.state))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, limit)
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
  listLiveMemberThreads(tenantId: string, after: string, limit: number): string[] {
    return [...this.crewMembers.values()]
      .filter((m) => m.tenantId === tenantId && ['active', 'spawning'].includes(m.state))
      .flatMap((m) => (m.bbThreadId && m.bbThreadId > after ? [m.bbThreadId] : []))
      .sort()
      .slice(0, limit);
  }
  getCrewMemberByThreadId(tenantId: string, bbThreadId: string): CrewMember | undefined {
    for (const m of this.crewMembers.values()) {
      if (m.tenantId === tenantId && m.bbThreadId === bbThreadId) return structuredClone(m);
    }
    return undefined;
  }
  getUniqueCrewMemberByThreadId(tenantId: string, threadId: string): CrewMember | undefined {
    let member: CrewMember | undefined;
    for (const candidate of this.crewMembers.values()) {
      if (candidate.tenantId !== tenantId || candidate.bbThreadId !== threadId) continue;
      if (member) return undefined;
      member = candidate;
    }
    return member && structuredClone(member);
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
    if (record.kind !== 'embedded_capacity') this.bumpCrewRevision(record.crewRunId);
    return structuredClone(record);
  }

  insertTaskDecision(record: TaskDecisionRecord): void {
    assertCrewMutationAllowed();
    if (this.taskDecisions.has(record.id))
      throw new PostboxError('CONFLICT', 'duplicate task decision');
    this.taskDecisions.set(record.id, structuredClone(record));
  }

  appendTaskDecisions(
    first: string | readonly TaskDecisionRecord[],
    second?: readonly TaskDecisionRecord[],
  ): void {
    assertCrewMutationAllowed();
    const tenantId = typeof first === 'string' ? first : undefined;
    const entries = typeof first === 'string' ? (second ?? []) : first;
    const seen = new Set<string>();
    for (const entry of entries) {
      if (tenantId !== undefined && entry.tenantId !== tenantId) {
        throw new PostboxError('INVALID_BODY', 'task decision tenant mismatch');
      }
      if (seen.has(entry.id) || this.taskDecisions.has(entry.id)) {
        throw new PostboxError('CONFLICT', 'duplicate task decision');
      }
      seen.add(entry.id);
    }
    for (const entry of entries) {
      this.taskDecisions.set(entry.id, structuredClone(entry));
    }
  }

  listTaskDecisions(
    tenantId: string,
    crewRunId: string,
    taskId?: string | null,
  ): TaskDecisionRecord[] {
    return structuredClone(
      [...this.taskDecisions.values()]
        .filter(
          (row) =>
            row.tenantId === tenantId &&
            row.crewRunId === crewRunId &&
            (taskId === undefined || taskId === null || row.taskId === taskId),
        )
        .sort((a, b) => compareText(a.createdAt, b.createdAt) || compareText(a.id, b.id)),
    );
  }

  upsertRunGitState(state: RunGitState & { charterSha256?: string | null }): void {
    assertCrewMutationAllowed();
    const key = JSON.stringify([state.tenantId, state.crewRunId]);
    const charterSha256 =
      state.charterSha256 === undefined
        ? (this.runGitStates.get(key)?.charterSha256 ?? null)
        : state.charterSha256;
    this.runGitStates.set(key, structuredClone({ ...state, charterSha256 }));
  }

  getRunGitState(tenantId: string, crewRunId: string): StoredRunGitState | undefined {
    return structuredClone(this.runGitStates.get(JSON.stringify([tenantId, crewRunId])));
  }

  upsertTaskAttemptGit(record: TaskAttemptGitRecord): void {
    assertCrewMutationAllowed();
    const { tenantId, crewRunId, taskId, attempt } = record;
    this.taskAttemptGit.set(
      JSON.stringify([tenantId, crewRunId, taskId, attempt]),
      structuredClone(record),
    );
  }

  getTaskAttemptGit(
    tenantId: string,
    crewRunId: string,
    taskId: string,
    attempt: number,
  ): TaskAttemptGitRecord | undefined {
    return structuredClone(
      this.taskAttemptGit.get(JSON.stringify([tenantId, crewRunId, taskId, attempt])),
    );
  }

  listTaskAttemptGit(tenantId: string, crewRunId: string): TaskAttemptGitRecord[] {
    return structuredClone(
      [...this.taskAttemptGit.values()]
        .filter((row) => row.tenantId === tenantId && row.crewRunId === crewRunId)
        .sort((a, b) => compareText(a.taskId, b.taskId) || a.attempt - b.attempt),
    );
  }

  upsertSlotQuotaState(tenantId: string, nodeId: string, quota: QuotaWindowState): void {
    assertCrewMutationAllowed();
    this.slotQuotas.set(
      JSON.stringify([tenantId, nodeId, quota.provider]),
      structuredClone({ ...quota, tenantId, nodeId }),
    );
  }

  listSlotQuotaStates(tenantId: string, nodeId?: string): StoredSlotQuota[] {
    return structuredClone(
      [...this.slotQuotas.values()]
        .filter(
          (row) => row.tenantId === tenantId && (nodeId === undefined || row.nodeId === nodeId),
        )
        .sort((a, b) => compareText(a.nodeId, b.nodeId) || compareText(a.provider, b.provider)),
    );
  }

  hasSupervisionThread(tenantId: string, threadId: string): boolean {
    return this.supervisionRecords.some(
      (record) =>
        record.kind === 'origin' &&
        record.origin.tenantId === tenantId &&
        record.origin.threadId === threadId,
    );
  }

  appendSupervisionRecord(record: SupervisionRecord): void {
    assertCrewMutationAllowed();
    const originKey = supervisorOriginKey(record.origin);
    if (
      this.supervisionRecords.some(
        (previous) =>
          previous.origin.tenantId === record.origin.tenantId &&
          previous.kind === record.kind &&
          previous.key === record.key &&
          (record.kind === 'command'
            ? supervisorOriginKey(previous.origin) === originKey
            : previous.runId === record.runId),
      )
    )
      throw new PostboxError('CONFLICT', 'duplicate supervision record');
    this.supervisionRecords.push(structuredClone(record));
  }

  listSupervisionRecords(
    tenantId: string,
    filter: { runId: string } | { origin: SupervisorOrigin },
  ): SupervisionRecord[] {
    return this.supervisionRecords
      .filter(
        (record) =>
          record.origin.tenantId === tenantId &&
          ('runId' in filter
            ? record.runId === filter.runId
            : supervisorOriginKey(record.origin) === supervisorOriginKey(filter.origin)),
      )
      .map((record) => structuredClone(record));
  }

  getSupervisionCommand(
    origin: SupervisorOrigin,
    key: string,
  ): Extract<SupervisionRecord, { kind: 'command' }> | undefined {
    const originKey = supervisorOriginKey(origin);
    const record = this.supervisionRecords.find(
      (item) =>
        item.kind === 'command' &&
        item.key === key &&
        supervisorOriginKey(item.origin) === originKey,
    );
    return record?.kind === 'command' ? structuredClone(record) : undefined;
  }

  supervisionOriginUpperBound(): number {
    return this.supervisionRecords.findLastIndex((record) => record.kind === 'origin') + 1;
  }

  listSupervisionOrigins(cursor: SupervisionCursor, limit: number): SupervisionOriginPageEntry[] {
    const seen = new Set<string>();
    const page: SupervisionOriginPageEntry[] = [];
    for (const [index, record] of this.supervisionRecords.entries()) {
      const sequence = index + 1;
      if (sequence > cursor.through || page.length === limit) break;
      if (record.kind !== 'origin') continue;
      const key = supervisorOriginKey(record.origin);
      if (seen.has(key)) continue;
      seen.add(key);
      if (sequence > cursor.after) page.push({ sequence, origin: structuredClone(record.origin) });
    }
    return page;
  }

  getSupervisionCursor(): SupervisionCursor | undefined {
    return structuredClone(this.supervisionCursor);
  }

  setSupervisionCursor(cursor: SupervisionCursor): void {
    assertCrewMutationAllowed();
    this.supervisionCursor = structuredClone(cursor);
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
  getTaskCountsByRun(tenantId: string): Map<string, RunTaskCounts> {
    const reviewsByTask = new Map<string, Review[]>();
    for (const review of this.reviews.values()) {
      if (review.tenantId !== tenantId) continue;
      let list = reviewsByTask.get(review.taskId);
      if (!list) {
        list = [];
        reviewsByTask.set(review.taskId, list);
      }
      list.push(review);
    }
    const counts = new Map<string, RunTaskCounts>();
    for (const task of this.tasks.values()) {
      if (task.tenantId !== tenantId) continue;
      let entry = counts.get(task.crewRunId);
      if (!entry) {
        entry = { tasks: 0, shipped: 0, needsHuman: 0, failed: 0, blocked: 0 };
        counts.set(task.crewRunId, entry);
      }
      entry.tasks++;
      if (isCurrentAttemptShipped(task, reviewsByTask.get(task.id) ?? [])) entry.shipped++;
      if (task.state === 'needs_human') entry.needsHuman++;
      if (task.state === 'failed') entry.failed++;
      if (task.state === 'blocked') entry.blocked++;
    }
    return counts;
  }
  getTaskFailureProof(tenantId: string, id: string): string | null {
    if (this.tasks.get(id)?.tenantId !== tenantId) return null;
    return this.taskFailureProofs.get(id) ?? null;
  }
  setTaskFailureProof(tenantId: string, id: string, eventId: string): void {
    assertCrewMutationAllowed();
    if (this.tasks.get(id)?.tenantId === tenantId) this.taskFailureProofs.set(id, eventId);
  }
  updateTask(task: Task): void {
    assertCrewMutationAllowed();
    this.tasks.set(task.id, structuredClone(task));
    this.taskFailureProofs.set(task.id, '');
    this.bumpCrewRevision(task.crewRunId);
  }
  claimOneReadyTask(
    crewRunId: string,
    workerActorId: string,
    roleKey: string,
    now: string,
    excluded: string[] = [],
    memberHost?: string | null,
    memberEnvironmentId?: string | null,
  ): Task | undefined {
    assertCrewMutationAllowed();
    const targetHost = memberHost ?? '';
    const targetEnv = memberEnvironmentId ?? '';
    // A task with no role is a plain `worker` task; a tagged task is claimable
    // only by a member whose role key matches (feature 006 FR-005) and whose
    // host + sticky rework environment match (feature 046).
    const ready = [...this.tasks.values()]
      .filter(
        (t) =>
          t.crewRunId === crewRunId &&
          t.state === 'ready' &&
          !excluded.includes(t.id) &&
          (t.role ? t.role === roleKey : roleKey === 'worker') &&
          (t.host ?? '') === targetHost &&
          (!t.workerEnvironmentId || t.workerEnvironmentId === targetEnv),
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const task = ready[0];
    if (!task) return undefined;
    const claimed: Task = {
      ...task,
      state: 'claimed',
      claimedBy: workerActorId,
      updatedAt: now,
      ...(memberHost ? { workerHost: memberHost } : {}),
      ...(!task.workerEnvironmentId && memberEnvironmentId
        ? { workerEnvironmentId: memberEnvironmentId }
        : {}),
    };
    this.tasks.set(task.id, claimed);
    this.taskFailureProofs.set(task.id, '');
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
      .sort((a, b) =>
        a.createdAt !== b.createdAt
          ? a.createdAt < b.createdAt
            ? -1
            : 1
          : a.id < b.id
            ? -1
            : a.id > b.id
              ? 1
              : 0,
      )
      .map((r) => structuredClone(r));
  }
  listReviewsForRun(crewRunId: string): Review[] {
    return [...this.reviews.values()]
      .filter((r) => r.crewRunId === crewRunId)
      .sort((a, b) =>
        a.createdAt !== b.createdAt
          ? a.createdAt < b.createdAt
            ? -1
            : 1
          : a.id < b.id
            ? -1
            : a.id > b.id
              ? 1
              : 0,
      )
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
