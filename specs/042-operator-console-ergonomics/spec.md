# Feature Specification: Direct Sidebar Crew Launch, One-Click Scoped Approvals & Auto-Resume on Retry

**Feature Branch**: `[042-operator-console-ergonomics]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`; refines `007-tag-based-role-routing`, `012-start-crew-from-chat`, `018-task-recovery`, `028-review-recovery`, and `030-crew-input-supervision`)

**Input**: Fix concrete Postbox operator UX and state-machine papercuts uncovered during the `zavod` vs. Postbox architecture audit: (1) `retryTask` leaving `paused` runs stuck in `paused`, (2) clunky manual Plugin Settings string copy-pasting for `reopen-review` / `resolve-decision` / `adopt`, (3) missing "Start Crew" UI in the sidebar + 1-LLM-turn `/crew` tax, and (4) silent invalid role fallback in `submitPlan`.

## Problem Context

Auditing `origin/main` (`src/services/crew.ts` and `bb-plugin-postbox/`) surfaced four concrete friction points in day-to-day operator control:

1. **UI "Retry task" leaves a `paused` run stuck**: When the last active task parks in `needs_human`, `maybeCompleteRun` transitions `run.state` to `paused` and finishes all members (`016`). When the operator opens `RecoveryForm` in `bb-plugin-postbox/app.tsx`, types guidance, and clicks **Retry task** (`CrewService.retryTask`), the task flips to `ready`, **but** `if (run.state === 'executing')` skips waking/spawning workers! The run sits idle in `paused` with a `ready` task until the operator notices and separately clicks **Resume** in the header (whereas `continueEmbeddedApproval` and `postbox_advance_handoff` auto-resume).
2. **Copy-pasting composite approval strings into global Plugin Settings**: To run `bb postbox reopen-review`, `bb postbox resolve-decision`, or `postbox_crew_input_adopt`, an operator currently has to construct an exact `<threadId>/<runId>/<taskKey>/<attemptOrEventId>` token and paste it into single-slot global BB Plugin Settings text boxes (`reviewReopenApproval`, `workerDecisionApproval`, `inputAdoptionGrant`) before invoking the CLI/tool!
3. **No "Start Crew" form in the Postbox sidebar & `/crew` burns a chat LLM turn**: `bb-plugin-postbox/app.tsx` is monitor-only for run creation, and `/crew <brief>` rewrites the chat prompt to ask the active LLM to call `postbox_start_crew`, spending an unnecessary LLM turn before planning even starts.
4. **Inconsistent invalid `task.role` handling (`submitPlan` vs `amendGraph`)**: `submitPlan` silently rewrites an unknown or `reviewer`-kind `task.role` to `'worker'` with a log warning (`crew.ts`), whereas `amendGraph` rejects it with `INVALID_PLAN` — hiding planner role-key typos!

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Auto-Resume `paused` Runs on Operator `retryTask` & Strict `submitPlan` Role Parity (Priority: P1)

1. When an operator calls `retryTask` (`POST /v1/crew/runs/:id/tasks/:taskId/retry`) on a run that is currently `paused` due to `needs_human` / `needs_decision` (and **not** manually paused via explicit operator Pause, i.e., `run.summary?.manualPause !== true`), `CrewService.retryTask` atomically transitions `run.state` from `paused -> executing` (`autoResume?: boolean`, default `true`) and triggers `healRoster` / worker wakeup immediately!
2. `CrewService.submitPlan` validates `task.role` with the exact same strictness as `amendGraph`: any unknown role key or non-`worker`-kind role key is rejected with `400 INVALID_PLAN` listing the project's valid worker role keys rather than silently routing specialized tasks to the generic `'worker'` role.

**Why this priority**: Eliminates a confusing two-click trap that makes operators think "Retry task" is broken, and catches planner role typos immediately so specialized models/prompts (`007`/`014`) are never silently bypassed.

**Independent Test**: Pause a 1-task run on `needs_human`, call `POST /v1/crew/runs/:id/tasks/:taskId/retry` with guidance, and verify `run.state` becomes `executing` and a worker spawns in one action (while a run with `manualPause: true` stays `paused` unless explicitly resumed). Submit a plan with `role: 'typo-worker'` and verify `INVALID_PLAN` lists valid worker roles.

**Acceptance Scenarios**:

1. **Given** a run in `state: 'paused'` (`summary.reason: 'needs_human'`, `manualPause !== true`) with task `T1` in `needs_human`, **When** the operator submits `retryTask(runId, T1, { guidance })`, **Then** `T1` becomes `ready`, `run.state` transitions to `executing`, and `healRoster` spawns/wakes an eligible worker immediately.
2. **Given** an operator explicitly clicked **Pause** (`summary.manualPause === true`), **When** the operator edits/retries `T1` while preparing multiple task fixes, **Then** `T1` becomes `ready` while `run.state` remains `paused` until the operator clicks **Resume** (or passes `autoResume: true` explicitly).
3. **Given** a planner calls `crew_submit_plan` with `task.role = 'reviewer'` or `'nonexistent'`, **When** validated, **Then** `submitPlan` throws `INVALID_PLAN` naming the offending `taskId`, `role`, and allowed `worker`-kind role keys.

---

### User Story 2 - Attested One-Click Scoped Approvals in the Postbox Sidebar UI (Priority: P2)

