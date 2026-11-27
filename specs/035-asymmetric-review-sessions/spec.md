# Feature Specification: Asymmetric Review-Loop Session Memory (Sticky Worker Rework & Fresh Reviewer Contexts)

**Feature Branch**: `[035-asymmetric-review-sessions]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`)

**Input**: Borrow `superbereza/zavod`'s deliberate session-memory asymmetry in `review_loop`: keep the Worker continuous across rework rounds of the same task (preserving investigation context and prompt cache), while running each Reviewer attempt in a fresh, un-anchored session.

## Problem Context

Postbox currently manages both `worker` and `reviewer` crew members as symmetric, long-lived pooled threads across the entire `crew_run` (`src/services/crew.ts`):

1. **Reviewer anchoring bias**: A single `reviewer` thread stays alive for the whole run, reviewing `T1` attempt `0`, `T1` attempt `1`, `T2` attempt `0`, and `T1` attempt `2` inside one growing conversation window. By attempt `1` or `2`, the reviewer is heavily anchored on its earlier prose critique (either rubber-stamping a cosmetic patch without re-checking surrounding invariants, or fixating on pet framing) and suffers degraded attention from cross-task context pollution.
2. **Lost worker context on rework**: When `T1` receives `NEEDS_WORK` and returns to `ready`, pull-based `crew_claim_task` hands `T1` (`attempt = 1`) to whichever worker calls `claimTask` first. If Worker B claims `T1` while Worker A (who implemented `attempt = 0`, read 20 files, and ran the test suite) finishes milliseconds later, Worker B must re-read the entire area from scratch, doubling token spend and latency.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Fresh Un-Anchored Reviewer Session per Review Attempt (Priority: P1)

Every task review (`(taskId, attempt)`) runs in a fresh, single-purpose reviewer thread/session rather than an immortal run-wide reviewer conversation. Once the reviewer calls `crew_submit_review`, its member record settles to `finished` and its hidden BB thread is cleanly archived/closed.

**Why this priority**: Eliminates cross-attempt anchoring and cross-task context bloat in code reviews — directly raising defect catch rates and reducing false-negative rubber-stamping.

**Independent Test**: Run a task requiring 2 review attempts (`NEEDS_WORK` -> rework -> `SHIP`) and a sibling task; verify each review spawns a distinct reviewer member/thread bound to `(taskId, attempt)` and finishes immediately upon `crew_submit_review`.

**Acceptance Scenarios**:

1. **Given** a task `T1` enters `completed` at `attempt = 0`, **When** Postbox dispatches review, **Then** it launches a fresh reviewer member scoped to `(T1, attempt = 0)` (subject to `NativeLaunches` capacity) whose initial prompt carries `T1`'s spec/description, diff coordinates, and immutable Class B decisions — with zero conversation history from other tasks or prior attempts.
2. **Given** that reviewer calls `crew_submit_review` for `(T1, attempt = 0)` returning `NEEDS_WORK`, **When** the transaction commits, **Then** that reviewer member transitions to `finished` (releasing its global member slot) and `T1` (`attempt = 1`) will receive a brand-new reviewer member upon re-completion.
3. **Given** multiple tasks complete simultaneously in a wide wave, **When** `healRoster` schedules ephemeral reviewers, **Then** concurrent active reviewers are bounded by `maxParallelReviewers` (default `min(2, maxParallelWorkers)`) and `globalMemberLimit`.

---

### User Story 2 - Sticky Worker Affinity on Task Rework (Priority: P2)

When a task transitions from `completed` back to `ready` via `NEEDS_WORK` (`attempt > 0`), Postbox records `preferredWorkerActorId = task.claimedBy` with a bounded affinity lease (default `45s`). If the original worker is alive in the run, it gets first claim priority on its own rework (and is woken directly with the rework notice); if that worker is `dead`, busy past the affinity window, or declines, any idle worker of the matching role claims the task without starvation.

**Why this priority**: Preserves the original worker's loaded file context, mental model, and provider KV/prompt cache across fix rounds without creating single-worker head-of-line blocking.

**Independent Test**: With 2 live idle workers (`W1`, `W2`), have `W1` complete `T1` (`attempt = 0`) and receive `NEEDS_WORK`. Have `W2` call `crew_claim_task` immediately while `W1` is alive and idle; verify `W2` skips `T1` (claiming `T2` if available) while `W1` claims `T1` (`attempt = 1`), and verify `W2` *can* claim `T1` once `affinityExpiresAt` elapses or if `W1` is marked `dead`.

