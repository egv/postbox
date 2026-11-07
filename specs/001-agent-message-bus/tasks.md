---
description: "Task list for Postbox — Agent Message Bus & Crew Orchestrator"
---

# Tasks: Postbox — Agent Message Bus & Crew Orchestrator for bb

**Input**: Design documents from `/specs/001-agent-message-bus/`

**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/

**Tests**: MANDATORY. The constitution makes Test-First (Principle III) NON-NEGOTIABLE — every behavior gets a contract/integration/unit test written first that FAILS before implementation (Red → Green → Refactor).

**Organization**: Grouped by user story. Phases are ordered by real implementation dependency: the crew headline (US1, P1) rides on the bus (US2, P1) and on presence/reservations (US3, P2), so US3 is pulled forward ahead of US1. Spec priorities are preserved in the `[US#]` labels for traceability. **Day-one MVP = US2 + US3 + US1.**

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies on incomplete tasks)
- **[Story]**: User story label (US1–US6) mapping to spec.md
- All paths are relative to the repository root

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Project initialization and tooling

- [ ] T001 Create the source/test directory tree per plan.md (`src/{contracts,domain,store,services,http,mcp,obs,config}`, `tests/{contract,integration,unit}`)
- [ ] T002 Initialize Node/TS project: `package.json` (ESM, `"type":"module"`, Node ≥ 20 engines), runtime deps (`fastify`, `@modelcontextprotocol/sdk`, `@sinclair/typebox`, `better-sqlite3`, `pino`, `ulid`) and dev deps (`typescript`, `vitest`, `eslint`, `typescript-eslint`, `prettier`), plus `tsconfig.json` with `strict: true`
- [ ] T003 [P] Configure ESLint (typescript-eslint strict + `@typescript-eslint/no-explicit-any: error`) and Prettier in `.eslintrc.*` / `.prettierrc`, and add npm scripts `lint`, `typecheck`, `build`, `test`, `start`
- [ ] T004 [P] Configure Vitest in `vitest.config.ts` with separate globs for `tests/unit`, `tests/integration`, `tests/contract`

**Checkpoint**: `npm ci && npm run lint && npm run typecheck` runs clean on the empty skeleton.

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: Core infrastructure every user story depends on — ids, errors, logging, config, the Store + base entities (Tenant/Actor/Credential), the shared schema base, and the HTTP+MCP skeletons with the single-schema-source + contract-test harness that make transport parity structural.

**⚠️ CRITICAL**: No user story work begins until this phase is complete.

- [ ] T005 [P] Implement ULID generation in `src/domain/ids.ts` (sortable ids for messages/deliveries/crew/tasks + correlation ids, per research D5)
- [ ] T006 [P] Define typed error codes + `Error` envelope `{code,message,correlationId}` in `src/domain/errors.ts`; codes exactly: `UNKNOWN_RECIPIENT, INVALID_BODY, FORBIDDEN, UNAUTHENTICATED, RESERVATION_CONFLICT, INVALID_PLAN, NOT_FOUND, CONFLICT`
- [ ] T007 [P] Implement pino logger + `correlationId` propagation helper in `src/obs/logger.ts`
- [ ] T008 [P] Implement config loader in `src/config/config.ts`: `POSTBOX_DB`, `AUTH_MODE` (`local`|`multi`, default `local`), HTTP port (default 7000), max long-poll `wait` (≤60s), message body size limit, heartbeat interval + missed-beat threshold, spawn-join timeout (FR-018), retention policy, per-role model defaults
- [ ] T009 Define base TypeBox schemas in `src/contracts/common.ts` (id types, tenant/actor refs, the `Error` envelope) — the single schema source consumed by HTTP, MCP, and OpenAPI (Principle I)
- [ ] T010 Define the `Store` interface in `src/store/store.ts` covering every entity in data-model.md (tenant, actor, credential, message, delivery, topic, subscription, crew_run, crew_member, task, review, presence, reservation)
- [ ] T011 [P] Write the Store contract test in `tests/integration/store.contract.test.ts` (one suite exercised against BOTH store impls) — MUST FAIL before T012/T013
- [ ] T012 [P] Implement the in-memory `Store` in `src/store/memory.ts` (fast test backend)
- [ ] T013 Implement the SQLite `Store` + migrations in `src/store/sqlite/` using the exact DDL/indexes/CHECK constraints from data-model.md (WAL, `ux_message_idem` partial unique, `ux_reservation_held` partial unique, `ix_delivery_inbox`); make T011 green for both impls
- [ ] T014 Implement Tenant + Actor + Credential persistence (fields/constraints per data-model.md: `actor.kind IN ('agent','human')`, `credential.token_hash` UNIQUE and never raw) and seed the well-known `default` tenant
- [ ] T015 Implement the Fastify app skeleton in `src/http/app.ts`: correlationId middleware, structured error handler (maps error codes → status + `Error` envelope, never bare 500s), pino wiring
- [ ] T016 Implement auth/tenant-resolution middleware in `src/http/auth.ts`: in `local` use the `default` tenant and an actor id from a dev header; in `multi` resolve Bearer → credential → actor+tenant and reject missing/invalid with `UNAUTHENTICATED` before any side effect (tenant derived from credential, never request body)
- [ ] T017 Implement `registerActor` (`POST /actors`) in `src/http/routes/actors.ts` + service in `src/services/actors.ts`, validated by the T009 schema
- [ ] T018 Implement the MCP server skeleton in `src/mcp/server.ts` (stdio transport) with a tool-registration helper that binds a tool name → the same service function an HTTP route calls; register `postbox_register_actor`
- [ ] T019 Implement OpenAPI generation from the TypeBox schemas in `src/contracts/openapi.ts`; add a test asserting the generated document matches the operations/shapes in `contracts/openapi.yaml`
- [ ] T020 Build the shared contract-test harness in `tests/contract/harness.ts` that runs a scenario against BOTH HTTP (`app.inject`) and the in-process MCP client, so every later contract test proves parity (Principle I, SC-008)

