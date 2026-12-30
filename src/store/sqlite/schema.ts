import type { Database } from 'better-sqlite3';

const CORE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS ordinary_execution (
  id TEXT PRIMARY KEY, active INTEGER NOT NULL, record_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ordinary_thread (
  thread_id TEXT PRIMARY KEY, intent_id TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS consultation_preparation (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL,
  preparation_key TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('prepared','cancelled')),
  version INTEGER NOT NULL, record_json TEXT NOT NULL,
  UNIQUE(tenant_id,actor_id,preparation_key)
);

CREATE TABLE IF NOT EXISTS generated_storage_registry (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL,
  document TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shared_webhook (
  tenant_id TEXT NOT NULL, integration_id TEXT NOT NULL, delivery_id TEXT NOT NULL, payload TEXT NOT NULL,
  state TEXT, received_at TEXT,
  PRIMARY KEY (tenant_id, integration_id, delivery_id)
);
CREATE TABLE IF NOT EXISTS shared_reconcile_lease (
  tenant_id TEXT NOT NULL, integration_id TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (tenant_id, integration_id)
);

CREATE TABLE IF NOT EXISTS issue_metadata (
  tenant_id TEXT NOT NULL,
  integration_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  issue_number INTEGER NOT NULL CHECK (issue_number > 0),
  issue_id TEXT NOT NULL,
  next_refresh_at TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','closed')),
  html_url TEXT NOT NULL,
  labels_json TEXT NOT NULL,
  body_excerpt TEXT NOT NULL CHECK (length(body_excerpt) <= 4096),
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, integration_id, installation_id, repository_id, issue_number)
);

CREATE TABLE IF NOT EXISTS shared_scope (
  tenant_id TEXT NOT NULL, scope_id TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (tenant_id, scope_id)
);
CREATE TABLE IF NOT EXISTS shared_scope_authorization (
  tenant_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  operator_user_id TEXT NOT NULL,
  automation_credential_id TEXT NOT NULL,
  accepted_design_receipt_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, scope_id, installation_id, repository_id)
);
CREATE TABLE IF NOT EXISTS shared_grant (
  tenant_id TEXT NOT NULL, scope_id TEXT NOT NULL, pool_id TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (tenant_id, scope_id, pool_id)
);
CREATE TABLE IF NOT EXISTS shared_session (
  tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, payload TEXT NOT NULL,
  scope_id TEXT, expires_at TEXT,
  PRIMARY KEY (tenant_id, session_id)
);
CREATE TABLE IF NOT EXISTS shared_request (
  tenant_id TEXT NOT NULL, credential_id TEXT NOT NULL, operation TEXT NOT NULL, request_id TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (tenant_id, credential_id, operation, request_id)
);
CREATE TABLE IF NOT EXISTS shared_run (
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, payload TEXT NOT NULL,
  scope_id TEXT, parent_issue_id TEXT, updated_at TEXT,
  PRIMARY KEY (tenant_id, run_id)
);
CREATE TABLE IF NOT EXISTS shared_cross_crew_pact (
  pact_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  proposer_run_id TEXT NOT NULL,
  target_run_id TEXT NOT NULL,
  arbiter_mode TEXT NOT NULL CHECK (arbiter_mode IN ('hybrid','team_lead')),
  kind TEXT NOT NULL CHECK (kind IN ('partition','sequence','deduplicate','shared_contract','escalate')),
  state TEXT NOT NULL CHECK (state IN ('proposed','countered','accepted','rejected','escalated','superseded')),
  round INTEGER NOT NULL CHECK (round >= 1 AND round <= 2),
  expires_at TEXT NOT NULL,
  terms_json TEXT NOT NULL,
  decided_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shared_cross_crew_dep (
  dep_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  dependent_run_id TEXT NOT NULL,
  dependent_task_id TEXT,
  upstream_run_id TEXT NOT NULL,
  upstream_task_id TEXT,
  git_mode TEXT NOT NULL CHECK (git_mode IN ('wait_only','rebase_onto_peer')),
  state TEXT NOT NULL CHECK (state IN ('waiting','satisfied','upstream_failed','cancelled')),
  satisfied_branch TEXT,
  satisfied_sha TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tenant (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS actor (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
  display_name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('agent','human')),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS credential (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS message (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, correlation_id TEXT NOT NULL,
  sender_actor_id TEXT NOT NULL, dest_kind TEXT NOT NULL CHECK (dest_kind IN ('actor','topic')),
  dest TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('message','request','reply','event')),
  body TEXT NOT NULL, headers TEXT, idempotency_key TEXT, reply_deadline TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS delivery (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, message_id TEXT NOT NULL,
  recipient_actor_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','acknowledged','aged_out')),
  created_at TEXT NOT NULL, acked_at TEXT,
  UNIQUE (message_id, recipient_actor_id)
);

CREATE TABLE IF NOT EXISTS topic (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (tenant_id, name)
);
CREATE TABLE IF NOT EXISTS subscription (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, topic_id TEXT NOT NULL,
  actor_id TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (topic_id, actor_id)
);

CREATE TABLE IF NOT EXISTS crew_run (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, brief TEXT NOT NULL,
  working_context TEXT NOT NULL, config TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('planning','executing','reviewing','paused','done','stopped','failed')),
  summary TEXT, charter_sha256 TEXT REFERENCES charter_snapshot(sha256),
  territory TEXT NOT NULL DEFAULT '[]', territory_updated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS crew_revision (
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, run_id)
);
CREATE TABLE IF NOT EXISTS crew_change_record (
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
  payload TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY (tenant_id, run_id, kind, key)
);
CREATE TABLE IF NOT EXISTS crew_member (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
  role TEXT NOT NULL, bb_thread_id TEXT,
  host TEXT, environment_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('spawning','active','dead','finished')),
  last_heartbeat_at TEXT, current_activity TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
  description TEXT NOT NULL, depends_on TEXT NOT NULL DEFAULT '[]',
  role TEXT,
  host TEXT, worker_host TEXT, worker_environment_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('blocked','ready','claimed','in_progress','completed','failed','needs_human')),
  claimed_by TEXT, attempt INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  worker_failure_proof TEXT
);

-- Editable per-tenant crew role definitions (feature 006). Built-ins
-- (planner/worker/reviewer) are seeded on first open; custom roles are
-- worker-/reviewer-kind variants with their own prompt and pinned model.
-- Project scope (feature 009): a nullable project_path (stored as '' for the
-- global default, since SQLite does not enforce PK uniqueness across NULLs).
-- A global row and a project-scoped row may share the same key.
CREATE TABLE IF NOT EXISTS crew_role (
  tenant_id TEXT NOT NULL, project_path TEXT NOT NULL DEFAULT '', key TEXT NOT NULL, label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('coordinator','worker','reviewer')),
  description TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT,
  tags TEXT NOT NULL DEFAULT '[]', host TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (tenant_id, project_path, key)
);
-- Per-project knobs (feature 009), keyed by canonical repo path. A missing row
-- means "use global defaults"; max_parallel_workers NULL means "use the engine
-- default per-project max".
CREATE TABLE IF NOT EXISTS crew_project (
  tenant_id TEXT NOT NULL, project_path TEXT NOT NULL,
  max_parallel_workers INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (tenant_id, project_path)
);
CREATE TABLE IF NOT EXISTS review (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
  task_id TEXT NOT NULL, attempt INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('SHIP','NEEDS_WORK','MAJOR_RETHINK')),
  feedback TEXT NOT NULL, findings_json TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS crew_input_lineage (id INTEGER PRIMARY KEY CHECK (id = 1));
