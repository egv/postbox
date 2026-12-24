import { isAbsolute } from 'node:path';
import type { ConsultationRecord } from '../../domain/consultation';
import { terminal, type OrdinaryRecord } from '../../domain/ordinary-consultation';
import type { InputFilter, InputKind, InputRecord, InputWrite } from '../../domain/crew-input';
import type { CrossCrewDependency, CrossCrewPact } from '../../domain/cross-crew';
import {
  supervisorOriginKey,
  type SupervisorOrigin,
  type SupervisionCursor,
  type SupervisionOriginPageEntry,
  type SupervisionRecord,
} from '../../domain/supervision';
import type {
  SharedWebhookRecord,
  SharedReconcileLease,
  SharedScopeRecord,
  SharedGrantRecord,
  SharedSessionRecord,
  SharedRequestRecord,
  SharedRunRecord,
} from '../../domain/shared';
import { TransactionEffects } from '../transaction-effects';
import Database from 'better-sqlite3';
import type { Database as DB, Statement } from 'better-sqlite3';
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
} from '../../domain/types';
import { DEFAULT_TENANT } from '../../domain/types';
import { PostboxError } from '../../domain/errors';
import type {
  QuotaWindowState,
  ReviewFinding,
  RunGitState,
  TaskAttemptGitRecord,
  TaskDecisionRecord,
} from '../../domain/wave1-types';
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
} from '../store';
import { SCHEMA_SQL } from './schema';
import { BUILTIN_ROLE_PRESETS } from '../../services/role-presets';
import type { GeneratedStorageRegistry } from '../../storage/types';

interface MessageRow {
  id: string;
  tenant_id: string;
  correlation_id: string;
  sender_actor_id: string;
  dest_kind: string;
  dest: string;
  type: string;
  body: string;
  headers: string | null;
  idempotency_key: string | null;
  reply_deadline: string | null;
  created_at: string;
}

interface DeliveryRow {
  id: string;
  tenant_id: string;
  message_id: string;
  recipient_actor_id: string;
  state: string;
  created_at: string;
  acked_at: string | null;
}

function toMessage(r: MessageRow): Message {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    correlationId: r.correlation_id,
    senderActorId: r.sender_actor_id,
    destKind: r.dest_kind as Message['destKind'],
    dest: r.dest,
    type: r.type as Message['type'],
    body: JSON.parse(r.body) as unknown,
    headers: r.headers === null ? null : (JSON.parse(r.headers) as Record<string, unknown>),
    idempotencyKey: r.idempotency_key,
    replyDeadline: r.reply_deadline,
    createdAt: r.created_at,
  };
}

function toDelivery(r: DeliveryRow): Delivery {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    messageId: r.message_id,
    recipientActorId: r.recipient_actor_id,
    state: r.state as DeliveryState,
    createdAt: r.created_at,
    ackedAt: r.acked_at,
  };
}

interface PresenceRow {
  actor_id: string;
  tenant_id: string;
  online: number;
  current_activity: string | null;
  last_heartbeat_at: string;
  updated_at: string;
}

function toPresence(r: PresenceRow): Presence {
  return {
    actorId: r.actor_id,
    tenantId: r.tenant_id,
    online: r.online === 1,
    currentActivity: r.current_activity,
    lastHeartbeatAt: r.last_heartbeat_at,
    updatedAt: r.updated_at,
  };
}

interface ReservationRow {
  id: string;
  tenant_id: string;
  path: string;
  holder_actor_id: string;
  crew_run_id: string | null;
  state: string;
  created_at: string;
  released_at: string | null;
}

function toReservation(r: ReservationRow): Reservation {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    path: r.path,
    holderActorId: r.holder_actor_id,
    crewRunId: r.crew_run_id,
    state: r.state as Reservation['state'],
    createdAt: r.created_at,
    releasedAt: r.released_at,
  };
}

interface CrewRunRow {
  id: string;
  tenant_id: string;
  brief: string;
  working_context: string;
  config: string;
  state: string;
  summary: string | null;
  territory: string;
  territory_updated: number;
  created_at: string;
  updated_at: string;
}

