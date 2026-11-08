---
description: "Task list for Autonomous (Self-Driving) Crews"
---

# Tasks: Autonomous (Self-Driving) Crews

**Input**: Design documents from `/specs/003-autonomous-crews/`

**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/

**Tests**: MANDATORY for deterministic logic (agent-tool handlers, thread→member
identity resolution, the starter) per constitution Principle III. The genuinely
agent-driven behavior (a real crew running itself) is proven by **live checks** in
bb, like 002.

**Organization**: Most work is in `bb-plugin-postbox/` (agent tools + role briefs
+ starter); engine touches are additive only. The feature is gated by a **spike**
(can a plugin register agent tools that see the calling thread id?). Phases follow
spec priority after Foundational: US1 (P1) → US2 (P1) → US3 (P2) → US4 (P2).

## Format: `[ID] [P?] [Story] Description`

- **[P]**: different files, no dependency on an incomplete task
- **[Story]**: US1–US4 (setup/foundational/polish carry no story label)

---

## Phase 1: Setup — the spike (GATING)

- [X] T001 SPIKE: in `bb-plugin-postbox/`, register a trivial bb **agent tool** via the Plugin SDK and confirm (1) a crew/agent thread can call it, (2) the handler can read the **calling thread's id**, and (3) it can be scoped to (or harmlessly available for) crew threads. Record the result + exact API in `research.md`. **If it fails**, switch to the fallback (working-context MCP config + per-worker worktrees) and update `plan.md`/`research.md` before proceeding.

**Checkpoint**: the tool-attachment + identity mechanism is proven (or the fallback is adopted). Nothing else proceeds until this is settled.

---

## Phase 2: Foundational (Blocking Prerequisites)

- [X] T002 [P] Additive engine read: `getMemberByThreadId(tenantId, bbThreadId)` in `src/store/store.ts` + `src/store/memory.ts` + `src/store/sqlite/sqlite-store.ts`, with `CrewService` accessor; integration test; existing 001 suite stays green (SC-008)
- [X] T003 Identity resolver in `bb-plugin-postbox/crew-tools.ts`: map calling thread id → crew member (via T002 or a start-run map) → an "act as this member's actor" engine client; unit test resolution + **wrong-role / non-member rejection**
- [X] T004 Register the crew agent tools in `bb-plugin-postbox/server.ts` (`crew_submit_plan`, `crew_claim_task`, `crew_report_outcome`, `crew_submit_review`, `crew_status`, `crew_heartbeat`, `crew_reserve`, `crew_release`) per `contracts/crew-agent-tools.md`, each proxying the 001 engine op as the resolved member; a test per tool (faked tool-context + engine harness)
- [X] T005 [P] Role briefs in `bb-plugin-postbox/role-briefs.ts` (planner / worker / reviewer), parameterized by `{runId, workingContextPath, brief}`, including the reserve-before-edit, stay-in-context, and **run-checks-before-reporting-done** rules
- [X] T006 Wire role briefs into the spawn prompt in `src/services/spawner.ts` (build the role-specific prompt; unchanged behavior for non-crew spawns); unit-test the prompt builder

**Checkpoint**: a crew thread can be spawned with its role brief and can drive the run through the agent tools as its own member.

---

## Phase 3: User Story 1 — A crew runs itself (Priority: P1) 🎯 MVP

**Goal**: A spawned planner/worker/reviewer autonomously plan→work→review to done, no human protocol calls.

**Independent Test**: `bb postbox crew` a tiny brief; watch planner→workers→reviewer→done with changes in the working tree, zero manual calls.

- [ ] T007 [US1] Integration test (deterministic, no real agents) in `bb-plugin-postbox/`: drive a run entirely through the **crew agent tools** (submit_plan → claim → reserve → report completed → submit_review SHIP), asserting the engine run reaches `done` — proves the agent-tool surface fully drives the engine (SC-003)
- [ ] T008 [US1] Confirm a spawned crew thread actually loads the crew tools end-to-end (depends on T001 mechanism); document the wiring in the plugin skill
- [X] T009 [US1] Live e2e: run `bb postbox crew "<tiny brief>" --repo <sample>`; observe planner→workers→reviewer→**done** with the change present in the working tree and **zero** manual protocol calls (SC-001/002/003). **DONE** 2026-11-08: run `01M6XRDMATZ2EJNPZTFFRDQ4JG` against `/tmp/crew-demo` reached `done` (3 shipped, 0 failed); agents made every crew protocol call themselves (plan→claim→reserve→report→review SHIP per stage); `add.js`+`add.test.js` present, `npm test` green. Caveat: agents are turn-based, so I sent "take your turn now" steer nudges to beat the poll backoff — the agents still made all tool calls; a message-wake (future) would remove the nudges.

**Checkpoint**: the crew drives itself for a simple brief.

---

## Phase 4: User Story 2 — One-liner starter (Priority: P1)

**Goal**: Start a run with just a brief + repo.

**Independent Test**: the starter creates a run that begins autonomously and returns a runId + panel link; bad input starts nothing.