Instead of pasting `<threadId>/<runId>/<taskKey>/<attempt>` tokens into global BB Plugin Settings, operators viewing a parked task in `bb-plugin-postbox/app.tsx` can authorize **Reopen Exhausted Review**, **Resolve Worker Decision**, or **Bind/Adopt Supervisor Thread** directly via dedicated modal forms in the Postbox sidebar panel:
- The UI modal displays the exact forensic target (`runId`, `taskKey`, `attempt` / `failureEventId`, latest reviewer verdict or worker refusal) and requires explicit scope/guidance text + confirmation click.
- The plugin server handler (`bb-plugin-postbox/server.ts`) executes the continuation directly against the embedded engine using UI RPC session authority + exact `expectedRevision` / forensic lineage CAS — keeping the exact same anti-replay safety guarantees without touching global Plugin Settings!

**Why this priority**: Removes high-friction manual token crafting while preserving every single forensic safety invariant from `028`/`030`.

**Independent Test**: Park a task at exhausted review (`needs_operator`) and another at `workerFailureProof`; invoke the new plugin UI RPC endpoints `reopenExhaustedReview` and `resolveWorkerDecision` with matching `expectedRevision` and `approvedScope`; verify both transition cleanly to `executing` + `ready` and reject stale revisions or mismatched `attempt`/`failureEventId`.

**Acceptance Scenarios**:

1. **Given** a task parked with `reviewRecovery.status === 'needs_operator'` at `attempt = 3`, **When** the operator submits the sidebar **Reopen Review** dialog with `approvedScope` and `expectedRevision`, **Then** the plugin RPC atomically records the operator reopen, increments `attempt`, resumes the run if `paused`, and wakes a worker — with zero edits to BB Plugin Settings.
2. **Given** a stale UI tab submitting `reopenExhaustedReview` with an outdated `expectedRevision` or `parkedAttempt`, **When** called, **Then** the RPC rejects with `409 CONFLICT` and zero state mutation.

---

### User Story 3 - Direct "New Crew Run" Drawer in Sidebar Panel (with Pre-Flight Preview) (Priority: P3)

`bb-plugin-postbox/app.tsx` includes a **New Crew** button/drawer scoped to the currently active BB project:
- Lets the user enter/paste a brief (or pick an existing `specs/<key>/` folder from a dropdown!), toggle `isolation: 'worktree' | 'shared'`, optionally adjust `maxParallelWorkers`, and see live pre-flight readiness & `015` territory overlap checks (`038` when available) before clicking **Launch Crew**.

**Why this priority**: Makes the Postbox sidebar self-sufficient for launching, steering, and recovering crews without requiring CLI commands or burning a chat LLM turn via `/crew`.

**Independent Test**: Open the New Crew drawer in test harness, select project + brief + `isolation: 'worktree'`, submit via plugin RPC `startCrewRun`, and verify the run enters `planning` immediately and focuses in the sidebar detail view.

**Acceptance Scenarios**:

1. **Given** an active project in BB, **When** the user opens **New Crew**, enters a non-empty brief, and clicks **Launch Crew**, **Then** the plugin RPC starts the run directly on the embedded/configured engine (`0` chat LLM turns spent before `planner` spawns) and selects the new run in the sidebar.

---

### Edge Cases

- **Backward compatibility for CLI approval settings**: Existing CLI commands (`bb postbox reopen-review` / `resolve-decision`) continue to honor settings-based tokens for headless/remote CLI automation, while interactive UI users get native RPC actions.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Update `CrewService.retryTask` (`src/services/crew.ts`) to accept optional `autoResume?: boolean` (default `true`): when `run.state === 'paused'` and `run.summary?.manualPause !== true`, atomically transition `run.state` to `executing`, clear pause summary reason, and invoke `healRoster` / worker wakeup after commit.
- **FR-002**: Enforce strict worker-role validation in `CrewService.submitPlan` matching `CrewService.amendGraph` (`INVALID_PLAN` on unknown or non-`worker`-kind `task.role`, including valid worker role keys in the error message).
- **FR-003**: Add authenticated plugin UI RPC handlers (`reopenReviewFromUi`, `resolveWorkerDecisionFromUi`, `startCrewFromUi`, `listProjectSpecs`) in `bb-plugin-postbox/server.ts` + engine service methods enforcing `expectedRevision` and exact forensic target matching (`parkedAttempt` / `failureEventId`).
- **FR-004**: Add **New Crew** launch drawer and inline **Reopen Review** / **Resolve Decision** modals to `bb-plugin-postbox/app.tsx`.

### Key Entities

- **UiScopedApprovalInput**: `{ runId, taskId, expectedRevision, parkedAttempt?: number, failureEventId?: string, approvedScope: string }`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Retrying a `needs_human` task on a non-manually-paused run resumes execution in **1 click** (`0` orphaned `ready` tasks inside `paused` runs).
- **SC-002**: Operator review-reopen and worker-decision continuations require **0** manual Plugin Settings edits from the BB UI.
- **SC-003**: 100% of invalid `task.role` values in `submitPlan` are caught at plan submission time rather than silently routed to `'worker'`.

## Assumptions & Non-Goals

- UI RPC handlers remain strictly human-operator surfaces (registered on BB's webview RPC channel, never exposed as crew-member MCP tools).
