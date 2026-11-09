# Plan 009 — Per-project settings & elastic parallel workers

Spec: [spec.md](./spec.md) · Tasks: [tasks.md](./tasks.md)

> Forward implementation plan (this feature is not yet built). It documents the
> design the tasks implement and references the spec's FR-001..FR-008 and the
> "Touch points" section. Constitution: no `interface{}`/`any`, no `time.Sleep`,
> keep it simple, delete old code rather than versioning it. Leave work in the
> checkout for operator review — no commits/branches/PRs.

## Goal

Two shifts, both captured by the spec's locked decisions:

1. **Settings become per-project, keyed by the run's repo path.** A run's
   canonical `workingContext.repoPath` *is* its project. Role config resolves as
   **global defaults merged with that project's overrides** (project wins per
   `key`), and the project carries its own `max_parallel_workers`. A repo with no
   overrides behaves exactly as today.
2. **Parallelism becomes elastic, bounded twice.** Replace the fixed up-front
   worker pool with spawning workers to match the ready, claimable tasks per
   worker role — at plan time and on every unblock — capped by an effective
   per-run max and a global hard cap (`POSTBOX_MAX_WORKERS`) across all runs.

## Approach

Engine-first, then plugin. Introduce a `crew_project` entity (per-project knobs)
and extend `crew_role` with a nullable `project_path` so roles can be scoped.
`CrewRolesService` gains project-scoped resolution (merge global ← project); a new
`CrewProjectsService` owns project CRUD with path canonicalization identical to
the spawner. `CrewService.start` resolves the run's project and uses the merged
roles + the project max; a new `scaleWorkers(run)` replaces the fixed spawn loop
and runs both at plan time and whenever tasks become ready, bounded by the
effective per-run cap and the global live-worker cap. HTTP exposes project
settings routes and makes role routes take an optional project scope; the plugin
adds the RPCs and a Settings scope picker + max-workers field. The planner brief
gets a one-line nudge toward independent tasks.

Build order: types/config → store (migration + new table + queries) →
services (roles merge, projects) → orchestration (`scaleWorkers`, caps) →
planner nudge → routes → plugin. Analyze + verify last.

### Data-model (FR-001, FR-002)

**`ProjectSettings` domain type** (`src/domain/types.ts`):
`{ tenantId, projectPath, maxParallelWorkers: number | null }` — `projectPath` is
the canonical repo path, `maxParallelWorkers` null means "use the global default".
Room to grow (e.g. default models) is left by keeping it a struct, not a scalar.

**`crew_role.project_path`.** `crew_role` gains a nullable `project_path` column;
the primary key becomes `(tenant_id, project_path, key)`. A `null`/global row and a
project-scoped row with the same `key` coexist. `RoleDefinition` itself carries no
new field — the scope is a store-keying concern surfaced through the service/route
API (a `projectPath?: string` parameter), so 006/007's `RoleDefinition` shape and
all byte-equal presets are untouched.

> **SQLite PK + NULL caveat (implementation note).** In a rowid table SQLite does
> **not** enforce uniqueness across NULLs, so a literal `NULL` project_path in the
> composite PK would let duplicate global rows slip in. Store global scope as a
> sentinel **empty string `''`** in the `project_path` column (PK enforces
> uniqueness) and map `'' ↔ null`/"global" at the store boundary, keeping the
> domain contract "global = null". Canonical project paths are always absolute, so
> `''` can never collide with a real project.

**`crew_project` table** keyed by `(tenant_id, project_path)`, columns
`max_parallel_workers INTEGER` (nullable), `created_at`/`updated_at`. Paths are
canonicalized with the *same* rules as the spawner (`canonicalizeRepoPath`:
reject null bytes, require absolute, resolve symlinks via `realOrResolved`) so a
run's project key and a settings write land on the identical row.

### Persistence + migration (FR-001, FR-002)

Additive, idempotent migrations in `SqliteStore.migrate()`, matching the existing
pattern (`PRAGMA table_info`, guarded `ALTER`, table rebuild for PK changes):

