# Phase 1 Data Model: Postbox

Derived from the spec's Key Entities + Functional Requirements. All ids are
ULIDs (research D5). Every tenant-scoped row carries `tenant_id`. Timestamps are
ISO-8601 UTC strings (stored as TEXT) unless noted. This model is the contract
the `Store` interface persists; the SQLite DDL below is the v1 realization.

## Entities

### Tenant
Isolation boundary (FR-002). `id`, `name`, `created_at`. A well-known default
tenant (`id = "default"`) exists for single-user/local mode.

### Actor
Addressable participant — agent or human (FR-001). Fields: `id`, `tenant_id`,
`display_name`, `kind` (`agent` | `human`), `created_at`. When part of a crew it
is additionally a **CrewMember** (below). Unit of addressing + inbox ownership.

### Credential
Auth token bound to an actor+tenant (FR-031). Fields: `id`, `tenant_id`,
`actor_id`, `token_hash` (never store raw), `created_at`, `revoked_at?`. Unused
for enforcement in `AUTH_MODE=local`; required in `AUTH_MODE=multi`.

### Message
Immutable record (FR-004). Fields: `id`, `tenant_id`, `correlation_id`,
`sender_actor_id`, `dest_kind` (`actor` | `topic`), `dest` (actor id or topic
name), `type` (`message` | `request` | `reply` | `event`), `body` (JSON),
`headers` (JSON, nullable), `idempotency_key` (nullable), `reply_deadline?`
(for requests), `created_at`. `(tenant_id, idempotency_key)` is unique when the
key is present (FR-008).

### Delivery  *(inbox entry)*
Per-recipient copy — what fetch returns, what ack mutates (FR-006, FR-011).
Fields: `id`, `tenant_id`, `message_id`, `recipient_actor_id`, `state`
(`pending` | `acknowledged` | `aged_out`), `created_at`, `acked_at?`. Unique
`(message_id, recipient_actor_id)`.

### Topic & Subscription
`Topic`: `id`, `tenant_id`, `name` (unique within tenant, normalized
lowercase), `created_at`. `Subscription`: `id`, `tenant_id`, `topic_id`,
`actor_id`, `created_at`; unique `(topic_id, actor_id)` (FR-013).

### CrewRun
One orchestrated effort (FR-015). Fields: `id`, `tenant_id`, `brief` (text),
`working_context` (JSON: repo path, base branch, `isolation` = `shared` |
`worktree`), `config` (JSON: per-role model, `worker_concurrency`,
`review_iteration_cap`, `mode` = `autonomous` | `single_wave`), `state`
(`planning` | `executing` | `reviewing` | `paused` | `done` | `stopped` |
`failed`), `summary` (JSON, nullable), `created_at`, `updated_at`.

### CrewMember
An actor spawned for a run (FR-016). Fields: `id` (= its actor id), `tenant_id`,
`crew_run_id`, `role` (`planner` | `worker` | `reviewer`), `bb_thread_id?`
(captured from the spawner, D8), `state` (`spawning` | `active` | `dead` |
`finished`), `last_heartbeat_at?`, `current_activity?`, `created_at`.

### Task
Unit of work in a run (FR-019). Fields: `id`, `tenant_id`, `crew_run_id`,
`description`, `depends_on` (JSON array of task ids), `state` (`blocked` |
`ready` | `claimed` | `in_progress` | `completed` | `failed` | `needs_human`),
`claimed_by?` (crew member id), `attempt` (int, starts 0), `created_at`,
`updated_at`. The set of a run's tasks + their `depends_on` edges is the **Task
Graph / Plan**; validated as a DAG (no cycles, no dangling deps) before
execution (FR-019).

### Review
A reviewer evaluation of a task attempt (FR-022). Fields: `id`, `tenant_id`,
`crew_run_id`, `task_id`, `attempt` (int), `decision` (`SHIP` | `NEEDS_WORK` |
`MAJOR_RETHINK`), `feedback` (text), `created_at`.

### Presence
Liveness/activity for an actor (FR-026). Fields: `actor_id` (pk), `tenant_id`,
`online` (bool), `current_activity?`, `last_heartbeat_at`, `updated_at`.

### Reservation
A hold on a path to prevent conflicting edits (FR-027). Fields: `id`,
`tenant_id`, `path`, `holder_actor_id`, `crew_run_id?`, `state` (`held` |
`released`), `created_at`, `released_at?`. A partial-unique index enforces at
most one `held` reservation per `(tenant_id, path)`.

## State machines

**Delivery**: `pending → acknowledged` (ack, FR-011) · `pending → aged_out`
(retention reaper, FR-035). `acknowledged`/`aged_out` are terminal; ack is
idempotent (re-acking `acknowledged` is a no-op success).

