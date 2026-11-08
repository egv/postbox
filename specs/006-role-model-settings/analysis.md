# Analysis 006 — Crew Roles & Models (cross-artifact consistency gate)

Spec: [spec.md](./spec.md) · Plan: [plan.md](./plan.md) · Tasks: [tasks.md](./tasks.md)

Non-destructive consistency analysis of spec ↔ plan ↔ tasks ↔ **shipped code &
tests** against FR-001..FR-006. No implementation code, tests, or behavior were
changed to produce this report.

> Scope note: the `tags` field on roles is feature **007**'s addition. plan.md
> and tasks.md both flag it explicitly as a 007 rider on the 006 surface; it is
> therefore **not** counted as 006 scope creep in this analysis.

## FR coverage table (FR → code location → task → status)

| FR | Code location (verified) | Task | Status |
| --- | --- | --- | --- |
| **FR-001** Role config entity | `src/domain/types.ts:88` `RoleKind = coordinator\|worker\|reviewer`, `:96` `RoleDefinition`, `:118` `BUILTIN_ROLE_KEYS` (planner→coordinator, worker→worker, reviewer→reviewer) | T1 | ✅ |
| **FR-002** Persistence + CRUD + validation | `src/store/sqlite/schema.ts:73` `crew_role` table (PK `(tenant_id,key)`, `kind` CHECK, nullable `model`); `src/store/store.ts:118–121` 4 methods; `src/services/crew-roles.ts:55` `upsert` + `:85` `delete`; routes `src/http/routes/crew.ts:37` GET, `:43` PUT `/:key`, `:60` DELETE; contracts `src/contracts/crew.ts:76,83,99,109` | T2,T3,T6,T9 | ✅ |
| **FR-003** Available models | `src/http/routes/models.ts` `GET /models`; `src/contracts/models.ts:4` `ModelsResponseSchema`; `src/config/config.ts:9` `DEFAULT_MODELS`, `:50` `modelsFromEnv`, `:84` `models: modelsFromEnv(env.POSTBOX_MODELS)` | T2,T9 | ✅ |
| **FR-004** Spawn uses the config | `src/services/role-presets.ts` presets; `src/services/role-briefs.ts` config-driven `buildRoleBrief`; `src/services/crew.ts` `spawnMember` reads `crewRoles.get`, model `override ?? roleDef.model ?? undefined`; `src/services/spawner.ts:78` `safeToken(request.model, 'model')` | T4,T5,T7 | ✅ |
| **FR-005** Custom roles in orchestration | `src/services/crew.ts:643` `buildRoleRoster` (custom-only), `:247` `effectiveRole`, `:630` `slotForRoleKey`, roster spawn `:212`; store `claimOneReadyTask` `src/store/sqlite/sqlite-store.ts:779` with match `(role IS NULL AND ? = 'worker') OR role = ?` (`:791`) | T8 | ✅ |
| **FR-006** Settings pane | `bb-plugin-postbox/server.ts:64` `RoleDef`, `:103–106` RPCs `listRoles`/`listModels`/`upsertRole`/`deleteRole`; `bb-plugin-postbox/app.tsx:987` `SettingsView`, `:755` `RoleEditor`, `:864` `AddRoleForm`, `:641` `ModelInput`, `:655` `useRolesAndModels` (load-once) | T11,T12 | ✅ |

## Consistency findings

