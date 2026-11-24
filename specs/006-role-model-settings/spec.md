# Feature 006 — Crew Roles & Models (configurable roles, prompts, models)

## Problem

Crew roles are hard-coded: planner / worker / reviewer, each with a fixed prompt
(`src/services/role-briefs.ts`) and a model only settable per-run via the start
request. There is no way to see or edit the role prompts, pin a model per role,
or add new roles that the orchestrator can draw on. The operator needs a place to
manage this.

## Goals

- See and edit the prompt each role uses.
- Pin a model per role (chosen from the available models).
- Ship sensible presets for the built-in roles (planner / worker / reviewer).
- Define **custom roles** (key + description + prompt + model) that the planner
  can assign work to, so a run can include e.g. a "security-reviewer" or
  "doc-writer" beyond the three built-ins.

## Functional requirements

- **FR-001 Role config entity.** A per-tenant set of **role definitions**, each
  `{ key, label, kind, description, prompt, model }` where `kind` ∈
  `coordinator | worker | reviewer` (the orchestration behavior the role plugs
  into) and `key` is a safe slug. Built-ins (planner=coordinator,
  worker=worker, reviewer=reviewer) are seeded from the current briefs and are
  editable but not deletable; custom roles are `worker`- or `reviewer`-kind.
- **FR-002 Persistence + CRUD.** Store role definitions in the engine
  (`crew_role` table + store methods). Endpoints: `GET /crew/roles`,
  `PUT /crew/roles/:key` (upsert prompt/model/description/label),
  `DELETE /crew/roles/:key` (custom only). Validate `model` with the existing
  safe-token rule; reject editing `kind`/`key` of a built-in.
- **FR-003 Available models.** Expose the models the operator can pick from via
  `GET /models` (served from a configured list — `POSTBOX_MODELS`, OS-path or
  comma separated — falling back to a small curated default). The settings UI
  offers these as suggestions; a free-typed model is still accepted if it passes
  the safe-token check.
- **FR-004 Spawn uses the config.** `buildRoleBrief` and the spawner read the
  role definition for the run: the role's `prompt` (with the run/brief/context
  interpolated) is the agent's brief, and the role's `model` is used when the
  run didn't override it. Built-in behavior is unchanged when presets are
  untouched (the seeded prompts equal today's briefs).
- **FR-005 Custom roles in orchestration.** The planner's brief lists the
  available roles (key + description) so the planner can tag each task with a
  `role` (default `worker`). The engine spawns the configured roster for a run
  (every reviewer-kind + the requested worker-kind roles) and a worker only
  claims tasks whose `role` matches its own (reviewers still review any
  completed task). A task with no `role` is a plain `worker` task — fully
  backward compatible.
- **FR-006 Settings pane.** A plugin settings surface (its own nav panel or a
  tab) lists roles; for each you can edit label/description/prompt (textarea) and
  pick a model (dropdown of `GET /models` + free text); add a custom role; delete
  a custom role. Writes go through the plugin server RPC (credential stays
  server-side, as for the panel).

## Non-goals

- Per-user model billing / quotas.
- A visual prompt "playground" or prompt versioning/history.
- Changing the review decision model (SHIP / NEEDS_WORK / MAJOR_RETHINK).

## Touch points

- Engine: `src/domain/types.ts` (RoleDefinition), `src/store/*` (crew_role CRUD +
  seeding), `src/services/crew-roles.ts` (new service), `src/services/role-briefs.ts`
  (read from config), `src/services/spawner.ts` (per-role model), `src/services/crew.ts`
  (roster spawn + task.role matching), `src/http/routes/crew.ts` + a `/models` route,
  `src/config/config.ts` (POSTBOX_MODELS). Tests for CRUD, seeding, and
  role-matched claiming.
- Plugin: `bb-plugin-postbox/server.ts` (role + model RPCs), a Settings surface
  in `bb-plugin-postbox/app.tsx` (or a new component).

## Acceptance

- Operator can edit a built-in role's prompt + model and add a custom role from
  the panel; changes persist and take effect on the next run.
- A run whose plan tags a task with a custom role spawns that role and the task
  is claimed only by that role; untagged tasks behave exactly as today.
- Built-in presets equal today's briefs, so existing behavior is unchanged until
  edited. Engine suite stays green (SC: no regression to 001–005).

## Open decisions (confirm during planning)

- **Model list source.** v1 uses a configured/curated list + free text (above).
  If bb can enumerate provider models to the engine host, a later revision can
  populate `/models` from it.
- **Custom-role depth.** v1 treats custom roles as worker-/reviewer-kind variants
  with their own prompt+model (no new orchestration primitives). Richer role
  types (e.g. a planner-advisor) are out of scope for v1.

## Feature031 settings preservation

The project panel carries loaded provider and reasoningLevel pins through its row projection and SDK parser on cap-only saves. Explicit pins matching global values and explicit clears remain represented in the file. The config service resolves kind-less overlays against current tenant roles before writing; an invalid new custom role cannot replace a readable config. This changes no execution/review authority.
