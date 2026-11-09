# Feature 011 — Self-healing crew roster (re-spawn idle-reaped role members)

## Problem

bb agents are turn-based: a member with nothing to do schedules a wakeup and
goes idle. On a long run, an idle reviewer/analyzer/verifier misses heartbeats
and the liveness reaper marks it `dead` (~10 min). Then:

- **Reviewers never recover.** Reviewer-kind members are spawned once at
  `submitPlan` and act on *completed* tasks. `scaleWorkers` only re-spawns
  worker-kind roles for *ready* tasks, so a dead reviewer is never replaced — and
  with no reviewer, completed tasks never ship and the run stalls.
- **No re-spawn on death.** `handleActorDead` (the reaper hook) re-queues a dead
  worker's task but triggers no re-spawn, so even worker/analyzer recovery waits
  for the next unrelated transition (or never comes).

This has stalled several real runs; the operator had to nudge dead members or
ship reviews by hand. The crew must self-heal.

## Approach

Generalize the elastic spawn into a single **`healRoster(run)`** that, within the
global cap, ensures every role with pending work has the live members it needs —
and call it at every transition *and* from the reaper. Re-spawn (a fresh agent),
not keep-alive (impossible for turn-based agents).

## Functional requirements

- **FR-001 Heal reviewers.** `healRoster` ensures **≥1 live member per
  reviewer-kind role** whenever at least one task is `completed` and not yet
  shipped (autonomous mode). If the role's only members are `dead`/`finished`, it
  spawns one. Idempotent: never more than one live member per reviewer role.
- **FR-002 Heal workers (keep 009).** For worker-kind roles (built-in `worker` +
  custom worker roles like `analyzer`/`verifier`), keep the 009 behavior: spawn
  up to `min(ready tasks for the role, effective cap) − live` members. This is
  folded into `healRoster`.
- **FR-003 Call it everywhere.** Replace the `scaleWorkers` calls with
  `healRoster` at `submitPlan`, `reportOutcome` (completed), `submitReview`
  (SHIP unblock / NEEDS_WORK requeue), and `resume`.
- **FR-004 Heal from the reaper.** After `handleActorDead` re-queues a dead
  member's in-flight task, it triggers `healRoster` for that run (fire-and-forget;
  must never block or throw into the reaper) so a death immediately re-spawns a
  replacement when there is pending work.
- **FR-005 Bounded + idempotent.** Every spawn respects the global hard cap
  (`POSTBOX_MAX_WORKERS` across all runs, 009 FR-007) and the per-run effective
  cap; healing never exceeds the needed counts (one reviewer per reviewer role,
  `min(ready, cap)` per worker role). A run with a healthy roster spawns nothing.

## Non-goals

- Keep-alive / heartbeat-on-idle (turn-based agents can't; re-spawn instead).
- Changing the reaper's liveness window or the review/decision model.
- Reviving a specific dead agent thread (we spawn a fresh member; the old idle
  thread simply stops).
- Multi-reviewer parallelism (one live reviewer per reviewer role is enough).

## Touch points

- Engine: `src/services/crew.ts` — add `healRoster` (reviewer heal + fold in
  `scaleWorkers`); swap the call sites; make `handleActorDead` trigger a
  fire-and-forget heal (and adjust the `onActorDead` wiring in
  `src/services/container.ts` if it needs to tolerate an async/void heal).
- Tests: `tests/integration/crew.elastic.test.ts` / a new
  `crew.healing.test.ts` — dead reviewer replaced on task completion; dead
  worker/analyzer replaced when its task is ready; reaper-triggered heal;
  idempotent (no duplicate reviewers); global cap respected; healthy roster is a
  no-op; no regression to 001–010.

## Acceptance

- With the reviewer member marked `dead`, reporting a task `completed` results in
  a freshly-spawned live reviewer (and the task gets reviewed) — no operator
  nudge.
- A dead worker/analyzer is replaced the moment its task is `ready` (incl. when
  the reaper re-queues it), within the caps.
- A fully-healthy run spawns no extra members; the global cap is never exceeded.
  Engine suite green (001–010 unaffected).
