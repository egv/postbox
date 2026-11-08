# Phase 1 Data Model: Autonomous Crews

This feature introduces **no new persistent entities**. It reuses feature 001's
Crew Run, Crew Member (which already carries `bbThreadId`), Task, Review,
Presence, and Reservation. The new artifacts are behavioral/transient.

## Reused (001) — relevant fields

- **Crew Member**: `id` (= actor id), `crewRunId`, `role`
  (`planner|worker|reviewer`), **`bbThreadId`** (set at spawn — the key to
  identity resolution, D2), `state`.
- **Task / Review / Reservation / Presence**: unchanged; the autonomous agents
  drive their existing state machines via the engine.

## New (transient / behavioral)

- **Role brief**: per-role instruction text delivered in the spawn prompt
  (planner / worker / reviewer), parameterized by `{ runId, workingContextPath,
  brief }` and the reserve-before-edit + checks-before-done rules. Not stored.
- **Agent tool access**: the set of crew tools a spawned agent may call; granted
  via the plugin's agent-tool surface (D1). A capability, not data.
- **Tool call identity**: resolved at call time as `callingThreadId → crewMember
  (by bbThreadId) → member.actor`; transient.

## Additive engine read (only if required by D2)

- `getMemberByThreadId(tenantId, bbThreadId): CrewMember | undefined` — lets the
  plugin's crew tools map a calling thread to its member/actor. Additive,
  read-only; existing 001 operations unchanged (SC-008). (If the plugin can hold
  the thread→member map itself from the start-run response, no engine change is
  needed.)

## Validation / rules (reused)

- A crew tool call is authorized by the member's **role** (planner→submit-plan,
  worker→claim/report, reviewer→review) and tenancy — the engine's existing
  checks (001). A thread that is not a crew member cannot drive a run.
- Workers reserve a path before editing; conflicting reservations are denied by
  the engine (001). Agents stay within the working context.
- The review-iteration cap and operator pause/cancel bound the run (001).
