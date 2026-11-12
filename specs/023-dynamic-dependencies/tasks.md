# Tasks: Dynamic dependencies

All work is serial with one worker; every crew task requires independent SHIP before its dependent begins. Reserve absolute paths before editing. Tests precede handlers and must be observed RED. FR references map to `spec.md`.

## Phase 1: Design gate

- [x] T001 Prepare reproduction, FRs, model, contracts and reviewable plan in `specs/023-dynamic-dependencies/` (FR-001–013).
- [x] T002 Obtain independent SHIP of `specs/023-dynamic-dependencies/` before production code.

## Phase 2: Foundation — core model and transaction (depends on T002)

- [x] T003 Write and run failing graph/store tests for FR-004–008, 011, 013 in `tests/unit/taskgraph.test.ts` and `tests/integration/crew.dynamic-store.test.ts`: cycles, unknown/cross-run IDs, idempotency, current-attempt review, simultaneous claim/patch/review and rollback in both stores.
- [x] T004 Implement bounded durable blocker/request/patch model, atomic run revision and current-attempt acceptance in `src/domain/types.ts`, `src/domain/taskgraph.ts`, `src/store/store.ts`, `src/store/memory.ts`, `src/store/sqlite/schema.ts`, `src/store/sqlite/sqlite-store.ts` (FR-004–009, 011). SQLite uses immediate transactional validation and mutation; MemoryStore rolls back failures.
- [x] T005 Run focused tests and obtain independent review of `src/store/` and `src/domain/` before the next phase.

## Phase 3: US1 — same-run amendment (depends on T005)

**Independent test**: static graph → technical blocker → planner patch → separate design and implementation completion/SHIP gates → original reclaims, without repeated accepted siblings.

- [x] T006 [US1] Add and observe RED for exact lifecycle, planner replacement, retained detail, legacy calls, duplicate review and stale post-await write in `tests/integration/crew.dynamic-dependencies.test.ts` (FR-001–009, 013).
- [x] T007 [US1] Add HTTP/MCP schemas and failing parity/auth tests in `src/contracts/crew.ts`, `src/contracts/openapi.ts`, `tests/contract/crew.dynamic.contract.test.ts` (FR-001–004, 008–009, 013).
- [x] T008 [US1] Implement service, route, MCP and crew tool transitions in `src/services/crew.ts`, `src/services/role-briefs.ts`, `src/http/routes/crew.ts`, `src/mcp/tools/crew.ts`, `bb-plugin-postbox/crew-tools.ts` (FR-001–009); preserve context and fence roster writes after awaits.
- [x] T009 [US1] Run focused RED/GREEN and obtain independent SHIP for `src/services/crew.ts` and transports.

## Phase 4: US2 — decisions and handoff (depends on T009)

**Independent test**: a decision remains visible while independent work runs; explicit operator resolution leads to a planner patch; a bounded handoff only unblocks after independent SHIP.

- [x] T010 [US2] Add and observe RED for authority, scope boundaries, decision resolution, execution failure, handoff and restart in `tests/integration/crew.dynamic-dependencies.test.ts` and `tests/contract/crew.dynamic.contract.test.ts` (FR-002–004, 009, 011–013).
- [x] T011 [US2] Implement and validate resolution and handoff behavior in `src/services/crew.ts`, `src/contracts/crew.ts`, `src/http/routes/crew.ts`, `src/mcp/tools/crew.ts`, `bb-plugin-postbox/crew-tools.ts` (FR-002–004, 009, 011–012).
- [x] T012 [US2] Run focused tests and obtain independent review of decision and handoff changes in `src/services/crew.ts`.

## Phase 5: US3 — panel and evidence (depends on T012)

**Independent test**: status, activity and panel accurately distinguish decision, dependency, planning and completed-awaiting-review with evidence and actors.

- [x] T013 [US3] Write and observe RED for read/status and panel display semantics in `tests/unit/crew-panel-view.test.ts` and `tests/contract/crew.panel-rpc.test.ts` (FR-009–010, 013).
- [x] T014 [US3] Implement truthful projections and panel in `src/services/crew.ts`, `bb-plugin-postbox/server.ts`, `bb-plugin-postbox/app.tsx`; document operator handoff in `bb-plugin-postbox/README.md` (FR-009–011).
- [x] T015 [US3] Run focused tests and obtain independent review of `bb-plugin-postbox/` changes.

## Phase 6: Final validation (depends on T015)

- [x] T016 Run sequential full `npm test`, `npm run lint`, `npm run build` and plugin `npx tsc --noEmit` with Node 24; record commands, actual counts and review verdicts in `specs/023-dynamic-dependencies/evidence.md`.

No parallel edits: single worker and shared source. Tests cover all stories before their handlers. P1 is the MVP; decisions and presentation are subsequent slices. Design, core, service, and panel received independent SHIP. The final current-waits summary also received a read-only independent SHIP. Root final validation passed; PR publication is the remaining operator delivery step.