**Checkpoint**: Foundation ready — actors can be registered over HTTP and MCP; both stores pass the contract suite; parity harness works.

---

## Phase 3: User Story 2 — Direct messaging + acknowledgement (Priority: P1) 🎯 MVP (bus foundation)

**Goal**: One actor sends a direct message to another, which is delivered at-least-once and acknowledged. The substrate the crew rides on.

**Independent Test**: Register A and B; A sends to B via HTTP and via MCP; B fetches (poll + long-poll), sees both with `senderActorId=A`, acks; a second fetch is empty; a duplicate `idempotencyKey` creates no second message.

### Tests for User Story 2 (write first, MUST FAIL) ⚠️

- [ ] T021 [P] [US2] Contract test for `sendMessage`/`fetchInbox`/`ackMessages` via the parity harness in `tests/contract/messaging.contract.test.ts`
- [ ] T022 [P] [US2] Integration test in `tests/integration/messaging.test.ts`: offline-then-deliver (FR-007), idempotency dedupe (FR-008), unknown-recipient `UNKNOWN_RECIPIENT` (FR-009), over-size `INVALID_BODY`, cross-actor ack `FORBIDDEN` (FR-012), double-ack idempotent (FR-011)
- [ ] T023 [P] [US2] Integration test in `tests/integration/longpoll.test.ts`: `GET /inbox?wait=N` blocks then returns promptly when a message arrives, and returns empty on timeout (FR-010)

### Implementation for User Story 2

- [ ] T024 [P] [US2] Define messaging TypeBox schemas in `src/contracts/messaging.ts` (`SendMessage`, `SendResult`, `Message`, `InboxPage`, `AckRequest`, `AckResult`) matching `contracts/openapi.yaml`
- [ ] T025 [US2] Implement Message + Delivery persistence in the Store (immutable message; per-recipient `delivery` with `state IN ('pending','acknowledged','aged_out')`; unique `(message_id,recipient_actor_id)`)
- [ ] T026 [US2] Implement the in-memory per-actor wakeup registry in `src/services/wakeup.ts` (signal on delivery; used by long-poll per research D6)
- [ ] T027 [US2] Implement the bus service in `src/services/bus.ts`: `send` (validate recipient/body/size, persist message, create direct delivery, honor idempotency key in one transaction, signal wakeup), `fetch` (poll + long-poll racing wakeup vs `wait` timeout), `ack` (idempotent, per-recipient, ownership-checked) — log lifecycle accepted→matched→delivered→acked with correlationId (FR-034)
- [ ] T028 [US2] Implement HTTP routes `POST /messages`, `GET /inbox`, `POST /inbox/ack` in `src/http/routes/messaging.ts` (bound to the bus service)
- [ ] T029 [US2] Register MCP tools `postbox_send`, `postbox_receive`, `postbox_ack` in `src/mcp/tools/messaging.ts` delegating to the same bus service

