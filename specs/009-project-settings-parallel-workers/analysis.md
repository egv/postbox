# Analysis 009 — Per-project settings & elastic parallel workers

Spec: [spec.md](./spec.md) · Plan: [plan.md](./plan.md) · Tasks: [tasks.md](./tasks.md)

> Non-destructive cross-artifact consistency analysis (analyzer role). Verifies
> spec ↔ plan ↔ tasks ↔ code/tests for feature 009: every FR covered and
> implemented, no scope over-reach, explicit constraints (migration leaves rows
> global, global cap bounds TOTAL live workers across runs, byte-equal presets,
> no engine tag/role scoring) hold. No implementation code was changed.

## Verdict: CONSISTENT — all FR-001..FR-008 implemented and tested

One **minor, non-blocking** plan↔code wording inconsistency is noted below
(`countLiveCrewWorkers` counts all live crew members, not just worker-kind). It
is a conservative deviation that *strengthens* the FR-007 guarantee and breaks no
acceptance criterion. Everything else is consistent across all four artifacts.

## FR-by-FR coverage

### FR-001 — Project-scoped role overrides — IMPLEMENTED
- `crew_role` has `project_path TEXT NOT NULL DEFAULT ''`, PK
  `(tenant_id, project_path, key)` — `src/store/sqlite/schema.ts:76-84`.
- Guarded one-time table rebuild (`crew_role_new`) when `project_path` is absent;
  existing rows copied with `project_path=''` so they stay **global** —
  `src/store/sqlite/sqlite-store.ts:329,343-360` (mirrors `dropCrewMemberRoleCheck`).
- Global stored as sentinel `''`, mapped `'' ↔ global` at the store boundary
  (SQLite does not enforce PK uniqueness over literal NULLs — the plan's caveat
  is honored). The four role methods carry `projectPath` (default `''`) in both
  `sqlite-store.ts:867,873,879,901` and `memory.ts:314-330`. Seeding writes
  built-ins at global scope only (`sqlite-store.ts:393-394`).
- Merge by **key only** (project wins), no tag/score matching —
  `src/services/crew-roles.ts:47-62` (`resolveForProject`), `Map<key, def>` overlay.
- Store interface declares all new methods — `src/store/store.ts:121-138`.

### FR-002 — Project settings entity (canonical-path keyed) — IMPLEMENTED
- `crew_project` PK `(tenant_id, project_path)`, nullable `max_parallel_workers`,
  `created_at`/`updated_at` — `schema.ts:88-94`. `getProject`/`upsertProject`/
  `listProjects` in both stores (`sqlite-store.ts:907-929`, `memory.ts:332-344`).
- `ProjectSettings` domain type — `src/domain/types.ts:124-130`.
- `CrewProjectsService.canonicalize` **delegates to the spawner's**
  `canonicalizeRepoPath` (same null-byte/absolute/symlink rules) — imported at
  `src/services/crew-projects.ts:5`, used at `:31-33`; helper at
  `src/services/spawner.ts:180-203`. Not a reimplementation.

### FR-003 — Runs resolve their project — IMPLEMENTED
- `start()` canonicalizes `workingContext.repoPath` and stores it canonicalized,
  resolves roles via `crewRoles.resolveForProject` and the project via
  `crewProjects.get` — `src/services/crew.ts:188,191,204-205,691`.
- Back-compat: `resolveForProject` with no overrides returns the global list
  (`crew-roles.ts:55`); covered by `tests/unit/crew-roles.test.ts`.

### FR-004 — Settings UI: project scope — IMPLEMENTED
- Contracts: `ProjectSettingsSchema`, `ProjectListSchema`,
  `ProjectSettingsUpsertSchema`, optional `projectPath` on role schemas —
  `src/contracts/crew.ts:127-151`.
- Routes: `GET /crew/roles?projectPath=` (merged/effective; absent=global),
  `PUT`/`DELETE /crew/roles/:key` at scope, `GET /crew/projects`,
  `GET`/`PUT /crew/projects/settings` — `src/http/routes/crew.ts:53-141`; paths
  canonicalized server-side (`:59,72,95`).
- Plugin RPCs `listProjects`/`getProjectSettings`/`setProjectSettings` + optional
  `projectPath` on role RPCs — `bb-plugin-postbox/server.ts:124-147`.
- UI scope picker (Global defaults + known paths + add path), per-role effective
  value with override/revert, project max-workers field —
  `bb-plugin-postbox/app.tsx` (`ScopePicker` 1087-1151, `ProjectMaxWorkers`
  1155-1248, `RoleEditor` override/revert 795-929). Global editing unchanged.

### FR-005 — Elastic spawn to ready work — IMPLEMENTED
- Fixed up-front `for (i < workerConcurrency) spawnMember('worker')` loop replaced
  by `scaleWorkers(run)` — `src/services/crew.ts:321-345`. Per worker role, target
  `= min(readyForRole, effectiveMax) − liveForRole`, floored by the `while`
  guard; never more than ready claimable work.
