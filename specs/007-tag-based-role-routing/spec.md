# Feature 007 — Tag-based role routing (the real orchestration)

## Problem

Feature 006 ships editable roles (prompt + model + description), but the
task→role orchestration is **dormant**: it uses rigid exact-key matching and
has a sqlite `CHECK` that rejects custom role keys, so custom roles can be
*defined* but not actually *used* in a run. We want roles to carry **tags**, and
the **orchestrator (planner) to pick the best-fit role for each task by judgment**
over those tags + descriptions — with **nothing hard-coded** in the engine.

## Approach (decided)

- Roles gain **tags**. The planner is handed the roster (each role's key, tags,
  description) and **chooses** which role should do each task, reasoning over the
  tags/descriptions against what the task needs. Tasks carry **no** required-tags.
- The engine contains **no capability-matching logic**: it only exposes the
  roster to the planner, spawns the roles the plan actually uses (+ reviewers),
  and routes each task to the role the planner assigned (the `task.role`
  delivery built in 006). This completes 006's dormant orchestration the
  tag-based way rather than stripping it.

## Functional requirements

- **FR-001 Role tags.** `RoleDefinition` gains `tags: string[]` (safe-token
  slugs, deduped). Persisted in `crew_role` (a `tags` TEXT/JSON column), returned
  by `GET /crew/roles`, settable via `PUT /crew/roles/:key`. Built-in presets get
  sensible defaults (e.g. worker → `["implementation"]`, reviewer →
  `["review"]`, or empty) without changing their prompts. Migration adds the
  column to existing DBs.
- **FR-002 Roster with tags to the planner.** The planner's `{roleRoster}` block
  lists each **custom** worker/reviewer role as `key — tags — description` and
  instructs the planner to set each task's `role` to the **best-fit** role by
  judgment, or omit it for the default `worker`. Built-in-only runs still render
  an empty roster (byte-equal planner brief — unchanged until custom roles exist).
- **FR-003 Custom-role execution works.** Replace the `crew_member.role` `CHECK
  (role IN ('planner','worker','reviewer'))` with an open `TEXT` (role validity
  is enforced by the role config, not the schema), with a migration that
  rebuilds the table for existing DBs. A run whose plan assigns a custom worker
  role spawns that role (its prompt + pinned model) and routes its tasks to it;
  untagged tasks stay plain `worker` (backward compatible). This is the bug that
  kept 006's orchestration dormant.
- **FR-004 Settings: location + edit tags.** Settings must live **inside the main
  Postbox nav panel**, NOT as a separate nav panel — remove the standalone
  "Postbox Settings" `app.slots.navPanel` added in 006 (it adds a second sidebar
  icon, which is clutter). Instead, add a **gear icon button in the Postbox panel
  header** (where the Inbox tab used to be) that opens an inline Settings view
  within the same panel (with a back affordance to the run list). In that view,
  the role editor edits a role's **tags** (add/remove tag chips) alongside
  label/description/prompt/model, for built-in and custom roles. Writes go
  through the existing role RPC (no new sidebar surface).
- **FR-005 No hard-coded matching.** The engine MUST NOT score, embed, or
  keyword-match tags to tasks; all role selection is the planner's. The engine's
  only role-aware behavior is delivering a task to the role the planner named and
  spawning the needed roster (as in 006).

## Non-goals

- Semantic / embedding-based tag matching (selection is LLM judgment in the
  planner prompt).
- Task-level required-tags or a task tags field.
- Auto-suggesting tags, tag taxonomies, or tag validation beyond safe slugs.

## Touch points

- Engine: `src/domain/types.ts` (`RoleDefinition.tags`), `src/services/role-presets.ts`
  (default tags), `src/store/*` (`crew_role.tags` column + migration; drop the
  `crew_member.role` CHECK via table rebuild + migration), `src/services/crew-roles.ts`
  (validate/persist tags), `src/services/crew.ts` (`buildRoleRoster` includes
  tags; keep custom-only filter), `src/contracts/crew.ts` (role contract + tags).
- Plugin: `bb-plugin-postbox/server.ts` (tags in the role payload),
  `bb-plugin-postbox/app.tsx` (tag chips editor in Settings).
- Tests: tags CRUD + validation, roster lists tags for custom roles only,
  **custom-role member spawn + claim works on the sqlite store** (the CHECK fix),
  an end-to-end custom-role run reaches done, no regression to 001–006.

## Acceptance

- Operator adds a custom role (e.g. `security-reviewer`, tags `["security"]`) in
  Settings; a run whose planner assigns a task to it spawns that agent and the
  task is claimed only by it, completing to `done` — on the real sqlite DB.
- Built-in-only runs are unchanged (byte-equal planner brief, same behavior).
- No engine code scores/matches tags; selection is entirely the planner's.
  Engine suite green (no regression to 001–006).
