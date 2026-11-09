# Plan 010 — In-repo crew config (`.postbox/crew.yaml`) as the single per-project source

Spec: [spec.md](./spec.md) · Tasks: [tasks.md](./tasks.md)

> Forward implementation plan (this feature is not yet built). It documents the
> design the tasks implement and references the spec's FR-001..FR-006 and the
> "Touch points" section. Constitution: no `interface{}`/`any`, no `time.Sleep`,
> keep it simple, delete old code rather than versioning it. Leave work in the
> checkout for operator review — no commits/branches/PRs.

## Goal

Move the per-project crew config **out of the engine DB and into the repo** as a
committed `.postbox/crew.yaml` file, so there is exactly one source of truth that
travels with the code and is reviewable in a PR. Two shifts, both locked by the
spec's decisions:

1. **The file is the per-project config.** On `crew.start` the engine reads
   `<canonical repoPath>/.postbox/crew.yaml`, parses it, and resolves the run's
   roles (global ← file, merged by key, patch semantics) and
   `maxParallelWorkers`. A repo without the file behaves exactly as today
   (global defaults). A malformed/invalid file never fails the run — it falls
   back to global and records a warning activity entry.
2. **The Settings UI edits that file, not a DB copy.** The project scope now
   reads and writes `.postbox/crew.yaml` through new config endpoints; the 009 DB
   per-project store (`crew_project` + project-scoped `crew_role` rows) is
   superseded — removed from run resolution and the UI so there is no second copy
   to drift. The global `crew_role` path and `CrewRolesService` global invariants
   are unchanged (byte-equal presets preserved); the dormant tables are left in
   place (an optional follow-up migration may drop them).

## Approach

