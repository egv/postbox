# 058 implementation tasks

- [x] T1 — Cover mixed audiences, deferral expiry, exhaustion, rearm, stale attempts, terminal work, planning and effective change requests with regression tests (AC1–4).
- [x] T2 — Derive bounded safe attention indicators and counts for Now, Board and status; preserve lifecycle and authorization (AC1–4).
- [x] T3 — Update BB console, standalone console and redacted projection; test rendering and privacy (AC5).
- [x] T4 — Verify builds, typechecks, formatting, focused regressions and projection on an isolated database copy. Do not send wakes or change live crews.

## Verification

- `tests/mission-control-attention-058.test.ts` initially reproduced all four projection failures, then passed all six cases after implementation and added edge coverage.
- 274 tests across 13 focused files plus five Feature 053 performance tests passed. Both TypeScript projects, `npm run lint`, `npm run build:plugin-engine` and `bb plugin build bb-plugin-postbox` passed.
- Disposable SQLite snapshot, 2026-12-17 15:21 UTC: Now and Board agreed. No author summons; #156 overdue, #166 and #169 deferred with distinct UTC expiries. One run counted in each of Overdue and Deferred. No live engine restart or delivery service involved.
