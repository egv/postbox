---
description: "Task list for Postbox Sidebar Panel (bb plugin UI)"
---

# Tasks: Postbox Sidebar Panel (bb plugin UI)

**Input**: Design documents from `/specs/002-postbox-sidebar-panel/`

**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/

**Tests**: MANDATORY for the engine additions (constitution Principle III) and for
the plugin server proxy's credential isolation (SC-005). Frontend panel rendering
is validated via live `bb plugin dev` checks (noted per story), not automated UI tests.

**Organization**: Two surfaces — **(A)** additive read endpoints on the existing
001 engine (`src/`), and **(B)** the bb plugin (`bb-plugin-postbox/`). The engine
reads + the plugin server proxy are Foundational (block the UI stories). Phases
after that follow spec priority: US1 (P1) → US2 (P2) → US4 (P2) → US3 (P3).

## Format: `[ID] [P?] [Story] Description`

- **[P]**: different files, no dependency on an incomplete task
- **[Story]**: US1–US4 (foundational/setup/polish carry no story label)

---

## Phase 1: Setup

- [X] T001 Scaffold the plugin: run `bb plugin new postbox` to create `bb-plugin-postbox/` (server + sidebar app + skill); commit the scaffold as-is
- [X] T002 [P] Configure `bb-plugin-postbox/package.json` `bb` manifest: `name` "Postbox", `description`, `branding.icon` (e.g. `Inbox`/`Zap`), `server`, `app`, `skills`
- [X] T003 [P] Add `bb-plugin-postbox/skills/postbox/SKILL.md` stub documenting the plugin's settings and operating constraints

**Checkpoint**: `bb plugin build` compiles the scaffold.

---

## Phase 2: Foundational (Blocking Prerequisites)

**⚠️ CRITICAL**: The engine reads and the plugin server proxy must exist before any UI story.

### (A) Engine additive read endpoints — in the existing `src/` package

- [X] T004 [P] Add read-shape TypeBox schemas: `CrewRunSummary` in `src/contracts/crew.ts`; `ActorSummary` + `InboxItemView` in `src/contracts/messaging.ts`, matching `contracts/engine-reads.openapi.yaml`
- [X] T005 Write contract test (HTTP + MCP parity) for `listCrewRuns` / `listActors` / `readActorInbox` in `tests/contract/reads.contract.test.ts` — MUST FAIL before T006–T009
- [X] T006 [P] Extend the `Store` with read methods in `src/store/store.ts` + `src/store/memory.ts` + `src/store/sqlite/sqlite-store.ts`: `listCrewRuns(tenantId)` (newest-first), `listActors(tenantId)`, `listInboxForActor(tenantId, actorId, limit)` (all delivery states, newest-first, bounded)
- [X] T007 Add read-only service methods: `CrewService.listRuns` (returns summaries with `counts {tasks,shipped,needsHuman,failed,blocked}`), `ActorService.list`, and an actor-inbox read in `src/services/bus.ts` (or `actors.ts`) — all tenant-scoped
- [X] T008 Implement HTTP routes `GET /crew/runs`, `GET /actors`, `GET /actors/:id/inbox` in `src/http/routes/` (reuse auth/tenant resolution; `:id` outside tenant → 404)
- [X] T009 Register MCP tools `postbox_crew_list`, `postbox_list_actors`, `postbox_actor_inbox` in `src/mcp/tools/` and add to `allTools`; make T005 green over both transports
- [X] T010 Regression gate: run the existing 001 suite (`npm test`) and confirm no existing operation/response/behavior changed (SC-008)

### (B) Plugin server proxy + frontend plumbing — in `bb-plugin-postbox/`

- [X] T011 Plugin server settings in `bb-plugin-postbox/server.ts`: `engineBaseUrl` (default engine loopback) and secret `engineToken` (server-only), via the SDK settings surface
- [X] T012 Plugin server engine client in `bb-plugin-postbox/server.ts`: call the engine HTTP API, inject the bearer header server-side, map failures to typed `ConnectionError` (`unreachable` | `unauthorized` | `engineError`)
- [X] T013 Plugin server RPC in `bb-plugin-postbox/server.ts`: `listRuns`/`getRun`/`listActors`/`getInbox` + `pauseRun`/`resumeRun`/`cancelRun`/`steerRun`, each proxying the mapped engine call (per `contracts/plugin-rpc.md`); validate/bound args at the boundary
- [ ] T014 Plugin server test in `bb-plugin-postbox/` (plugin test harness): asserts `engineToken` is never present in any RPC result and that args are validated/bounded (SC-005)
- [X] T015 [P] Frontend typed RPC client in `bb-plugin-postbox/src/api.ts` (calls only the plugin RPC; no base URL / token)
- [X] T016 [P] Frontend polling hook in `bb-plugin-postbox/src/poll.ts` (interval ≤5s; stop when view hidden or run is terminal)
- [X] T017 Frontend sidebar nav entry + empty "Postbox" screen shell in `bb-plugin-postbox/app.tsx` (navigation provider per research D2)

**Checkpoint**: engine reads green over HTTP+MCP; plugin installs and the empty Postbox screen opens from the sidebar.

---

## Phase 3: User Story 1 — Watch crew runs live (Priority: P1) 🎯 MVP

**Goal**: A sidebar panel lists crew runs and opens one to a live detail view (task graph, members w/ thread links, reviews).

**Independent Test**: With a run in progress, open Postbox → see it listed → open it → see tasks/members/reviews updating within ~5s; tap a member → its bb thread opens. Works on mobile.