**Checkpoint**: US2 fully functional and independently testable over both transports.

---

## Phase 4: User Story 3 — Presence/mesh + file reservations (Priority: P2, pulled forward as a US1 dependency)

**Goal**: Actors join a mesh, declare activity, and reserve file paths; dead holders are reaped (reservations released, claimed tasks re-queued). Required by the crew liveness/safe-recovery guarantees (FR-025).

**Independent Test**: Several actors heartbeat with activities and appear in `GET /presence`; worker A reserves `src/x`, worker B's reserve on the same path is denied `409`; when A stops heartbeating, the reaper releases A's reservation.

### Tests for User Story 3 (write first, MUST FAIL) ⚠️

- [ ] T030 [P] [US3] Contract test for `heartbeat`/`listPresence`/`reservePath`/`releaseReservation` via the parity harness in `tests/contract/coordination.contract.test.ts`
- [ ] T031 [P] [US3] Integration test in `tests/integration/presence.test.ts`: heartbeat sets online + activity; liveness flips to offline/dead after the missed-beat threshold (time advanced via injected clock) (FR-026)
- [ ] T032 [P] [US3] Integration test in `tests/integration/reservations.test.ts`: conflicting reserve on a held path → `RESERVATION_CONFLICT`; release frees it; dead-holder reaper auto-releases (FR-027, SC-004)

### Implementation for User Story 3

- [ ] T033 [P] [US3] Define presence + reservation TypeBox schemas in `src/contracts/coordination.ts` (`Heartbeat`, `Presence`, `ReserveRequest`, `Reservation`)
- [ ] T034 [US3] Implement Presence persistence + service in `src/services/presence.ts` (join/refresh via heartbeat, set `current_activity`, list online peers; injectable clock for liveness)
- [ ] T035 [US3] Implement Reservation persistence + service in `src/services/reservations.ts` (reserve/release; enforce one `held` per `(tenant,path)` via the partial unique index; deny/`409` on conflict)
- [ ] T036 [US3] Implement the liveness reaper in `src/services/reaper.ts`: mark members/actors dead after N missed heartbeats, release their held reservations (re-queue of claimed tasks is wired in US1/T049)
- [ ] T037 [US3] Implement HTTP routes `POST /presence/heartbeat`, `GET /presence`, `POST /reservations`, `DELETE /reservations/{id}` in `src/http/routes/coordination.ts`
- [ ] T038 [US3] Register MCP tools `postbox_heartbeat`, `postbox_list_presence`, `postbox_reserve`, `postbox_release` in `src/mcp/tools/coordination.ts`

**Checkpoint**: Presence + reservations work independently; reaper releases dead holders' reservations.

---

## Phase 5: User Story 1 — Crew orchestration from a brief (Priority: P1) 🎯 MVP (the headline)

**Goal**: A brief spawns a planner (→ validated task DAG), workers (parallel waves, concurrency-capped, atomic claim), and a reviewer (SHIP/NEEDS_WORK/MAJOR_RETHINK loop to a cap), converging to done/stopped with a summary. Depends on US2 (bus) + US3 (presence/reservations).

**Independent Test**: Start a run against a sample repo with a `FakeSpawner`; a fake planner submits a DAG; fake workers claim ready tasks (≤ concurrency) respecting dependency order; a fake reviewer drives the loop; the run reaches `done` with a summary; `GET /crew/runs/{id}` shows the live graph throughout.

### Tests for User Story 1 (write first, MUST FAIL) ⚠️

