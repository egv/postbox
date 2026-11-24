# Feature 010 — In-repo crew config (`.postbox/crew.yaml`) as the single per-project source

## Problem

Per-project settings (009) live in the engine DB, edited via the Settings UI.
That config doesn't travel with the code, isn't reviewable in a PR, and is a
*second* copy of per-project config that can drift. Like pi-messenger's
in-repo config, we want the project's crew config to live **in the repo**, read
when a crew starts — and the Settings UI should edit **that file**, so there is
exactly one source of truth and zero drift.

## Decisions (locked)

- **File:** `.postbox/crew.yaml` at the repo root (namespaced dir).
- **Single source of truth, no drift:** the file is the per-project config. The
  engine reads it at crew start; the Settings UI (project scope) reads and
  **writes** the same file. The 009 DB per-project store (`crew_project` +
  project-scoped `crew_role` rows) is **superseded** — removed from run
  resolution and the UI so there is no second copy.

## File schema (example)

```yaml
# .postbox/crew.yaml — committed in the repo
maxParallelWorkers: 6
roles:
  worker:                    # override a built-in's fields (patch, not replace)
    model: claude-sonnet-4-6
    tags: [implementation]
  security-reviewer:         # add a custom role
    kind: reviewer
    description: Reviews diffs for security issues
    model: claude-opus-4-8
    prompt: |
      You review changes for security issues... {brief}
    tags: [security, review]
```

Only the fields you set are overridden; everything else inherits the global
defaults. `roles` keys map to role definitions; top-level knobs (starting with
`maxParallelWorkers`) are project settings.

## Functional requirements

- **FR-001 Read at crew start.** On `crew.start`, the engine reads
  `<canonical repoPath>/.postbox/crew.yaml` if present, parses the YAML, and
  resolves the run's roles (global ← file, merged by key, patch semantics) and
  `maxParallelWorkers`. A missing file → today's global behavior. A
  parse/validation error → fall back to global, record a `guidance`/warning
  activity entry, and **never fail the run**.
- **FR-002 Config service over the file.** A `ProjectConfigService` that
  `read(repoPath)` → parsed+validated config (or empty) and `write(repoPath,
  config)` → serialize to `.postbox/crew.yaml` (creating `.postbox/` as needed).
  Reuse the spawner's `canonicalizeRepoPath` so the path is confined to an
  allowed repo; bound file size; validate models/role keys/tags as safe tokens,
  `kind` ∈ worker|reviewer for custom roles, and reject editing a built-in's
  kind — the same invariants `CrewRolesService` enforces.
- **FR-003 Endpoints.** `GET /crew/projects/config?repoPath=…` (parsed file +
  the merged effective roles the panel shows) and `PUT /crew/projects/config`
  (validate + write the file). These replace the 009 project-settings endpoints.
- **FR-004 Settings UI edits the file.** The Settings project scope now reads/
  writes `.postbox/crew.yaml` via FR-003: pick a repo path, edit role
  model/prompt/tags + `maxParallelWorkers`, Save writes the file (an uncommitted
  change the operator commits). The UI shows the scope is file-backed and the
  file path. Global scope still edits the DB global roles as today.
- **FR-005 Supersede the DB per-project store.** Run resolution and the Settings
  UI no longer read/write `crew_project` or project-scoped `crew_role` rows; the
  file is the only per-project source. The global `crew_role` rows and
  `CrewRolesService` global path are unchanged (byte-equal presets preserved).
  The now-unused `crew_project` table / `project_path` column may be dropped in a
  follow-up migration; this feature just stops using them (no drift).
- **FR-006 Safety.** Writes only ever touch `<repo>/.postbox/crew.yaml` within a
  canonicalized, allowed repo (no traversal, no symlink escape); reads are size-
  bounded; malformed YAML can never crash a run or the engine.

## Non-goals

- Editing/committing git from the panel (the operator commits the file).
- Cascading user-level + project-level files (pi-messenger has both; v1 is the
  project file only).
- A full migration that drops `crew_project`/`project_path` (optional follow-up).
- Changing global config, elastic workers, or the global cap (009 stays).

## Touch points

- Engine: add a YAML dep (`yaml`); `src/services/project-config.ts` (read/write +
  validate + canonical-path confinement); `src/services/crew.ts` (`start` resolves
  roles + max from global ← file; warning activity on parse error);
  `src/services/crew-roles.ts` (reuse validation; drop project-scope DB usage);
  `src/http/routes/crew.ts` (config GET/PUT, remove 009 project-settings routes);
  `src/config/config.ts` (file size bound).
- Plugin: `bb-plugin-postbox/server.ts` (config RPCs replace project-settings
  RPCs), `bb-plugin-postbox/app.tsx` (project scope edits the file; show path +
  file-backed note).
- Tests: read/merge (patch semantics), missing file = global, malformed YAML =
  safe fallback + no crash, write round-trips + creates `.postbox/`, path
  confinement (traversal/symlink rejected), effective-cap from file, no
  regression to 001–009.

## Acceptance

- A repo with `.postbox/crew.yaml` runs with its file config (e.g. a custom
  worker model + a custom role + `maxParallelWorkers`); a repo without one
  behaves exactly as today.
- Editing a project in Settings writes `.postbox/crew.yaml`; re-reading shows the
  same values — one source of truth, no DB copy.
- Malformed YAML falls back to global with a warning, never breaking the run.
  Engine suite green (001–009 unaffected).

## Additive extension: feature031

Feature031 adds an optional `consultations` block with separate advisor profiles
and Advisor/Council presets. It does not change executable role kinds, worker
caps or crew start defaults. Read/write, SDK RPC and panel cap/role saves must
preserve the block. The exact additive contract, bounds and unsupported native
execution boundary are in [031](../031-advisor-council/contracts.md).