- Called at plan accept (`submitPlan`), on SHIP unblock + NEEDS_WORK requeue
  (`submitReview`), and on resume — `crew.ts:305,476,531`.
- No proactive kill — idle workers stop on empty claim (worker brief).

### FR-006 — Effective per-run cap — IMPLEMENTED
- `effectiveMax = input.config?.workerConcurrency ?? projectMax ??
  config.defaultProjectMaxWorkers (4)` resolved at `start()` and baked into
  `run.config.workerConcurrency` — `crew.ts:189-193`; explicit start-request
  `workerConcurrency` still wins (back-compat). Both `scaleWorkers` (`:322`) and
  `claimTask` cap (`:353`) use this single value. Default 4 — `config.ts:47,97`.

### FR-007 — Global hard cap across all runs — IMPLEMENTED (see note)
- `POSTBOX_MAX_WORKERS` default 16 — `config.ts:42,96`.
- Each worker spawn checks `countLiveCrewWorkers(tenant) >= config.maxWorkers`
  and stops within remaining headroom — `crew.ts:340`. The query spans **all
  runs** per tenant — `sqlite-store.ts:930-937`, `memory.ts:345-349`.
- **Required two-concurrent-runs test present and asserts the bound** —
  `tests/integration/crew.elastic.test.ts:104-137` (`maxWorkers:5`, two runs,
  `totalWorkers ≤ 5`).

### FR-008 — Planner encourages parallelism — IMPLEMENTED
- One-sentence nudge before `{roleRoster}` in `PLANNER_PROMPT` —
  `src/services/role-presets.ts:36-39` ("Express independent work as independent
  tasks — only add dependsOn for a genuine ordering constraint — so the engine can
  fan the work out across parallel workers."). Asserted in
  `tests/unit/role-presets.test.ts:89-93`.

## Explicit constraints (grepped / verified)

- **Migration leaves existing rows global:** rebuild copies with `project_path=''`
  (= global) — `sqlite-store.ts:343-360`. ✔
- **Byte-equal presets kept:** worker/reviewer presets asserted byte-equal to
  legacy briefs — `tests/unit/role-presets.test.ts:74-102`; planner change is the
  intentional, scoped nudge (compared with `roleRoster:''`, the legacy case), not
  a weakening of the worker/reviewer guarantee. ✔
- **No engine tag/role scoring:** role merge is by `key` only
  (`crew-roles.ts:56-60`); `ProjectSettings` carries no tags; 007 invariant intact. ✔
- **Canonical-path keying:** symlink + trailing-slash collapse to one row —
  `tests/unit/crew-projects.test.ts:66-84`. ✔
- **Back-compat (no overrides == today):** default cap 4, same fan-out —
  `tests/integration/crew.elastic.test.ts:91-102`; global roles unchanged —
  `tests/unit/crew-roles.test.ts`. ✔
- **Elastic / sequential / per-run cap:** `min(N, effMax)` fan-out, chained plan
  stays at one worker, project max & run override honored —
  `crew.elastic.test.ts:31-102`. ✔

## Scope check

No scope over-reach. Every touched file maps to the spec's "Touch points" and a
task (T2–T9 of the crew graph; T2–T9 of `tasks.md`). Non-goals respected: no
manual/named project objects, no proactive idle-worker kill, single-engine global
cap, no per-role parallel sub-caps.

## Findings

### F1 (minor, non-blocking) — `countLiveCrewWorkers` counts all live crew members, not worker-kind
`plan.md:95` describes the global-cap input as *"total **worker-kind** crew
members across all runs whose state is live"*. The implementation
(`sqlite-store.ts:930-937`, `memory.ts:345-349`) counts **every** live
(`spawning`/`active`) `crew_member` — planners and reviewers included.

- **Impact on the guarantee:** none adverse. Counting a superset can only make the
  cap trip *earlier*, so live workers can never exceed `POSTBOX_MAX_WORKERS`
  (FR-007 holds, in fact more conservatively). The behavior is intentional and is
  explicitly documented in the test comment at
  `tests/integration/crew.elastic.test.ts:128-130`.
- **Side effect:** planner/reviewer members consume global headroom, so under
  heavy multi-run load worker fan-out may stop slightly below the raw worker cap.
  This is within the spec's upper-bound tolerance (the spec only mandates the
  ceiling) and breaks no acceptance criterion.
- **Recommendation (not required for acceptance):** reconcile the wording — either
  update `plan.md:95` to say "live crew members" (matching the safe, intentional
  implementation) or filter the query to worker-kind roles to match the plan's
  letter. Prefer the former, since the method name/intent is the engine-wide
  "never spawn hundreds" backstop and members-as-the-unit is the safer bound.

No other gaps. Build/test/lint/tsc gates are the verifier's (T11) responsibility.
