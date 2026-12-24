/** Full v1 schema (data-model.md). Applied once at open; all tables created up front. */
export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS ordinary_execution (
  id TEXT PRIMARY KEY, active INTEGER NOT NULL, record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ordinary_active ON ordinary_execution(active);
CREATE TABLE IF NOT EXISTS ordinary_thread (
  thread_id TEXT PRIMARY KEY, intent_id TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS consultation_preparation (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL,
  preparation_key TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('prepared','cancelled')),
  version INTEGER NOT NULL, record_json TEXT NOT NULL,
  UNIQUE(tenant_id,actor_id,preparation_key)
);
CREATE INDEX IF NOT EXISTS ix_consultation_prepared ON consultation_preparation(tenant_id,actor_id,state);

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

CREATE TABLE IF NOT EXISTS shared_scope (
  tenant_id TEXT NOT NULL, scope_id TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (tenant_id, scope_id)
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
CREATE INDEX IF NOT EXISTS ix_shared_pact_scope ON shared_cross_crew_pact(tenant_id, scope_id, state);
CREATE INDEX IF NOT EXISTS ix_shared_pact_runs ON shared_cross_crew_pact(tenant_id, proposer_run_id, target_run_id);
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
CREATE INDEX IF NOT EXISTS ix_shared_dep_scope ON shared_cross_crew_dep(tenant_id, scope_id, state);
CREATE INDEX IF NOT EXISTS ix_shared_dep_dependent ON shared_cross_crew_dep(tenant_id, dependent_run_id, state);
CREATE INDEX IF NOT EXISTS ix_shared_dep_upstream ON shared_cross_crew_dep(tenant_id, upstream_run_id, state);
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
CREATE UNIQUE INDEX IF NOT EXISTS ux_message_idem ON message(tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_message_corr ON message(tenant_id, correlation_id);

CREATE TABLE IF NOT EXISTS delivery (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, message_id TEXT NOT NULL,
  recipient_actor_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','acknowledged','aged_out')),
  created_at TEXT NOT NULL, acked_at TEXT,
  UNIQUE (message_id, recipient_actor_id)
);
CREATE INDEX IF NOT EXISTS ix_delivery_inbox
  ON delivery(tenant_id, recipient_actor_id, state, id);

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
  summary TEXT, territory TEXT NOT NULL DEFAULT '[]', territory_updated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_crew_run_tenant_updated ON crew_run(tenant_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS crew_revision (
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, run_id)
);
CREATE TRIGGER IF NOT EXISTS crew_run_revision_update AFTER UPDATE ON crew_run BEGIN
  INSERT INTO crew_revision (tenant_id, run_id, revision) VALUES (NEW.tenant_id, NEW.id, 1)
  ON CONFLICT(tenant_id, run_id) DO UPDATE SET revision = revision + 1;
END;
CREATE TABLE IF NOT EXISTS crew_change_record (
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
  payload TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY (tenant_id, run_id, kind, key)
);
CREATE TRIGGER IF NOT EXISTS crew_record_revision_insert AFTER INSERT ON crew_change_record
WHEN NEW.kind <> 'embedded_capacity' BEGIN
  INSERT INTO crew_revision (tenant_id, run_id, revision) VALUES (NEW.tenant_id, NEW.run_id, 1)
  ON CONFLICT(tenant_id, run_id) DO UPDATE SET revision = revision + 1;
END;
CREATE TABLE IF NOT EXISTS crew_member (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
  role TEXT NOT NULL, bb_thread_id TEXT,
  host TEXT, environment_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('spawning','active','dead','finished')),
  last_heartbeat_at TEXT, current_activity TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_crew_member_run ON crew_member(crew_run_id, state);
CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
  description TEXT NOT NULL, depends_on TEXT NOT NULL DEFAULT '[]',
  role TEXT,
  host TEXT, worker_host TEXT, worker_environment_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('blocked','ready','claimed','in_progress','completed','failed','needs_human')),
  claimed_by TEXT, attempt INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  worker_failure_proof TEXT
);
CREATE INDEX IF NOT EXISTS ix_task_run ON task(crew_run_id, state);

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
CREATE INDEX IF NOT EXISTS ix_review_task ON review(task_id, attempt, created_at);
CREATE INDEX IF NOT EXISTS ix_review_run ON review(crew_run_id, task_id);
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
CREATE INDEX IF NOT EXISTS ix_crew_input_run_page ON crew_run(tenant_id, id);
CREATE INDEX IF NOT EXISTS ix_crew_input_member_thread ON crew_member(tenant_id, bb_thread_id);
CREATE INDEX IF NOT EXISTS ix_live_member_thread ON crew_member(tenant_id, bb_thread_id)
  WHERE state IN ('active', 'spawning');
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
CREATE INDEX IF NOT EXISTS ix_input_kind_page ON crew_input_record(kind, tenant_id, sequence);
CREATE INDEX IF NOT EXISTS ix_input_run_page ON crew_input_record(kind, tenant_id, run_id, sequence);
CREATE INDEX IF NOT EXISTS ix_input_thread_due ON crew_input_record(kind, tenant_id, index_key, member_index, sequence);
CREATE INDEX IF NOT EXISTS ix_input_member_page ON crew_input_record(kind, tenant_id, run_id, member_index, sequence);
CREATE INDEX IF NOT EXISTS ix_input_private_page ON crew_input_record(kind, tenant_id, index_key, sequence);

CREATE TABLE IF NOT EXISTS crew_supervision_record (
  sequence INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, origin_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('origin','event','command')),
  record_key TEXT NOT NULL, record_json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_supervision_run_record
  ON crew_supervision_record(tenant_id, run_id, kind, record_key) WHERE kind != 'command';
CREATE UNIQUE INDEX IF NOT EXISTS ux_supervision_command
  ON crew_supervision_record(tenant_id, origin_key, record_key) WHERE kind = 'command';
CREATE INDEX IF NOT EXISTS ix_supervision_run ON crew_supervision_record(tenant_id, run_id, sequence);
CREATE INDEX IF NOT EXISTS ix_supervision_origin ON crew_supervision_record(tenant_id, origin_key, sequence);
CREATE INDEX IF NOT EXISTS ix_input_legacy_origin_thread
  ON crew_supervision_record(tenant_id, json_extract(record_json, '$.origin.threadId')) WHERE kind = 'origin';
CREATE INDEX IF NOT EXISTS ix_supervision_origin_page ON crew_supervision_record(origin_key, sequence) WHERE kind = 'origin';
CREATE TABLE IF NOT EXISTS crew_supervision_cursor (
  id INTEGER PRIMARY KEY CHECK(id = 1), after_sequence INTEGER NOT NULL, through_sequence INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS crew_activity (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
  kind TEXT NOT NULL, actor_id TEXT, role TEXT, task_id TEXT,
  summary TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_crew_activity_run ON crew_activity(crew_run_id, id);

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
-- Held-reservation uniqueness is scoped to the crew run for relative paths
-- (feature 017) so crews in different worktrees do not collide, while absolute
-- paths stay globally unique across runs sharing a checkout (feature 024).
-- COALESCE keeps non-crew (bus) reservations globally unique per path.
CREATE UNIQUE INDEX IF NOT EXISTS ux_reservation_held
  ON reservation(tenant_id, COALESCE(crew_run_id, ''), path) WHERE state = 'held';
CREATE UNIQUE INDEX IF NOT EXISTS ux_reservation_held_abs
  ON reservation(tenant_id, path) WHERE state = 'held' AND path LIKE '/%';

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
CREATE INDEX IF NOT EXISTS ix_task_decision_run ON task_decision(tenant_id, crew_run_id, created_at);

CREATE TABLE IF NOT EXISTS run_git_state (
  tenant_id TEXT NOT NULL,
  crew_run_id TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  integration_branch TEXT NOT NULL,
  integration_sha TEXT NOT NULL,
  charter_sha256 TEXT,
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
CREATE INDEX IF NOT EXISTS ix_pool_invite_tenant ON pool_invite(tenant_id, repo_scope);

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
CREATE INDEX IF NOT EXISTS ix_vault_api_keys_provider_status ON vault_api_keys(provider, status);
CREATE INDEX IF NOT EXISTS ix_vault_api_keys_owner ON vault_api_keys(owner_github_user_id);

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
CREATE INDEX IF NOT EXISTS ix_vault_key_usage_key_created ON vault_key_usage(key_id, created_at);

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
CREATE INDEX IF NOT EXISTS ix_managed_oauth_accounts_harness_enabled
  ON managed_oauth_accounts(harness, enabled);
`;