CREATE TABLE IF NOT EXISTS crew_input_record (
  sequence INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  record_key TEXT NOT NULL,
  index_key TEXT,
  member_index TEXT,
  record_json TEXT NOT NULL,
  UNIQUE (kind, tenant_id, run_id, record_key)
);

CREATE TABLE IF NOT EXISTS crew_supervision_record (
  sequence INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, origin_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('origin','event','command')),
  record_key TEXT NOT NULL, record_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS crew_supervision_cursor (
  id INTEGER PRIMARY KEY CHECK(id = 1), after_sequence INTEGER NOT NULL, through_sequence INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS crew_activity (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
  kind TEXT NOT NULL, actor_id TEXT, role TEXT, task_id TEXT,
  summary TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS presence (
  actor_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, online INTEGER NOT NULL,
  current_activity TEXT, last_heartbeat_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reservation (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, path TEXT NOT NULL,
  holder_actor_id TEXT NOT NULL, crew_run_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('held','released')),
  created_at TEXT NOT NULL, released_at TEXT
);

-- Wave 1 & 2 additive tables (specs 033, 036, 040, 044): pre-declared in Step 0
-- so parallel crews never collide on schema.ts.
CREATE TABLE IF NOT EXISTS task_decision (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  crew_run_id TEXT NOT NULL,
  task_id TEXT,
  decision_class TEXT NOT NULL CHECK (decision_class IN ('A','B','C')),
  question TEXT NOT NULL,
  choice TEXT NOT NULL,
  rationale TEXT NOT NULL,
  alternatives_rejected TEXT NOT NULL DEFAULT '[]',
  decided_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_git_state (
  tenant_id TEXT NOT NULL,
  crew_run_id TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  integration_branch TEXT NOT NULL,
  integration_sha TEXT NOT NULL,
  charter_sha256 TEXT,
  peer_preparations TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, crew_run_id)
);

CREATE TABLE IF NOT EXISTS task_attempt_git (
  tenant_id TEXT NOT NULL,
  crew_run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  base_sha TEXT NOT NULL,
  reviewed_sha TEXT,
  integrated_sha TEXT,
  rescue_ref TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, crew_run_id, task_id, attempt)
);


CREATE TABLE IF NOT EXISTS slot_quota_state (
  tenant_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ok','soft_throttle','paused_limit')),
  utilization_pct REAL,
  resets_at TEXT,
  reason TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, node_id, provider)
);