- **FR-001 entity is exact.** `RoleDefinition` carries `{ key, label, kind,
  description, prompt, model }` (plus 007's `tags`); `BUILTIN_ROLE_KEYS` maps the
  three built-ins to the kinds the spec states and is used to gate deletion and
  kind-changes. Consistent with spec and plan.
- **FR-002 validation invariants all present** (`crew-roles.ts:55–96`):
  `safeToken(key)`; `model === '' → null` then `safeToken(model)` when non-null;
  `kind ∈ VALID_KINDS`; non-empty `label`; built-in may not change `kind`
  (`FORBIDDEN`); custom may not be `coordinator` (`INVALID_BODY`); `delete`
  rejects built-in (`FORBIDDEN`) and unknown (`NOT_FOUND`). These match plan.md §
  "CRUD contracts + validation" one-for-one. The `crew_role` schema CHECK and
  `(tenant_id, key)` PK match the plan. `tests/unit/crew-roles.test.ts` exercises
  these rules.
- **Seeding is two-layered as documented.** `seedBuiltinRoles(DEFAULT_TENANT)`
  runs at open via `INSERT OR IGNORE`
  (`sqlite-store.ts:343,345`), and `CrewRolesService.ensureSeeded` runs on every
  read/upsert (`crew-roles.ts:38,44,56,96`) to backfill a never-seen tenant —
  exactly plan.md's "deliberately redundant" strategy. The `tags` additive
  migration guard is a 007 concern (flagged).
- **FR-003 model source resolution matches.** `modelsFromEnv` splits on OS path
  delimiter and commas, trims, dedupes, and falls back to `DEFAULT_MODELS`
  (`claude-opus-4-8`, `claude-sonnet-4-6`, `claude-haiku-4-5`) when unset/empty.
  `/models` is a suggestion list; free-typed models still pass through `safeToken`
  elsewhere. Consistent.
- **CONSTRAINT "built-in presets byte-equal to today's briefs" — PROVEN.**
  `tests/unit/role-presets.test.ts` defines a `legacyBrief(role, p)` reconstruction
  and asserts `expect(buildRoleBrief({ prompt: promptFor(key), roleRoster: '',
  ...p })).toBe(legacyBrief(role, p))` for each built-in (`:82–83`). This is a
  `toBe` (strict string) equality test, so the spec/plan claim "Built-in behavior
  is unchanged when presets are untouched" is backed by a real assertion, not
  prose. `tests/unit/role-briefs.test.ts` additionally covers single-pass
  interpolation (brief inserted literally, never re-expanded).
- **CONSTRAINT "no engine tag/role scoring — routing is exact-key" — PROVEN.**
  `claimOneReadyTask` (`sqlite-store.ts:779`) claims a `ready` task with the SQL
  predicate `(role IS NULL AND ? = 'worker') OR role = ?` (`:791`, bound to
  `roleKey` twice at `:794`). This is a literal exact-key match: a built-in worker
  (`role='worker'`) claims untagged tasks, a custom-role worker claims only tasks
  whose `role` equals its key. There is **no ranking, similarity, or tag-scoring
  logic** anywhere in the claim path — matching plan.md FR-005's explicit "No
  engine scoring/matching of tags" claim. `buildRoleRoster` lists custom roles
  only, returning `''` for a built-in-only tenant so the planner brief stays
  byte-equal and orchestration is dormant until a custom role exists; `effectiveRole`
  collapses `'worker'`/unknown/non-worker tags to a plain untagged task
  (backward compatible).
- **FR-006 plugin surface complete.** `RoleDef` type, the four RPCs forwarding to
  the engine with the credential injected server-side, and the `SettingsView` /
  `RoleEditor` / `AddRoleForm` / `ModelInput` / `useRolesAndModels` (load-once, no
  polling) components all exist at the cited lines. Opened from the run list gear,
  not a separate nav panel — matching the plan.
- **No 006 scope over-reach.** The only cross-feature element is `tags`, which
  both docs correctly attribute to 007. All other surface maps to an FR.
- **File paths all resolve.** Every path cited in plan.md and tasks.md exists
  (`crew-roles.ts`, `role-presets.ts`, `role-briefs.ts`, `models.ts`,
  `contracts/models.ts`, and all tests: `role-presets.test.ts`,
  `crew-roles.test.ts`, `role-briefs.test.ts`, `crew.roles.test.ts`,
  `crew.roles.sqlite.test.ts`).

## Verdict

**PASS.** FR-001 through FR-006 are each implemented at the cited locations and
covered by unit/integration tests. The two explicit, high-risk constraints —
built-in presets **byte-equal** to the pre-006 briefs, and **exact-key** role
routing with no tag scoring — are each proven directly (a `toBe` preset test and
the literal `(role IS NULL AND ?='worker') OR role=?` claim SQL). plan.md and
tasks.md accurately describe the shipped build graph; the `tags` field is
correctly disclosed as a 007 addition rather than silent 006 scope creep. No
gaps.