**Task**: `blocked → ready` (all deps `completed`) → `claimed` (atomic claim,
FR-021) → `in_progress` → `completed`. From `completed`, review may route back:
`NEEDS_WORK`/`MAJOR_RETHINK` → `ready` with `attempt+1` until `review_iteration_cap`,
then → `needs_human`. `in_progress → failed` on worker error/death; a re-queue
resets `failed → ready` (bounded by `attempt`); a task whose dependency is
permanently `failed`/`needs_human` stays `blocked` and is reported (FR-025).

**CrewRun**: `planning` (planner builds + validates graph) → `executing`
(waves) ↔ `reviewing` → `done` (all tasks terminal-success/needs_human) ·
`executing`/`reviewing` → `paused` (operator pause: new-wave dispatch stops,
in-flight tasks continue) → `executing` (resume) · `→ stopped` (operator cancel,
FR-024) · `→ failed` (planning invalid / unspawnable crew). Non-terminal:
`paused`. Terminal: `done`, `stopped`, `failed`.

**CrewMember**: `spawning → active` (joined + heartbeating) → `finished` (run
ends) · `active → dead` (reaper after N missed heartbeats → release reservations,
re-queue claimed task; D7).

**Reservation**: `held → released` (explicit release, or reaper when holder
`dead`). Terminal: `released`.

## SQLite DDL (v1 realization)

```sql
PRAGMA journal_mode = WAL;

CREATE TABLE tenant (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE actor (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenant(id),
  display_name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('agent','human')),
  created_at TEXT NOT NULL
);
CREATE TABLE credential (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL REFERENCES actor(id),
  token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, revoked_at TEXT
);
CREATE TABLE message (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, correlation_id TEXT NOT NULL,
  sender_actor_id TEXT NOT NULL, dest_kind TEXT NOT NULL CHECK (dest_kind IN ('actor','topic')),
  dest TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('message','request','reply','event')),
  body TEXT NOT NULL, headers TEXT, idempotency_key TEXT, reply_deadline TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_message_idem ON message(tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX ix_message_corr ON message(tenant_id, correlation_id);

CREATE TABLE delivery (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, message_id TEXT NOT NULL REFERENCES message(id),
  recipient_actor_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending','acknowledged','aged_out')),
  created_at TEXT NOT NULL, acked_at TEXT,
  UNIQUE (message_id, recipient_actor_id)
);
CREATE INDEX ix_delivery_inbox ON delivery(tenant_id, recipient_actor_id, state, id);

CREATE TABLE topic (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (tenant_id, name)
);
CREATE TABLE subscription (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, topic_id TEXT NOT NULL REFERENCES topic(id),
  actor_id TEXT NOT NULL REFERENCES actor(id), created_at TEXT NOT NULL,
  UNIQUE (topic_id, actor_id)
);

CREATE TABLE crew_run (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, brief TEXT NOT NULL,
  working_context TEXT NOT NULL, config TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('planning','executing','reviewing','paused','done','stopped','failed')),
  summary TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE crew_member (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL REFERENCES crew_run(id),
  role TEXT NOT NULL CHECK (role IN ('planner','worker','reviewer')), bb_thread_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('spawning','active','dead','finished')),
  last_heartbeat_at TEXT, current_activity TEXT, created_at TEXT NOT NULL
);
CREATE TABLE task (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL REFERENCES crew_run(id),
  description TEXT NOT NULL, depends_on TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK (state IN ('blocked','ready','claimed','in_progress','completed','failed','needs_human')),
  claimed_by TEXT, attempt INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_task_run ON task(crew_run_id, state);
CREATE TABLE review (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES task(id), attempt INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('SHIP','NEEDS_WORK','MAJOR_RETHINK')),
  feedback TEXT NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE presence (
  actor_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, online INTEGER NOT NULL,
  current_activity TEXT, last_heartbeat_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE reservation (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, path TEXT NOT NULL,
  holder_actor_id TEXT NOT NULL, crew_run_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('held','released')),
  created_at TEXT NOT NULL, released_at TEXT
);
CREATE UNIQUE INDEX ux_reservation_held ON reservation(tenant_id, path) WHERE state = 'held';
```

## Validation rules (from requirements)

- Direct send to unknown `actor_id` → reject `UNKNOWN_RECIPIENT`; body over size
  limit or schema-invalid → `INVALID_BODY`; nothing persisted (FR-009).
- Repeated send with same `(tenant_id, idempotency_key)` → return the existing
  message (unique index; FR-008).
- Ack of a delivery not owned by the caller → `FORBIDDEN` (FR-012); double-ack →
  idempotent success.
- Task graph with a cycle or a `depends_on` id not in the run → `INVALID_PLAN`,
  run → `failed` before execution (FR-019).
- Task claim is a conditional UPDATE (`state='ready' → 'claimed'`) so two workers
  cannot claim the same task (FR-021).
- At most one `held` reservation per `(tenant_id, path)` (partial unique index;
  FR-027).
- Every write and tenant-scoped read filters by `tenant_id`; in `AUTH_MODE=multi`
  the `tenant_id` comes from the authenticated credential, never the request body
  (FR-031/FR-032).