-- Spec 055 additive tables (central credential plane). Pre-declared here so
-- parallel crews never collide on schema.ts. Only AES-256-GCM ciphertext,
-- IV and auth tag are ever stored for a vault key; plaintext keys never touch
-- SQLite. vault_key_usage is an independent ledger: key_id is an opaque
-- reference with NO foreign key, so revoke hard-deletes only the ciphertext
-- row while recorded token/cost history survives and in-flight requests that
-- finish after revoke can still append their usage.
CREATE TABLE IF NOT EXISTS vault_api_keys (
  key_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('glm','kimi','anthropic','openai')),
  label TEXT NOT NULL,
  owner_github_user_id TEXT NOT NULL,
  owner_github_login TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','cooldown','disabled','budget_exhausted','invalid')),
  daily_budget_usd REAL,
  rpm_cap INTEGER CHECK (rpm_cap IS NULL OR rpm_cap >= 1),
  spent_today_usd REAL NOT NULL DEFAULT 0,
  spent_day_utc TEXT NOT NULL,
  cooldown_until TEXT,
  last_error_code TEXT,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_key_usage (
  usage_id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('glm','kimi','anthropic','openai')),
  run_id TEXT,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS managed_oauth_accounts (
  account_id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  harness TEXT NOT NULL CHECK (harness IN ('claude','codex','agy')),
  profile_id TEXT NOT NULL,
  owner_github_user_id TEXT NOT NULL,
  owner_github_login TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  quota_state TEXT NOT NULL DEFAULT 'unknown'
    CHECK (quota_state IN ('ok','soft_throttle','paused_limit','unknown')),
  resets_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (host_id, harness, profile_id)
);
`;

const POOL_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS pool_invite (
  invite_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  repo_scope TEXT NOT NULL,
  allowed_roles TEXT NOT NULL DEFAULT '[]',
  max_slots_ceiling INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  max_uses INTEGER NOT NULL,
  used_count INTEGER NOT NULL DEFAULT 0,
  created_by_actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS pool_invite_scope (
  invite_id TEXT PRIMARY KEY REFERENCES pool_invite(invite_id) ON DELETE CASCADE,
  scope_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  allowed_capabilities TEXT
);
CREATE TABLE IF NOT EXISTS pool_runner_credential (
  tenant_id TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (tenant_id, credential_id)
);

CREATE TABLE IF NOT EXISTS pool_publication_intent (
  tenant_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  crew_run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  assignment_id TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  reviewed_sha TEXT NOT NULL,
  integrated_sha TEXT,
  state TEXT NOT NULL CHECK (state IN ('intent', 'published', 'conflict', 'retired')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, crew_run_id, task_id, attempt)
);
CREATE TABLE IF NOT EXISTS pool_attempt_source (
  tenant_id TEXT NOT NULL,
  crew_run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  assignment_id TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  PRIMARY KEY (tenant_id, crew_run_id, task_id, attempt)
);
`;

