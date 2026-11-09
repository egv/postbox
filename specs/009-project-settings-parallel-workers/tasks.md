# Tasks 009 — Per-project settings & elastic parallel workers

Dependency-ordered, FR-referenced task graph for feature 009. Each task names the
files it touches and is independently reviewable. Engine work precedes plugin
work; UI and engine are separate units.

> Constitution: no `interface{}`/`any`, no `time.Sleep`, keep it simple, delete
> old code rather than versioning it. Before reporting any task run `npm run build`,
> `npm test`, `npm run lint`, and `cd bb-plugin-postbox && npx tsc --noEmit`. No
> commits/branches/PRs — leave work in the checkout for operator review.
>
> Keep 001–008 green: built-in worker/reviewer presets stay byte-equal, no engine
> tag/role scoring, a run with no project overrides behaves exactly as today.

## T1 — DOCS (spec-kit artifacts) · no FR (process)
Write `specs/009-project-settings-parallel-workers/plan.md` and this `tasks.md`,
covering the data-model/schema changes, migration strategy, elastic-worker design,
caps, and touch points, referencing FR-001..FR-008. No implementation code.
**Depends on:** —

## T2 — engine: `ProjectSettings` type + config caps · FR-002, FR-006, FR-007
In `src/domain/types.ts` add `ProjectSettings`
(`{ tenantId, projectPath, maxParallelWorkers: number | null }`). In
`src/config/config.ts` add `maxWorkers` (`POSTBOX_MAX_WORKERS`, **default 16**,
the engine-wide hard cap on total live workers across all runs) and
`defaultProjectMaxWorkers` (**default 4**). Keep `RoleDefinition` unchanged (scope
is a store-keying concern, not a role field). **Depends on:** T1

## T3 — store: `crew_role.project_path` migration + `crew_project` + queries · FR-001, FR-002, FR-007
In `src/store/sqlite/schema.ts`: add `project_path TEXT NOT NULL DEFAULT ''` to the
`crew_role` DDL with PK `(tenant_id, project_path, key)`, and add the `crew_project`
table (PK `(tenant_id, project_path)`, nullable `max_parallel_workers`,
created/updated). In `SqliteStore.migrate()` add a guarded one-time **table rebuild**
for `crew_role` (when `project_path` is absent): create `crew_role_new` with the new
PK, copy rows (their `project_path` defaults to `''` = global, leaving existing rows
global per FR-001), drop + rename — mirror `dropCrewMemberRoleCheck`. Store global
scope as the sentinel `''` and map `'' ↔ null`/global at the store boundary (SQLite
does not enforce PK uniqueness over literal NULLs). In `src/store/store.ts` + both
implementations (`sqlite-store.ts`, `memory.ts`): add `projectPath` to the four role
methods (default global); add `getProject`/`upsertProject`/`listProjects`; add
`countLiveCrewWorkers(tenantId)` (worker-kind members in `spawning`/`active` across
all runs). Seeding writes built-ins at global scope only. **Depends on:** T2

## T4 — engine: project-scoped role merge · FR-001, FR-003
In `src/services/crew-roles.ts` add `resolveForProject(tenantId, projectPath)`
returning global roles overlaid by the project's rows per `key` (project wins;
merge by key only — no scoring). Give `list/get/upsert/delete` an optional
`projectPath` (default global); a project "revert" is a `delete` at project scope.
Existing global behavior unchanged. Add merge/override/revert unit tests in
`tests/unit/crew-roles.test.ts`. **Depends on:** T3

## T5 — engine: `CrewProjectsService` (canonical-path keying) · FR-002
Add `src/services/crew-projects.ts`: `canonicalize(repoPath)` delegating to the
spawner's `canonicalizeRepoPath` (same null-byte/absolute/symlink rules);
`get(tenantId, repoPath)` → `ProjectSettings`, `upsert(tenantId, repoPath, {
maxParallelWorkers })`, `list(tenantId)`. Add `tests/unit/crew-projects.test.ts`
covering canonical-path keying (two spellings → one row). **Depends on:** T3

