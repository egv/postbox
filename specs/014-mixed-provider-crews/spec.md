# Feature 014 — Mixed-provider crews (per-role `provider`)

## Problem

A crew member is spawned with `bb thread spawn --model <x>` and **no**
`--provider`, so bb resolves the project's *remembered* provider for every
member. That makes a mixed-provider crew impossible: in fleetos (remembered
provider `claude-code`) a worker meant for codex — `--model gpt-6.1-terra`,
`codex:gpt-6.1-terra`, `codex/gpt-6.1-terra` — all land on claude-code and the
thread errors. The supported way to cross providers is
`bb thread spawn --provider codex --model gpt-6.1-terra`, which the engine never
emits.

The goal crew that is blocked today: coordinator + reviewer on `claude-code`
(Fable), 6 workers on `codex` (`gpt-6.1-terra`).

## Functional requirements

- **FR-001 Per-role provider.** A role may carry an optional `provider` — a bb
  provider id (e.g. `codex`, `claude-code`). Undefined means "use bb's remembered
  provider" (today's behavior, byte-for-byte). It is set per role via
  `.postbox/crew.yaml` (feature 010), with the same patch semantics as `model`
  (absent/empty clears → default).
- **FR-002 Pass it to the spawner.** When a role resolves to a spawn, the engine
  emits `bb thread spawn --provider <provider>` alongside `--model` /
  `--reasoning-level`. The value is validated as a safe token (no flag/argv
  injection), mirroring the existing model/reasoning plumbing.
- **FR-003 Plumbing parity.** `provider` rides the exact path `reasoningLevel`
  took (feature add just before this): `RoleDefinition` + `RolePatch`
  (`src/domain/types.ts`), `SpawnRequest` + argv (`src/services/spawner.ts`), the
  crew.yaml contract + `validatePatch` (`src/contracts/crew.ts`,
  `src/services/project-config.ts`), and the role→spawn resolution in
  `src/services/crew.ts`. File-config only — **no DB migration** (it is merged
  onto the role at run start, like the other 010 patch fields).
- **FR-004 Documented.** The `postbox-crew` skill documents `provider` and shows a
  mixed-provider example (coordinator/reviewer on claude-code, workers on codex).

## Non-goals

- A per-role provider in the DB-backed global roles / Settings UI (file-config
  only, consistent with `reasoningLevel`). The UI can follow later.
- Validating that a `provider`/`model` pair actually exists — bb rejects a bad
  pair at spawn; the engine only guarantees the flags are passed and safe.
- Any change to isolation, caps, or the crew lifecycle.

## Touch points

- `src/domain/types.ts` — `provider?: string` on `RoleDefinition` + `RolePatch`.
- `src/services/spawner.ts` — `SpawnRequest.provider` + `['--provider', safeToken(..)]`.
- `src/services/project-config.ts` — `validateProvider`, `validatePatch`, both
  merge paths (`applyPatch` / `roleFromPatch`).
- `src/contracts/crew.ts` — `provider` in `RoleDefinitionSchema` + `RolePatchSchema`.
- `src/services/crew.ts` — pass `provider: roleDef.provider` into the spawn call.
- `bb-plugin-postbox/skills/postbox-crew/SKILL.md` — doc + example.
- Tests: `tests/unit/project-config.test.ts` (merge carries provider; a role
  without one stays undefined).

## Acceptance

- A `.postbox/crew.yaml` role with `provider: codex` + `model: gpt-6.1-terra`
  spawns that member on the codex provider and it reaches a running state.
- Roles with no `provider` behave exactly as before (remembered provider).
- Engine suite green; `provider` round-trips through the config endpoint.

## Consultation lineage boundary (031)

Distinct BB provider registrations do not establish model-family or serving-vendor
independence. SDK `family` is grouping metadata. Feature031 keeps advisor profiles
separate from executable crew roles and reports unknown lineage honestly. Its
current SDK pin supports preparation only; execution fails closed until an
independently reviewed read-only adapter and actual route provenance exist.