- [ ] T039 [P] [US1] Unit test in `tests/unit/taskgraph.test.ts`: DAG validation rejects cycles + dangling deps (`INVALID_PLAN`); ready/wave computation unblocks a task only when all deps are `completed` (FR-019, FR-020)
- [ ] T040 [P] [US1] Unit test in `tests/unit/review.test.ts`: SHIP terminates; NEEDS_WORK/MAJOR_RETHINK re-queue with `attempt+1` until `reviewIterationCap`, then `needs_human` (FR-022, SC-003)
- [ ] T041 [P] [US1] Contract test for the crew endpoints/tools (start/status/cancel/steer, plan, claim, outcome, review) via the parity harness in `tests/contract/crew.contract.test.ts`
- [ ] T042 [P] [US1] Integration e2e in `tests/integration/crew.e2e.test.ts` using `FakeSpawner`: full plan→waves→review→done; assert concurrency never exceeds `workerConcurrency` (SC-002) and no task starts before its deps complete; and a `single_wave` run executes exactly one wave then stops with a summary (FR-023)
- [ ] T043 [P] [US1] Integration test in `tests/integration/crew.recovery.test.ts`: cancel brings in-flight members to a safe stop with 0 held reservations + 0 claimed tasks (SC-010); a worker that stops heartbeating has its task re-queued (FR-025); a crew member that never joins within the spawn-join timeout is reported and the run degrades rather than hanging (FR-018); pause halts new-wave dispatch while in-flight tasks finish and resume continues dispatch (FR-024)

### Implementation for User Story 1

- [ ] T044 [P] [US1] Implement pure task-graph logic in `src/domain/taskgraph.ts` (validate DAG, compute ready set / waves) — make T039 green
- [ ] T045 [P] [US1] Implement the pure review-loop state machine in `src/domain/review.ts` (decision → next task state, attempt/cap) — make T040 green
- [ ] T046 [US1] Implement crew persistence in the Store (`crew_run`, `crew_member`, `task`, `review`) with exact state enums from data-model.md; implement **atomic task claim** as a conditional UPDATE `state='ready'→'claimed'` (FR-021)
- [ ] T047 [P] [US1] Define crew TypeBox schemas in `src/contracts/crew.ts` (`StartCrewRun`, `CrewRun`, `CrewRunDetail`, `CrewMember`, `PlanSubmission`, `Task`, `ReviewSubmission`) matching `contracts/openapi.yaml`
- [ ] T048 [US1] Implement the `Spawner` interface + `FakeSpawner` (records spawns; lets tests drive fake agents over the real bus) + `BbCliSpawner` (shells out to the bb CLI via `node:child_process`, captures `bb_thread_id`) in `src/services/spawner.ts` (research D8; pin exact bb subcommand against `bb guide` here)
- [ ] T049 [US1] Implement the crew orchestrator in `src/services/crew.ts`: start run → spawn planner → (detect a member that fails to start/join within the configured spawn-join timeout → mark it failed, report it, and degrade the run rather than hang, FR-018) → accept+validate plan (`INVALID_PLAN` on bad DAG, run→`failed`) → `executing` waves (spawn/assign workers up to `workerConcurrency`, honor `shared` vs opt-in `worktree` isolation) in both `autonomous` (consecutive waves) and `single_wave` (one wave then stop) modes → reviewer loop → `paused`/`done`/`stopped`/`failed` with a summary; support pause (stop dispatch, in-flight continues) + resume; wire the T036 reaper to re-queue a dead worker's claimed task (bounded by `attempt`); log lifecycle plan→wave→review→done (FR-015–025, FR-034)
- [ ] T050 [US1] Implement crew HTTP routes in `src/http/routes/crew.ts`: `POST /crew/runs`, `GET /crew/runs/{id}`, `POST /crew/runs/{id}/cancel`, `POST /crew/runs/{id}/guidance`, `POST /crew/runs/{id}/pause`, `POST /crew/runs/{id}/resume`, `PUT /crew/runs/{id}/plan`, `POST /crew/runs/{id}/tasks/claim`, `POST /crew/runs/{id}/tasks/{taskId}/outcome`, `POST /crew/runs/{id}/tasks/{taskId}/reviews`
- [ ] T051 [US1] Register MCP tools `postbox_crew_start/status/cancel/steer/pause/resume/submit_plan/claim_task/report_outcome/submit_review` in `src/mcp/tools/crew.ts` delegating to the orchestrator

**Checkpoint**: Day-one MVP complete — a brief becomes a planned, parallel-executed, reviewed crew run over HTTP and MCP.

---

## Phase 6: User Story 4 — Topic publish/subscribe (Priority: P3)

**Goal**: Publishing to a topic fans out an independent, independently-ackable copy to each subscriber; a publish with no subscribers is retained, not lost.

**Independent Test**: B and C subscribe to `builds`; A publishes; B and C each get an ackable copy, D gets none; C acking doesn't clear B's copy.

### Tests for User Story 4 (write first, MUST FAIL) ⚠️