const PORTAL_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS portal_session (
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  github_user_id TEXT NOT NULL,
  github_login TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('operator', 'contributor')),
  scopes TEXT NOT NULL,
  checked_scopes TEXT NOT NULL DEFAULT '[]',
  token_ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (tenant_id, session_id)
);
CREATE TABLE IF NOT EXISTS portal_oauth_state (
  tenant_id TEXT NOT NULL,
  state_id TEXT NOT NULL,
  state_hash TEXT NOT NULL,
  nonce_hash TEXT NOT NULL,
  verifier_ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  PRIMARY KEY (tenant_id, state_id)
);
CREATE TABLE IF NOT EXISTS portal_device_flow (
  tenant_id TEXT NOT NULL,
  handle_hash TEXT NOT NULL,
  device_code_ciphertext TEXT NOT NULL,
  interval INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  PRIMARY KEY (tenant_id, handle_hash)
);
`;

const CHARTER_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS charter_snapshot (
  sha256 TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  sources_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

const CORE_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS ix_ordinary_active ON ordinary_execution(active);
CREATE INDEX IF NOT EXISTS ix_consultation_prepared ON consultation_preparation(tenant_id,actor_id,state);
CREATE INDEX IF NOT EXISTS ix_issue_metadata_due
  ON issue_metadata(tenant_id, integration_id, next_refresh_at, installation_id, repository_id, issue_number);
CREATE INDEX IF NOT EXISTS ix_shared_pact_scope ON shared_cross_crew_pact(tenant_id, scope_id, state);
CREATE INDEX IF NOT EXISTS ix_shared_pact_runs ON shared_cross_crew_pact(tenant_id, proposer_run_id, target_run_id);
CREATE INDEX IF NOT EXISTS ix_shared_dep_scope ON shared_cross_crew_dep(tenant_id, scope_id, state);
CREATE INDEX IF NOT EXISTS ix_shared_dep_dependent ON shared_cross_crew_dep(tenant_id, dependent_run_id, state);
CREATE INDEX IF NOT EXISTS ix_shared_dep_upstream ON shared_cross_crew_dep(tenant_id, upstream_run_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS ux_message_idem ON message(tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_message_corr ON message(tenant_id, correlation_id);
CREATE INDEX IF NOT EXISTS ix_delivery_inbox
  ON delivery(tenant_id, recipient_actor_id, state, id);
CREATE INDEX IF NOT EXISTS ix_crew_run_tenant_updated ON crew_run(tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS ix_crew_member_run ON crew_member(crew_run_id, state);
CREATE INDEX IF NOT EXISTS ix_task_run ON task(crew_run_id, state);
CREATE INDEX IF NOT EXISTS ix_review_task ON review(task_id, attempt, created_at);
CREATE INDEX IF NOT EXISTS ix_review_run ON review(crew_run_id, task_id);
CREATE INDEX IF NOT EXISTS ix_crew_input_run_page ON crew_run(tenant_id, id);
CREATE INDEX IF NOT EXISTS ix_crew_input_member_thread ON crew_member(tenant_id, bb_thread_id);
CREATE INDEX IF NOT EXISTS ix_live_member_thread ON crew_member(tenant_id, bb_thread_id)
  WHERE state IN ('active', 'spawning');
CREATE INDEX IF NOT EXISTS ix_input_kind_page ON crew_input_record(kind, tenant_id, sequence);
CREATE INDEX IF NOT EXISTS ix_input_run_page ON crew_input_record(kind, tenant_id, run_id, sequence);
CREATE INDEX IF NOT EXISTS ix_input_thread_due ON crew_input_record(kind, tenant_id, index_key, member_index, sequence);
CREATE INDEX IF NOT EXISTS ix_input_member_page ON crew_input_record(kind, tenant_id, run_id, member_index, sequence);
CREATE INDEX IF NOT EXISTS ix_input_private_page ON crew_input_record(kind, tenant_id, index_key, sequence);
CREATE UNIQUE INDEX IF NOT EXISTS ux_supervision_run_record
  ON crew_supervision_record(tenant_id, run_id, kind, record_key) WHERE kind != 'command';
CREATE UNIQUE INDEX IF NOT EXISTS ux_supervision_command
  ON crew_supervision_record(tenant_id, origin_key, record_key) WHERE kind = 'command';
CREATE INDEX IF NOT EXISTS ix_supervision_run ON crew_supervision_record(tenant_id, run_id, sequence);
CREATE INDEX IF NOT EXISTS ix_supervision_origin ON crew_supervision_record(tenant_id, origin_key, sequence);
CREATE INDEX IF NOT EXISTS ix_input_legacy_origin_thread
  ON crew_supervision_record(tenant_id, json_extract(record_json, '$.origin.threadId')) WHERE kind = 'origin';
CREATE INDEX IF NOT EXISTS ix_supervision_origin_page ON crew_supervision_record(origin_key, sequence) WHERE kind = 'origin';
CREATE INDEX IF NOT EXISTS ix_crew_activity_run ON crew_activity(crew_run_id, id);
-- Held-reservation uniqueness is scoped to the crew run for relative paths
-- (feature 017) so crews in different worktrees do not collide, while absolute
-- paths stay globally unique across runs sharing a checkout (feature 024).
-- COALESCE keeps non-crew (bus) reservations globally unique per path.
CREATE UNIQUE INDEX IF NOT EXISTS ux_reservation_held
  ON reservation(tenant_id, COALESCE(crew_run_id, ''), path) WHERE state = 'held';
CREATE UNIQUE INDEX IF NOT EXISTS ux_reservation_held_abs
  ON reservation(tenant_id, path) WHERE state = 'held' AND path LIKE '/%';
CREATE INDEX IF NOT EXISTS ix_task_decision_run ON task_decision(tenant_id, crew_run_id, created_at);
CREATE INDEX IF NOT EXISTS ix_vault_api_keys_provider_status ON vault_api_keys(provider, status);
CREATE INDEX IF NOT EXISTS ix_vault_api_keys_owner ON vault_api_keys(owner_github_user_id);
CREATE INDEX IF NOT EXISTS ix_vault_key_usage_key_created ON vault_key_usage(key_id, created_at);
CREATE INDEX IF NOT EXISTS ix_managed_oauth_accounts_harness_enabled
  ON managed_oauth_accounts(harness, enabled);
`;

