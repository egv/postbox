# Tasks 010 — In-repo crew config (`.postbox/crew.yaml`)

Dependency-ordered, FR-referenced task graph for feature 010. Each task names the
files it touches and is independently reviewable. Engine work precedes plugin
work; UI and engine are separate units. This list mirrors the live crew task
graph (T1-docs .. T7-verify).

> Constitution: no `interface{}`/`any`, no `time.Sleep`, keep it simple, delete
> old code rather than versioning it. Before reporting any task run `npm run build`,
> `npm test`, `npm run lint`, and `cd bb-plugin-postbox && npx tsc --noEmit`. No
> commits/branches/PRs — leave work in the checkout for operator review.
>
> Keep 001–009 green: global worker/reviewer presets stay byte-equal, no engine
> tag/role scoring, a repo with no `.postbox/crew.yaml` resolves exactly as today,
> and the dormant `crew_project`/project-scoped `crew_role` tables are left in place
> (just no longer read or written).

## T1 — DOCS (spec-kit artifacts) · no FR (process)
Write `specs/010-in-repo-crew-config/plan.md` and this `tasks.md`, covering the
`CrewFileConfig` data-model, the global ← file patch-by-key merge, read/write +
canonical-path confinement + size bound, the new `GET`/`PUT /crew/projects/config`
contracts replacing the 009 project-settings + project-scoped role routes, the
FR-005 supersede strategy (stop reading/writing the DB per-project store, leave
tables dormant, keep the global path byte-equal), and FR-006 safety. Reference
FR-001..FR-006. No implementation code. **Depends on:** —

## T2 — engine: `ProjectConfigService` (read/write/merge + confinement + size bound) · FR-002, FR-006
Add `src/services/project-config.ts`: a `ProjectConfigService` with
`read(repoPath)` → parsed+validated `CrewFileConfig` (empty `{}` when the file is
missing) and `write(repoPath, config)` → serialize to `<canonical
repoPath>/.postbox/crew.yaml` (creating `.postbox/` as needed). Import the already
installed `yaml` dep (v2.9.1). Reuse `canonicalizeRepoPath` from
`src/services/spawner.ts` (same null-byte/absolute/symlink/allowlist rules) so
every read/write is confined to the canonicalized, allowed repo — never touch any
path other than `<repo>/.postbox/crew.yaml`. In `src/config/config.ts` add
`crewFileMaxBytes` (`POSTBOX_CREW_FILE_MAX_BYTES`, default **64 KiB**) and refuse
to read/parse beyond it. Validate with the SAME invariants `CrewRolesService`
enforces: `safeToken` for model + role keys + tags, custom-role `kind` ∈
`worker|reviewer`, reject changing a built-in's kind; `maxParallelWorkers` a
positive integer when present. Export a **pure** `mergeCrewConfig(globalRoles,
file)` helper that folds the file over the global roster (patch semantics per key)
→ `{ roles, maxParallelWorkers }`, consumed by T3 and T4. A malformed/oversize/
invalid file surfaces a typed `PostboxError` (no uncaught throw). Add the
`CrewFileConfig`/`RolePatch` types (`src/domain/types.ts`). Wire the service into
`src/services/container.ts`. Unit tests (`tests/unit`): read + patch merge, missing
file → empty, malformed YAML → safe error (no escaping throw), oversize file
rejected, write round-trips + creates `.postbox/`, path confinement rejects
traversal + symlink escape. **Depends on:** T1

## T3 — engine: resolve roles + max from the file at `crew.start` · FR-001, FR-005
In `src/services/crew.ts` `start`, after canonicalizing `repoPath`, read
`<repoPath>/.postbox/crew.yaml` via `ProjectConfigService` and resolve the run's
roles (`mergeCrewConfig(crewRoles.list(tenant) /* global */, file)`) and
`maxParallelWorkers` (explicit start-request `workerConcurrency` wins, else file
`maxParallelWorkers`, else `config.defaultProjectMaxWorkers`). A missing file =
today's exact global behavior. A parse/validation error = fall back to global,
`recordActivity` a `guidance`/warning entry naming the file + error, and NEVER
fail the run. Update `rolesForRun()`/`maxParallelWorkers()` to use the file-derived
config (compute at `start`, carry on the run — no per-task file reads) instead of
`crewRoles.resolveForProject(..., repoPath)` / `crewProjects.get(...)`. Remove the
DB per-project reads from run resolution; keep the GLOBAL `crewRoles` path
byte-equal (a no-file repo resolves identically to today). Do NOT drop
`crew_project` or project-scoped `crew_role` rows — just stop reading them (leave
dormant). Reuse the exported `mergeCrewConfig` helper from T2. Tests
(`tests/integration` or `tests/unit`): file config drives a run (custom worker
model + custom role + `maxParallelWorkers`), no-file run == today, malformed YAML
→ fallback + warning activity + run still starts. **Depends on:** T2