## T6 — engine: resolve project on start, effective cap, elastic `scaleWorkers` · FR-003, FR-005, FR-006, FR-007
In `src/services/crew.ts`:
- `start`: canonicalize `workingContext.repoPath` to the project key (store it
  canonicalized), resolve roles via `crewRoles.resolveForProject` and the project
  via `crewProjects.get`.
- `maxParallelWorkers(run)` = `run.config override ?? project.max_parallel_workers
  ?? config.defaultProjectMaxWorkers (4)`; reinterpret `workerConcurrency` as this
  effective per-run max (explicit start-request `workerConcurrency` still wins).
- Replace the fixed `for (i < workerConcurrency) spawnMember('worker')` loop with
  `scaleWorkers(run)`: per worker role, spawn `min(readyForRole, effectiveMax) −
  liveForRole` workers (floored at 0), each only within remaining global headroom
  (`countLiveCrewWorkers(tenant) < config.maxWorkers`). Call it at plan accept and
  on every unblock (after SHIP `recomputeReady` and after NEEDS_WORK requeue, where
  `wakeRole('worker', …)` fires). Idle workers stop on empty claim — no proactive
  kill.
- `claimTask` cap uses `maxParallelWorkers(run)` instead of raw
  `workerConcurrency`.
Wire `CrewProjectsService` + config into the `CrewService` constructor/DI.
**Depends on:** T4, T5

## T7 — engine: planner parallelism nudge · FR-008
In `src/services/role-presets.ts` add one sentence to `PLANNER_PROMPT` (before
`{roleRoster}`): express independent work as independent tasks (no false
`dependsOn`) so the engine can fan it out — prompt-only. Update the 006 planner
byte-equal assertion for the intentional change; keep worker/reviewer presets
byte-equal. **Depends on:** T2

## T8 — engine: project + scoped-role routes · FR-004 (backend), FR-001
In `src/contracts/crew.ts` add `ProjectSettingsSchema`, `ProjectListSchema`,
`ProjectSettingsUpsertSchema`, and an optional `projectPath` on the role schemas.
In `src/http/routes/crew.ts`: role routes take an optional project scope
(`GET /crew/roles?projectPath=…` → merged/effective roles; `PUT`/`DELETE
/crew/roles/:key` write at scope; absent = global). Add
`GET /crew/projects` (list), `GET /crew/projects/settings` (→ `ProjectSettings`),
`PUT /crew/projects/settings` (upsert `max_parallel_workers`), canonicalizing paths
server-side. **Depends on:** T4, T5, T6

## T9 — plugin: project RPCs + Settings scope picker · FR-004
In `bb-plugin-postbox/server.ts` add `listProjects`/`getProjectSettings`/
`upsertProjectSettings` RPCs and an optional `projectPath` on the role RPCs
(credential injected server-side; zod inputs mirroring the engine contracts). In
`bb-plugin-postbox/app.tsx` add a Settings **scope picker** (Global defaults + known
project paths + add path); a project scope shows each role's effective value with
override/revert and a **max-workers** field. Global editing unchanged.
**Depends on:** T8

## T10 — ANALYZE (analyzer role) · FR-001..FR-008 + acceptance
Non-destructive spec↔plan↔tasks↔code consistency check: every FR implemented, no
scope creep, migration leaves existing rows global, global cap bounds TOTAL live
workers across runs, effective cap formula correct, planner nudge present,
worker/reviewer presets byte-equal, no engine tag/role scoring. Report findings.
**Depends on:** T2, T3, T4, T5, T6, T7, T8, T9

## T11 — VERIFY (verifier role) · acceptance + all checks green
Run `npm run build`, `npm test`, `npm run lint`, and
`cd bb-plugin-postbox && npx tsc --noEmit` — all green, no regression to 001–008.
Confirm the required tests exist and pass: project-scoped role merge/override/revert,
canonical-path keying, elastic scale to ready tasks, per-run effective cap, **global
hard cap across two concurrent runs**, back-compat (no overrides == today), planner
nudge present. **Depends on:** T10
