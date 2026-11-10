# Feature 016 — Crew run robustness (failed task ≠ dead run; reservation release on report)

## Problem

Two orchestration gaps surfaced by the fleetos dogfooding (2026-11-10) once the
liveness fix let members survive real work:

1. **One failed task kills the whole run.** A worker that reports a task `failed`
   — often a *correct* refusal of an over-tight scope/boundary — leaves the task
   `failed` and its dependents `blocked`. `maybeCompleteRun` then sees nothing
   "runnable" and marks the run **`done`** ("0 shipped, 1 failed"), with the
   planner already finished. There is no human path and no retry — the run is
   silently dead. The fleetos crews lost four full relaunches to this.
2. **A reported task's files stay locked.** `reportOutcome` does not release the
   reporting member's file reservations. A worker that fails (or finishes) a task
   keeps holding its files for the rest of the run, so the next worker to touch
   them is refused with `RESERVATION_CONFLICT` and fails in turn (fleetos: a
   worker held ~12 files after failing #2659).

## Functional requirements

- **FR-001 A failed task parks as `needs_human`, not fatal.** A worker `failed`
  report sets the task to **`needs_human`** (a valid task state) rather than
  `failed`, and records why on the timeline. Independent ready tasks keep running.
- **FR-002 A run with parked work pauses, it does not die.** When no task is
  runnable (none `ready`/`claimed`/completed-awaiting-review) **but** one or more
  tasks are `needs_human`, the run transitions to **`paused`** (not `done`), with
  a `needsHuman` summary, and its members are finished to free the global worker
  cap (a paused run is resumable). A run with no parked work and nothing runnable
  still completes `done` exactly as before.
- **FR-003 Release reservations on report.** `reportOutcome` releases the
  reporting member's held reservations (both `completed` and `failed`) — the
  worker is done editing those files; a retry re-reserves. This is in addition to
  the existing release in `finishRunMembers` on cancel/stop/complete.
- **FR-004 Additive and safe.** No change to the happy path (ship → done), the
  review loop, caps, or roles. `needs_human` and `paused` already exist; this only
  routes a failed task to them instead of to a dead run.

## Non-goals (noted follow-ups)

- **Planner auto-re-scope**: waking the planner with the worker's refusal note to
  re-plan the parked task. Valuable (fleetos 016a note) but a bigger protocol;
  deferred. For now a human resumes/re-scopes a `paused` run.
- A task-unpark API (turn a `needs_human` task back to `ready`) — operators drive
  this via guidance/cancel today; a dedicated endpoint is a follow-up.
- Operator override for `DELETE /v1/reservations/:id` (holder-only today) and an
  orphan-reservation sweep — the report-time + end-of-run releases cover the
  observed cases.

## Touch points

- `src/services/crew.ts`: `reportOutcome` (failed → `needs_human`; release the
  member's reservations on report); `maybeCompleteRun` (parked ⇒ `paused`, not
  `done`).
- Tests: a failed task parks + run stays alive while other tasks run; a run with
  only parked work pauses (not done) and frees members; a reported task releases
  its reservations so a successor can reserve the same path.

## Acceptance

- A worker `failed` report on a task with independent siblings: the task is
  `needs_human`, the siblings still run, the run is not `done`.
- A run whose only non-done work is `needs_human`: state `paused`, members
  finished, `needsHuman` surfaced — resumable, not silently dead.
- After any `reportOutcome`, the reporting member holds no reservations; another
  member can reserve the formerly-held path.
- Engine suite green; the ship → done happy path is unchanged.