- [X] T010 [US2] `bb postbox crew "<brief>" --repo <path> [--workers N] [--isolation shared|worktree] [--model-planner/worker/reviewer X]` CLI in `bb-plugin-postbox/server.ts`: validate brief + repo, POST to the engine `POST /crew/runs`, print `runId` + panel deep link; reject missing/invalid input starting nothing; tests for validation + request shaping (FR-007/008)
- [ ] T011 [US2] Live-check: start a run via the CLI and confirm it begins autonomously and the printed link opens it in the panel

**Checkpoint**: brief + repo → running crew in one command.

---

## Phase 5: User Story 3 — Robust to agent failure (Priority: P2)

**Goal**: A dead/failed agent doesn't hang the run.

**Independent Test**: kill a worker mid-task → task re-queued and finished; failed task halts dependents + reports; review cap → needs_human.

- [ ] T012 [US3] Live-check (recovery reuses 001's reaper/cap): during an autonomous run, stop a worker thread mid-task and confirm its task is re-queued and completed by another; force a failed task and confirm dependents halt + run ends cleanly; drive a non-converging review and confirm it stops at the cap as needs-human (SC-004/005). (001 already has deterministic coverage of the mechanics.)

**Checkpoint**: autonomy survives a bad agent.

---

## Phase 6: User Story 4 — Operator stays in control (Priority: P2)

**Goal**: Pause/cancel/steer affect running agents; agents stay confined.

**Independent Test**: pause halts new claims; resume continues; steer reaches agents; cancel ends with 0 dangling claims/reservations; agents edit only inside the working context.

- [ ] T013 [US4] Confinement rules in `bb-plugin-postbox/role-briefs.ts` (reserve-before-edit, stay-in-working-context) + a deterministic test that the `crew_reserve` tool denies a conflicting path and the tools refuse out-of-context operations where enforceable (SC-007)
- [ ] T014 [US4] Live-check from the panel (002): Pause → workers stop claiming; Resume → continue; Steer a note → agents account for it; Cancel → agents stop with 0 dangling claims/held reservations (SC-006)

**Checkpoint**: an autonomous crew is never a runaway.

---

## Phase 7: Polish & Cross-Cutting

- [ ] T015 [P] Update `bb-plugin-postbox/skills/postbox/SKILL.md` + `README.md` with the crew tools, role briefs, and the `bb postbox crew` starter
- [ ] T016 Regression gate: engine `npm test` green (incl. T002 read + empty-JSON-body regression); `bb plugin build` clean; features 001 + 002 behavior unchanged (SC-008)
- [ ] T017 Run `quickstart.md` scenarios 1–3 live and record results
- [X] T018 Message-wake for idle members (research D8): because bb agents are turn-based, the engine wakes the relevant idle member the instant its work is available (task `completed` → wake the reviewer; review SHIP/NEEDS_WORK leaves a task `ready` → wake workers; `resume` → wake both), removing the operator nudges the first live run needed. **DONE** 2026-11-08: `src/services/waker.ts` (`Waker` interface + `BbCliWaker` via `bb thread tell <id> --mode auto`, which wakes an idle thread or harmlessly steers a live one, + `NoopWaker` default); `CrewService.wakeRole` fires fire-and-forget, autonomous-only, at the three transitions; wired real waker↔real spawner in `src/index.ts`. Tests: `tests/integration/crew.wake.test.ts` (right member woken per transition; no wakes for a non-autonomous run).

---

## Dependencies & Execution Order

- **Setup/Spike (T001)** → gates everything. If it fails, adopt the fallback before continuing.
- **Foundational (T002–T006)** → after the spike. BLOCKS the stories.
- **US1 (T007–T009)** → Foundational. The MVP (with US2's starter, it's "brief → self-driving crew").
- **US2 (T010–T011)** → Foundational (independent of US1 internals; pairs with it for the MVP).
- **US3 (T012)** → US1 (needs a real autonomous run to perturb).
- **US4 (T013–T014)** → US1 + 002 panel controls.
- **Polish (T015–T017)** → all stories.

### Critical path to MVP

T001 spike → T002–T006 foundational → T007/T008 (tools drive the engine) + T010 (starter) → T009 live self-driving run.

### Parallel opportunities

- T002 (engine read) and T005 (role briefs) are [P] (different packages/files).
- Per-tool tests in T004 can be written together.
- Deterministic tests (T003, T004, T007, T010, T013) are independent of the live checks (T009, T011, T012, T014).

---

## Implementation Strategy

**MVP** = spike → foundational → US1 + US2: give a brief + repo, the crew runs
itself to done. **Stop and validate** with T009 live.

**Then** US3 (robustness) and US4 (control/confinement) harden it, each
live-checked, before Polish.

## Notes

- `[P]` = different files, no incomplete-task dependency.
- The spike (T001) is a real gate — the whole approach depends on bb exposing the
  calling thread id to a plugin agent tool; the documented fallback keeps the
  feature feasible if it doesn't.
- Deterministic logic is unit/integration tested; agent-driven behavior is
  live-checked in bb (like 002).
- 001 + 002 are a standing regression gate (SC-008).
