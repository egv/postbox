# 027 tasks

- [x] T001 Audit pinned sources and supplied offline snapshots; preserve base pins.
- [ ] T002 Independent exact-design review before implementation.
- [ ] T003 P1: both-store causal RED for dead worker + surviving claimed worker.
- [ ] T004 P1: bounded atomic role/availability admission and replacement.
- [ ] T005 P2: idle/spawning reuse, custom roles, per-run/global caps, concurrency,
  pending-await state changes and bounded spawn failure; preserve history/source.
- [ ] T005a Reviewing READY refuses workers; unresolved/non-worker/malformed role
  and injected lookup failure cannot orphan a reservation or block valid roles.
- [ ] T006 Cause audit distinguishes Postbox heartbeat from native observations.
- [ ] T007 Sequential full applicable checks and protected-base preservation.
- [ ] T008 Freeze source/patch and independent exact-candidate OpenAI review.
- [ ] T009 Separate reviewable draft PR and supervisor handoff; runtime HOLD.

T002 gates T003–T005; T007 precedes T008 and final handoff. No new development
crew or real acceptance agent is required or launched for this bounded correction.