- **`crew_role` PK rebuild.** SQLite cannot alter a primary key, so when
  `PRAGMA table_info(crew_role)` lacks `project_path`, rebuild the table (as
  `dropCrewMemberRoleCheck` does): create `crew_role_new` with `project_path TEXT
  NOT NULL DEFAULT ''` and PK `(tenant_id, project_path, key)`, copy existing rows
  (their `project_path` defaults to `''` = global, leaving them global per
  FR-001), drop + rename. Guard on the column's absence so it runs once.
- **`crew_project` table** via `CREATE TABLE IF NOT EXISTS` in `schema.ts`; no
  migration needed (new table). The memory store adds the same keyed map.

New `Store` methods (both sqlite + memory):
- role methods gain a `projectPath` argument (default `''`/global):
  `listRoleDefinitions(tenantId, projectPath)`,
  `getRoleDefinition(tenantId, projectPath, key)`,
  `upsertRoleDefinition(tenantId, projectPath, def)`,
  `deleteRoleDefinition(tenantId, projectPath, key)`. Seeding still writes the
  built-ins at global scope only.
- `getProject` / `upsertProject` / `listProjects(tenantId)` for `crew_project`.
- `countLiveCrewWorkers(tenantId)` — total worker-kind crew members across **all**
  runs whose state is live (`spawning`/`active`), the input to the global cap
  (FR-007).

### Project-scoped role resolution (FR-001, FR-003)

