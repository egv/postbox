# 016 — Tasks

Hand-built during a coordinated maintenance window (all crews paused via the
fleetos thread). Engine substrate the crew can't build while it's the thing
being fixed.

- [x] **T1** FR-001 — `reportOutcome`: a worker `failed` report parks the task as
  `needs_human` (not `failed`); timeline says "needs a human".
- [x] **T2** FR-003 — `reportOutcome` releases the reporting member's held
  reservations (completed and failed), so a retry isn't blocked (fleetos #2659).
- [x] **T3** FR-002 — `maybeCompleteRun`: when nothing is runnable but a task is
  `needs_human`, transition to `paused` (resumable) with a `needsHuman` summary +
  `run_paused` activity, finishing members to free the cap — instead of a silent
  `done`. Blocked-only runs still complete `done` (unchanged).
- [x] **T4** Tests — failed task parks + run stays alive for siblings; only-parked
  work pauses (not done) and frees members; a reported task releases its
  reservations so a successor can reserve the path.
- [x] **T5** Gate + deploy — 188 tests, lint, typecheck green; re-vendor + rebuild
  + reinstall during the paused window; engine healthy.

## Deferred (noted in spec Non-goals)

- [ ] Planner auto-re-scope: wake the planner with the worker's refusal note to
  re-plan a parked task (fleetos 016a note).
- [ ] Task-unpark API (needs_human → ready) for clean resume.
- [ ] Operator override for `DELETE /v1/reservations/:id` + orphan sweep.
