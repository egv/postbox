# Plan 006 — Crew Roles & Models (configurable roles, prompts, models)

Spec: [spec.md](./spec.md) · Tasks: [tasks.md](./tasks.md)

> Reverse-engineered from the shipped code — this plan documents the design **as
> actually built**, not a forward proposal. It is a documentation artifact; no
> implementation code or tests were changed to produce it. (The `tags` field on
> roles is 007's addition and is noted where it rides alongside 006's surface.)

## Goal

Turn the hard-coded planner/worker/reviewer roles — each with a fixed brief and a
model only settable per-run — into **editable, persisted role definitions**: the
operator can see and edit each role's prompt, pin a per-role model from a
suggestion list, and add custom worker-/reviewer-kind roles the planner can
assign work to. Built-in behavior must stay byte-for-byte identical until a
preset is edited.

## Approach

Introduce a first-class `RoleDefinition` entity persisted per tenant in a new
`crew_role` table, seeded with the three built-ins whose prompts equal today's
briefs. A thin `CrewRolesService` owns CRUD + invariants; the spawner and brief
builder read the stored definition instead of hard-coded text; `CrewService`
spawns the configured roster and matches tagged tasks to role keys; HTTP exposes
`GET/PUT/DELETE /crew/roles` and `GET /models`; the plugin adds role/model RPCs
and an in-panel Settings surface. Engine-first (types → store → service →
spawn/orchestration → routes), then plugin.

### Data-model — `RoleDefinition` (FR-001)

`RoleDefinition` (`src/domain/types.ts`):
`{ key, label, kind, description, prompt, model, tags }` where
`kind: RoleKind = 'coordinator' | 'worker' | 'reviewer'` is the orchestration
behavior the role plugs into, `key` is a safe slug, `model` is `string | null`
(null ⇒ use the run/default model), and `tags: string[]` (007) is capability
metadata. `BUILTIN_ROLE_KEYS` maps the three built-in keys to their kinds
(`planner→coordinator`, `worker→worker`, `reviewer→reviewer`) and marks them
non-deletable. Custom roles are worker- or reviewer-kind only (never a
coordinator).

### Persistence + seeding + migration (FR-002)

**`crew_role` table** (`src/store/sqlite/schema.ts`): PK `(tenant_id, key)`,
columns `label`, `kind` (`CHECK IN ('coordinator','worker','reviewer')`),
`description`, `prompt`, nullable `model`, `tags TEXT NOT NULL DEFAULT '[]'`
(JSON array — a 007 addition), plus `created_at`/`updated_at`. `Store` gains four
methods: `listRoleDefinitions` (ordered by key), `getRoleDefinition`,
`upsertRoleDefinition` (INSERT … ON CONFLICT upsert), `deleteRoleDefinition`,
implemented in both the sqlite store and the in-memory store. `toRoleDefinition`
maps a row (JSON-parsing `tags`); the writer JSON-stringifies it.

**Seeding strategy.** Two layers, deliberately redundant so both a fresh DB and a
new tenant are covered:
- SQLite `seedBuiltinRoles(DEFAULT_TENANT)` runs at open with
  `INSERT OR IGNORE INTO crew_role (...)` for each preset — already-seeded rows
  (operator edits) are preserved.
- `CrewRolesService.ensureSeeded(tenantId)` runs on every read/upsert and inserts
  any preset the tenant is missing, so a never-seen tenant still gets the three
  built-ins.

**Migration.** `tags` is added to existing DBs by an additive, idempotent guard
in `SqliteStore.migrate()`: if `PRAGMA table_info(crew_role)` lacks `tags`,
`ALTER TABLE crew_role ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'`. No table
rebuild is needed for 006 itself (the table is new); the memory store needs no
migration.

### CRUD contracts + validation (FR-002)

