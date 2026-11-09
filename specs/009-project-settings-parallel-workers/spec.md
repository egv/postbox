# Feature 009 — Per-project settings & elastic parallel workers

## Problem

Two limits block real multi-project use:

1. **Settings are global.** Role/model config is keyed by tenant only — every
   repo shares one set of roles. Different projects need different workers,
   models, and prompts.
2. **Parallelism is a fixed up-front pool.** `submitPlan` spawns exactly
   `workerConcurrency` (default 3) workers and the claim cap pins concurrency
   there — independent tasks don't fan out, and there's **no global cap**, so a
   run (or many runs) could in principle spawn far too many agents.

## Decisions (locked)

- **Projects are auto-keyed by repo path.** A run's working-context repo path
  *is* its project; its settings attach to that canonical path. No manual
  project objects.
- **The engine auto-scales to the DAG.** The planner just makes independent
  tasks; the engine elastically spawns workers to match the ready, independent
  work, up to a cap. No new planner burden.
- **Cap = per-project max + a global hard cap.** Each project sets its own max
  parallel workers; a global engine-wide hard cap is the backstop so nothing
  ever runs away.

## Functional requirements

### Per-project settings (keyed by repo path)

- **FR-001 Project-scoped role overrides.** `crew_role` gains a nullable
  `project_path` column (null = global default). Resolving the roles for a run
  **merges** global roles with that project's overrides (project row wins per
  `key`); the primary key becomes `(tenant_id, project_path, key)`. A migration
  adds the column and leaves existing rows as global (`project_path = null`).
- **FR-002 Project settings entity.** A `crew_project` table keyed by
  `(tenant_id, project_path)` holding per-project knobs — initially
  `max_parallel_workers` (and room to grow, e.g. default models). Paths are
  canonicalized exactly as the spawner canonicalizes `repoPath` (same
  null-byte/absolute/symlink rules) so lookups are stable.
- **FR-003 Runs resolve their project.** On start, a run canonicalizes
  `workingContext.repoPath` to its project key and uses the merged
  (global ← project) role config and that project's `max_parallel_workers`.
  A run with no project overrides behaves exactly as today (global roles).
- **FR-004 Settings UI: project scope.** The Settings panel gains a scope picker
  — **Global defaults** plus the known project paths (and a way to add a path) —
  and editing a role (prompt/model/tags) or the project's max-workers applies to
  the selected scope. Global editing is unchanged; a project scope shows the
  effective role (global value unless overridden) and lets you override or revert.

### Elastic parallel workers (engine auto-scales, capped)

- **FR-005 Elastic spawn to ready work.** Replace the fixed up-front pool: the
  engine spawns workers to match the number of **ready, claimable** tasks per
  worker role, both at plan time and whenever tasks become ready (a review SHIP
  or requeue unblocks dependents). It never spawns more than it has ready work
  for. Idle workers stop naturally when `crew_claim_task` returns nothing — no
  proactive kill.
- **FR-006 Effective per-run cap.** `maxParallelWorkers(run) = run.config
  override ?? project.max_parallel_workers ?? global default (4)`. The claim cap
  and the elastic spawn both use this value; `workerConcurrency` is reinterpreted
  as this per-run effective max (back-compatible: an explicit `workerConcurrency`
  on the start request still wins).
- **FR-007 Global hard cap across all runs.** Total concurrently-live crew
  workers across every run (per engine/tenant) never exceeds
  `POSTBOX_MAX_WORKERS` (config; **default 16**). Elastic scaling only spawns
  within the remaining global headroom. This is the "never spawn hundreds"
  guarantee, independent of per-project settings. The per-project
  `max_parallel_workers` defaults to **4** when unset.
- **FR-008 Planner encourages parallelism.** The planner role brief notes that
  independent work should be expressed as independent tasks (no false
  `dependsOn`) so the engine can fan it out — a prompt nudge only, no new
  mechanism (the engine still does the spawning).

## Non-goals

- Manual/named project objects or projects spanning multiple repos (auto-by-path
  was chosen).
- Proactively killing idle workers (they stop on an empty claim).
- Distributed/cross-engine global caps (single-engine scope).
- Per-role parallel sub-caps (a role's fan-out is bounded by the same effective
  max + global cap).

## Touch points

- Engine: `src/domain/types.ts` (ProjectSettings; role carries no new field but
  the store keys change), `src/store/*` (`crew_role.project_path` + migration;
  new `crew_project` table + CRUD; "live worker count across runs" query),
  `src/services/crew-roles.ts` (project-scoped resolution/merge), new
  `src/services/crew-projects.ts`, `src/services/crew.ts` (resolve project on
  start; `scaleWorkers(run)` elastic spawn replacing the fixed loop; effective
  cap + global-cap checks in spawn and claim), `src/services/role-presets.ts`
  (planner nudge), `src/config/config.ts` (`POSTBOX_MAX_WORKERS`, default
  per-project max), `src/http/routes/crew.ts` (+ project settings routes; role
  routes take an optional project scope).
- Plugin: `bb-plugin-postbox/server.ts` (project + scoped-role RPCs),
  `bb-plugin-postbox/app.tsx` (Settings scope picker + max-workers field).
- Tests: project-scoped role merge/override/revert; canonical-path keying;
  elastic scale to ready tasks; per-run effective cap; **global hard cap across
  two concurrent runs**; back-compat (no project overrides == today); planner
  nudge present.

## Acceptance

- Two repos can carry different role/model settings; a run uses its repo's
  merged config; a repo with no overrides behaves exactly as today.
- A plan with N independent ready tasks fans out to min(N, effective-max)
  workers; a chained plan stays sequential; total live workers across all runs
  never exceeds `POSTBOX_MAX_WORKERS`.
- Engine suite green (no regression to 001–008); the global cap is covered by a
  test with two concurrent runs.