const POOL_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS ix_pool_invite_tenant ON pool_invite(tenant_id, repo_scope);
CREATE INDEX IF NOT EXISTS ix_pool_publication_pending
  ON pool_publication_intent (tenant_id, scope_id, state);
`;

const PORTAL_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS ix_portal_session_expiry ON portal_session (tenant_id, expires_at);
`;

const REVISION_TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS crew_run_revision_update AFTER UPDATE ON crew_run BEGIN
  INSERT INTO crew_revision (tenant_id, run_id, revision) VALUES (NEW.tenant_id, NEW.id, 1)
  ON CONFLICT(tenant_id, run_id) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS crew_record_revision_insert AFTER INSERT ON crew_change_record
WHEN NEW.kind <> 'embedded_capacity' BEGIN
  INSERT INTO crew_revision (tenant_id, run_id, revision) VALUES (NEW.tenant_id, NEW.run_id, 1)
  ON CONFLICT(tenant_id, run_id) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS task_revision_insert AFTER INSERT ON task BEGIN
  INSERT INTO crew_revision (tenant_id, run_id, revision) VALUES (NEW.tenant_id, NEW.crew_run_id, 1)
  ON CONFLICT(tenant_id, run_id) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS task_revision_update
AFTER UPDATE OF description, depends_on, role, host, worker_host, worker_environment_id, state, claimed_by, attempt, updated_at ON task BEGIN
  INSERT INTO crew_revision (tenant_id, run_id, revision) VALUES (NEW.tenant_id, NEW.crew_run_id, 1)
  ON CONFLICT(tenant_id, run_id) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS review_revision_insert AFTER INSERT ON review BEGIN
  INSERT INTO crew_revision (tenant_id, run_id, revision) VALUES (NEW.tenant_id, NEW.crew_run_id, 1)
  ON CONFLICT(tenant_id, run_id) DO UPDATE SET revision = revision + 1;