`CrewRolesService` gains `resolveForProject(tenantId, projectPath)` returning the
**merged** role list: start from the seeded global roles, then overlay the
project's rows by `key` (project row wins; a project may override an existing key
or add a project-only role). Existing global CRUD is unchanged. `list/get/upsert/
delete` take an optional `projectPath` (default global) so the Settings UI can
read/write either scope, and "revert" a project override is a `delete` at project
scope (falling back to the global value). The engine never scores tags — merge is
by `key` only (keeps 007's no-scoring invariant).

### Project settings service (FR-002)

New `src/services/crew-projects.ts` — `CrewProjectsService`:
- `canonicalize(repoPath)` delegates to the spawner's `canonicalizeRepoPath` so
  keys are stable and identical to a run's resolved project key.
- `get(tenantId, repoPath)` → `ProjectSettings` (canonicalizing the path);
  `upsert(tenantId, repoPath, { maxParallelWorkers })`; `list(tenantId)` for the
  UI scope picker.
- `effectiveMaxWorkers(project)` is *not* here — the per-run effective cap lives
  in `CrewService` (it also folds in the run override). This service only stores
  and returns the raw project value.

### Run → project resolution + effective cap (FR-003, FR-006)

In `CrewService.start`, canonicalize `input.workingContext.repoPath` to the
project key and stash it on the run (via `workingContext.repoPath`, which is
already persisted — canonicalize it once on start so later lookups are stable).
Resolve roles via `crewRoles.resolveForProject` and the project via
`crewProjects.get` for its `max_parallel_workers`.

`maxParallelWorkers(run)` helper:
```
run.config override ?? project.max_parallel_workers ?? GLOBAL_DEFAULT (4)
```
`workerConcurrency` is reinterpreted as this effective per-run max — an explicit
`workerConcurrency` on the start request still wins (back-compatible). Both the
claim cap in `claimTask` and the elastic spawn use this single value.

### Elastic worker spawn (FR-005, FR-006, FR-007)

Replace the fixed `for (i < workerConcurrency) spawnMember('worker')` loop in
`submitPlan` with `scaleWorkers(run)`:

- For each worker role (built-in `worker` for untagged tasks, plus each custom
  worker role key with ready tagged tasks), compute **ready claimable** tasks for
  that role (`state === 'ready'`, matching the role's claim rule) and the count of
  **live** members already filling it (`spawning`/`active`).
- Target spawn count per role = `min(readyForRole, effectiveMax) − liveForRole`,
  floored at 0. Never spawn more than there is ready work for.
- **Global headroom:** before each spawn, check
  `countLiveCrewWorkers(tenant) < POSTBOX_MAX_WORKERS`; only spawn within the
  remaining headroom. When the global cap is hit, stop spawning (the run stays
  correct — idle work waits for a slot to free).
- Reviewer-kind roles are spawned as today (one per reviewer role); the global cap
  governs worker fan-out (the "never spawn hundreds" guarantee).
- Call `scaleWorkers(run)` at plan accept **and** wherever tasks become ready —
  after a SHIP unblocks dependents (`recomputeReady`) and after a NEEDS_WORK
  requeue — right where `wakeRole('worker', …)` already fires.
- **Idle workers stop naturally:** no proactive kill. `claimTask` returns `null`
  when a worker's role has no ready task or the effective cap is reached, and the
  worker loop stops on an empty claim (worker brief already does this).

`claimTask`'s cap check changes from `run.config.workerConcurrency` to
`maxParallelWorkers(run)` (counting claimed tasks for the role appropriately);
the behavior for a single-project default run is identical to today when the
effective max equals the old default.

### Config (FR-006, FR-007)

`src/config/config.ts`: add `maxWorkers` (`POSTBOX_MAX_WORKERS`, **default 16**) —
the engine-wide hard cap on total live workers across all runs — and
`defaultProjectMaxWorkers` (**default 4**) used when a project has no explicit
`max_parallel_workers` and the run gave no override.

### Planner nudge (FR-008)

`src/services/role-presets.ts`: add one sentence to `PLANNER_PROMPT` (before
`{roleRoster}`) telling the planner to express independent work as independent
tasks (no false `dependsOn`) so the engine fans it out. Prompt-only — no new
mechanism. This *does* change the planner preset bytes; update the 006 byte-equal
assertion accordingly (the nudge is intentional, scoped to the planner), keeping
worker/reviewer presets byte-equal.

### HTTP routes (FR-004 backend, FR-001)

`src/http/routes/crew.ts`:
- Role routes accept an optional project scope (query/body `projectPath`): `GET
  /crew/roles?projectPath=…` returns the merged/effective roles for that scope (or
  global when absent); `PUT`/`DELETE /crew/roles/:key` write at the given scope.
  Absent scope = global (today's behavior, unchanged).
- New project settings routes: `GET /crew/projects` (list known projects for the
  scope picker), `GET /crew/projects/settings?projectPath=…` (or a path-param
  form) → `ProjectSettings`, `PUT /crew/projects/settings` → upsert
  `max_parallel_workers`. Paths are canonicalized server-side. New contracts in
  `src/contracts/crew.ts` (`ProjectSettingsSchema`, `ProjectListSchema`,
  `ProjectSettingsUpsertSchema`); the role schemas gain an optional `projectPath`.

### Plugin (FR-004)

- `bb-plugin-postbox/server.ts`: project + scoped-role RPCs
  (`listProjects`, `getProjectSettings`, `upsertProjectSettings`, and the existing
  role RPCs gaining an optional `projectPath`), forwarding to the engine with the
  credential injected server-side.
- `bb-plugin-postbox/app.tsx`: Settings gains a **scope picker** — "Global
  defaults" plus the known project paths and an "add path" affordance. Selecting a
  project shows each role's **effective** value (global unless overridden) with
  override/revert, plus a **max-workers** field for the project. Global editing is
  unchanged.

## Testing (acceptance)

- **Role merge/override/revert:** a project override wins per key; revert (delete
  at project scope) falls back to global; a global-only tenant is unchanged.
- **Canonical-path keying:** two spellings of the same path (symlink/trailing
  slash) hit one `crew_project` row and one scoped role set.
- **Elastic scale:** a plan with N independent ready tasks fans out to
  `min(N, effectiveMax)` workers; a fully chained plan stays at one worker; a SHIP
  that unblocks dependents triggers another `scaleWorkers`.
- **Per-run effective cap:** `run override ?? project max ?? 4` is honored by both
  claim and spawn.
- **Global hard cap across two concurrent runs:** two runs with ample ready work
  never exceed `POSTBOX_MAX_WORKERS` live workers combined (required test).
- **Back-compat:** a run with no project overrides == today (global roles, same
  fan-out at the default max).
- **Planner nudge present** in the planner preset; worker/reviewer presets stay
  byte-equal; no engine tag/role scoring introduced.
- Full suite green: `npm run build`, `npm test`, `npm run lint`, and
  `cd bb-plugin-postbox && npx tsc --noEmit`; no regression to 001–008.

## Non-goals (from spec)

Manual/named project objects or multi-repo projects; proactively killing idle
workers; cross-engine/distributed global caps; per-role parallel sub-caps.