function toCrewRun(r: CrewRunRow): CrewRun {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    brief: r.brief,
    territory: JSON.parse(r.territory) as string[],
    territoryUpdated: r.territory_updated !== 0,
    workingContext: JSON.parse(r.working_context) as CrewRun['workingContext'],
    config: JSON.parse(r.config) as CrewRun['config'],
    state: r.state as CrewRun['state'],
    summary: r.summary === null ? null : (JSON.parse(r.summary) as Record<string, unknown>),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

interface CrewMemberRow {
  id: string;
  tenant_id: string;
  crew_run_id: string;
  role: string;
  bb_thread_id: string | null;
  host?: string | null;
  environment_id?: string | null;
  state: string;
  last_heartbeat_at: string | null;
  current_activity: string | null;
  created_at: string;
}

function toCrewMember(r: CrewMemberRow): CrewMember {
  const member: CrewMember = {
    id: r.id,
    tenantId: r.tenant_id,
    crewRunId: r.crew_run_id,
    role: r.role as CrewMember['role'],
    bbThreadId: r.bb_thread_id,
    state: r.state as CrewMember['state'],
    lastHeartbeatAt: r.last_heartbeat_at,
    currentActivity: r.current_activity,
    createdAt: r.created_at,
  };
  if (r.host !== null && r.host !== undefined) member.host = r.host;
  if (r.environment_id !== null && r.environment_id !== undefined) {
    member.environmentId = r.environment_id;
  }
  return member;
}

interface TaskRow {
  id: string;
  tenant_id: string;
  crew_run_id: string;
  description: string;
  depends_on: string;
  role: string | null;
  host?: string | null;
  worker_host?: string | null;
  worker_environment_id?: string | null;
  state: string;
  claimed_by: string | null;
  attempt: number;
  created_at: string;
  updated_at: string;
}

function toTask(r: TaskRow): Task {
  const task: Task = {
    id: r.id,
    tenantId: r.tenant_id,
    crewRunId: r.crew_run_id,
    description: r.description,
    dependsOn: JSON.parse(r.depends_on) as string[],
    state: r.state as Task['state'],
    claimedBy: r.claimed_by,
    attempt: r.attempt,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  if (r.role !== null) task.role = r.role;
  if (r.host !== null && r.host !== undefined) task.host = r.host;
  if (r.worker_host !== null && r.worker_host !== undefined) task.workerHost = r.worker_host;
  if (r.worker_environment_id !== null && r.worker_environment_id !== undefined) {
    task.workerEnvironmentId = r.worker_environment_id;
  }
  return task;
}

interface CrewRoleRow {
  tenant_id: string;
  key: string;
  label: string;
  kind: string;
  description: string;
  prompt: string;
  model: string | null;
  tags: string;
  host?: string | null;
}

function toRoleDefinition(r: CrewRoleRow): RoleDefinition {
  const def: RoleDefinition = {
    key: r.key,
    label: r.label,
    kind: r.kind as RoleDefinition['kind'],
    description: r.description,
    prompt: r.prompt,
    model: r.model,
    tags: JSON.parse(r.tags) as string[],
  };
  if (r.host !== null && r.host !== undefined && r.host !== '') def.host = r.host;
  return def;
}

interface CrewProjectRow {
  tenant_id: string;
  project_path: string;
  max_parallel_workers: number | null;
  created_at: string;
  updated_at: string;
}

function toProjectSettings(r: CrewProjectRow): ProjectSettings {
  return {
    tenantId: r.tenant_id,
    projectPath: r.project_path,
    maxParallelWorkers: r.max_parallel_workers,
  };
}

interface ReviewRow {
  id: string;
  tenant_id: string;
  crew_run_id: string;
  task_id: string;
  attempt: number;
  decision: string;
  feedback: string;
  findings_json?: string | null;
  created_at: string;
}

function toReview(r: ReviewRow): Review {
  const review: Review = {
    id: r.id,
    tenantId: r.tenant_id,
    crewRunId: r.crew_run_id,
    taskId: r.task_id,
    attempt: r.attempt,
    decision: r.decision as Review['decision'],
    feedback: r.feedback,
    createdAt: r.created_at,
  };
  if (r.findings_json !== undefined && r.findings_json !== null) {
    review.findings = JSON.parse(r.findings_json) as ReviewFinding[];
  }
  return review;
}

interface CrewActivityRow {
  id: string;
  tenant_id: string;
  crew_run_id: string;
  kind: string;
  actor_id: string | null;
  role: string | null;
  task_id: string | null;
  summary: string;
  detail: string | null;
  created_at: string;
}

function toCrewActivity(r: CrewActivityRow): CrewActivityEvent {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    crewRunId: r.crew_run_id,
    kind: r.kind as CrewActivityEvent['kind'],
    actorId: r.actor_id,
    role: r.role,
    taskId: r.task_id,
    summary: r.summary,
    detail: r.detail,
    createdAt: r.created_at,
  };
}

type TaskDecisionRow = Omit<TaskDecisionRecord, 'alternativesRejected'> & {
  alternativesRejected: string;
};

interface CrossCrewPactRow {
  pact_id: string;
  tenant_id: string;
  scope_id: string;
  proposer_run_id: string;
  target_run_id: string;
  arbiter_mode: CrossCrewPact['arbiterMode'];
  kind: CrossCrewPact['kind'];
  state: CrossCrewPact['state'];
  round: CrossCrewPact['round'];
  expires_at: string;
  terms_json: string;
  decided_by: string | null;
  created_at: string;
  updated_at: string;
}

function toCrossCrewPact(row: CrossCrewPactRow): CrossCrewPact {
  return {
    pactId: row.pact_id,
    tenantId: row.tenant_id,
    scopeId: row.scope_id,
    proposerRunId: row.proposer_run_id,
    targetRunId: row.target_run_id,
    arbiterMode: row.arbiter_mode,
    kind: row.kind,
    state: row.state,
    round: row.round,
    expiresAt: row.expires_at,
    terms: JSON.parse(row.terms_json),
    ...(row.decided_by === null ? {} : { decidedBy: row.decided_by }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } as CrossCrewPact;
}

interface CrossCrewDependencyRow {
  dep_id: string;
  tenant_id: string;
  scope_id: string;
  dependent_run_id: string;
  dependent_task_id: string | null;
  upstream_run_id: string;
  upstream_task_id: string | null;
  git_mode: CrossCrewDependency['gitMode'];
  state: CrossCrewDependency['state'];
  satisfied_branch: string | null;
  satisfied_sha: string | null;
  created_at: string;
  updated_at: string;
}

function toCrossCrewDependency(row: CrossCrewDependencyRow): CrossCrewDependency {
  return {
    depId: row.dep_id,
    tenantId: row.tenant_id,
    scopeId: row.scope_id,
    dependentRunId: row.dependent_run_id,
    ...(row.dependent_task_id === null ? {} : { dependentTaskId: row.dependent_task_id }),
    upstreamRunId: row.upstream_run_id,
    ...(row.upstream_task_id === null ? {} : { upstreamTaskId: row.upstream_task_id }),
    gitMode: row.git_mode,
    state: row.state,
    ...(row.satisfied_branch === null ? {} : { satisfiedBranch: row.satisfied_branch }),
    ...(row.satisfied_sha === null ? {} : { satisfiedSha: row.satisfied_sha }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const TASK_ATTEMPT_GIT_COLUMNS = `
  tenant_id AS tenantId, crew_run_id AS crewRunId, task_id AS taskId, attempt,
  base_sha AS baseSha, reviewed_sha AS reviewedSha, integrated_sha AS integratedSha,
  rescue_ref AS rescueRef, updated_at AS updatedAt
`;

/** Durable SQLite-backed Store (better-sqlite3, synchronous). */
export type OpenSqliteDatabase = (path: string) => DB;

export class SqliteStore implements Store {
  private db: DB;
  private readonly statements = new Map<string, Statement>();
  private readonly sharedJsonColumns: Record<
    'shared_run' | 'shared_session' | 'shared_webhook',
    'payload' | 'record_json'
  > = { shared_run: 'payload', shared_session: 'payload', shared_webhook: 'payload' };
  attributableCrewIdentity: boolean;

  private stmt(sql: string): Statement {
    let cached = this.statements.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.statements.set(sql, cached);
    }
    return cached;
  }

  blessCrewIdentityLineage(): void {
    assertCrewMutationAllowed();
    this.db.exec('INSERT OR IGNORE INTO crew_input_lineage VALUES (1)');
    this.attributableCrewIdentity = true;
  }

  saveInput<K extends InputKind>(record: InputWrite<K>): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO crew_input_record(tenant_id, run_id, kind, record_key, index_key, member_index, record_json)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(kind, tenant_id, run_id, record_key)
       DO UPDATE SET index_key = excluded.index_key, member_index = excluded.member_index, record_json = excluded.record_json`,
    ).run(
      record.tenantId,
      record.runId,
      record.kind,
      record.key,
      record.index ?? null,
      record.memberIndex ?? null,
      JSON.stringify(record),
    );
  }

  input<K extends InputKind>(
    kind: K,
    tenantId: string,
    runId: string,
    key: string,
  ): InputRecord<K> | undefined {
    const row = this.stmt(
      'SELECT sequence, record_json FROM crew_input_record WHERE kind = ? AND tenant_id = ? AND run_id = ? AND record_key = ?',
    ).get(kind, tenantId, runId, key) as { sequence: number; record_json: string } | undefined;
    return row && { ...JSON.parse(row.record_json), sequence: row.sequence };
  }

  listInput<K extends InputKind>(kind: K, filter: InputFilter): InputRecord<K>[] {
    const terms = ['kind = ?', 'tenant_id = ?', 'sequence > ?', 'sequence <= ?'];
    const values: Array<string | number> = [
      kind,
      filter.tenantId,
      filter.after ?? 0,
      filter.through ?? Number.MAX_SAFE_INTEGER,
    ];
    if (filter.runId !== undefined) {
      terms.push('run_id = ?');
      values.push(filter.runId);
    }
    if (filter.keys) {
      terms.push('record_key IN (SELECT value FROM json_each(?))');
      values.push(JSON.stringify(filter.keys));
    }
    if (filter.index !== undefined) {
      terms.push('index_key = ?');
      values.push(filter.index);
    }
    if (filter.memberIndex === null) terms.push('member_index IS NULL');
    else if (filter.memberIndex !== undefined) {
      terms.push('member_index = ?');
      values.push(filter.memberIndex);
    }
    if (filter.dueBy !== undefined) {
      terms.push(
        "kind = 'duty'",
        "coalesce(json_extract(record_json, '$.value.closed'), 0) = 0",
        "coalesce(json_extract(record_json, '$.value.blocked'), 0) = 0",
        "json_extract(record_json, '$.value.attempts') < CASE WHEN json_extract(record_json, '$.value.rearmed') THEN 10 ELSE 5 END",
        "json_extract(record_json, '$.value.nextDue') <= ?",
        "coalesce(json_extract(record_json, '$.value.deferredUntil'), 0) <= ?",
      );
      values.push(filter.dueBy, filter.dueBy);
    }
    const rows = this.stmt(
      `SELECT sequence, record_json FROM crew_input_record WHERE ${terms.join(' AND ')} ORDER BY sequence LIMIT ?`,
    ).all(...values, filter.limit ?? -1) as Array<{ sequence: number; record_json: string }>;
    return rows.map((row) => ({ ...JSON.parse(row.record_json), sequence: row.sequence }));
  }

  inputHighWater(): number {
    return (
      this.stmt('SELECT coalesce(max(sequence), 0) AS n FROM crew_input_record').get() as {
        n: number;
      }
    ).n;
  }

  constructor(dbPath: string, openDatabase: OpenSqliteDatabase = (path) => new Database(path)) {
    this.db = openDatabase(dbPath);
    // WAL + a busy timeout so a file-backed DB tolerates concurrent access
    // (e.g. the embedded engine plus any ad-hoc CLI/dev connection). Harmless
    // no-ops for the in-memory DB used in tests.
    try {
      // Preserve Date.parse's offset and submillisecond truncation semantics in
      // the expiration index; SQLite's built-in date functions round fractions.
      this.db.function('postbox_date_parse', { deterministic: true }, (value: unknown) => {
        const milliseconds = typeof value === 'string' ? Date.parse(value) : NaN;
        return Number.isNaN(milliseconds) ? null : milliseconds;
      });
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('busy_timeout = 5000');
      this.attributableCrewIdentity = this.db
        .transaction(() => {
          const inherited = this.db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'crew_run'")
            .get();
          // Private evidence neither alters public crew revision nor replaces
          // the original task/change revision transitions used by older stores.
          const definition = this.db
            .prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?")
            .pluck();
          const recordTrigger = definition.get('crew_record_revision_insert') as string | undefined;
          if (recordTrigger && !recordTrigger.includes("WHEN NEW.kind <> 'embedded_capacity'"))
            this.db.exec('DROP TRIGGER crew_record_revision_insert');
          const taskTrigger = definition.get('task_revision_update') as string | undefined;
          if (taskTrigger && !taskTrigger.includes('AFTER UPDATE OF'))
            this.db.exec('DROP TRIGGER task_revision_update');
          this.db.exec(SCHEMA_SQL);
          if (!inherited) this.db.exec('INSERT OR IGNORE INTO crew_input_lineage VALUES (1)');
          const attributable = !!this.db
            .prepare('SELECT id FROM crew_input_lineage WHERE id = 1')
            .get();
          this.migrate();
          this.seedBuiltinRoles(DEFAULT_TENANT);
          return attributable;
        })
        .immediate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /**
   * Idempotent column additions for databases created before a column existed.
   * `CREATE TABLE IF NOT EXISTS` never alters an existing table, so new columns
   * added to an existing table (e.g. task.role in feature 006) must be applied
   * here or pre-existing databases error with "no such column".
   */
  getConsultation(tenantId: string, actorId: string, id: string): ConsultationRecord | undefined {
    const row = this.stmt(
      'SELECT record_json FROM consultation_preparation WHERE tenant_id=? AND actor_id=? AND id=?',
    ).get(tenantId, actorId, id) as { record_json: string } | undefined;
    return row ? (JSON.parse(row.record_json) as ConsultationRecord) : undefined;
  }
  findConsultationByKey(
    tenantId: string,
    actorId: string,
    key: string,
  ): ConsultationRecord | undefined {
    const row = this.stmt(
      'SELECT record_json FROM consultation_preparation WHERE tenant_id=? AND actor_id=? AND preparation_key=?',
    ).get(tenantId, actorId, key) as { record_json: string } | undefined;
    return row ? (JSON.parse(row.record_json) as ConsultationRecord) : undefined;
  }
  countPreparedConsultations(tenantId: string, actorId: string): number {
    const row = this.stmt(
      "SELECT count(*) AS count FROM consultation_preparation WHERE tenant_id=? AND actor_id=? AND state='prepared'",
    ).get(tenantId, actorId) as { count: number };
    return row.count;
  }
  insertConsultation(record: ConsultationRecord): void {
    assertCrewMutationAllowed();
    const result = this.stmt(
      'INSERT INTO consultation_preparation(id,tenant_id,actor_id,preparation_key,state,version,record_json) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
    ).run(
      record.view.id,
      record.tenantId,
      record.actorId,
      record.key,
      record.view.state,
      record.view.version,
      JSON.stringify(record),
    );
    if (!result.changes)
      throw new PostboxError('CONFLICT', 'consultation preparation already exists');
  }
  replaceConsultation(record: ConsultationRecord, expectedVersion: number): void {
    assertCrewMutationAllowed();
    const result = this.stmt(
      'UPDATE consultation_preparation SET state=?,version=?,record_json=? WHERE id=? AND tenant_id=? AND actor_id=? AND version=?',
    ).run(
      record.view.state,
      record.view.version,
      JSON.stringify(record),
      record.view.id,
      record.tenantId,
      record.actorId,
      expectedVersion,
    );
    if (!result.changes) throw new PostboxError('CONFLICT', 'consultation version changed');
  }

  private readonly effects = new TransactionEffects();

  getOrdinary(id: string): OrdinaryRecord | undefined {
    const row = this.stmt('SELECT record_json FROM ordinary_execution WHERE id=?').get(id) as
      { record_json: string } | undefined;
    return row && JSON.parse(row.record_json);
  }
  activeOrdinary(): OrdinaryRecord[] {
    const rows = this.stmt(
      'SELECT record_json FROM ordinary_execution WHERE active=1',
    ).all() as Array<{ record_json: string }>;
    return rows.map((row) => JSON.parse(row.record_json));
  }
  saveOrdinary(record: OrdinaryRecord) {
    assertCrewMutationAllowed();
    this.stmt(
      'INSERT INTO ordinary_execution(id,active,record_json) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET active=excluded.active,record_json=excluded.record_json',
    ).run(record.view.id, Number(!terminal(record.view)), JSON.stringify(record));
  }
  bindOrdinaryThread(threadId: string, intentId: string) {
    assertCrewMutationAllowed();
    return (
      this.stmt(
        'INSERT INTO ordinary_thread(thread_id,intent_id) VALUES(?,?) ON CONFLICT DO NOTHING',
      ).run(threadId, intentId).changes === 1
    );
  }

  transaction<T>(operation: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T {
    assertCrewMutationAllowed();
    assertSynchronousCrewCallback(operation);
    this.effects.begin();
    let result: T;
    try {
      result = this.db.transaction(() => runSynchronousCrewCallback(operation)).immediate();
    } catch (error) {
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
    const row = this.stmt('SELECT document FROM generated_storage_registry WHERE id = 1').get() as
      { document: string } | undefined;
    return row ? (JSON.parse(row.document) as GeneratedStorageRegistry) : undefined;
  }
  saveGeneratedStorageRegistry(
    expectedRevision: number,
    value: GeneratedStorageRegistry,
  ): GeneratedStorageRegistry {
    assertCrewMutationAllowed();
    return this.transaction(() => {
      if ((this.getGeneratedStorageRegistry()?.revision ?? 0) !== expectedRevision)
        throw new PostboxError('CONFLICT', 'stale storage revision');
      const next = { ...value, revision: expectedRevision + 1 };
      this.stmt(
        'INSERT INTO generated_storage_registry(id, revision, document) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, document = excluded.document',
      ).run(next.revision, JSON.stringify(next));
      return structuredClone(next);
    });
  }

  private migrate(): void {
    const runColumns = (
      this.db.prepare('PRAGMA table_info(crew_run)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    if (!runColumns.includes('territory'))
      this.db.exec("ALTER TABLE crew_run ADD COLUMN territory TEXT NOT NULL DEFAULT '[]'");
    if (!runColumns.includes('territory_updated'))
      this.db.exec('ALTER TABLE crew_run ADD COLUMN territory_updated INTEGER NOT NULL DEFAULT 0');
    const taskColumns = (
      this.db.prepare('PRAGMA table_info(task)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!taskColumns.includes('role')) {
      this.db.exec('ALTER TABLE task ADD COLUMN role TEXT');
    }
    if (!taskColumns.includes('worker_failure_proof'))
      this.db.exec('ALTER TABLE task ADD COLUMN worker_failure_proof TEXT');
    let addedTaskHostColumns = false;
    if (!taskColumns.includes('host')) {
      this.db.exec('ALTER TABLE task ADD COLUMN host TEXT');
      addedTaskHostColumns = true;
    }
    if (!taskColumns.includes('worker_host')) {
      this.db.exec('ALTER TABLE task ADD COLUMN worker_host TEXT');
      addedTaskHostColumns = true;
    }
    if (!taskColumns.includes('worker_environment_id')) {
      this.db.exec('ALTER TABLE task ADD COLUMN worker_environment_id TEXT');
      addedTaskHostColumns = true;
    }
    if (addedTaskHostColumns) {
      this.db.exec(
        `DROP TRIGGER IF EXISTS task_revision_update;
         CREATE TRIGGER task_revision_update
         AFTER UPDATE OF description, depends_on, role, host, worker_host, worker_environment_id, state, claimed_by, attempt, updated_at ON task BEGIN
           INSERT INTO crew_revision (tenant_id, run_id, revision) VALUES (NEW.tenant_id, NEW.crew_run_id, 1)
           ON CONFLICT(tenant_id, run_id) DO UPDATE SET revision = revision + 1;
         END;`,
      );
    }
    const reviewColumns = (
      this.db.prepare('PRAGMA table_info(review)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!reviewColumns.includes('findings_json'))
      this.db.exec('ALTER TABLE review ADD COLUMN findings_json TEXT');
    const roleColumns = (
      this.db.prepare('PRAGMA table_info(crew_role)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!roleColumns.includes('tags')) {
      this.db.exec("ALTER TABLE crew_role ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
    }
    if (!roleColumns.includes('project_path')) {
      this.addCrewRoleProjectPath();
    }
    const updatedRoleColumns = (
      this.db.prepare('PRAGMA table_info(crew_role)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!updatedRoleColumns.includes('host')) {
      this.db.exec('ALTER TABLE crew_role ADD COLUMN host TEXT');
    }
    this.dropCrewMemberRoleCheck();
    const memberColumns = (
      this.db.prepare('PRAGMA table_info(crew_member)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!memberColumns.includes('host')) {
      this.db.exec('ALTER TABLE crew_member ADD COLUMN host TEXT');
    }
    if (!memberColumns.includes('environment_id')) {
      this.db.exec('ALTER TABLE crew_member ADD COLUMN environment_id TEXT');
    }
    this.rescopeHeldReservationIndex();
    this.migrateSharedProjections();
  }

  private migrateSharedProjections(): void {
    // Keep either legacy JSON column intact. Reads, writes and projections must
    // agree on the source, including NULL for absent fields such as updatedAt.
    const projections = {
      shared_run: {
        scope_id: 'scopeId',
        parent_issue_id: 'parentIssueId',
        updated_at: 'updatedAt',
      },
      shared_session: { scope_id: 'scopeId', expires_at: 'expiresAt' },
      shared_webhook: { state: 'state', received_at: 'receivedAt' },
    };
    for (const table of ['shared_run', 'shared_session', 'shared_webhook'] as const) {
      const fields = Object.entries(projections[table]);
      const columns = new Set(
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
          (column) => column.name,
        ),
      );
      const jsonColumn = columns.has('record_json') ? 'record_json' : 'payload';
      this.sharedJsonColumns[table] = jsonColumn;
      const missing = fields.filter(([column]) => !columns.has(column));
      if (!missing.length) continue;
      for (const [column] of missing)
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      // Complete a partial upgrade in one pass, including columns already added
      // but not backfilled. Fully migrated databases need no UPDATE on reopen.
      this.db.exec(
        `UPDATE ${table} SET ${fields
          .map(([column, field]) => `${column} = json_extract(${jsonColumn}, '$.${field}')`)
          .join(', ')}`,
      );
    }
    // SCHEMA_SQL runs before migration, so indexes on added columns belong here.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS ix_shared_run_scope ON shared_run(tenant_id, scope_id, run_id);
      CREATE INDEX IF NOT EXISTS ix_shared_session_scope_expires ON shared_session(tenant_id, scope_id, expires_at);
      CREATE INDEX IF NOT EXISTS ix_shared_session_active_expires
        ON shared_session(tenant_id, postbox_date_parse(expires_at))
        WHERE json_extract(${this.sharedJsonColumns.shared_session}, '$.status') = 'active';
      CREATE INDEX IF NOT EXISTS ix_shared_webhook_queue ON shared_webhook(tenant_id, integration_id, state, received_at, delivery_id);
    `);
  }

  /**
   * Feature 017: older DBs have `ux_reservation_held` on `(tenant_id, path)`,
   * which makes two crews in different worktrees collide on the same relative
   * path. Re-scope it to include the crew run. Detected by the absence of
   * COALESCE in the stored index SQL, so this runs once.
   */
  private rescopeHeldReservationIndex(): void {
    const existing = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='ux_reservation_held'")
      .get() as { sql: string | null } | undefined;
    if (existing && existing.sql && !existing.sql.includes('COALESCE')) {
      this.db.exec('DROP INDEX ux_reservation_held');
      this.db.exec(
        "CREATE UNIQUE INDEX ux_reservation_held ON reservation(tenant_id, COALESCE(crew_run_id, ''), path) WHERE state = 'held'",
      );
    }
  }

  /**
   * Feature 009 FR-001: give `crew_role` a nullable `project_path` (stored as ''
   * for global) and rebuild the primary key to `(tenant_id, project_path, key)`.
   * SQLite cannot alter a primary key, so we rebuild the table (like
   * `dropCrewMemberRoleCheck`). Existing rows copy over with `project_path = ''`,
   * leaving them global per FR-001. Guarded on the column's absence so it runs
   * once (after the rebuild `PRAGMA table_info` reports `project_path`).
   */
  private addCrewRoleProjectPath(): void {
    this.db.transaction(() => {
      this.db.exec(
        `CREATE TABLE crew_role_new (
           tenant_id TEXT NOT NULL, project_path TEXT NOT NULL DEFAULT '', key TEXT NOT NULL, label TEXT NOT NULL,
           kind TEXT NOT NULL CHECK (kind IN ('coordinator','worker','reviewer')),
           description TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT,
           tags TEXT NOT NULL DEFAULT '[]',
           created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
           updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
           PRIMARY KEY (tenant_id, project_path, key)
         );
         INSERT INTO crew_role_new (tenant_id, project_path, key, label, kind, description, prompt, model, tags, created_at, updated_at)
           SELECT tenant_id, '', key, label, kind, description, prompt, model, tags, created_at, updated_at FROM crew_role;
         DROP TABLE crew_role;
         ALTER TABLE crew_role_new RENAME TO crew_role;`,
      );
    })();
  }

  /**
   * Feature 007 FR-003: drop the old `CHECK (role IN ('planner','worker',
   * 'reviewer'))` on crew_member so custom role keys persist and run. SQLite
   * cannot alter a column constraint, so we rebuild the table. Guarded on the
   * stored DDL so it only runs once (idempotent): after the rebuild the new
   * table's DDL no longer contains the CHECK.
   */
  private dropCrewMemberRoleCheck(): void {
    const row = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'crew_member'")
      .get() as { sql: string } | undefined;
    if (!row || !row.sql.includes('CHECK (role IN')) return;
    this.db.transaction(() => {
      this.db.exec(
        `CREATE TABLE crew_member_new (
           id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
           role TEXT NOT NULL, bb_thread_id TEXT,
           state TEXT NOT NULL CHECK (state IN ('spawning','active','dead','finished')),
           last_heartbeat_at TEXT, current_activity TEXT, created_at TEXT NOT NULL
         );
         INSERT INTO crew_member_new SELECT * FROM crew_member;
         DROP TABLE crew_member;
         ALTER TABLE crew_member_new RENAME TO crew_member;
         CREATE INDEX IF NOT EXISTS ix_crew_member_run ON crew_member(crew_run_id, state);`,
      );
    })();
  }

  /** Seed the built-in role presets for a tenant, leaving any edited role intact. */
  private seedBuiltinRoles(tenantId: string): void {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO crew_role (tenant_id, project_path, key, label, kind, description, prompt, model, tags)
       VALUES (?, '', ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const def of BUILTIN_ROLE_PRESETS) {
      insert.run(
        tenantId,
        def.key,
        def.label,
        def.kind,
        def.description,
        def.prompt,
        def.model,
        JSON.stringify(def.tags),
      );
    }
  }

  isSharedResourceId(id: string): boolean {
    if (id.startsWith('shared:')) return true;
    const tables = ['actor', 'crew_run', 'crew_member', 'task', 'message', 'reservation'];
    const sql =
      tables
        .map(
          (table) => `SELECT 1 FROM ${table} WHERE id = ? AND substr(tenant_id, 1, 7) = 'shared:'`,
        )
        .join(' UNION ALL ') + ' LIMIT 1';
    return this.stmt(sql).get(...tables.map(() => id)) !== undefined;
  }
  getSharedScope(tenantId: string, scopeId: string): SharedScopeRecord | undefined {
    const row = this.stmt(
      'SELECT payload FROM shared_scope WHERE tenant_id = ? AND scope_id = ?',
    ).get(tenantId, scopeId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as SharedScopeRecord) : undefined;
  }
  listSharedScopes(tenantId: string): SharedScopeRecord[] {
    const rows = this.stmt('SELECT payload FROM shared_scope WHERE tenant_id = ?').all(
      tenantId,
    ) as Array<{ payload: string }>;
    return rows.map((r) => JSON.parse(r.payload) as SharedScopeRecord);
  }
  getSharedReconcileLease(
    tenantId: string,
    integrationId: string,
  ): SharedReconcileLease | undefined {
    const row = this.stmt(
      'SELECT payload FROM shared_reconcile_lease WHERE tenant_id = ? AND integration_id = ?',
    ).get(tenantId, integrationId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as SharedReconcileLease) : undefined;
  }
  putSharedReconcileLease(record: SharedReconcileLease): void {
    assertCrewMutationAllowed();
    this.stmt(
      'INSERT INTO shared_reconcile_lease (tenant_id, integration_id, payload) VALUES (?, ?, ?) ON CONFLICT (tenant_id, integration_id) DO UPDATE SET payload = excluded.payload',
    ).run(record.tenantId, record.integrationId, JSON.stringify(record));
  }
  getSharedWebhook(
    tenantId: string,
    integrationId: string,
    deliveryId: string,
  ): SharedWebhookRecord | undefined {
    const row = this.stmt(
      `SELECT ${this.sharedJsonColumns.shared_webhook} AS payload FROM shared_webhook WHERE tenant_id = ? AND integration_id = ? AND delivery_id = ?`,
    ).get(tenantId, integrationId, deliveryId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as SharedWebhookRecord) : undefined;
  }
  putSharedWebhook(record: SharedWebhookRecord): void {
    assertCrewMutationAllowed();
    const jsonColumn = this.sharedJsonColumns.shared_webhook;
    this.stmt(
      `INSERT INTO shared_webhook (tenant_id, integration_id, delivery_id, ${jsonColumn}, state, received_at)
       VALUES (@tenantId, @integrationId, @deliveryId, @payload, json_extract(@payload, '$.state'), json_extract(@payload, '$.receivedAt'))
       ON CONFLICT (tenant_id, integration_id, delivery_id) DO UPDATE SET
         ${jsonColumn} = excluded.${jsonColumn}, state = excluded.state, received_at = excluded.received_at`,
    ).run({
      tenantId: record.tenantId,
      integrationId: record.integrationId,
      deliveryId: record.deliveryId,
      payload: JSON.stringify(record),
    });
  }
  listSharedWebhooks(tenantId: string, integrationId: string): SharedWebhookRecord[] {
    const rows = this.stmt(
      `SELECT ${this.sharedJsonColumns.shared_webhook} AS payload FROM shared_webhook WHERE tenant_id = ? AND integration_id = ? AND state = 'queued' ORDER BY rowid LIMIT 100`,
    ).all(tenantId, integrationId) as Array<{ payload: string }>;
    return rows.map((r) => JSON.parse(r.payload) as SharedWebhookRecord);
  }
  putSharedScope(record: SharedScopeRecord): void {
    assertCrewMutationAllowed();
    this.stmt(
      'INSERT INTO shared_scope (tenant_id, scope_id, payload) VALUES (?, ?, ?) ON CONFLICT (tenant_id, scope_id) DO UPDATE SET payload = excluded.payload',
    ).run(record.tenantId, record.scopeId, JSON.stringify(record));
  }
  getSharedGrant(tenantId: string, scopeId: string, poolId: string): SharedGrantRecord | undefined {
    const row = this.stmt(
      'SELECT payload FROM shared_grant WHERE tenant_id = ? AND scope_id = ? AND pool_id = ?',
    ).get(tenantId, scopeId, poolId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as SharedGrantRecord) : undefined;
  }
  putSharedGrant(record: SharedGrantRecord): void {
    assertCrewMutationAllowed();
    this.stmt(
      'INSERT INTO shared_grant (tenant_id, scope_id, pool_id, payload) VALUES (?, ?, ?, ?) ON CONFLICT (tenant_id, scope_id, pool_id) DO UPDATE SET payload = excluded.payload',
    ).run(record.tenantId, record.scopeId, record.poolId, JSON.stringify(record));
  }
  getSharedSession(tenantId: string, sessionId: string): SharedSessionRecord | undefined {
    const row = this.stmt(
      `SELECT ${this.sharedJsonColumns.shared_session} AS payload FROM shared_session WHERE tenant_id = ? AND session_id = ?`,
    ).get(tenantId, sessionId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as SharedSessionRecord) : undefined;
  }
  putSharedSession(record: SharedSessionRecord): void {
    assertCrewMutationAllowed();
    const jsonColumn = this.sharedJsonColumns.shared_session;
    this.stmt(
      `INSERT INTO shared_session (tenant_id, session_id, ${jsonColumn}, scope_id, expires_at)
       VALUES (@tenantId, @sessionId, @payload, json_extract(@payload, '$.scopeId'), json_extract(@payload, '$.expiresAt'))
       ON CONFLICT (tenant_id, session_id) DO UPDATE SET
         ${jsonColumn} = excluded.${jsonColumn}, scope_id = excluded.scope_id, expires_at = excluded.expires_at`,
    ).run({
      tenantId: record.tenantId,
      sessionId: record.sessionId,
      payload: JSON.stringify(record),
    });
  }
  getSharedRequest(
    tenantId: string,
    credentialId: string,
    operation: string,
    requestId: string,
  ): SharedRequestRecord | undefined {
    const row = this.stmt(
      'SELECT payload FROM shared_request WHERE tenant_id = ? AND credential_id = ? AND operation = ? AND request_id = ?',
    ).get(tenantId, credentialId, operation, requestId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as SharedRequestRecord) : undefined;
  }
  putSharedRequest(record: SharedRequestRecord): void {
    assertCrewMutationAllowed();
    this.stmt(
      'INSERT INTO shared_request (tenant_id, credential_id, operation, request_id, payload) VALUES (?, ?, ?, ?, ?) ON CONFLICT (tenant_id, credential_id, operation, request_id) DO UPDATE SET payload = excluded.payload',
    ).run(
      record.tenantId,
      record.credentialId,
      record.operation,
      record.requestId,
      JSON.stringify(record),
    );
  }
  listSharedRuns(tenantId: string): SharedRunRecord[] {
    const rows = this.stmt(
      `SELECT ${this.sharedJsonColumns.shared_run} AS payload FROM shared_run WHERE tenant_id = ? ORDER BY run_id`,
    ).all(tenantId) as Array<{ payload: string }>;
    return rows.map((row) => JSON.parse(row.payload) as SharedRunRecord);
  }
  listSharedRunsByScope(tenantId: string, scopeId: string): SharedRunRecord[] {
    const rows = this.stmt(
      `SELECT ${this.sharedJsonColumns.shared_run} AS payload FROM shared_run WHERE tenant_id = ? AND scope_id = ? ORDER BY run_id`,
    ).all(tenantId, scopeId) as Array<{ payload: string }>;
    return rows.map((row) => JSON.parse(row.payload) as SharedRunRecord);
  }
  getSharedRun(tenantId: string, runId: string): SharedRunRecord | undefined {
    const row = this.stmt(
      `SELECT ${this.sharedJsonColumns.shared_run} AS payload FROM shared_run WHERE tenant_id = ? AND run_id = ?`,
    ).get(tenantId, runId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as SharedRunRecord) : undefined;
  }
  putSharedRun(record: SharedRunRecord): void {
    assertCrewMutationAllowed();
    const jsonColumn = this.sharedJsonColumns.shared_run;
    this.stmt(
      `INSERT INTO shared_run (tenant_id, run_id, ${jsonColumn}, scope_id, parent_issue_id, updated_at)
       VALUES (@tenantId, @runId, @payload, json_extract(@payload, '$.scopeId'), json_extract(@payload, '$.parentIssueId'), json_extract(@payload, '$.updatedAt'))
       ON CONFLICT (tenant_id, run_id) DO UPDATE SET
         ${jsonColumn} = excluded.${jsonColumn}, scope_id = excluded.scope_id,
         parent_issue_id = excluded.parent_issue_id, updated_at = excluded.updated_at`,
    ).run({ tenantId: record.tenantId, runId: record.runId, payload: JSON.stringify(record) });
  }
  getCrossCrewPact(tenantId: string, scopeId: string, pactId: string): CrossCrewPact | undefined {
    const row = this.stmt(
      'SELECT * FROM shared_cross_crew_pact WHERE tenant_id = ? AND scope_id = ? AND pact_id = ?',
    ).get(tenantId, scopeId, pactId) as CrossCrewPactRow | undefined;
    return row ? toCrossCrewPact(row) : undefined;
  }
  listCrossCrewPacts(
    tenantId: string,
    scopeId: string,
    filter: CrossCrewPactFilter = {},
  ): CrossCrewPact[] {
    const conditions = ['tenant_id = ?', 'scope_id = ?'];
    const parameters = [tenantId, scopeId];
    if (filter.state !== undefined) {
      conditions.push('state = ?');
      parameters.push(filter.state);
    }
    if (filter.runId !== undefined) {
      conditions.push('(proposer_run_id = ? OR target_run_id = ?)');
      parameters.push(filter.runId, filter.runId);
    }
    const rows = this.stmt(
      `SELECT * FROM shared_cross_crew_pact WHERE ${conditions.join(' AND ')} ORDER BY pact_id`,
    ).all(...parameters) as CrossCrewPactRow[];
    return rows.map(toCrossCrewPact);
  }
  putCrossCrewPact(record: CrossCrewPact): void {
    assertCrewMutationAllowed();
    validateCrossCrewPact(record);
    const result = this.stmt(
      `INSERT INTO shared_cross_crew_pact (
          pact_id, tenant_id, scope_id, proposer_run_id, target_run_id,
          arbiter_mode, kind, state, round, expires_at, terms_json,
          decided_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(pact_id) DO UPDATE SET
          arbiter_mode = excluded.arbiter_mode,
          kind = excluded.kind,
          state = excluded.state,
          round = excluded.round,
          expires_at = excluded.expires_at,
          terms_json = excluded.terms_json,
          decided_by = excluded.decided_by,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
        WHERE shared_cross_crew_pact.tenant_id = excluded.tenant_id
          AND shared_cross_crew_pact.scope_id = excluded.scope_id
          AND shared_cross_crew_pact.proposer_run_id = excluded.proposer_run_id
          AND shared_cross_crew_pact.target_run_id = excluded.target_run_id`,
    ).run(
      record.pactId,
      record.tenantId,
      record.scopeId,
      record.proposerRunId,
      record.targetRunId,
      record.arbiterMode,
      record.kind,
      record.state,
      record.round,
      record.expiresAt,
      JSON.stringify(record.terms),
      record.decidedBy ?? null,
      record.createdAt,
      record.updatedAt,
    );
    if (!result.changes) throw new PostboxError('CONFLICT', 'cross-crew pact identity conflict');
  }
  getCrossCrewDependency(
    tenantId: string,
    scopeId: string,
    depId: string,
  ): CrossCrewDependency | undefined {
    const row = this.stmt(
      'SELECT * FROM shared_cross_crew_dep WHERE tenant_id = ? AND scope_id = ? AND dep_id = ?',
    ).get(tenantId, scopeId, depId) as CrossCrewDependencyRow | undefined;
    return row ? toCrossCrewDependency(row) : undefined;
  }
  listCrossCrewDependencies(
    tenantId: string,
    scopeId: string,
    filter: CrossCrewDependencyFilter = {},
  ): CrossCrewDependency[] {
    const conditions = ['tenant_id = ?', 'scope_id = ?'];
    const parameters = [tenantId, scopeId];
    if (filter.state !== undefined) {
      conditions.push('state = ?');
      parameters.push(filter.state);
    }
    if (filter.dependentRunId !== undefined) {
      conditions.push('dependent_run_id = ?');
      parameters.push(filter.dependentRunId);
    }
    if (filter.upstreamRunId !== undefined) {
      conditions.push('upstream_run_id = ?');
      parameters.push(filter.upstreamRunId);
    }
    const rows = this.stmt(
      `SELECT * FROM shared_cross_crew_dep WHERE ${conditions.join(' AND ')} ORDER BY dep_id`,
    ).all(...parameters) as CrossCrewDependencyRow[];
    return rows.map(toCrossCrewDependency);
  }
  putCrossCrewDependency(record: CrossCrewDependency): void {
    assertCrewMutationAllowed();
    validateCrossCrewDependency(record);
    const result = this.stmt(
      `INSERT INTO shared_cross_crew_dep (
          dep_id, tenant_id, scope_id, dependent_run_id, dependent_task_id,
          upstream_run_id, upstream_task_id, git_mode, state,
          satisfied_branch, satisfied_sha, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dep_id) DO UPDATE SET
          git_mode = excluded.git_mode,
          state = excluded.state,
          satisfied_branch = excluded.satisfied_branch,
          satisfied_sha = excluded.satisfied_sha,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
        WHERE shared_cross_crew_dep.tenant_id = excluded.tenant_id
          AND shared_cross_crew_dep.scope_id = excluded.scope_id
          AND shared_cross_crew_dep.dependent_run_id = excluded.dependent_run_id
          AND shared_cross_crew_dep.dependent_task_id IS excluded.dependent_task_id
          AND shared_cross_crew_dep.upstream_run_id = excluded.upstream_run_id
          AND shared_cross_crew_dep.upstream_task_id IS excluded.upstream_task_id`,
    ).run(
      record.depId,
      record.tenantId,
      record.scopeId,
      record.dependentRunId,
      record.dependentTaskId ?? null,
      record.upstreamRunId,
      record.upstreamTaskId ?? null,
      record.gitMode,
      record.state,
      record.satisfiedBranch ?? null,
      record.satisfiedSha ?? null,
      record.createdAt,
      record.updatedAt,
    );
    if (!result.changes)
      throw new PostboxError('CONFLICT', 'cross-crew dependency identity conflict');
  }
  listSharedGrants(tenantId: string, scopeId: string): SharedGrantRecord[] {
    const rows = this.stmt('SELECT payload FROM shared_grant WHERE tenant_id = ?').all(
      tenantId,
    ) as Array<{ payload: string }>;
    return rows
      .map((row) => JSON.parse(row.payload) as SharedGrantRecord)
      .filter((row) => row.scopeId === scopeId);
  }
  listSharedSessions(tenantId: string, scopeId?: string): SharedSessionRecord[] {
    const rows = this.stmt(
      `SELECT ${this.sharedJsonColumns.shared_session} AS payload FROM shared_session WHERE tenant_id = ? ORDER BY session_id`,
    ).all(tenantId) as Array<{ payload: string }>;
    return rows
      .map((row) => JSON.parse(row.payload) as SharedSessionRecord)
      .filter((row) => scopeId === undefined || row.scopeId === scopeId);
  }
  listActiveSharedSessions(tenantId: string, nowIso: string): SharedSessionRecord[] {
    const rows = this.stmt(
      `SELECT ${this.sharedJsonColumns.shared_session} AS payload FROM shared_session
       WHERE tenant_id = ? AND postbox_date_parse(expires_at) > postbox_date_parse(?)
         AND json_extract(${this.sharedJsonColumns.shared_session}, '$.status') = 'active'
       ORDER BY session_id`,
    ).all(tenantId, nowIso) as Array<{ payload: string }>;
    return rows.map((row) => JSON.parse(row.payload) as SharedSessionRecord);
  }

  getTenant(id: string): Tenant | undefined {
    const r = this.stmt('SELECT * FROM tenant WHERE id = ?').get(id) as
      { id: string; name: string; created_at: string } | undefined;
    return r ? { id: r.id, name: r.name, createdAt: r.created_at } : undefined;
  }
  insertTenant(t: Tenant): void {
    assertCrewMutationAllowed();
    this.stmt('INSERT INTO tenant (id, name, created_at) VALUES (?, ?, ?)').run(
      t.id,
      t.name,
      t.createdAt,
    );
  }

  getActor(tenantId: string, id: string): Actor | undefined {
    const r = this.stmt('SELECT * FROM actor WHERE tenant_id = ? AND id = ?').get(tenantId, id) as
      | { id: string; tenant_id: string; display_name: string; kind: string; created_at: string }
      | undefined;
    return r
      ? {
          id: r.id,
          tenantId: r.tenant_id,
          displayName: r.display_name,
          kind: r.kind as Actor['kind'],
          createdAt: r.created_at,
        }
      : undefined;
  }
  insertActor(a: Actor): void {
    assertCrewMutationAllowed();
    this.stmt(
      'INSERT INTO actor (id, tenant_id, display_name, kind, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(a.id, a.tenantId, a.displayName, a.kind, a.createdAt);
  }
  listActors(tenantId: string): Actor[] {
    const rows = this.stmt('SELECT * FROM actor WHERE tenant_id = ? ORDER BY id ASC').all(
      tenantId,
    ) as Array<{
      id: string;
      tenant_id: string;
      display_name: string;
      kind: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      displayName: r.display_name,
      kind: r.kind as Actor['kind'],
      createdAt: r.created_at,
    }));
  }
  listInboxForActor(tenantId: string, actorId: string, limit: number): InboxEntry[] {
    const rows = this.stmt(
      'SELECT * FROM delivery WHERE tenant_id = ? AND recipient_actor_id = ? ORDER BY id DESC LIMIT ?',
    ).all(tenantId, actorId, limit) as DeliveryRow[];
    const out: InboxEntry[] = [];
    for (const row of rows) {
      const message = this.getMessage(tenantId, row.message_id);
      if (message) out.push({ delivery: toDelivery(row), message });
    }
    return out;
  }

  insertCredential(c: Credential): void {
    assertCrewMutationAllowed();
    this.stmt(
      'INSERT INTO credential (id, tenant_id, actor_id, token_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(c.id, c.tenantId, c.actorId, c.tokenHash, c.createdAt, c.revokedAt);
  }
  getCredentialByTokenHash(tokenHash: string): Credential | undefined {
    const r = this.stmt('SELECT * FROM credential WHERE token_hash = ?').get(tokenHash) as
      | {
          id: string;
          tenant_id: string;
          actor_id: string;
          token_hash: string;
          created_at: string;
          revoked_at: string | null;
        }
      | undefined;
    return r
      ? {
          id: r.id,
          tenantId: r.tenant_id,
          actorId: r.actor_id,
          tokenHash: r.token_hash,
          createdAt: r.created_at,
          revokedAt: r.revoked_at,
        }
      : undefined;
  }

  insertMessage(m: Message): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO message (id, tenant_id, correlation_id, sender_actor_id, dest_kind, dest, type, body, headers, idempotency_key, reply_deadline, created_at)
         VALUES (@id, @tenantId, @correlationId, @senderActorId, @destKind, @dest, @type, @body, @headers, @idempotencyKey, @replyDeadline, @createdAt)`,
    ).run({
      id: m.id,
      tenantId: m.tenantId,
      correlationId: m.correlationId,
      senderActorId: m.senderActorId,
      destKind: m.destKind,
      dest: m.dest,
      type: m.type,
      body: JSON.stringify(m.body ?? null),
      headers: m.headers === null ? null : JSON.stringify(m.headers),
      idempotencyKey: m.idempotencyKey,
      replyDeadline: m.replyDeadline,
      createdAt: m.createdAt,
    });
  }
  getMessage(tenantId: string, id: string): Message | undefined {
    const r = this.stmt('SELECT * FROM message WHERE tenant_id = ? AND id = ?').get(
      tenantId,
      id,
    ) as MessageRow | undefined;
    return r ? toMessage(r) : undefined;
  }
  getMessageByIdempotencyKey(tenantId: string, idempotencyKey: string): Message | undefined {
    const r = this.stmt('SELECT * FROM message WHERE tenant_id = ? AND idempotency_key = ?').get(
      tenantId,
      idempotencyKey,
    ) as MessageRow | undefined;
    return r ? toMessage(r) : undefined;
  }

  insertDelivery(d: Delivery): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO delivery (id, tenant_id, message_id, recipient_actor_id, state, created_at, acked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(d.id, d.tenantId, d.messageId, d.recipientActorId, d.state, d.createdAt, d.ackedAt);
  }
  listPendingInbox(tenantId: string, recipientActorId: string, limit: number): InboxEntry[] {
    const rows = this.stmt(
      `SELECT * FROM delivery WHERE tenant_id = ? AND recipient_actor_id = ? AND state = 'pending' ORDER BY id ASC LIMIT ?`,
    ).all(tenantId, recipientActorId, limit) as DeliveryRow[];
    const out: InboxEntry[] = [];
    for (const row of rows) {
      const message = this.getMessage(tenantId, row.message_id);
      if (message) out.push({ delivery: toDelivery(row), message });
    }
    return out;
  }
  getDeliveryForMessageAndRecipient(
    tenantId: string,
    messageId: string,
    recipientActorId: string,
  ): Delivery | undefined {
    const r = this.stmt(
      'SELECT * FROM delivery WHERE tenant_id = ? AND message_id = ? AND recipient_actor_id = ?',
    ).get(tenantId, messageId, recipientActorId) as DeliveryRow | undefined;
    return r ? toDelivery(r) : undefined;
  }
  messageHasAnyDelivery(tenantId: string, messageId: string): boolean {
    const r = this.stmt(
      'SELECT 1 FROM delivery WHERE tenant_id = ? AND message_id = ? LIMIT 1',
    ).get(tenantId, messageId);
    return r !== undefined;
  }
  countDeliveriesForMessage(tenantId: string, messageId: string): number {
    const r = this.stmt(
      'SELECT COUNT(*) AS n FROM delivery WHERE tenant_id = ? AND message_id = ?',
    ).get(tenantId, messageId) as { n: number };
    return r.n;
  }
  setDeliveryState(id: string, state: DeliveryState, ackedAt: string | null): void {
    assertCrewMutationAllowed();
    this.stmt('UPDATE delivery SET state = ?, acked_at = ? WHERE id = ?').run(state, ackedAt, id);
  }
  ageOutDeliveriesBefore(cutoffIso: string): number {
    assertCrewMutationAllowed();
    const info = this.stmt(
      "UPDATE delivery SET state = 'aged_out' WHERE state = 'pending' AND created_at < ? AND substr(tenant_id, 1, 7) <> 'shared:'",
    ).run(cutoffIso);
    return info.changes;
  }

  upsertPresence(p: Presence): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO presence (actor_id, tenant_id, online, current_activity, last_heartbeat_at, updated_at)
         VALUES (@actorId, @tenantId, @online, @currentActivity, @lastHeartbeatAt, @updatedAt)
         ON CONFLICT(actor_id) DO UPDATE SET
           online = @online, current_activity = @currentActivity,
           last_heartbeat_at = @lastHeartbeatAt, updated_at = @updatedAt`,
    ).run({
      actorId: p.actorId,
      tenantId: p.tenantId,
      online: p.online ? 1 : 0,
      currentActivity: p.currentActivity,
      lastHeartbeatAt: p.lastHeartbeatAt,
      updatedAt: p.updatedAt,
    });
  }
  getPresence(tenantId: string, actorId: string): Presence | undefined {
    const r = this.stmt('SELECT * FROM presence WHERE tenant_id = ? AND actor_id = ?').get(
      tenantId,
      actorId,
    ) as PresenceRow | undefined;
    return r ? toPresence(r) : undefined;
  }
  listPresence(tenantId: string): Presence[] {
    const rows = this.stmt('SELECT * FROM presence WHERE tenant_id = ?').all(
      tenantId,
    ) as PresenceRow[];
    return rows.map(toPresence);
  }
  listOnlinePresenceAllTenants(): Presence[] {
    const rows = this.stmt('SELECT * FROM presence WHERE online = 1').all() as PresenceRow[];
    return rows.map(toPresence);
  }
  setPresenceOnline(actorId: string, online: boolean, updatedAt: string): void {
    assertCrewMutationAllowed();
    this.stmt('UPDATE presence SET online = ?, updated_at = ? WHERE actor_id = ?').run(
      online ? 1 : 0,
      updatedAt,
      actorId,
    );
  }

  insertReservation(r: Reservation): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO reservation (id, tenant_id, path, holder_actor_id, crew_run_id, state, created_at, released_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      r.id,
      r.tenantId,
      r.path,
      r.holderActorId,
      r.crewRunId,
      r.state,
      r.createdAt,
      r.releasedAt,
    );
  }
  getReservation(tenantId: string, id: string): Reservation | undefined {
    const r = this.stmt('SELECT * FROM reservation WHERE tenant_id = ? AND id = ?').get(
      tenantId,
      id,
    ) as ReservationRow | undefined;
    return r ? toReservation(r) : undefined;
  }
  getHeldReservationByPath(
    tenantId: string,
    path: string,
    crewRunId?: string | null,
  ): Reservation | undefined {
    // Scope relative-path conflicts to the crew run (feature 017): two crews in
    // different worktrees do not collide on the same relative path. Absolute paths
    // uniquely identify a checkout on disk (feature 024), so same-checkout absolute
    // reservations stay globally unique across runs.
    const r = isAbsolute(path)
      ? (this.stmt(
          "SELECT * FROM reservation WHERE tenant_id = ? AND path = ? AND state = 'held'",
        ).get(tenantId, path) as ReservationRow | undefined)
      : (this.stmt(
          "SELECT * FROM reservation WHERE tenant_id = ? AND path = ? AND COALESCE(crew_run_id, '') = ? AND state = 'held'",
        ).get(tenantId, path, crewRunId ?? '') as ReservationRow | undefined);
    return r ? toReservation(r) : undefined;
  }
  listHeldReservations(tenantId: string): Reservation[] {
    const rows = this.stmt("SELECT * FROM reservation WHERE tenant_id = ? AND state = 'held'").all(
      tenantId,
    ) as ReservationRow[];
    return rows.map(toReservation);
  }
  releaseReservation(id: string, releasedAt: string): void {
    assertCrewMutationAllowed();
    this.stmt("UPDATE reservation SET state = 'released', released_at = ? WHERE id = ?").run(
      releasedAt,
      id,
    );
  }
  releaseHeldReservationsByHolder(holderActorId: string, releasedAt: string): string[] {
    assertCrewMutationAllowed();
    const rows = this.stmt(
      "SELECT path FROM reservation WHERE holder_actor_id = ? AND state = 'held'",
    ).all(holderActorId) as Array<{ path: string }>;
    this.stmt(
      "UPDATE reservation SET state = 'released', released_at = ? WHERE holder_actor_id = ? AND state = 'held'",
    ).run(releasedAt, holderActorId);
    return rows.map((r) => r.path);
  }

  insertCrewRun(run: CrewRun): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO crew_run (id, tenant_id, brief, working_context, config, state, summary, territory, territory_updated, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      run.id,
      run.tenantId,
      run.brief,
      JSON.stringify(run.workingContext),
      JSON.stringify(run.config),
      run.state,
      run.summary === null ? null : JSON.stringify(run.summary),
      JSON.stringify(run.territory ?? []),
      run.territoryUpdated ? 1 : 0,
      run.createdAt,
      run.updatedAt,
    );
  }
  getCrewRun(tenantId: string, id: string): CrewRun | undefined {
    const r = this.stmt('SELECT * FROM crew_run WHERE tenant_id = ? AND id = ?').get(
      tenantId,
      id,
    ) as CrewRunRow | undefined;
    return r ? toCrewRun(r) : undefined;
  }
  updateCrewRun(run: CrewRun): void {
    assertCrewMutationAllowed();
    this.stmt(
      `UPDATE crew_run SET brief = ?, working_context = ?, config = ?, state = ?, summary = ?, territory = ?, territory_updated = ?, updated_at = ? WHERE id = ?`,
    ).run(
      run.brief,
      JSON.stringify(run.workingContext),
      JSON.stringify(run.config),
      run.state,
      run.summary === null ? null : JSON.stringify(run.summary),
      JSON.stringify(run.territory ?? []),
      run.territoryUpdated ? 1 : 0,
      run.updatedAt,
      run.id,
    );
  }
  listCrewRuns(tenantId: string): CrewRun[] {
    const rows = this.stmt('SELECT * FROM crew_run WHERE tenant_id = ? ORDER BY id DESC').all(
      tenantId,
    ) as CrewRunRow[];
    return rows.map(toCrewRun);
  }

  listActiveAndRecentCrewRuns(tenantId: string, cutoffIso: string): CrewRun[] {
    const rows = this.stmt(
      `SELECT * FROM crew_run
       WHERE tenant_id = ?
         AND (
           state NOT IN ('done', 'stopped', 'failed')
           OR updated_at >= ?
           OR (
             state = 'failed'
             AND (
               summary IS NULL
               OR (
                 coalesce(json_extract(summary, '$.acknowledged'), 0) != 1
                 AND coalesce(json_type(summary, '$.acknowledgedAt'), '') != 'text'
               )
             )
           )
         )
       ORDER BY updated_at DESC, id DESC`,
    ).all(tenantId, cutoffIso) as CrewRunRow[];
    return rows.map(toCrewRun);
  }

  countHistoryCrewRuns(tenantId: string, cutoffIso: string): number {
    const row = this.stmt(
      `SELECT COUNT(*) AS n FROM crew_run
       WHERE tenant_id = ?
         AND (
           (state IN ('done', 'stopped') AND updated_at < ?)
           OR (
             state = 'failed'
             AND summary IS NOT NULL
             AND (
               json_extract(summary, '$.acknowledged') = 1
               OR json_type(summary, '$.acknowledgedAt') = 'text'
             )
           )
         )`,
    ).get(tenantId, cutoffIso) as { n: number };
    return row.n;
  }

  listHistoryCrewRuns(
    tenantId: string,
    cutoffIso: string,
    options: { limit: number; cursor?: string },
  ): HistoryCrewRunsPage {
    const limit = Math.max(1, Math.floor(options.limit));
    const total = this.countHistoryCrewRuns(tenantId, cutoffIso);
    let rows: CrewRunRow[];
    const sep = options.cursor ? options.cursor.indexOf('|') : -1;
    if (options.cursor && sep > 0) {
      const cursorUpdatedAt = options.cursor.slice(0, sep);
      const cursorId = options.cursor.slice(sep + 1);
      rows = this.stmt(
        `SELECT * FROM crew_run
         WHERE tenant_id = ?
           AND (
             (state IN ('done', 'stopped') AND updated_at < ?)
             OR (
               state = 'failed'
               AND summary IS NOT NULL
               AND (
                 json_extract(summary, '$.acknowledged') = 1
                 OR json_type(summary, '$.acknowledgedAt') = 'text'
               )
             )
           )
           AND (updated_at < ? OR (updated_at = ? AND id < ?))
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      ).all(
        tenantId,
        cutoffIso,
        cursorUpdatedAt,
        cursorUpdatedAt,
        cursorId,
        limit + 1,
      ) as CrewRunRow[];
    } else {
      rows = this.stmt(
        `SELECT * FROM crew_run
         WHERE tenant_id = ?
           AND (
             (state IN ('done', 'stopped') AND updated_at < ?)
             OR (
               state = 'failed'
               AND summary IS NOT NULL
               AND (
                 json_extract(summary, '$.acknowledged') = 1
                 OR json_type(summary, '$.acknowledgedAt') = 'text'
               )
             )
           )
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      ).all(tenantId, cutoffIso, limit + 1) as CrewRunRow[];
    }
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const runs = pageRows.map(toCrewRun);
    const last = runs.at(-1);
    return {
      runs,
      nextCursor: hasMore && last ? `${last.updatedAt}|${last.id}` : null,
      total,
    };
  }

  newestCrewRunId(tenantId: string): string | undefined {
    return (
      this.stmt('SELECT id FROM crew_run WHERE tenant_id = ? ORDER BY id DESC LIMIT 1').get(
        tenantId,
      ) as { id: string } | undefined
    )?.id;
  }

  listCrewRunsAfter(tenantId: string, after: string, through: string, limit: number): CrewRun[] {
    return (
      this.stmt(
        'SELECT * FROM crew_run WHERE tenant_id = ? AND id > ? AND id <= ? ORDER BY id LIMIT ?',
      ).all(tenantId, after, through, limit) as CrewRunRow[]
    ).map(toCrewRun);
  }

  listExecutingCrewRuns(): CrewRun[] {
    return (
      this.stmt("SELECT * FROM crew_run WHERE state = 'executing'").all() as CrewRunRow[]
    ).map(toCrewRun);
  }

  listCapacityCandidates(afterRunId: string, limit: number): CrewRun[] {
    return (
      this.stmt(
        "SELECT * FROM crew_run WHERE id > ? AND state IN ('executing','reviewing','paused') ORDER BY id LIMIT ?",
      ).all(afterRunId, limit) as CrewRunRow[]
    ).map(toCrewRun);
  }

  insertCrewMember(m: CrewMember): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO crew_member (id, tenant_id, crew_run_id, role, bb_thread_id, host, environment_id, state, last_heartbeat_at, current_activity, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      m.id,
      m.tenantId,
      m.crewRunId,
      m.role,
      m.bbThreadId,
      m.host ?? null,
      m.environmentId ?? null,
      m.state,
      m.lastHeartbeatAt,
      m.currentActivity,
      m.createdAt,
    );
  }
  getCrewMember(tenantId: string, id: string): CrewMember | undefined {
    const r = this.stmt('SELECT * FROM crew_member WHERE tenant_id = ? AND id = ?').get(
      tenantId,
      id,
    ) as CrewMemberRow | undefined;
    return r ? toCrewMember(r) : undefined;
  }
  listCrewMembers(crewRunId: string): CrewMember[] {
    const rows = this.stmt('SELECT * FROM crew_member WHERE crew_run_id = ? ORDER BY rowid').all(
      crewRunId,
    ) as CrewMemberRow[];
    return rows.map(toCrewMember);
  }
  listLiveMemberThreads(tenantId: string, after: string, limit: number): string[] {
    return this.stmt(
      `SELECT bb_thread_id FROM crew_member
      WHERE tenant_id = ? AND bb_thread_id > ? AND state IN ('active', 'spawning')
      ORDER BY bb_thread_id LIMIT ?`,
    )
      .pluck()
      .all(tenantId, after, limit) as string[];
  }
  getCrewMemberByThreadId(tenantId: string, bbThreadId: string): CrewMember | undefined {
    const r = this.stmt('SELECT * FROM crew_member WHERE tenant_id = ? AND bb_thread_id = ?').get(
      tenantId,
      bbThreadId,
    ) as CrewMemberRow | undefined;
    return r ? toCrewMember(r) : undefined;
  }
  getUniqueCrewMemberByThreadId(tenantId: string, threadId: string): CrewMember | undefined {
    const rows = this.stmt(
      'SELECT * FROM crew_member WHERE tenant_id = ? AND bb_thread_id = ? LIMIT 2',
    ).all(tenantId, threadId) as CrewMemberRow[];
    return rows.length === 1 ? toCrewMember(rows[0]!) : undefined;
  }

  updateCrewMember(m: CrewMember): void {
    assertCrewMutationAllowed();
    this.stmt(
      `UPDATE crew_member SET role = ?, bb_thread_id = ?, host = ?, environment_id = ?, state = ?, last_heartbeat_at = ?, current_activity = ? WHERE id = ?`,
    ).run(
      m.role,
      m.bbThreadId,
      m.host ?? null,
      m.environmentId ?? null,
      m.state,
      m.lastHeartbeatAt,
      m.currentActivity,
      m.id,
    );
  }

  getCrewRevision(tenantId: string, runId: string): number {
    if (!this.getCrewRun(tenantId, runId)) throw new PostboxError('NOT_FOUND', 'unknown run');
    const row = this.stmt(
      'SELECT revision FROM crew_revision WHERE tenant_id = ? AND run_id = ?',
    ).get(tenantId, runId) as { revision: number } | undefined;
    return row?.revision ?? 0;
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
    const row = this.stmt(
      'SELECT payload, result FROM crew_change_record WHERE tenant_id = ? AND run_id = ? AND kind = ? AND key = ?',
    ).get(tenantId, runId, kind, key) as { payload: string; result: string } | undefined;
    return row
      ? {
          tenantId,
          crewRunId: runId,
          kind,
          key,
          payload: JSON.parse(row.payload) as Record<string, unknown>,
          result: JSON.parse(row.result) as Record<string, unknown>,
        }
      : undefined;
  }
  listCrewRecords(tenantId: string, runId: string): CrewChangeRecord[] {
    const rows = this.stmt(
      'SELECT kind, key, payload, result FROM crew_change_record WHERE tenant_id = ? AND run_id = ? ORDER BY rowid',
    ).all(tenantId, runId) as Array<{
      kind: CrewChangeRecord['kind'];
      key: string;
      payload: string;
      result: string;
    }>;
    return rows.map((row) => ({
      tenantId,
      crewRunId: runId,
      kind: row.kind,
      key: row.key,
      payload: JSON.parse(row.payload) as Record<string, unknown>,
      result: JSON.parse(row.result) as Record<string, unknown>,
    }));
  }
  putCrewRecord(record: CrewChangeRecord): CrewChangeRecord {
    assertCrewMutationAllowed();
    return this.withCrewTransaction(record.tenantId, record.crewRunId, null, () => {
      const previous = this.getCrewRecord(
        record.tenantId,
        record.crewRunId,
        record.kind,
        record.key,
      );
      if (previous) {
        if (canonicalCrewPayload(previous.payload) !== canonicalCrewPayload(record.payload))
          throw new PostboxError('CONFLICT', 'idempotency conflict');
        return previous;
      }
      this.stmt(
        'INSERT INTO crew_change_record (tenant_id, run_id, kind, key, payload, result) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        record.tenantId,
        record.crewRunId,
        record.kind,
        record.key,
        JSON.stringify(record.payload),
        JSON.stringify(record.result),
      );
      return structuredClone(record);
    });
  }

  insertTaskDecision(record: TaskDecisionRecord): void {
    assertCrewMutationAllowed();
    const result = this.stmt(
      `INSERT INTO task_decision (
          id, tenant_id, crew_run_id, task_id, decision_class, question, choice, rationale,
          alternatives_rejected, decided_by, created_at
        ) VALUES (
          @id, @tenantId, @crewRunId, @taskId, @decisionClass, @question, @choice, @rationale,
          @alternativesRejected, @decidedBy, @createdAt
        ) ON CONFLICT(id) DO NOTHING`,
    ).run({ ...record, alternativesRejected: JSON.stringify(record.alternativesRejected) });
    if (!result.changes) throw new PostboxError('CONFLICT', 'duplicate task decision');
  }

  appendTaskDecisions(
    first: string | readonly TaskDecisionRecord[],
    second?: readonly TaskDecisionRecord[],
  ): void {
    assertCrewMutationAllowed();
    const tenantId = typeof first === 'string' ? first : undefined;
    const entries = typeof first === 'string' ? (second ?? []) : first;
    if (entries.length === 0) return;
    const tx = this.db.transaction(() => {
      for (const entry of entries) {
        if (tenantId !== undefined && entry.tenantId !== tenantId) {
          throw new PostboxError('INVALID_BODY', 'task decision tenant mismatch');
        }
        this.insertTaskDecision(entry);
      }
    });
    tx();
  }

  listTaskDecisions(
    tenantId: string,
    crewRunId: string,
    taskId?: string | null,
  ): TaskDecisionRecord[] {
    const rows = (
      taskId !== undefined && taskId !== null
        ? this.stmt(
            `SELECT id, tenant_id AS tenantId, crew_run_id AS crewRunId, task_id AS taskId,
                decision_class AS decisionClass, question, choice, rationale,
                alternatives_rejected AS alternativesRejected, decided_by AS decidedBy,
                created_at AS createdAt
              FROM task_decision WHERE tenant_id = ? AND crew_run_id = ? AND task_id = ?
              ORDER BY created_at, id`,
          ).all(tenantId, crewRunId, taskId)
        : this.stmt(
            `SELECT id, tenant_id AS tenantId, crew_run_id AS crewRunId, task_id AS taskId,
                decision_class AS decisionClass, question, choice, rationale,
                alternatives_rejected AS alternativesRejected, decided_by AS decidedBy,
                created_at AS createdAt
              FROM task_decision WHERE tenant_id = ? AND crew_run_id = ?
              ORDER BY created_at, id`,
          ).all(tenantId, crewRunId)
    ) as TaskDecisionRow[];
    return rows.map((row) => ({
      ...row,
      alternativesRejected: JSON.parse(row.alternativesRejected) as string[],
    }));
  }

  upsertRunGitState(state: RunGitState & { charterSha256?: string | null }): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO run_git_state (
          tenant_id, crew_run_id, base_branch, base_sha, integration_branch,
          integration_sha, charter_sha256, updated_at
        ) VALUES (
          @tenantId, @crewRunId, @baseBranch, @baseSha, @integrationBranch,
          @integrationSha, @charterSha256, @updatedAt
        ) ON CONFLICT(tenant_id, crew_run_id) DO UPDATE SET
          base_branch = excluded.base_branch, base_sha = excluded.base_sha,
          integration_branch = excluded.integration_branch, integration_sha = excluded.integration_sha,
          charter_sha256 = CASE WHEN @writeCharter THEN excluded.charter_sha256
            ELSE run_git_state.charter_sha256 END,
          updated_at = excluded.updated_at`,
    ).run({
      ...state,
      charterSha256: state.charterSha256 ?? null,
      writeCharter: state.charterSha256 === undefined ? 0 : 1,
    });
  }

  getRunGitState(tenantId: string, crewRunId: string): StoredRunGitState | undefined {
    return this.stmt(
      `SELECT tenant_id AS tenantId, crew_run_id AS crewRunId, base_branch AS baseBranch,
          base_sha AS baseSha, integration_branch AS integrationBranch,
          integration_sha AS integrationSha, charter_sha256 AS charterSha256, updated_at AS updatedAt
        FROM run_git_state WHERE tenant_id = ? AND crew_run_id = ?`,
    ).get(tenantId, crewRunId) as StoredRunGitState | undefined;
  }

  upsertTaskAttemptGit(record: TaskAttemptGitRecord): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO task_attempt_git (
          tenant_id, crew_run_id, task_id, attempt, base_sha, reviewed_sha,
          integrated_sha, rescue_ref, updated_at
        ) VALUES (
          @tenantId, @crewRunId, @taskId, @attempt, @baseSha, @reviewedSha,
          @integratedSha, @rescueRef, @updatedAt
        ) ON CONFLICT(tenant_id, crew_run_id, task_id, attempt) DO UPDATE SET
          base_sha = excluded.base_sha, reviewed_sha = excluded.reviewed_sha,
          integrated_sha = excluded.integrated_sha, rescue_ref = excluded.rescue_ref,
          updated_at = excluded.updated_at`,
    ).run(record);
  }

  getTaskAttemptGit(
    tenantId: string,
    crewRunId: string,
    taskId: string,
    attempt: number,
  ): TaskAttemptGitRecord | undefined {
    return this.stmt(
      `SELECT ${TASK_ATTEMPT_GIT_COLUMNS} FROM task_attempt_git
        WHERE tenant_id = ? AND crew_run_id = ? AND task_id = ? AND attempt = ?`,
    ).get(tenantId, crewRunId, taskId, attempt) as TaskAttemptGitRecord | undefined;
  }

  listTaskAttemptGit(tenantId: string, crewRunId: string): TaskAttemptGitRecord[] {
    return this.stmt(
      `SELECT ${TASK_ATTEMPT_GIT_COLUMNS} FROM task_attempt_git
        WHERE tenant_id = ? AND crew_run_id = ? ORDER BY task_id, attempt`,
    ).all(tenantId, crewRunId) as TaskAttemptGitRecord[];
  }

  upsertSlotQuotaState(tenantId: string, nodeId: string, quota: QuotaWindowState): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO slot_quota_state (
          tenant_id, node_id, provider, state, utilization_pct, resets_at, reason, updated_at
        ) VALUES (
          @tenantId, @nodeId, @provider, @state, @utilizationPct, @resetsAt, @reason, @updatedAt
        ) ON CONFLICT(tenant_id, node_id, provider) DO UPDATE SET
          state = excluded.state, utilization_pct = excluded.utilization_pct,
          resets_at = excluded.resets_at, reason = excluded.reason, updated_at = excluded.updated_at`,
    ).run({ ...quota, tenantId, nodeId });
  }

  listSlotQuotaStates(tenantId: string, nodeId?: string): StoredSlotQuota[] {
    const filter = nodeId === undefined ? '' : ' AND node_id = ?';
    const args = nodeId === undefined ? [tenantId] : [tenantId, nodeId];
    return this.stmt(
      `SELECT tenant_id AS tenantId, node_id AS nodeId, provider, state,
          utilization_pct AS utilizationPct, resets_at AS resetsAt, reason, updated_at AS updatedAt
        FROM slot_quota_state WHERE tenant_id = ?${filter} ORDER BY node_id, provider`,
    ).all(...args) as StoredSlotQuota[];
  }

  hasSupervisionThread(tenantId: string, threadId: string): boolean {
    return !!this.stmt(
      `SELECT 1 FROM crew_supervision_record
      WHERE tenant_id = ? AND kind = 'origin' AND json_extract(record_json, '$.origin.threadId') = ? LIMIT 1`,
    ).get(tenantId, threadId);
  }

  appendSupervisionRecord(record: SupervisionRecord): void {
    assertCrewMutationAllowed();
    const result = this.stmt(
      `INSERT INTO crew_supervision_record(tenant_id, run_id, origin_key, kind, record_key, record_json)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    ).run(
      record.origin.tenantId,
      record.runId,
      supervisorOriginKey(record.origin),
      record.kind,
      record.key,
      JSON.stringify(record),
    );
    if (!result.changes) throw new PostboxError('CONFLICT', 'duplicate supervision record');
  }

  listSupervisionRecords(
    tenantId: string,
    filter: { runId: string } | { origin: SupervisorOrigin },
  ): SupervisionRecord[] {
    const rows = (
      'runId' in filter
        ? this.stmt(
            'SELECT record_json FROM crew_supervision_record WHERE tenant_id = ? AND run_id = ? ORDER BY sequence',
          ).all(tenantId, filter.runId)
        : this.stmt(
            'SELECT record_json FROM crew_supervision_record WHERE tenant_id = ? AND origin_key = ? ORDER BY sequence',
          ).all(tenantId, supervisorOriginKey(filter.origin))
    ) as Array<{ record_json: string }>;
    return rows.map(({ record_json }) => JSON.parse(record_json) as SupervisionRecord);
  }

  getSupervisionCommand(
    origin: SupervisorOrigin,
    key: string,
  ): Extract<SupervisionRecord, { kind: 'command' }> | undefined {
    const row = this.stmt(
      `SELECT record_json FROM crew_supervision_record
      WHERE tenant_id = ? AND origin_key = ? AND record_key = ? AND kind = 'command'`,
    ).get(origin.tenantId, supervisorOriginKey(origin), key) as { record_json: string } | undefined;
    return row
      ? (JSON.parse(row.record_json) as Extract<SupervisionRecord, { kind: 'command' }>)
      : undefined;
  }

  supervisionOriginUpperBound(): number {
    const row = this.stmt(
      `SELECT coalesce(max(sequence), 0) AS bound
      FROM crew_supervision_record WHERE kind = 'origin'`,
    ).get() as { bound: number };
    return row.bound;
  }

  listSupervisionOrigins(cursor: SupervisionCursor, limit: number): SupervisionOriginPageEntry[] {
    const rows = this.stmt(
      `
      SELECT record.sequence, record.record_json FROM crew_supervision_record AS record
      JOIN (
        SELECT min(sequence) AS first_sequence FROM crew_supervision_record
        WHERE kind = 'origin' AND sequence <= ? GROUP BY origin_key
        HAVING min(sequence) > ? ORDER BY first_sequence LIMIT ?
      ) AS page ON page.first_sequence = record.sequence
      ORDER BY record.sequence
    `,
    ).all(cursor.through, cursor.after, limit) as Array<{ sequence: number; record_json: string }>;
    return rows.map(({ sequence, record_json }) => ({
      sequence,
      origin: (JSON.parse(record_json) as SupervisionRecord).origin,
    }));
  }

  getSupervisionCursor(): SupervisionCursor | undefined {
    return this.stmt(
      'SELECT after_sequence AS after, through_sequence AS through FROM crew_supervision_cursor WHERE id = 1',
    ).get() as SupervisionCursor | undefined;
  }

  setSupervisionCursor(cursor: SupervisionCursor): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO crew_supervision_cursor(id, after_sequence, through_sequence) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET after_sequence = excluded.after_sequence, through_sequence = excluded.through_sequence`,
    ).run(cursor.after, cursor.through);
  }

  insertTask(t: Task): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO task (id, tenant_id, crew_run_id, description, depends_on, role, host, worker_host, worker_environment_id, state, claimed_by, attempt, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      t.id,
      t.tenantId,
      t.crewRunId,
      t.description,
      JSON.stringify(t.dependsOn),
      t.role ?? null,
      t.host ?? null,
      t.workerHost ?? null,
      t.workerEnvironmentId ?? null,
      t.state,
      t.claimedBy,
      t.attempt,
      t.createdAt,
      t.updatedAt,
    );
  }
  getTask(tenantId: string, id: string): Task | undefined {
    const r = this.stmt('SELECT * FROM task WHERE tenant_id = ? AND id = ?').get(tenantId, id) as
      TaskRow | undefined;
    return r ? toTask(r) : undefined;
  }
  getTaskFailureProof(tenantId: string, id: string): string | null {
    const row = this.stmt('SELECT worker_failure_proof FROM task WHERE tenant_id=? AND id=?').get(
      tenantId,
      id,
    ) as { worker_failure_proof: string | null } | undefined;
    return row?.worker_failure_proof ?? null;
  }
  setTaskFailureProof(tenantId: string, id: string, eventId: string): void {
    assertCrewMutationAllowed();
    this.stmt('UPDATE task SET worker_failure_proof=? WHERE tenant_id=? AND id=?').run(
      eventId,
      tenantId,
      id,
    );
  }
  listTasks(crewRunId: string): Task[] {
    const rows = this.stmt('SELECT * FROM task WHERE crew_run_id = ? ORDER BY id ASC').all(
      crewRunId,
    ) as TaskRow[];
    return rows.map(toTask);
  }
  getTaskCountsByRun(tenantId: string): Map<string, RunTaskCounts> {
    const rows = this.stmt(
      `SELECT
         t.crew_run_id AS crew_run_id,
         COUNT(*) AS tasks,
         SUM(CASE WHEN t.state = 'completed' AND EXISTS (
           SELECT 1 FROM review r
           WHERE r.task_id = t.id AND r.attempt = t.attempt AND r.decision = 'SHIP'
         ) THEN 1 ELSE 0 END) AS shipped,
         SUM(CASE WHEN t.state = 'needs_human' THEN 1 ELSE 0 END) AS needs_human,
         SUM(CASE WHEN t.state = 'failed' THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN t.state = 'blocked' THEN 1 ELSE 0 END) AS blocked
       FROM task t
       WHERE t.tenant_id = ?
       GROUP BY t.crew_run_id`,
    ).all(tenantId) as Array<{
      crew_run_id: string;
      tasks: number;
      shipped: number;
      needs_human: number;
      failed: number;
      blocked: number;
    }>;
    const map = new Map<string, RunTaskCounts>();
    for (const row of rows) {
      map.set(row.crew_run_id, {
        tasks: row.tasks,
        shipped: row.shipped,
        needsHuman: row.needs_human,
        failed: row.failed,
        blocked: row.blocked,
      });
    }
    return map;
  }
  updateTask(t: Task): void {
    assertCrewMutationAllowed();
    this.stmt(
      `UPDATE task SET description = ?, depends_on = ?, role = ?, host = ?, worker_host = ?, worker_environment_id = ?, state = ?, claimed_by = ?, attempt = ?, updated_at = ?, worker_failure_proof = '' WHERE id = ?`,
    ).run(
      t.description,
      JSON.stringify(t.dependsOn),
      t.role ?? null,
      t.host ?? null,
      t.workerHost ?? null,
      t.workerEnvironmentId ?? null,
      t.state,
      t.claimedBy,
      t.attempt,
      t.updatedAt,
      t.id,
    );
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
    const claim = this.db.transaction((): Task | undefined => {
      // A task with no role is a plain `worker` task; a tagged task is claimable
      // only by a member whose role key matches (feature 006 FR-005) and whose
      // host + sticky rework environment match (feature 046).
      const row = this.stmt(
        `SELECT * FROM task WHERE crew_run_id = ? AND state = 'ready'
             AND ((role IS NULL AND ? = 'worker') OR role = ?)
             AND COALESCE(host, '') = ?
             AND (worker_environment_id IS NULL OR worker_environment_id = ?)
             AND id NOT IN (SELECT value FROM json_each(?))
           ORDER BY id ASC LIMIT 1`,
      ).get(crewRunId, roleKey, roleKey, targetHost, targetEnv, JSON.stringify(excluded)) as
        TaskRow | undefined;
      if (!row) return undefined;
      const nextWorkerHost = memberHost ? memberHost : (row.worker_host ?? null);
      const nextWorkerEnv =
        row.worker_environment_id ?? (memberEnvironmentId ? memberEnvironmentId : null);
      this.stmt(
        "UPDATE task SET state = 'claimed', claimed_by = ?, worker_host = ?, worker_environment_id = ?, updated_at = ?, worker_failure_proof = '' WHERE id = ?",
      ).run(workerActorId, nextWorkerHost, nextWorkerEnv, now, row.id);
      return toTask({
        ...row,
        state: 'claimed',
        claimed_by: workerActorId,
        worker_host: nextWorkerHost,
        worker_environment_id: nextWorkerEnv,
        updated_at: now,
      });
    });
    return claim();
  }

  insertReview(r: Review): void {
    assertCrewMutationAllowed();
    const insert = this.db.transaction(() => {
      if (this.listReviewsForTask(r.taskId).some((review) => review.attempt === r.attempt))
        throw new PostboxError('CONFLICT', 'review already recorded for attempt');
      this.stmt(
        `INSERT INTO review (id, tenant_id, crew_run_id, task_id, attempt, decision, feedback, findings_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        r.id,
        r.tenantId,
        r.crewRunId,
        r.taskId,
        r.attempt,
        r.decision,
        r.feedback,
        r.findings === undefined ? null : JSON.stringify(r.findings),
        r.createdAt,
      );
    });
    insert.immediate();
  }
  listReviewsForTask(taskId: string): Review[] {
    const rows = this.stmt(
      'SELECT * FROM review WHERE task_id = ? ORDER BY created_at ASC, id ASC',
    ).all(taskId) as ReviewRow[];
    return rows.map(toReview);
  }
  listReviewsForRun(crewRunId: string): Review[] {
    const rows = this.stmt(
      'SELECT * FROM review WHERE crew_run_id = ? ORDER BY created_at ASC, id ASC',
    ).all(crewRunId) as ReviewRow[];
    return rows.map(toReview);
  }

  listRoleDefinitions(tenantId: string, projectPath = ''): RoleDefinition[] {
    const rows = this.stmt(
      'SELECT * FROM crew_role WHERE tenant_id = ? AND project_path = ? ORDER BY key ASC',
    ).all(tenantId, projectPath) as CrewRoleRow[];
    return rows.map(toRoleDefinition);
  }
  getRoleDefinition(tenantId: string, key: string, projectPath = ''): RoleDefinition | undefined {
    const r = this.stmt(
      'SELECT * FROM crew_role WHERE tenant_id = ? AND project_path = ? AND key = ?',
    ).get(tenantId, projectPath, key) as CrewRoleRow | undefined;
    return r ? toRoleDefinition(r) : undefined;
  }
  upsertRoleDefinition(tenantId: string, def: RoleDefinition, projectPath = ''): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO crew_role (tenant_id, project_path, key, label, kind, description, prompt, model, tags, host)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, project_path, key) DO UPDATE SET
           label = excluded.label, kind = excluded.kind, description = excluded.description,
           prompt = excluded.prompt, model = excluded.model, tags = excluded.tags,
           host = excluded.host,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    ).run(
      tenantId,
      projectPath,
      def.key,
      def.label,
      def.kind,
      def.description,
      def.prompt,
      def.model,
      JSON.stringify(def.tags),
      def.host ?? null,
    );
  }
  deleteRoleDefinition(tenantId: string, key: string, projectPath = ''): void {
    assertCrewMutationAllowed();
    this.stmt('DELETE FROM crew_role WHERE tenant_id = ? AND project_path = ? AND key = ?').run(
      tenantId,
      projectPath,
      key,
    );
  }

  getProject(tenantId: string, projectPath: string): ProjectSettings | undefined {
    const r = this.stmt('SELECT * FROM crew_project WHERE tenant_id = ? AND project_path = ?').get(
      tenantId,
      projectPath,
    ) as CrewProjectRow | undefined;
    return r ? toProjectSettings(r) : undefined;
  }
  upsertProject(project: ProjectSettings): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO crew_project (tenant_id, project_path, max_parallel_workers)
           VALUES (?, ?, ?)
         ON CONFLICT(tenant_id, project_path) DO UPDATE SET
           max_parallel_workers = excluded.max_parallel_workers,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    ).run(project.tenantId, project.projectPath, project.maxParallelWorkers);
  }
  listProjects(tenantId: string): ProjectSettings[] {
    const rows = this.stmt(
      'SELECT * FROM crew_project WHERE tenant_id = ? ORDER BY project_path ASC',
    ).all(tenantId) as CrewProjectRow[];
    return rows.map(toProjectSettings);
  }
  countLiveCrewWorkers(tenantId: string): number {
    const r = this.stmt(
      "SELECT COUNT(*) AS n FROM crew_member WHERE tenant_id = ? AND state IN ('spawning','active')",
    ).get(tenantId) as { n: number };
    return r.n;
  }

  insertCrewActivity(e: CrewActivityEvent): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO crew_activity (id, tenant_id, crew_run_id, kind, actor_id, role, task_id, summary, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      e.id,
      e.tenantId,
      e.crewRunId,
      e.kind,
      e.actorId,
      e.role,
      e.taskId,
      e.summary,
      e.detail,
      e.createdAt,
    );
  }
  listCrewActivity(crewRunId: string): CrewActivityEvent[] {
    // id is a ULID, so ascending id order is chronological insertion order.
    const rows = this.stmt('SELECT * FROM crew_activity WHERE crew_run_id = ? ORDER BY id ASC').all(
      crewRunId,
    ) as CrewActivityRow[];
    return rows.map(toCrewActivity);
  }

  getTopicByName(tenantId: string, name: string): Topic | undefined {
    const r = this.stmt('SELECT * FROM topic WHERE tenant_id = ? AND name = ?').get(
      tenantId,
      name,
    ) as { id: string; tenant_id: string; name: string; created_at: string } | undefined;
    return r
      ? { id: r.id, tenantId: r.tenant_id, name: r.name, createdAt: r.created_at }
      : undefined;
  }
  insertTopic(topic: Topic): void {
    assertCrewMutationAllowed();
    this.stmt('INSERT INTO topic (id, tenant_id, name, created_at) VALUES (?, ?, ?, ?)').run(
      topic.id,
      topic.tenantId,
      topic.name,
      topic.createdAt,
    );
  }
  insertSubscription(s: Subscription): void {
    assertCrewMutationAllowed();
    this.stmt(
      `INSERT INTO subscription (id, tenant_id, topic_id, actor_id, created_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(topic_id, actor_id) DO NOTHING`,
    ).run(s.id, s.tenantId, s.topicId, s.actorId, s.createdAt);
  }
  deleteSubscription(topicId: string, actorId: string): void {
    assertCrewMutationAllowed();
    this.stmt('DELETE FROM subscription WHERE topic_id = ? AND actor_id = ?').run(topicId, actorId);
  }
  listSubscribedTopicNames(tenantId: string, actorId: string): string[] {
    const rows = this.stmt(
      `SELECT t.name AS name FROM subscription s JOIN topic t ON t.id = s.topic_id
         WHERE s.tenant_id = ? AND s.actor_id = ?`,
    ).all(tenantId, actorId) as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }
  listSubscriberActorIds(tenantId: string, topicName: string): string[] {
    const rows = this.stmt(
      `SELECT s.actor_id AS actor_id FROM subscription s JOIN topic t ON t.id = s.topic_id
         WHERE t.tenant_id = ? AND t.name = ?`,
    ).all(tenantId, topicName) as Array<{ actor_id: string }>;
    return rows.map((r) => r.actor_id);
  }

  close(): void {
    assertCrewMutationAllowed();
    this.statements.clear();
    this.db.close();
  }
}
