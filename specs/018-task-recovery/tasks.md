# Tasks: 018 task recovery

Prerequisite: 015 complete and reviewed. Test first: run each new test RED before implementation, record command, failing assertion and date below. Never start real crews in tests. Use `export PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH` for every gate (Node 25 SQLite ABI differs).

## Setup

- [X] T001 Read `specs/018-task-recovery/plan.md`, `contracts/api.md`, constitution and 015 design; verify 015 and 017 completion.

## User story 1: Recover in same run (FR-001–004, FR-006)

Independent test: parked prerequisite -> retry -> paused -> resume with replacement members -> fresh attempt SHIP -> dependent unblocked -> run done, in MemoryStore and SQLite.

- [X] T002 [US1] Verify corrected recovery regression tests (see chronology deviation below) in `tests/integration/crew.recovery.test.ts` and `tests/contract/crew.contract.test.ts` for valid recovery, fresh attempt, retained history, guidance, dependency readiness, old-attempt SHIP, current summaries and invalid/cross-tenant/cross-run requests with no mutation; record RED evidence below.
- [X] T003 [US1] Implement atomic recovery and persistence in `src/services/crew.ts`, `src/domain/types.ts`, `src/store/store.ts`, `src/store/memory.ts`, and `src/store/sqlite/sqlite-store.ts`, preserving old rows and reviews.
- [X] T004 [US1] Verify lifecycle coverage against old and new code (see chronology deviation below) in `tests/integration/crew.recovery.test.ts` for replacement worker/reviewer on resume, executing-run scheduling, successful siblings and complete dependent flow; record evidence below.
- [X] T005 [US1] Implement resume roster restoration, scheduling and live summary refresh in `src/services/crew.ts` without changing unused recovery behavior.
- [X] T006 [US1] Add HTTP schema/route and MCP adapter in `src/contracts/crew.ts`, `src/http/routes/crew.ts`, `src/mcp/tools/crew.ts` after RED contract/seam tests in `tests/contract/crew.contract.test.ts`.

## User story 2: Panel recovery (FR-005)

Independent test: parked-task form succeeds and refreshes; error preserves entered guidance and description.

- [X] T007 [US2] Add RED RPC/panel behavior tests in existing `bb-plugin-postbox` test locations or appropriate `tests/` seam tests; record evidence below.
- [X] T008 [US2] Add retry RPC and per-task form in `bb-plugin-postbox/server.ts` and `bb-plugin-postbox/app.tsx`, retaining input on error and reusing Resume.

## Verification

- [X] T009 Run `npm run build`, `npm run test`, `npm run lint`, `npm run typecheck` with Node 24 and `npx tsc --noEmit` in `bb-plugin-postbox`; record outcomes in `specs/018-task-recovery/tasks.md`.

## Dependencies and evidence

015 precedes T001; T002–T006 serialize shared files; T007–T008 follow the contract and may start after T006. T009 follows all. MVP is US1, with panel added by US2. Engine and panel regression evidence follows. Documentation baseline (2026-11-10, Node 24): `npm run build`, `npm run test` (192 tests), `npm run lint`, `npm run typecheck`, and plugin `npx tsc --noEmit` passed. An earlier read-only node_modules symlink required `npm run test -- --no-cache`; dependencies are now a writable local copy and plain test passes. Lint passed when run after Vitest; parallel execution raced with a transient Vitest config file. Feature RED evidence and subsequent gates are recorded below.

Initial retry RED was invalid evidence: the test used an unprefixed URL and omitted authentication; corrected before the green run. FR-007 and rollback RED (2026-11-10): `npx vitest run tests/integration/crew.recovery.test.ts` failed because claim omitted unique review feedback and a thrown activity write left the task mutated.
- [X] T010 [US1] RED regression for NEEDS_WORK feedback on the next claim, unchanged persisted description and review history, and claim adapter parity; implement transient claim context (FR-007).
- [X] T011 [US1] Verify transaction rollback on activity failure in MemoryStore and SQLite; include tasks in MemoryStore transaction snapshots.
- [X] T012 [US1] RED retired-member regression: finished/dead workers cannot claim recovered work; replacement claims it without stale-cap bypass. Validate run eligibility under the same immediate transaction as recovery.

Retired-member RED (2026-11-10): `npx vitest run tests/integration/crew.recovery.test.ts` failed for both finished and dead workers because each could claim the recovered task.

Retired-reviewer RED (2026-11-10): `npx vitest run tests/integration/crew.recovery.test.ts` failed because finished and dead reviewers could SHIP the fresh attempt.

Attempt-gap RED (2026-11-10): `npx vitest run tests/integration/crew.recovery.test.ts` failed because the claim after retry at the review cap omitted the last correction.

Engine verification (2026-11-10, Node 24): `npm test` passed 242 tests; `npm run build`, `npm run lint`, `npm run typecheck`, and plugin `npx tsc --noEmit` passed. The initial recovery RED used an incorrect URL and lacked auth, so it does not establish a valid pre-implementation failure; later lifecycle/validation coverage passed but was added after implementation. Panel and overall final verification remain pending.


Operator regression replay (2026-11-10, Node24): corrected full lifecycle tests
were copied into a separate pre-change HEAD fixture. Both backend cases failed
at the properly authenticated `/v1` retry endpoint with `expected 404 to be 200`;
both passed against the current implementation. See plan.md Complexity Tracking
for the accepted historical TDD deviation. This supplements, rather than changes,
the recorded chronology. Engine work is submitted for independent review; panel
and final combined verification remain pending.

Reviewer feedback RED (2026-11-10): `npx vitest run tests/integration/crew.recovery.test.ts -t 'replacement reviewer status'` failed in MemoryStore and SQLite because status omitted `awaitingReview`; `npx vitest run tests/contract/crew.contract.test.ts` failed because registered retry schema omitted required guidance.

Reviewer rework verification (2026-11-10, Node 24): `npm run build`, `npm test` (245 tests), `npm run lint`, `npm run typecheck`, and plugin `npx tsc --noEmit` passed. The panel work and final combined verification remain pending.

Panel RED (2026-11-10, Node 24): `npx vitest run tests/contract/crew.panel.test.ts` failed both recovery interaction cases because the recovery form component did not exist. The cases exercise submission, refresh, and preserving both inputs on an RPC error.

Panel validation RED (2026-11-10): `npx vitest run tests/contract/crew.panel.test.ts` failed because a whitespace-only revised description was sent as if omitted.

Panel and combined verification (2026-11-10, Node 24): `npm run build`, `npm test` (248 tests), `npm run lint`, `npm run typecheck`, and plugin `npx tsc --noEmit` passed. The panel tests exercise the form's RPC callback, successful refresh, validation, and preserved inputs on error. The installed crew skill now documents recovery and overlap discovery.
