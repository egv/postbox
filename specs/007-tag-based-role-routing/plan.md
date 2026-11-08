# Plan 007 — Tag-based role routing

Spec: [spec.md](./spec.md) · Tasks: [tasks.md](./tasks.md)

## Goal

Complete feature 006's dormant task→role orchestration the **tag-based** way:
roles carry **tags**, the roster (key / tags / description) is handed to the
planner, and the **planner alone** decides which role does each task by judgment.
The engine does **zero** capability matching (FR-005) — it only exposes the
roster, spawns the roster the plan uses, and routes each task to the role the
planner named (the `task.role` delivery already built in 006). The live blocker
— a sqlite `CHECK` on `crew_member.role` that rejects custom role keys — is
removed so custom-role members actually persist and run.

## Approach

Five FRs, each a thin, reviewable change over the existing 006 surface. No new
abstractions; we extend the `RoleDefinition` value object and the two stores,
then surface tags to the planner (engine) and the operator (UI).

### Data-model changes

**`RoleDefinition.tags: string[]`** (new field, `src/domain/types.ts`).
Safe-token slugs (same `safeToken` rule as `key`/`model` in `spawner.ts`),
deduped, order-preserving. Empty array is valid and is the default for the
`planner` preset.

**`crew_role.tags` column** (`src/store/sqlite/schema.ts`). Stored as
`TEXT NOT NULL DEFAULT '[]'` holding a JSON string array (matches how
`task.depends_on` already persists a JSON array). The memory store
(`src/store/memory.ts`) keeps tags on the in-memory `RoleDefinition` directly.

**`crew_member.role` becomes open `TEXT`** (FR-003). Today:
`role TEXT NOT NULL CHECK (role IN ('planner','worker','reviewer'))`. A custom
worker role key (e.g. `security-reviewer`) violates this CHECK, so the member
insert throws and 006's orchestration can never run. We drop the CHECK; role
validity is enforced by the role config (`CrewRolesService`), not the schema.
The fresh-DB `CREATE TABLE` in `schema.ts` loses the CHECK; existing DBs are
fixed by a **table-rebuild migration** (see below).

### Migration strategy

All migrations live in `SqliteStore.migrate()`, which runs once at open before
`seedBuiltinRoles`. It is the established home for additive schema fixes (it
already back-fills `task.role`). Two idempotent steps, guarded by
`PRAGMA table_info(...)` so re-running is a no-op:

1. **`crew_role.tags` (additive).** If `table_info(crew_role)` lacks `tags`,
   `ALTER TABLE crew_role ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'`. Existing
   custom roles default to `[]`; built-in presets get their default tags on the
   next `seedBuiltinRoles`/upsert (seed is `INSERT OR IGNORE`, so already-seeded
   built-ins keep `[]` until edited — acceptable, tags are additive metadata).

2. **Drop `crew_member.role` CHECK (table rebuild).** SQLite cannot `ALTER` a
   column constraint, so we detect the old CHECK (inspect `sqlite_master.sql`
   for `crew_member` containing `CHECK (role IN`) and, inside a transaction with
   `foreign_keys` handling consistent with the rest of the store:
   `CREATE TABLE crew_member_new (... role TEXT NOT NULL ...)` (no role CHECK,
   all other columns/constraints identical) → `INSERT INTO crew_member_new
   SELECT * FROM crew_member` → `DROP TABLE crew_member` → `ALTER TABLE
   crew_member_new RENAME TO crew_member`. Guarded so it only runs when the old
   CHECK is present (idempotent).

No data loss: both steps preserve existing rows. Memory store needs no
migration (it is rebuilt per process).

### Roster to the planner (FR-002)

`CrewService.buildRoleRoster` (`src/services/crew.ts`) already lists **custom**
worker/reviewer roles and returns `''` for built-in-only runs (keeping the
planner brief byte-equal to pre-006). We extend each line to
`- {key} ({kind}) — tags: [t1, t2] — {description}` and adjust the instructional
sentence to tell the planner to pick the **best-fit** role **by judgment** over
the tags + descriptions against what each task needs, or omit `role` for the
default `worker`. The empty-roster path (no custom roles) is unchanged, so
built-in-only runs stay byte-equal.

### No hard-coded matching (FR-005)

The engine MUST NOT score, embed, or keyword-match tags. `buildRoleRoster` only
renders strings; `slotForRoleKey` keeps deriving the orchestration slot from the
role **kind** (not tags); task routing stays the exact-key `task.role` match in
`claimNextTask` (006). The ANALYZE/VERIFY task greps the engine for any
tag-scoring logic as a guard.

### Contracts touched

- `src/contracts/crew.ts`: add `tags: Type.Array(Type.String())` to
  `RoleDefinitionSchema` (GET /crew/roles) and `RoleUpsertSchema`
  (PUT /crew/roles/:key).
- `src/contracts/openapi.ts`: mirror the field if role schemas are inlined there.
- `bb-plugin-postbox/server.ts`: `RoleDef` type + `roleUpsertInput` zod schema
  gain `tags: string[]`; the value is forwarded unchanged to the engine RPC.

### CRUD + validation (FR-001)

`CrewRolesService.upsert` (`src/services/crew-roles.ts`) validates each tag with
`safeToken(tag, 'tag')`, dedupes (order-preserving), and persists via the store.
Built-in preset defaults (`src/services/role-presets.ts`): `worker →
["implementation"]`, `reviewer → ["review"]`, `planner → []`. **No prompt
change** to any preset (built-in brief stays byte-equal).

### Settings UI (FR-004)

`bb-plugin-postbox/app.tsx` `RoleEditor` gains a **tag chips editor** alongside
label/description/prompt/model: render current tags as removable chips, an input
to add a tag (trim + safe-slug, dedupe client-side), include `tags` in the
`upsertRole` RPC body. Works for built-in and custom roles.

## Testing strategy

- Unit: `role-presets` default tags; `crew-roles` tag validation/dedupe +
  reject bad slugs.
- Contract: `tags` present in GET/PUT role schemas.
- Integration: roster lists tags for **custom** roles only (built-in-only ⇒
  empty, byte-equal brief); **custom-role member spawn + claim works on the
  sqlite store** (the CHECK fix); an end-to-end run whose plan assigns a custom
  worker role reaches `done`; no regression to 001–006.

## Acceptance (from spec)

- Operator adds a custom role with tags in Settings; a run whose planner assigns
  a task to it spawns that agent, the task is claimed only by it, and it
  completes to `done` on the real sqlite DB.
- Built-in-only runs are byte-equal / unchanged.
- No engine code scores or matches tags; selection is entirely the planner's.
- `npm run build`, `npm test`, `npm run lint`, and
  `cd bb-plugin-postbox && npx tsc --noEmit` are all green.