**Acceptance Scenarios**:

1. **Given** `W1` completed `T1` (`attempt = 0`) and `T1` receives `NEEDS_WORK`, **When** `T1` enters `ready` (`attempt = 1`), **Then** `T1` sets `preferredActorId = W1` and `affinityUntil = now + reworkAffinityMs`, and Postbox wakes `W1` specifically before broadcasting to other idle workers.
2. **Given** `W1` is alive and `now < T1.affinityUntil`, **When** another worker `W2` calls `crew_claim_task`, **Then** `claimOneReadyTask` assigns `W2` any other `ready` task first and withholds `T1` for `W1` unless `W1` is currently `claimed` on another long-running task and `reworkBusySteal` is enabled or `now >= T1.affinityUntil`.
3. **Given** `W1` transitions to `dead` via `LivenessReaper`, **When** `W2` calls `crew_claim_task`, **Then** `T1`'s affinity hold clears immediately and `W2` claims `T1` with zero delay.

---

### Edge Cases

- **Custom reviewer roles (`007`)**: Ephemeral reviewer dispatch MUST honor task/project custom `reviewer` role model/provider pins (`006`/`014`).
- **Supervised reviewer questions (`030`)**: If a per-attempt reviewer calls `postbox_crew_input_ask`, its member stays `active` (`expectedWait = true`) across the owner reply/continue cycle and transitions to `finished` only after `crew_submit_review` commits.
- **Opt-out / pooled fallback**: `.postbox/crew.yaml` supports `reviewerLifecycle: 'per_attempt' | 'pooled'` (default `'per_attempt'`) so tiny low-latency test runs can still opt into pooled reviewers if desired.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Add `reviewerLifecycle: 'per_attempt' | 'pooled'` (default `'per_attempt'`) and `reworkAffinitySeconds` (default `45`, range `0..600`) to `CrewRunConfig` and `.postbox/crew.yaml`.
- **FR-002**: In `per_attempt` mode, `CrewService` MUST NOT eagerly spawn an idle reviewer at `submitPlan` time; instead, `healRoster` MUST spawn a target-bound reviewer member (`targetTaskId`, `targetAttempt`) only when a task enters unreviewed `completed` state.
- **FR-003**: A target-bound reviewer calling `crew_submit_review` for a task/attempt other than its bound `(targetTaskId, targetAttempt)` MUST be rejected with `FORBIDDEN`, and upon valid `crew_submit_review` commit, the engine MUST atomically mark that reviewer member `finished` (and schedule hidden thread archival via `postbox-organizer` / plugin cleanup).
- **FR-004**: On `NEEDS_WORK` (and coordinator Step-Back `simplify`), `CrewService` MUST persist `preferredActorId` (the worker that reported `attempt`) and `affinityUntil = now + reworkAffinitySeconds * 1000` on the task, waking `preferredActorId` directly.
- **FR-005**: `claimOneReadyTask` MUST enforce `preferredActorId` while `now < affinityUntil` and `preferredActorId` is an `active`/`spawning` member not holding another `claimed` task; once `preferredActorId` is `dead`/`finished`, holds another claimed task, or `now >= affinityUntil`, any role-eligible worker MAY claim the task.

### Key Entities

- **TaskAffinity**: `preferredActorId: string | null`, `affinityUntil: string | null` on `task`.
- **TargetBoundReviewer**: `targetTaskId: string | null`, `targetAttempt: number | null` on `crew_member`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: In `per_attempt` mode, 0% of review turns share conversation context with an earlier review attempt or an unrelated task.
- **SC-002**: When the original worker is alive and idle at `NEEDS_WORK` time, >=95% of rework attempts are claimed by the original worker without starving ready tasks when that worker dies or is busy.
- **SC-003**: Idle runs waiting on long worker tasks hold `0` idle reviewer slots against `globalMemberLimit` (freeing capacity compared to eager `submitPlan` reviewer spawning).

## Assumptions & Non-Goals

- Workers remain reusable across sequential distinct tasks (`T1 -> T3`) once `T1` ships or finishes; only reviewers default to single-attempt lifecycles.