- [ ] T052 [P] [US4] Contract test for `subscribeTopic`/`unsubscribeTopic`/`listSubscriptions` + topic publish via the parity harness in `tests/contract/topics.contract.test.ts`
- [ ] T053 [P] [US4] Integration test in `tests/integration/topics.test.ts`: N subscribers → N independent copies (SC-003/SC-006); no-subscriber publish succeeds + retained (FR-013/FR-014); per-recipient ack independence

### Implementation for User Story 4

- [ ] T054 [P] [US4] Define topic/subscription TypeBox schemas in `src/contracts/topics.ts`
- [ ] T055 [US4] Implement Topic + Subscription persistence (normalized-lowercase unique topic name per tenant; unique `(topic_id,actor_id)`)
- [ ] T056 [US4] Implement the topics service in `src/services/topics.ts` (subscribe/unsubscribe/list) and extend `bus.send` to fan out `destKind:topic` to each subscriber's delivery at publish time
- [ ] T057 [US4] Implement HTTP routes (`PUT/DELETE /topics/{name}/subscriptions`, `GET /subscriptions`) in `src/http/routes/topics.ts` and MCP tools `postbox_subscribe`/`postbox_unsubscribe` in `src/mcp/tools/topics.ts`

**Checkpoint**: Topics work; US1–US3 unaffected.

---

## Phase 7: User Story 5 — Request/reply with correlation (Priority: P3)

**Goal**: A request blocks up to a server-evaluated deadline for the correlated reply; a timeout returns a distinct result (never a lost request); a late reply is still recorded.

**Independent Test**: A sends a request to B with a deadline; B replies with the correlationId; A's call resolves with the reply; with no reply, A gets a `408` timeout; a late reply is still recorded against the request.

### Tests for User Story 5 (write first, MUST FAIL) ⚠️

- [ ] T058 [P] [US5] Contract test for `sendRequestAwait`/`sendReply` via the parity harness in `tests/contract/requestreply.contract.test.ts`
- [ ] T059 [P] [US5] Integration test in `tests/integration/requestreply.test.ts`: correlated reply before deadline; `408` timeout result; late reply recorded (FR-014, SC-006)

### Implementation for User Story 5

- [ ] T060 [P] [US5] Define request/reply TypeBox schemas in `src/contracts/requestreply.ts` (`SendRequest`, `SendReply`, `Timeout`)
- [ ] T061 [US5] Implement the request/reply service in `src/services/requestreply.ts` (send request with `type:request` + correlationId + server-side deadline; await reply via the wakeup registry; record late replies) reusing the bus
- [ ] T062 [US5] Implement HTTP routes `POST /requests`, `POST /replies` in `src/http/routes/requestreply.ts` and MCP tools `postbox_request`/`postbox_reply` in `src/mcp/tools/requestreply.ts`

**Checkpoint**: Request/reply works; earlier stories unaffected.

---

## Phase 8: User Story 6 — Multi-user isolation & authentication (Priority: P4)

**Goal**: With `AUTH_MODE=multi`, every read/write is tenant-isolated and credential-authenticated; `local` mode behavior is unchanged.

**Independent Test**: Two tenants with distinct credentials; a tenant-1 actor addressing a tenant-2 actor/topic/crew is denied; missing/invalid Bearer → `UNAUTHENTICATED`; within a tenant, US1–US5 behave identically.

### Tests for User Story 6 (write first, MUST FAIL) ⚠️

- [ ] T063 [P] [US6] Integration test in `tests/integration/tenancy.test.ts`: cross-tenant address/read denied across messages, topics, crews, presence, reservations (SC-007); unauthenticated rejected pre-side-effect; local mode unchanged (FR-031–033)

### Implementation for User Story 6

- [ ] T064 [US6] Implement credential issuance + hashing in `src/services/credentials.ts` (`token_hash` only; rev/expiry fields) and a minimal admin route/CLI to mint a tenant+actor+credential
- [ ] T065 [US6] Enforce tenant scoping in `multi` mode across ALL services (bus, topics, requestreply, presence, reservations, crew): every Store query filters by the credential-derived `tenant_id`; add a guard test helper asserting no service method accepts a caller-supplied tenant

**Checkpoint**: Multi-user isolation holds; local mode identical.

---

## Phase 9: Polish & Cross-Cutting Concerns