- [X] T018 [US1] Run-list panel in `bb-plugin-postbox/src/panels/RunList.tsx`: render `CrewRunSummary[]` (state + counts, newest-first) with explicit loading/empty/error states (FR-003, FR-013)
- [X] T019 [US1] Run-detail panel in `bb-plugin-postbox/src/panels/RunDetail.tsx`: task graph (id/description/deps/status), members (role/state/activity), reviews; polls `getRun` (FR-004)
- [ ] T020 [US1] Member → bb thread navigation in `RunDetail.tsx` (open `bbThreadId` via SDK nav, research D6); members without a thread render no link (FR-005, edge case)
- [X] T021 [US1] Wire polling so list + open detail reflect engine changes within ≤5s without reload (FR-006, SC-002)
- [ ] T022 [US1] Live-check: `bb plugin install . && bb plugin dev`, verify the P1 read flow on desktop and on the bb mobile app (SC-001/002/003)

**Checkpoint**: MVP — crews are watchable natively in bb, including mobile.

---

## Phase 4: User Story 2 — Steer a crew from the panel (Priority: P2)

**Goal**: Pause/resume/cancel/steer controls on the run-detail view.

**Independent Test**: On a running crew, Pause→paused (no new tasks), Resume→executing, Cancel(confirm)→stopped, submit guidance→accepted; an invalid-state action is disabled/rejected clearly.

- [X] T023 [US2] Controls in `bb-plugin-postbox/src/panels/RunDetail.tsx`: Pause, Resume, Cancel (with confirm), Steer (guidance input) wired to the RPC; actions invalid for the current run state are disabled or show a specific error (FR-007, FR-008)
- [ ] T024 [US2] After a control action, the detail view reflects the new run state within ≤5s (SC-004)
- [ ] T025 [US2] Live-check: exercise all four controls against a running crew via `bb plugin dev`

**Checkpoint**: operators can steer crews from the panel.

---

## Phase 5: User Story 4 — Connection & security (Priority: P2)

**Goal**: Configure the engine connection; keep the credential server-side; show clear connection states.

**Independent Test**: default local works with no config; a custom base URL is honored; in multi mode the secret token authenticates via the proxy and never reaches the client; wrong/absent token → clear unauthorized state.

- [X] T026 [US4] Settings UI/surface for `engineBaseUrl` (default local, SC-007) and the secret `engineToken` (entered/stored server-side) in `bb-plugin-postbox/` (FR-010, FR-011)
- [X] T027 [US4] Connection-state rendering in the panel (`connected` | `unreachable` | `unauthorized`) with a retry affordance; never blank/infinite-spin (FR-013, SC-006)
- [ ] T028 [US4] Verify SC-005 end-to-end: with a multi-mode engine + configured secret token, confirm the token appears in 0 client requests and 0 occurrences in the built `app.js` (inspect network + bundle)

**Checkpoint**: panel works against local and multi-user engines, credential-safe.

---

## Phase 6: User Story 3 — Browse agent inboxes (Priority: P3)

**Goal**: Pick any actor in the tenant and read its inbox.

**Independent Test**: select an actor → messages listed (sender/type/preview, newest-first); open one → full body; empty inbox → explicit empty state.

- [X] T029 [US3] Inbox panel in `bb-plugin-postbox/src/panels/Inbox.tsx`: actor picker (`listActors`) + inbox list (`getInbox`) with sender/type/body-preview, newest-first, and an explicit empty state (FR-009)
- [X] T030 [US3] Message detail (full body) in `Inbox.tsx`
- [ ] T031 [US3] Live-check: browse a crew member's inbox during a run via `bb plugin dev`

**Checkpoint**: agent-to-agent traffic is observable.

---

## Phase 7: Polish & Cross-Cutting

- [X] T032 [P] Finalize `bb-plugin-postbox/skills/postbox/SKILL.md` (settings, operating constraints, how the panel maps to the engine)
- [X] T033 [P] Add `bb-plugin-postbox/README.md` (install, settings, dev loop)
- [ ] T034 Run `bb plugin types` + `bb plugin build` clean; large-list guard — run list / task graph / inbox stay navigable (paging or virtualization) for big data (FR-014)
- [ ] T035 Final gate: engine `npm test` green (incl. new reads), plugin builds, and `quickstart.md` scenarios 1–4 pass

---

## Dependencies & Execution Order

- **Setup (P1)** → scaffold.
- **Foundational (P2)** → engine reads (A: T004–T010) + plugin server/plumbing (B: T011–T017). BLOCKS all UI stories. A and B can proceed in parallel (different packages); the UI stories need both.
- **US1 (P3 phase)** → Foundational. The MVP.
- **US2 (P4)** → US1 (controls live on the detail view).
- **US4 (P5)** → Foundational (settings + states; independent of US1–US2, but most visible once the panel renders).
- **US3 (P6)** → Foundational (needs `listActors` + `readActorInbox`).
- **Polish (P7)** → all desired stories.

### Critical path to MVP

Setup → Foundational (engine reads + server proxy + screen shell) → US1.

### Parallel opportunities

- T002/T003 in parallel. Engine (T004, T006) and plugin-plumbing (T015, T016) tasks marked [P] run in parallel across the two packages.
- After Foundational, a backend-minded and a frontend-minded developer can split: engine reads vs panel stories.

---

## Implementation Strategy

**MVP first**: Setup → Foundational → US1 (watch crews live). Stop and validate on desktop + mobile.

**Incremental**: add US2 (controls) → US4 (connection/security) → US3 (inboxes) → Polish, each independently live-checked and non-breaking to the engine.

## Notes

- `[P]` = different files, no incomplete-task dependency.
- Engine additions follow 001's contract-first + MCP-parity + test-first rules; the existing 001 suite is a standing regression gate (SC-008).
- Frontend rendering is validated via live `bb plugin dev` on desktop and mobile; the automated tests cover the engine reads and the server-proxy credential isolation.
- Commit per task or logical group; keep the engine suite green throughout.
