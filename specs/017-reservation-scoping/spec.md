# Feature 017 — Scope file reservations to the crew run

## Problem

Held-reservation uniqueness is global per tenant:
`ux_reservation_held ON reservation(tenant_id, path) WHERE state='held'`. Two
crews isolated in **different worktrees** therefore collide on the same
*relative* path even though they edit different files on disk. Live, twice in two
hours (fleetos): the Kris run (worktree `~/dev/fleetos-crew-kris`) holds
`schema.sql`; the Cobranza run (worktree `~/dev/fleetos-crew-cobranza`) is refused
`schema.sql` with `RESERVATION_CONFLICT`, parks its task, and pauses — and vice
versa. Both legitimately add migrations to their own `schema.sql`. This is the
top blocker for running crews in parallel.

Reservations exist to coordinate **members of one crew sharing a checkout**, not
to block two deliberately-isolated crews.

## Functional requirements

- **FR-001 Scope held-reservation uniqueness to the crew run.** The unique index
  becomes `(tenant_id, COALESCE(crew_run_id, ''), path) WHERE state='held'`. Two
  different runs may each hold the same relative path; two holders of the same
  path **within one run** still conflict (members sharing a checkout coordinate).
- **FR-002 Scope the conflict check to match.** `getHeldReservationByPath` takes
  the `crewRunId` and only sees holds in that scope; `ReservationService.reserve`
  passes the reserver's `crewRunId`. A hold in another run's scope does not block.
- **FR-003 Non-crew (bus) reservations stay globally unique per path.** Reservations
  with `crew_run_id` NULL collapse to one shared scope via `COALESCE('')`, so the
  001 message-bus reservation semantics are unchanged (SQLite would otherwise treat
  each NULL as distinct and lose uniqueness).
- **FR-004 Migrate existing DBs.** Older DBs created the index on `(tenant_id,
  path)`; on open, if the stored index SQL lacks `COALESCE`, drop and recreate it
  scoped. Idempotent (runs once).

## Non-goals / follow-ups

- Scoping by `repo_path` instead of `crew_run_id` (would also coordinate two
  *separate runs sharing one checkout*, a rare case; needs `repo_path` on the row).
  `crew_run_id` fits the observed worktree-per-run setup and is already on the row.
- The task-unpark/resume feature (lets a `paused` run resume a `needs_human` task
  instead of relaunching) — the fleetos thread's next priority; separate spec.

## Touch points

- `src/store/sqlite/schema.ts` (index), `src/store/sqlite/sqlite-store.ts`
  (`getHeldReservationByPath` scope + `rescopeHeldReservationIndex` migration),
  `src/store/memory.ts` (scoped lookup), `src/store/store.ts` (signature),
  `src/services/reservations.ts` (pass `crewRunId`).
- Tests: two runs hold the same path; same-run double-hold still conflicts; bus
  reservations stay unique; the sqlite unique index enforces the scope.

## Acceptance

- Two crews in different worktrees each reserve `schema.sql` without conflict; a
  second holder of `schema.sql` in the *same* run is refused.
- A bus (non-crew) reservation of a path still blocks a second bus reservation of
  that path.
- Existing DBs re-scope their index on first open. Engine suite green.