`CrewRolesService` (`src/services/crew-roles.ts`) wraps the store and enforces the
invariants on `upsert`:
- `safeToken(key, 'key')`; `model === '' → null` (ajv coerces a JSON null in the
  `string | null` union to `''`, so this lets an operator clear a pinned model),
  then `safeToken(model, 'model')` when non-null.
- `kind` ∈ the three valid kinds; non-empty `label`; `tags` normalized
  (each a `safeToken`, deduped order-preserving).
- A **built-in** (`key in BUILTIN_ROLE_KEYS`) may not change its `kind`; a
  **custom** role may not be `coordinator`.
- `delete` rejects built-in keys (`FORBIDDEN`) and unknown keys (`NOT_FOUND`).

HTTP routes (`src/http/routes/crew.ts`): `GET /crew/roles` → `{ roles }`;
`PUT /crew/roles/:key` (body validated by `RoleUpsertSchema`, key from the path)
→ upsert → the stored role; `DELETE /crew/roles/:key` → 204. Contracts
(`src/contracts/crew.ts`): `RoleKindSchema`, `RoleDefinitionSchema`,
`RolesResponseSchema`, `RoleUpsertSchema` (label `minLength: 1`,
`model: string | null`).

### Available models — `/models` source resolution (FR-003)

`GET /models` (`src/http/routes/models.ts`, contract `src/contracts/models.ts`)
returns `{ models: string[] }` from `config.models`. `loadConfig`
(`src/config/config.ts`) resolves them via `modelsFromEnv(POSTBOX_MODELS)`:
split on the OS path delimiter **and** commas, trim, dedupe; fall back to the
curated `DEFAULT_MODELS` (`claude-opus-4-8`, `claude-sonnet-4-6`,
`claude-haiku-4-5`) when unset/empty. This is only a **suggestion list** — a
free-typed model is still accepted anywhere it passes `safeToken`.

### Spawn + brief integration (FR-004)

Role text is no longer hard-coded. `role-presets.ts` holds the three preset
`RoleDefinition`s built from a shared `COMMON_PREFIX` plus per-role suffixes,
with `{crewRunId}`, `{workingContextPath}`, `{brief}`, and (planner only)
`{roleRoster}` placeholders — authored to be **byte-for-byte** the pre-006
`buildRoleBrief` output so untouched presets change nothing.

`buildRoleBrief` (`src/services/role-briefs.ts`) is now config-driven: it takes
the stored `prompt` template and interpolates the run placeholders in a **single
pass** (so brief text is inserted literally, never re-expanded). `spawnMember`
(`src/services/crew.ts`) reads the role definition via `crewRoles.get`, passes
`roleDef.prompt` as the template and `model ?? roleDef.model ?? undefined` as the
model — i.e. a run-level override wins, else the role's pinned model, else the
default. The spawner (`src/services/spawner.ts`) validates the model with
`safeToken` and calls `buildRoleBrief`.

### Orchestration — roster spawn + role-matched claiming (FR-005)

- **Planner roster block.** `buildRoleRoster(tenantId)` lists only **custom**
  worker/reviewer roles (`key not in BUILTIN_ROLE_KEYS`) as
  `- {key} ({kind}) — tags: [...] — {description}` and is interpolated into the
  planner prompt's `{roleRoster}`. With only built-ins it returns `''`, so the
  planner brief stays byte-equal and the task→role orchestration is dormant until
  a custom role exists.
- **Task tagging.** `submitPlan` keeps a task's `role` only when it matches a
  known **custom worker** key (`effectiveRole`); `'worker'`, unknown, or
  non-worker tags collapse to a plain untagged worker task — fully backward
  compatible.
- **Roster spawn.** After accepting a plan, `CrewService` spawns: the built-in
  worker pool (`workerConcurrency` members) when any default-worker task exists;
  one member per requested custom worker role; and one member per reviewer-kind
  role. Built-in worker/reviewer honor the run's per-role model override; custom
  roles use their own pinned model.