END;
`;

/** Fresh-database DDL for standalone consumers. Existing databases must use the
 * initialization helpers below so migrations precede indexes and triggers. */
export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
${CORE_TABLES_SQL}
${POOL_TABLES_SQL}
${PORTAL_TABLES_SQL}
${CHARTER_TABLE_SQL}
${CORE_INDEXES_SQL}
${POOL_INDEXES_SQL}
${PORTAL_INDEXES_SQL}
${REVISION_TRIGGERS_SQL}
`;

export type SharedJsonColumns = Record<
  'shared_run' | 'shared_session' | 'shared_webhook',
  'payload' | 'record_json'
>;

// SQLite retains this callback through a native strong reference. Keep it outside
// initialization so its closure cannot retain the database or the role seeder.
// Date.parse preserves offset and submillisecond truncation semantics that SQLite rounds.
function parseStoredDate(value: unknown): number | null {
  const milliseconds = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(milliseconds) ? null : milliseconds;
}

/** Initialize the whole store atomically, including caller-owned seed data. */
export function initializeSqliteSchema(
  db: Database,
  seedData: () => void,
): {
  attributableCrewIdentity: boolean;
  sharedJsonColumns: SharedJsonColumns;
} {
  // Register before reading schema: an existing expression index also needs this function.
  db.function('postbox_date_parse', { deterministic: true }, parseStoredDate);
  // Connection settings must precede the immediate initialization transaction.
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  return db
    .transaction(() => {
      const inherited = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'crew_run'")
        .get();
      db.exec(CORE_TABLES_SQL);
      db.exec(POOL_TABLES_SQL);
      db.exec(PORTAL_TABLES_SQL);
      db.exec(CHARTER_TABLE_SQL);
      migrateColumns(db);
      migratePoolInviteColumns(db);
      migratePortalAuthColumns(db);
      migrateCharterColumns(db);
      const sharedJsonColumns = migrateSharedProjections(db);
      db.exec(CORE_INDEXES_SQL);
      db.exec(POOL_INDEXES_SQL);
      db.exec(PORTAL_INDEXES_SQL);
      createSharedIndexes(db, sharedJsonColumns);
      upgradeRevisionTriggers(db);
      if (!inherited) db.exec('INSERT OR IGNORE INTO crew_input_lineage VALUES (1)');
      const attributableCrewIdentity = !!db
        .prepare('SELECT id FROM crew_input_lineage WHERE id = 1')
        .get();
      seedData();
      return { attributableCrewIdentity, sharedJsonColumns };
    })
    .immediate();
}

/** Shared by store initialization and services using an injected standalone database. */
export function initializePoolInviteSchema(db: Database): void {
  db.transaction(() => {
    db.exec(POOL_TABLES_SQL);
    migratePoolInviteColumns(db);
    db.exec(POOL_INDEXES_SQL);
  }).immediate();
}

export function initializePortalAuthSchema(db: Database): void {
  db.transaction(() => {
    db.exec(PORTAL_TABLES_SQL);
    migratePortalAuthColumns(db);
    db.exec(PORTAL_INDEXES_SQL);
  }).immediate();
}

/** A standalone charter helper expects the caller to have created crew_run. */
export function initializeCharterSchema(db: Database): void {
  db.transaction(() => {
    db.exec(CHARTER_TABLE_SQL);
    migrateCharterColumns(db);
  }).immediate();
}

function migratePoolInviteColumns(db: Database): void {
  const columns = db.prepare<[], { name: string }>('PRAGMA table_info(pool_invite_scope)').all();
  if (!columns.some(({ name }) => name === 'allowed_capabilities'))
    db.exec('ALTER TABLE pool_invite_scope ADD COLUMN allowed_capabilities TEXT');
}

function migratePortalAuthColumns(db: Database): void {
  const columns = db.prepare<[], { name: string }>('PRAGMA table_info(portal_session)').all();
  if (!columns.some(({ name }) => name === 'checked_scopes'))
    db.exec("ALTER TABLE portal_session ADD COLUMN checked_scopes TEXT NOT NULL DEFAULT '[]'");
}