Engine-first, then plugin. Add the already-installed `yaml` dep (v2.9.1) and a new
`ProjectConfigService` (`src/services/project-config.ts`) that owns reading,
validating, writing, and merging the file — confined to `<canonical
repoPath>/.postbox/crew.yaml` via the spawner's `canonicalizeRepoPath`, size-
bounded, and reusing the exact `CrewRolesService` invariants (safe-token model/
key/tags, custom-role kind ∈ worker|reviewer, no changing a built-in's kind).
`CrewService.start` consumes that service to resolve roles + `maxParallelWorkers`
from the file (replacing the `crewProjects.get` / `resolveForProject(projectPath)`
DB reads), falling back to global on any error with a warning activity. HTTP
replaces the 009 project-settings + project-scoped role routes with a single
`GET`/`PUT /crew/projects/config` pair. The plugin's Settings project scope and
RPCs follow.

Build order: config size-bound → `ProjectConfigService` (read/write/merge +
confinement) → run resolution in `crew.ts` → routes + contracts → plugin UI.
Analyze + verify last.

### Data-model (FR-001, FR-002)

**`CrewFileConfig`** — the parsed-and-validated shape of `.postbox/crew.yaml`
(a plain struct, no `any`):

```
CrewFileConfig = {
  maxParallelWorkers?: number;            // top-level project knob
  roles?: Record<string, RolePatch>;      // keyed by role key; patch, not replace
}
RolePatch = Partial<Pick<RoleDefinition,
  'label' | 'kind' | 'description' | 'prompt' | 'model' | 'tags'>>;
```

Only the fields set in a `roles[key]` entry override the corresponding global
role; everything else inherits the global default. A `roles` key naming a
built-in (`worker`, `reviewer`, …) patches that built-in's fields; a key naming a
new role **adds** a custom role (which must then carry at least a `kind` ∈
worker|reviewer, since there is no global role to inherit kind from). Top-level
knobs (currently just `maxParallelWorkers`) are project settings, mirroring the
009 `ProjectSettings.maxParallelWorkers` semantics (a positive integer; absent =
use the global default). The existing `RoleDefinition` shape is untouched — the
patch is a service-layer concern.

### Read + validate + confinement (FR-002, FR-006)

`ProjectConfigService` (`src/services/project-config.ts`), constructed with the
`Config` and the same repo-root allowlist the spawner uses:

- **Path resolution.** `configPath(repoPath)` = `join(canonicalizeRepoPath(repoPath,
  repoRoots, requireAllowlist), '.postbox', 'crew.yaml')`. Reusing
  `canonicalizeRepoPath` (reject null bytes, require absolute, resolve symlinks on
  both sides, enforce the allowlist) guarantees every read/write lands inside a
  canonicalized, allowed repo — no traversal, no symlink escape. The service never
  touches any path other than `<repo>/.postbox/crew.yaml`.
- **`read(repoPath)` → `CrewFileConfig`.** Missing file → empty config `{}`
  (today's global behavior). Stat the file and refuse to read beyond the size
  bound (`config.crewFileMaxBytes`), then `YAML.parse` and validate. Parsing and
  validation are wrapped so a malformed/oversize/invalid file surfaces a typed
  `PostboxError('INVALID_BODY', …)` rather than an uncaught throw — the caller
  (run resolution) decides to fall back; the engine can never crash on bad YAML.
- **Validation** reuses the `CrewRolesService` invariants exactly: `safeToken` for
  each role `key`, `model`, and `tag`; a custom-role `kind` ∈ `worker|reviewer`
  (never `coordinator`); a patch on a built-in key may not change that built-in's
  `kind`; `maxParallelWorkers`, when present, is a positive integer. These are the
  same checks `CrewRolesService.upsert` runs, so a file config and a UI write are
  held to one standard.

### Merge helper (FR-001, FR-003)

A **pure, exported** merge helper folds a parsed `CrewFileConfig` over the global
role roster to produce the effective roles + effective `maxParallelWorkers`,
consumed by **both** run resolution (T3) and the config endpoint (T4):

```
mergeCrewConfig(globalRoles: RoleDefinition[], file: CrewFileConfig)
  -> { roles: RoleDefinition[]; maxParallelWorkers: number | null }
```

Start from the global roles keyed by `key`; for each `roles[key]` patch, overlay
only the set fields onto the existing global role (built-in or custom global), or
construct a new custom role from the patch when the key is new. Merge is **by key
only** — the engine never scores tags (007's no-scoring invariant holds). The
result roles sort by key (stable, matching `resolveForProject`). This is the same
"global ← project, project wins per key" shape 009 used, now sourced from the file
instead of DB rows, so a repo with no file resolves byte-identically to today.

### Write (FR-002, FR-006)

`write(repoPath, config)` validates `config` with the same invariants, creates
`<repo>/.postbox/` if needed (within the canonicalized repo only), serializes with
`YAML.stringify`, and writes `crew.yaml`. The write target is derived solely from
`configPath(repoPath)`, so it can only ever touch the one confined file. An
uncommitted change the operator reviews and commits — the service does not touch
git.

### Config (FR-002, FR-006)

`src/config/config.ts`: add `crewFileMaxBytes` (`POSTBOX_CREW_FILE_MAX_BYTES`,
sensible default — **64 KiB**) bounding how much of `.postbox/crew.yaml` the
service will read/parse. A file larger than the bound is rejected (treated like a
parse error → fallback + warning), so a pathological file can neither exhaust
memory nor crash the engine.

### Run resolution (FR-001, FR-005)

In `CrewService.start`, after canonicalizing `workingContext.repoPath`:

- Read the file via `projectConfig.read(repoPath)` inside a try/catch. On success,
  `mergeCrewConfig(crewRoles.list(tenantId /* global */), file)` yields the run's
  effective roles + file `maxParallelWorkers`.
- **Effective cap** becomes `input.config?.workerConcurrency ?? file.maxParallelWorkers
  ?? config.defaultProjectMaxWorkers` — an explicit start-request `workerConcurrency`
  still wins, then the file value, then the global default (replacing the old
  `crewProjects.get(...).maxParallelWorkers`).
- **On any read/parse/validation error:** fall back to the global roster + global
  default cap, `recordActivity` a `guidance`/warning entry naming the file and the
  error, and **never fail the run** — the run starts exactly as a no-file repo
  would.
- `rolesForRun(run)` / `maxParallelWorkers(run)` are updated to use the file-derived
  config instead of `crewRoles.resolveForProject(tenantId, repoPath)` /
  `crewProjects.get`. Because reading roles per-run during orchestration must stay
  cheap and stable, the resolved effective roles + cap are computed at `start` and
  carried on the run (same place the run already stores `config.workerConcurrency`);
  no per-task file reads.
- **FR-005 supersede:** stop calling `crewProjects.get(...)` and
  `crewRoles.resolveForProject(..., projectPath)` for the project scope in run
  resolution. The **global** `crewRoles` path stays byte-equal (a no-file repo
  resolves identically to today). The `crew_project` table and project-scoped
  `crew_role` rows are **not** dropped — just no longer read (left dormant).

### HTTP routes + contracts (FR-003, FR-005)

`src/http/routes/crew.ts` + `src/contracts/crew.ts`:

- **Add** `GET /crew/projects/config?repoPath=…` → the parsed file config **plus**
  the merged effective roles the panel shows (reuse `mergeCrewConfig`); a missing
  file returns an empty file config + the global effective roles. **Add** `PUT
  /crew/projects/config` → validate the body and `projectConfig.write(repoPath,
  config)`. Paths are canonicalized server-side (confinement applies).
- **Remove** the 009 project-settings routes (`GET`/`PUT /crew/projects/settings`)
  and the project-scoped variants of the role routes (`/crew/roles` with a
  `projectPath` query, `PUT`/`DELETE /crew/roles/:key` at project scope). The
  **global** `/crew/roles` GET/PUT/DELETE stay exactly as today.
- Add TypeBox schemas for the new config GET response (`CrewFileConfig` + effective
  roles) and PUT body; delete the now-unused `ProjectSettings*` upsert/list schemas
  that only the removed routes referenced (keep `ProjectSettingsView` only if still
  referenced elsewhere; otherwise remove it too). Do **not** edit `crew.ts`
  (service) in the routes task.

### Plugin (FR-004, FR-005)

- `bb-plugin-postbox/server.ts`: replace the project-settings RPCs
  (`listProjects`/`getProjectSettings`/`upsertProjectSettings` and the
  project-scoped role RPC variants) with `getProjectConfig(repoPath)` /
  `setProjectConfig(repoPath, config)` calling `GET`/`PUT /crew/projects/config`
  (credential injected server-side; zod inputs mirroring the engine contracts).
- `bb-plugin-postbox/app.tsx`: the Settings **project** scope reads/writes
  `.postbox/crew.yaml` through those RPCs — pick a repo path, edit role
  model/prompt/tags + `maxParallelWorkers`, Save writes the file (an uncommitted
  change the operator commits). The scope shows it is **file-backed** and displays
  the resolved path (e.g. `<repo>/.postbox/crew.yaml`) with a short note. The
  **global** scope is unchanged (still edits the DB global roles). Remove the
  project-scoped `crew_role` read/write paths from the UI (FR-005).

## Testing (acceptance)

- **Read + patch merge:** a file setting a custom `worker` model + a custom role +
  `maxParallelWorkers` resolves to the merged roles + cap; a `roles[worker]` patch
  overrides only the set fields, inheriting the rest from global.
- **Missing file = global:** `read` on a repo with no `.postbox/crew.yaml` returns
  empty config and the run resolves byte-identically to today.
- **Malformed/oversize YAML = safe fallback:** a syntactically broken or
  over-`crewFileMaxBytes` file never throws out of `read`/`start`; the run starts on
  global config and records a warning activity entry.
- **Write round-trips + creates `.postbox/`:** `write` then `read` returns the same
  values; `.postbox/` is created when absent.
- **Path confinement:** a `repoPath` with traversal (`..`) or a symlink escaping
  the allowed roots is rejected by `canonicalizeRepoPath`; writes can only ever
  touch `<repo>/.postbox/crew.yaml`.
- **Effective cap from file:** `run override ?? file maxParallelWorkers ?? default`
  honored by both claim and spawn.
- **Endpoints:** `GET` returns file config + effective roles (missing file →
  empty + global); `PUT` validates (rejects bad token/kind) and writes the confined
  file; the removed 009 routes are gone.
- **No regression to 001–009:** global roles/presets byte-equal, no engine
  tag/role scoring, the dormant DB tables untouched, the full suite green.
- Full gate: `npm run build`, `npm test`, `npm run lint`, and
  `cd bb-plugin-postbox && npx tsc --noEmit`.

## Non-goals (from spec)

Editing/committing git from the panel (the operator commits); cascading user-level
+ project-level config files (project file only in v1); a migration that drops
`crew_project`/`project_path` (optional follow-up — this feature just stops using
them); any change to global config, elastic workers, or the global cap (009 stays).