- **Role-matched claiming.** `claimTask` derives the worker's `roleKey` from its
  member row and calls `store.claimOneReadyTask(runId, actorId, roleKey, now)`,
  whose SQL claims a `ready` task where
  `(role IS NULL AND roleKey = 'worker') OR role = roleKey` — a built-in worker
  claims untagged tasks, a custom-role worker claims only its tagged tasks.
  `slotForRoleKey` maps any role key to its orchestration slot (coordinator→
  planner, reviewer→reviewer, else worker) for the wake/claim hot paths, falling
  back through `BUILTIN_ROLE_KEYS` so it never throws. Reviewers still review any
  completed task. **No engine scoring/matching of tags** — routing is exact-key.

### Settings UI (FR-006)

`bb-plugin-postbox/server.ts` adds RPCs `listRoles`, `listModels`, `upsertRole`
(body `roleUpsertInput` zod schema mirroring `RoleUpsertSchema`), `deleteRole`,
each forwarding to the engine with the credential injected server-side; `RoleDef`
is the mirrored role type.

`bb-plugin-postbox/app.tsx` adds an in-panel `SettingsView` (opened by the run
list's gear icon, not a separate nav panel): `useRolesAndModels` loads roles +
models once (no polling, to avoid clobbering in-progress typing);
each role renders a `RoleEditor` (label/description/prompt textarea + a
`ModelInput` that is a free-text `Input` backed by a `<datalist>` of
`GET /models` suggestions, plus delete for custom roles); an `AddRoleForm`
creates a custom role. Writes go through the plugin RPCs.

### Design-element → FR map

| Element (as built) | FR |
| --- | --- |
| `RoleDefinition` type + `RoleKind` + `BUILTIN_ROLE_KEYS` | FR-001 |
| `crew_role` table + 4 store methods + `seedBuiltinRoles`/`ensureSeeded` + `tags` migration; `CrewRolesService` CRUD + validation; `GET/PUT/DELETE /crew/roles` + contracts | FR-002 |
| `GET /models` route + `ModelsResponse` contract + `POSTBOX_MODELS`/`DEFAULT_MODELS` resolution | FR-003 |
| `role-presets.ts` byte-equal presets; config-driven `buildRoleBrief`; `spawnMember` prompt+model resolution; spawner `safeToken` model | FR-004 |
| `buildRoleRoster`; `effectiveRole` task tagging; roster spawn; `claimOneReadyTask` role match; `slotForRoleKey` | FR-005 |
| Plugin `listRoles`/`listModels`/`upsertRole`/`deleteRole` RPCs + `RoleDef`; `SettingsView`/`RoleEditor`/`AddRoleForm`/`ModelInput` | FR-006 |

## Testing strategy

- **Unit** `tests/unit/role-presets.test.ts`: the three presets exist with the
  right kinds and byte-equal prompts/default tags.
- **Unit** `tests/unit/crew-roles.test.ts`: upsert validation — bad model/key
  tokens rejected, `'' → null` model, kind/label rules, built-in kind-change and
  delete rejected, custom-coordinator rejected, tag dedupe.
- **Unit** `tests/unit/role-briefs.test.ts`: `buildRoleBrief` single-pass
  interpolation; built-in preset → pre-006 output; literal brief insertion.
- **Integration** `tests/integration/crew.roles*.test.ts`: seeding on first read;
  CRUD over HTTP; a custom-role plan spawns that role and the task is claimed only
  by it; untagged tasks behave as before; no regression to 001–005.
- **Build/typecheck/lint**: `npm run build`, `npm test`, `npm run lint`, and
  `cd bb-plugin-postbox && npx tsc --noEmit` all green.

## Acceptance (from spec)

- Operator edits a built-in role's prompt + model and adds a custom role from the
  panel; changes persist and take effect on the next run.
- A run whose plan tags a task with a custom role spawns that role and the task is
  claimed only by it; untagged tasks behave exactly as today.
- Built-in presets equal today's briefs, so existing behavior is unchanged until
  edited; the engine suite stays green (no regression to 001–005).