## T4 — engine: `GET`/`PUT /crew/projects/config` (replace 009 routes) · FR-003, FR-005
In `src/http/routes/crew.ts` and `src/contracts/crew.ts`: add `GET
/crew/projects/config?repoPath=…` returning the parsed file config PLUS the merged
effective roles the panel shows (reuse the T2 `mergeCrewConfig` helper), and `PUT
/crew/projects/config` validating the body and writing `<repo>/.postbox/crew.yaml`
via `ProjectConfigService` (paths canonicalized server-side). REMOVE the 009
project-settings routes (`GET`/`PUT /crew/projects/settings`) and the
project-scoped variants of the `/crew/roles` routes (project-scoped `crew_role` no
longer read/written per FR-005) — keep the GLOBAL `/crew/roles` GET/PUT/DELETE
unchanged. Add TypeBox schemas for the new config GET response (`CrewFileConfig` +
effective roles) and PUT body; delete the now-unused `ProjectSettings*`
upsert/list schemas only the removed routes used (keep `ProjectSettingsView` only
if still referenced; otherwise remove). Do NOT touch `src/services/crew.ts` (that
is T3). Route/contract tests: GET (missing file → empty config + global effective
roles; present file → merged), PUT (validates + writes, path-confined; invalid
token/kind rejected). **Depends on:** T2

## T5 — plugin: config RPCs + file-backed Settings project scope · FR-004, FR-005
In `bb-plugin-postbox/server.ts` replace the project-settings RPCs
(`listProjects`/`getProjectSettings`/`setProjectSettings` and the project-scoped
role RPC variants) with `getProjectConfig(repoPath)` / `setProjectConfig(repoPath,
config)` calling `GET`/`PUT /crew/projects/config` (credential injected
server-side; zod inputs mirroring the engine contracts). In
`bb-plugin-postbox/app.tsx` the Settings PROJECT scope now reads/writes
`.postbox/crew.yaml` via those RPCs: pick a repo path, edit role model/prompt/tags
+ `maxParallelWorkers`, Save writes the file (an uncommitted change the operator
commits). Show the scope is **file-backed** and display the resolved path
(`<repo>/.postbox/crew.yaml`) with a short note. The GLOBAL scope is unchanged
(still edits the DB global roles). Remove the project-scoped `crew_role` read/write
paths from the UI (FR-005). Run `cd bb-plugin-postbox && npx tsc --noEmit` AND the
engine gate (`npm run build`, `npm test`, `npm run lint`) before reporting.
**Depends on:** T4

## T6 — ANALYZE (analyzer role) · FR-001..FR-006 + acceptance
Non-destructive spec ↔ plan ↔ tasks ↔ code consistency check. Verify every FR is
covered: FR-001 read-at-start + merge + missing-file=global + parse-error
fallback/warning/never-fail; FR-002 `ProjectConfigService` read/write confined +
size-bounded + token/kind validation reusing `CrewRolesService` invariants; FR-003
`GET`/`PUT /crew/projects/config` replacing the 009 project-settings routes; FR-004
Settings project scope edits the file + shows a file-backed note/path; FR-005 DB
per-project store removed from run resolution and UI (`crew_project` / project-
scoped `crew_role` no longer read/written), tables left dormant, global path
byte-equal; FR-006 writes only ever touch `<repo>/.postbox/crew.yaml`, no
traversal/symlink escape, malformed YAML cannot crash a run or the engine. Flag any
gap, drift, or orphaned reference. Write `specs/010-in-repo-crew-config/analysis.md`.
Report — do not fix. **Depends on:** T3, T4, T5

## T7 — VERIFY (verifier role) · acceptance + all checks green
Run `npm run build`, `npm test`, `npm run lint`, then `cd bb-plugin-postbox &&
npx tsc --noEmit` — all GREEN, no regression to 001–009. Confirm the spec
acceptance criteria: (a) a repo with `.postbox/crew.yaml` runs with its file config
(custom worker model + custom role + `maxParallelWorkers`); a repo without one
behaves exactly as today; (b) editing a project in Settings writes
`.postbox/crew.yaml` and re-reading shows the same values (one source of truth, no
DB copy); (c) malformed YAML falls back to global with a warning activity and never
breaks the run; (d) 001–009 remain green. Report completed only if the full gate
passes and all acceptance criteria hold; otherwise report failed with the exact
failing command/output. Do NOT git commit. **Depends on:** T6
