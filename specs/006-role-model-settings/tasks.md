# Tasks 006 — Crew Roles & Models (configurable roles, prompts, models)

Dependency-ordered, FR-referenced, reconstructed from the shipped code. Each task
names the files it touched and is independently reviewable. Engine work precedes
plugin work; UI and engine are separate units.

> Constitution: no `interface{}`/`any`, no `time.Sleep`, keep it simple, delete
> old code rather than versioning it. No commits/branches/PRs — leave work in the
> checkout for operator review.
>
> Note: the `tags` field on roles is feature 007's addition; it rides on the 006
> role surface and is called out where it does.

## T0 — docs (spec-kit artifacts) · no FR (process)
Write `specs/006-role-model-settings/plan.md` and
`specs/006-role-model-settings/tasks.md` (this file), reverse-engineered from the
shipped code so they mirror the real build graph and reference the FRs.
**Depends on:** —

## T1 — engine: `RoleDefinition` domain type · FR-001
In `src/domain/types.ts` add `RoleKind = 'coordinator' | 'worker' | 'reviewer'`,
the `RoleDefinition` interface (`key, label, kind, description, prompt,
model: string | null`), and `BUILTIN_ROLE_KEYS` mapping the three built-in keys
to their kinds (non-deletable). **Depends on:** T0

## T2 — engine: role contracts · FR-002, FR-003
In `src/contracts/crew.ts` add `RoleKindSchema`, `RoleDefinitionSchema`,
`RolesResponseSchema`, and `RoleUpsertSchema` (label `minLength: 1`,
`model: string | null`). In `src/contracts/models.ts` add `ModelsResponseSchema`
(`{ models: string[] }`). **Depends on:** T1

## T3 — store: `crew_role` table, CRUD, seeding · FR-002
In `src/store/sqlite/schema.ts` add the `crew_role` table (PK `(tenant_id,key)`,
`kind` CHECK, nullable `model`). In `src/store/store.ts` add the four role
methods to the `Store` interface. Implement them in
`src/store/sqlite/sqlite-store.ts` (`CrewRoleRow`, `toRoleDefinition`, upsert,
`seedBuiltinRoles` via `INSERT OR IGNORE` at open) and in `src/store/memory.ts`.
**Depends on:** T1

## T4 — engine: built-in presets (byte-equal briefs) · FR-004
In `src/services/role-presets.ts` define `BUILTIN_ROLE_PRESETS` — planner
(coordinator), worker, reviewer — from a shared `COMMON_PREFIX` + per-role
suffixes using `{crewRunId}`/`{workingContextPath}`/`{brief}`/`{roleRoster}`
placeholders, authored byte-for-byte equal to the pre-006 `buildRoleBrief`
output. Cover kinds + prompts in `tests/unit/role-presets.test.ts`.
**Depends on:** T1

## T5 — engine: config-driven `buildRoleBrief` · FR-004
Rewrite `src/services/role-briefs.ts` so `buildRoleBrief` takes the stored
`prompt` template (+ run placeholders incl. `roleRoster`) and interpolates in a
single pass (brief inserted literally, never re-expanded). Delete the old
hard-coded brief text. Add `tests/unit/role-briefs.test.ts` (single-pass,
preset → pre-006 output). **Depends on:** T4

## T6 — engine: `CrewRolesService` CRUD + validation · FR-002
Add `src/services/crew-roles.ts`: `list`/`get`/`upsert`/`delete` wrapping the
store, `ensureSeeded` inserting any missing preset per tenant, and the invariants
— `safeToken` key/model, `'' → null` model, valid kind, non-empty label, no
built-in kind change, no custom coordinator, delete rejects built-in/unknown.
Add `tests/unit/crew-roles.test.ts`. **Depends on:** T2, T3, T4

## T7 — engine: spawn uses the config · FR-004
In `src/services/spawner.ts` take the role `promptTemplate` + optional `model`,
validate the model with `safeToken`, and build the brief via `buildRoleBrief`. In
`src/services/crew.ts` `spawnMember`, read the role via `crewRoles.get` and
resolve model as `override ?? roleDef.model ?? undefined` and template as
`roleDef.prompt`. **Depends on:** T5, T6

## T8 — engine: roster spawn + role-matched claiming · FR-005
In `src/services/crew.ts`: `buildRoleRoster` (custom worker/reviewer roles only,
`''` for built-in-only → planner brief byte-equal) fed into the planner's
`{roleRoster}`; `effectiveRole` keeps only known custom-worker task tags;
roster spawn after plan accept (built-in worker pool + requested custom workers +
reviewer-kind roles, per-role model); `slotForRoleKey` for wake/claim. In the
store add `claimOneReadyTask(runId, actorId, roleKey, now)` with the
`(role IS NULL AND roleKey='worker') OR role=roleKey` match, and wire `claimTask`
to pass the member's role key. **Depends on:** T7

## T9 — engine: `/models` + `/crew/roles` routes + config · FR-002, FR-003
Add `src/http/routes/models.ts` (`GET /models` → `config.models`) and the
`/crew/roles` routes in `src/http/routes/crew.ts` (`GET` list, `PUT /:key` upsert
with `RoleUpsertSchema`, `DELETE /:key`). In `src/config/config.ts` add
`DEFAULT_MODELS`, `models`, and `modelsFromEnv(POSTBOX_MODELS)` (path/comma
split, trim, dedupe, curated fallback). Register both route groups.
**Depends on:** T2, T6, T8

## T10 — engine: role orchestration integration tests · FR-005
Add `tests/integration/crew.roles*.test.ts`: seeding on first read; CRUD over
HTTP; a custom-role plan spawns that role and the task is claimed only by it;
untagged tasks behave as before; no regression to 001–005. **Depends on:** T9

## T11 — plugin: role + model RPCs · FR-006
In `bb-plugin-postbox/server.ts` add the `RoleDef` type and the
`listRoles`/`listModels`/`upsertRole`/`deleteRole` RPCs (`roleUpsertInput` zod
schema mirroring `RoleUpsertSchema`), each forwarding to the engine with the
credential injected server-side. **Depends on:** T2, T9

## T12 — plugin: Settings surface · FR-006
In `bb-plugin-postbox/app.tsx` add `SettingsView` (opened from the run list's
gear), `useRolesAndModels` (load-once, no polling), `RoleEditor`
(label/description/prompt textarea + `ModelInput` free-text backed by a
`<datalist>` of `/models`, delete for custom roles), and `AddRoleForm` for custom
roles — all writing through the plugin RPCs. **Depends on:** T11

## T13 — ANALYZE / VERIFY · FR-001..FR-006 + acceptance
Check spec↔plan↔tasks↔code consistency (every FR shipped, no scope creep),
confirm built-in presets stay byte-equal and no engine tag/role scoring exists,
and run all checks green: `npm run build`, `npm test`, `npm run lint`, and
`cd bb-plugin-postbox && npx tsc --noEmit`. Verify a custom-role run end-to-end.
**Depends on:** T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12