function migrateCharterColumns(db: Database): void {
  const columns = db.prepare<[], { name: string }>('PRAGMA table_info(crew_run)').all();
  if (!columns.some(({ name }) => name === 'charter_sha256'))
    db.exec(
      'ALTER TABLE crew_run ADD COLUMN charter_sha256 TEXT REFERENCES charter_snapshot(sha256)',
    );
}

function upgradeRevisionTriggers(db: Database): void {
  // Private evidence must not change the public crew revision. Older trigger
  // definitions also predate the host fields included in task revision updates.
  const definition = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?")
    .pluck();
  const recordTrigger = definition.get('crew_record_revision_insert') as string | undefined;
  if (recordTrigger && !recordTrigger.includes("WHEN NEW.kind <> 'embedded_capacity'"))
    db.exec('DROP TRIGGER crew_record_revision_insert');
  const taskTrigger = definition.get('task_revision_update') as string | undefined;
  if (
    taskTrigger &&
    (!taskTrigger.includes('AFTER UPDATE OF') || !taskTrigger.includes('worker_environment_id'))
  )
    db.exec('DROP TRIGGER task_revision_update');
  db.exec(REVISION_TRIGGERS_SQL);
}

/** Add missing columns and rebuild legacy tables before creating dependent indexes. */
function migrateColumns(db: Database): void {
  const runColumns = (
    db.prepare('PRAGMA table_info(crew_run)').all() as Array<{ name: string }>
  ).map((column) => column.name);
  if (!runColumns.includes('territory'))
    db.exec("ALTER TABLE crew_run ADD COLUMN territory TEXT NOT NULL DEFAULT '[]'");
  if (!runColumns.includes('territory_updated'))
    db.exec('ALTER TABLE crew_run ADD COLUMN territory_updated INTEGER NOT NULL DEFAULT 0');
  const taskColumns = (db.prepare('PRAGMA table_info(task)').all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
  if (!taskColumns.includes('role')) {
    db.exec('ALTER TABLE task ADD COLUMN role TEXT');
  }
  if (!taskColumns.includes('worker_failure_proof'))
    db.exec('ALTER TABLE task ADD COLUMN worker_failure_proof TEXT');
  if (!taskColumns.includes('host')) db.exec('ALTER TABLE task ADD COLUMN host TEXT');
  if (!taskColumns.includes('worker_host')) db.exec('ALTER TABLE task ADD COLUMN worker_host TEXT');
  if (!taskColumns.includes('worker_environment_id'))
    db.exec('ALTER TABLE task ADD COLUMN worker_environment_id TEXT');
  const reviewColumns = (
    db.prepare('PRAGMA table_info(review)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!reviewColumns.includes('findings_json'))
    db.exec('ALTER TABLE review ADD COLUMN findings_json TEXT');
  const roleColumns = (
    db.prepare('PRAGMA table_info(crew_role)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!roleColumns.includes('tags')) {
    db.exec("ALTER TABLE crew_role ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
  }
  if (!roleColumns.includes('host')) db.exec('ALTER TABLE crew_role ADD COLUMN host TEXT');
  if (!roleColumns.includes('project_path')) addCrewRoleProjectPath(db);
  const memberColumns = (
    db.prepare('PRAGMA table_info(crew_member)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!memberColumns.includes('host')) {
    db.exec('ALTER TABLE crew_member ADD COLUMN host TEXT');
  }
  if (!memberColumns.includes('environment_id')) {
    db.exec('ALTER TABLE crew_member ADD COLUMN environment_id TEXT');
  }
  dropCrewMemberRoleCheck(db);
  rescopeHeldReservationIndex(db);
  const gitColumns = db.prepare<[], { name: string }>('PRAGMA table_info(run_git_state)').all();
  if (!gitColumns.some(({ name }) => name === 'charter_sha256'))
    db.exec('ALTER TABLE run_git_state ADD COLUMN charter_sha256 TEXT');
  if (!gitColumns.some(({ name }) => name === 'peer_preparations'))
    db.exec('ALTER TABLE run_git_state ADD COLUMN peer_preparations TEXT');
}

function migrateSharedProjections(db: Database): SharedJsonColumns {
  const sharedJsonColumns: SharedJsonColumns = {
    shared_run: 'payload',
    shared_session: 'payload',
    shared_webhook: 'payload',
  };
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
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    const jsonColumn = columns.has('record_json') ? 'record_json' : 'payload';
    sharedJsonColumns[table] = jsonColumn;
    const missing = fields.filter(([column]) => !columns.has(column));
    if (!missing.length) continue;
    for (const [column] of missing) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    // Complete a partial upgrade in one pass, including columns already added
    // but not backfilled. Fully migrated databases need no UPDATE on reopen.
    db.exec(
      `UPDATE ${table} SET ${fields
        .map(([column, field]) => `${column} = json_extract(${jsonColumn}, '$.${field}')`)
        .join(', ')}`,
    );
  }
  return sharedJsonColumns;
}

function createSharedIndexes(db: Database, sharedJsonColumns: SharedJsonColumns): void {
  // Projection backfills must finish before these indexes are created.
  db.exec(`
    CREATE INDEX IF NOT EXISTS ix_shared_run_scope ON shared_run(tenant_id, scope_id, run_id);
    CREATE INDEX IF NOT EXISTS ix_shared_session_scope_expires ON shared_session(tenant_id, scope_id, expires_at);
    CREATE INDEX IF NOT EXISTS ix_shared_session_active_expires
      ON shared_session(tenant_id, postbox_date_parse(expires_at))
      WHERE json_extract(${sharedJsonColumns.shared_session}, '$.status') = 'active';
    CREATE INDEX IF NOT EXISTS ix_shared_webhook_queue ON shared_webhook(tenant_id, integration_id, state, received_at, delivery_id);
  `);
}

/**
 * Feature 017: older DBs have `ux_reservation_held` on `(tenant_id, path)`,
 * which makes two crews in different worktrees collide on the same relative
 * path. Re-scope it to include the crew run. Detected by the absence of
 * COALESCE in the stored index SQL, so this runs once.
 */
function rescopeHeldReservationIndex(db: Database): void {
  const existing = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='ux_reservation_held'")
    .get() as { sql: string | null } | undefined;
  if (existing && existing.sql && !existing.sql.includes('COALESCE')) {
    db.exec('DROP INDEX ux_reservation_held');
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
function addCrewRoleProjectPath(db: Database): void {
  db.transaction(() => {
    db.exec(
      `CREATE TABLE crew_role_new (
         tenant_id TEXT NOT NULL, project_path TEXT NOT NULL DEFAULT '', key TEXT NOT NULL, label TEXT NOT NULL,
         kind TEXT NOT NULL CHECK (kind IN ('coordinator','worker','reviewer')),
         description TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT,
         tags TEXT NOT NULL DEFAULT '[]', host TEXT,
         created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         PRIMARY KEY (tenant_id, project_path, key)
       );
       INSERT INTO crew_role_new (tenant_id, project_path, key, label, kind, description, prompt, model, tags, host, created_at, updated_at)
         SELECT tenant_id, '', key, label, kind, description, prompt, model, tags, host, created_at, updated_at FROM crew_role;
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
function dropCrewMemberRoleCheck(db: Database): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'crew_member'")
    .get() as { sql: string } | undefined;
  if (!row || !row.sql.includes('CHECK (role IN')) return;
  db.transaction(() => {
    db.exec(
      `CREATE TABLE crew_member_new (
         id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
         role TEXT NOT NULL, bb_thread_id TEXT, host TEXT, environment_id TEXT,
         state TEXT NOT NULL CHECK (state IN ('spawning','active','dead','finished')),
         last_heartbeat_at TEXT, current_activity TEXT, created_at TEXT NOT NULL
       );
       INSERT INTO crew_member_new (id, tenant_id, crew_run_id, role, bb_thread_id, host, environment_id, state, last_heartbeat_at, current_activity, created_at)
         SELECT id, tenant_id, crew_run_id, role, bb_thread_id, host, environment_id, state, last_heartbeat_at, current_activity, created_at FROM crew_member;
       DROP TABLE crew_member;
       ALTER TABLE crew_member_new RENAME TO crew_member;`,
    );
  })();
}
