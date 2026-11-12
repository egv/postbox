# Tasks: 015 cross-crew awareness

Scope: FR-001–005 only. Complete before 018 shared-file work. Each implementation slice starts with its tests, run RED before code; record command, failing assertion and date here before implementation. Do not claim RED without observing it. No real crews in tests. Node 24 is required: `export PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH` (Node 25 SQLite ABI differs).

## Setup

- [X] T001 Read `specs/015-cross-crew-awareness/plan.md`, `contracts/api.md` and repository instructions; verify 017 is already present.

## User story 1: Territory and registry (FR-001, FR-002, FR-005)

Independent test: start and update runs, reopen SQLite, list active peers across real linked worktrees with tenant/repository isolation.

- [X] T002 [US1] Cover contract and store behavior in `tests/contract/crew.awareness.http.test.ts`, `tests/contract/crew.awareness.mcp.test.ts` and `tests/integration/crew.awareness.test.ts` for optional territory, invalid inputs, coordinator's exactly-one update, old rows and tenant isolation; record RED evidence below.
- [X] T003 [US1] Implement additive fields and idempotent migration in `src/domain/types.ts`, `src/contracts/crew.ts`, `src/store/store.ts`, `src/store/memory.ts`, `src/store/sqlite/schema.ts`, and `src/store/sqlite/sqlite-store.ts`.
- [X] T004 [US1] Implement start/update and project registry in `src/services/crew.ts` and `src/http/routes/crew.ts`; identify linked worktrees using canonical Git common identity while retaining checkout paths.
- [X] T005 [US1] Add a real temporary Git repo and linked-worktree fixture in `tests/integration/crew.awareness.test.ts`, proving same-project discovery and different repository and tenant isolation, and discovery across different BB project metadata.

## User story 2: Overlap and activity (FR-003, FR-004)

Independent test: normalized segment-aware pairs and exactly one event per run on a newly overlapping pair, none for unchanged overlap.

- [X] T006 [P] [US2] Write and run RED pure helper tests in `tests/unit/territory.test.ts` for normalization, boundary and invalid paths; record evidence below.
- [X] T007 [P] [US2] Implement pure helper in `src/domain/territory.ts` per `specs/015-cross-crew-awareness/plan.md`.
- [X] T008 [US2] Cover endpoint and paired-activity behavior in `tests/contract/crew.awareness.http.test.ts`, `tests/contract/crew.awareness.mcp.test.ts` and `tests/integration/crew.awareness.test.ts`, including concurrent mutations; record evidence below.
- [X] T009 [US2] Implement overlap endpoint and atomic newly-overlapping pair events in `src/services/crew.ts`, `src/http/routes/crew.ts`, and relevant store files.

## Verification

- [X] T010 Add feature 017 old-index upgrade regression in `tests/integration/crew.roles.sqlite.test.ts`: preserve held rows, reopen twice, allow cross-run `schema.sql`, reject same-run and NULL/bus duplicates; no production change.
- [X] T011 Run `npm run build`, `npm run test`, `npm run lint`, `npm run typecheck` with Node 24 and `npx tsc --noEmit` in `bb-plugin-postbox`; record outcomes in `specs/015-cross-crew-awareness/tasks.md`.

## Dependencies and evidence

T001 precedes all; T002–T005 and T008–T009 serialize shared files. T006–T007 can be independent until integration. T010 can run separately. All must pass before feature 018. MVP: US1 plus US2 together provide awareness. RED evidence (2026-11-10, Node 24): `npx vitest run tests/unit/territory.test.ts` exited 1 because `src/domain/territory` did not exist; normalization, invalid path and overlap tests were in place before implementation. Awareness RED (2026-11-10, Node 24): `npx vitest run tests/integration/crew.awareness.test.ts` exited 1: registry returned 404 rather than 200 before routes and service were implemented. MCP parity RED (2026-11-10, Node 24): `npx vitest run tests/contract/crew.awareness.mcp.test.ts` exited 1 because `postbox_crew_set_territory` returned NOT_FOUND before the adapters were added. MCP malformed-start RED (2026-11-10, Node 24): `npx vitest run tests/contract/crew.awareness.mcp.test.ts` exited 1 because string territory started a run instead of returning INVALID_BODY; fixed service validation afterward. Documentation baseline (2026-11-10, Node 24): `npm run build`, `npm run test` (192 tests), `npm run lint`, `npm run typecheck`, and plugin `npx tsc --noEmit` passed. An earlier read-only node_modules symlink required `npm run test -- --no-cache`; dependencies are now a writable local copy and plain test passes. Lint passed when run after Vitest; parallel execution raced with a transient Vitest config file. Review regressions (2026-11-10): `tests/integration/crew.roles.sqlite.test.ts` verifies 017 old-index migration and two reopens; `tests/integration/crew.awareness.test.ts` covers MemoryStore and SQLite duplicate updates, rollback on second activity insertion, empty/no-op updates, unchanged overlaps, invalid/cross-tenant requests and terminal filtering. Concurrent calls in these tests are scheduled in one process; they do not establish a multi-process race. `tests/contract/crew.awareness.http.test.ts` covers HTTP response shapes and OpenAPI operations. These supplemental regressions were added after production implementation and were not independently observed RED; no earlier RED is claimed for them. Review gates (2026-11-10, Node 24): `npm run build`, `npm run test` (226 passed), `npm run lint`, `npm run typecheck`, and `npx tsc --noEmit` in `bb-plugin-postbox` all passed.