- [ ] T066 [P] Implement the retention reaper in `src/services/retention.ts`: age out `delivery` beyond policy → `aged_out` with a log record; prune/retain crew-run records per policy (FR-035), never silent drop
- [ ] T067 Wire the entrypoint `src/index.ts`: load config → open Store → construct services → start HTTP + MCP (stdio) together; graceful shutdown
- [ ] T068 [P] Add `README.md` run/usage docs and document bb MCP-server registration
- [ ] T069 Run `quickstart.md` scenarios 1–5 end-to-end against a real sample repo (with real `BbCliSpawner`); fix any gaps
- [ ] T070 [P] Performance check for SC-011: median direct send-to-available-recipient delivery < 1s with ~10 concurrent agents; record the measurement
- [ ] T071 Security hardening pass: body-size limits enforced everywhere, token hashing verified, no secrets logged, error envelopes leak no internals
- [ ] T073 [P] Observability test in `tests/integration/observability.test.ts`: assert a single message's lifecycle (accepted→matched→delivered→acked) and a crew run's lifecycle (plan→waves→reviews→done) are fully reconstructable from pino logs via correlationId / run id (SC-009, Principle V)
- [ ] T074 Final gate: `npm run lint && npm run typecheck && npm test` all green (constitution BLOCKING gates)

---

## Dependencies & Execution Order

### Phase dependencies

- **Setup (P1)** → no deps.
- **Foundational (P2)** → depends on Setup. BLOCKS all stories.
- **US2 (P3 phase)** → depends on Foundational.
- **US3 (P4 phase)** → depends on Foundational (independent of US2, but see US1).
- **US1 (P5 phase)** → depends on Foundational + **US2** (bus) + **US3** (presence/reservations for liveness/safe-recovery).
- **US4, US5 (P6/P7)** → depend on Foundational + US2 (reuse the bus).
- **US6 (P8)** → depends on all services existing (enforces tenancy across them).
- **Polish (P9)** → depends on all desired stories.

### Critical path to MVP (day-one)

Setup → Foundational → US2 → US3 → US1. (US4–US6 are post-MVP increments.)

### Within each story

Tests (contract/integration/unit) written first and FAILING → schemas → store/persistence → service → HTTP routes → MCP tools. Models before services; services before endpoints; MCP tools mirror HTTP via shared schemas.

### Parallel opportunities

- Setup: T003, T004 in parallel.
- Foundational: T005–T008 in parallel; T011/T012 in parallel after T010.
- Each story's test tasks ([P]) run together and must fail before implementation.
- Schema-definition tasks ([P], e.g. T024, T033, T047, T054, T060) run in parallel with their story's early work.
- Pure-domain tasks T044/T045 run in parallel.
- Post-Foundational, US2 and US3 can be built in parallel by two developers; US1 begins once both land.

---

## Parallel Example: User Story 1 tests

```bash
# Write these together, ensure all FAIL before implementing:
Task: "Unit test DAG validation + wave computation in tests/unit/taskgraph.test.ts"
Task: "Unit test review loop/cap in tests/unit/review.test.ts"
Task: "Contract test crew endpoints/tools in tests/contract/crew.contract.test.ts"
Task: "Integration e2e crew run (FakeSpawner) in tests/integration/crew.e2e.test.ts"
Task: "Integration recovery/cancel in tests/integration/crew.recovery.test.ts"
```

---

## Implementation Strategy

### MVP first (day-one: US2 + US3 + US1)

1. Phase 1 Setup → 2. Phase 2 Foundational → 3. US2 (bus) → 4. US3 (presence/reservations) → 5. US1 (crew). **STOP & VALIDATE**: run quickstart scenarios 1–3 against a sample repo. This is the shippable day-one deliverable.

### Incremental delivery

Add US4 (topics) → US5 (request/reply) → US6 (multi-user), each independently tested and non-breaking, then Polish.

---

## Notes

- `[P]` = different files, no incomplete-task dependency.
- `[US#]` labels map to spec.md user stories (US1 crew, US2 messaging, US3 presence/reservations, US4 topics, US5 request/reply, US6 multi-user).
- Every test must be observed RED before its implementation task turns it GREEN (Principle III).
- Transport parity (Principle I) is enforced by the T020 harness: every contract test runs against HTTP and MCP.
- Commit after each task or logical group; keep `main` gates green.
