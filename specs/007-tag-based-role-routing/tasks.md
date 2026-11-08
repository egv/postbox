# Tasks 007 — Tag-based role routing

Dependency-ordered, FR-referenced. Each task names the files to touch and is
independently reviewable. UI and engine work are separate tasks. IDs match the
`crew_submit_plan` task graph.

> Constitution: no `interface{}`/`any`, no `time.Sleep`, keep it simple, delete
> old code rather than versioning it. No commits/branches/PRs — leave work in the
> checkout for operator review.

## T0 — docs (spec-kit artifacts) · no FR (process)
Write `specs/007-tag-based-role-routing/plan.md` and
`specs/007-tag-based-role-routing/tasks.md` (this file). Ensure they mirror the
task graph and reference the FRs. **Depends on:** —

## T1 — engine: tags on RoleDefinition + contracts · FR-001
Add `tags: string[]` to `RoleDefinition` in `src/domain/types.ts` (godoc the
field: safe-token slugs, deduped). Add `tags: Type.Array(Type.String())` to
`RoleDefinitionSchema` and `RoleUpsertSchema` in `src/contracts/crew.ts`; mirror
in `src/contracts/openapi.ts` if role schemas are declared there.
**Depends on:** T0

## T2 — engine: preset default tags · FR-001
In `src/services/role-presets.ts` give built-ins default tags **without changing
any prompt**: `worker → ["implementation"]`, `reviewer → ["review"]`,
`planner → []`. Update `tests/unit/role-presets.test.ts` expectations.
**Depends on:** T0

## T3 — store: crew_role.tags column + mapping + migration · FR-001
In `src/store/sqlite/schema.ts` add `tags TEXT NOT NULL DEFAULT '[]'` to
`crew_role`. In `src/store/sqlite/sqlite-store.ts`: extend `CrewRoleRow`,
`toRoleDefinition` (JSON-parse tags), `upsertRoleDefinition`/`seedBuiltinRoles`
(JSON-stringify tags), and add the additive `ALTER TABLE crew_role ADD COLUMN
tags ...` guard in `migrate()`. In `src/store/memory.ts` carry `tags` on the
in-memory role. **Depends on:** T1, T2

## T4 — store: drop crew_member.role CHECK (table rebuild) · FR-003
In `src/store/sqlite/schema.ts` change `crew_member.role` to open
`role TEXT NOT NULL` (remove the `CHECK (role IN (...))`). In
`SqliteStore.migrate()` add the idempotent **table-rebuild** migration
(detect old CHECK in `sqlite_master.sql`, create `crew_member_new` without the
CHECK, copy rows, drop + rename) inside a transaction. **Depends on:** T3

## T5 — engine: validate & persist tags (CRUD) · FR-001
In `src/services/crew-roles.ts` `upsert`: validate each tag with
`safeToken(tag, 'tag')`, dedupe order-preserving, persist. Reject non-array /
bad-slug tags with `INVALID_BODY`. Add cases to `tests/unit/crew-roles.test.ts`.
**Depends on:** T3

## T6 — engine: roster lists tags; planner picks by judgment · FR-002, FR-005
In `src/services/crew.ts` `buildRoleRoster`, render each **custom** worker/
reviewer role as `- {key} ({kind}) — tags: [...] — {description}` and reword the
instruction so the planner sets `task.role` to the **best-fit** role by judgment
over tags+descriptions, or omits it for the default worker. Keep the empty-roster
return (`''`) for built-in-only runs (byte-equal brief). Add **no** scoring/
matching logic (FR-005). **Depends on:** T5

## T7 — plugin: tags in role payload · FR-001
In `bb-plugin-postbox/server.ts` add `tags: string[]` to the `RoleDef` type and
`tags` to the `roleUpsertInput` zod schema; forward it unchanged to the engine
role RPCs. **Depends on:** T1

## T8 — plugin: Settings tag chips editor · FR-004
In `bb-plugin-postbox/app.tsx` `RoleEditor`, add a tag chips editor (removable
chips + add-tag input, trim/safe-slug/dedupe client-side) beside label/
description/prompt/model, and include `tags` in the `upsertRole` RPC body. Works
for built-in and custom roles. **Depends on:** T7

## T9 — tests: CRUD, roster, custom-role spawn/claim, e2e · FR-001..FR-005
Add/extend tests: tags CRUD + validation; roster lists tags for **custom** roles
only (built-in-only ⇒ empty, byte-equal brief); **custom-role member spawn +
claim on the sqlite store** (the CHECK fix — `tests/integration/crew.roles.test.ts`
or a new sqlite-backed test); an **end-to-end** run whose plan assigns a custom
worker role reaches `done`; no regression to 001–006.
**Depends on:** T4, T5, T6, T8

## T10 — ANALYZE / VERIFY · FR-005 + acceptance
Check spec↔plan↔tasks↔code consistency (every FR implemented, no scope creep),
and grep the engine to prove **no hard-coded tag scoring/matching** (FR-005).
Run and confirm all green: `npm run build`, `npm test`, `npm run lint`, and
`cd bb-plugin-postbox && npx tsc --noEmit`. Verify a custom-role run works
end-to-end on the sqlite store. **Depends on:** T1, T2, T3, T4, T5, T6, T7, T8, T9
