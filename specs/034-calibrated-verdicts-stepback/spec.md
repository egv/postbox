# Feature Specification: Structured P1/P2/P3 Verdicts, Anti-Bloat Rules & Scoped Architect Step-Back

**Feature Branch**: `[034-calibrated-verdicts-stepback]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`; extends `023-dynamic-dependencies` and `028-review-recovery`)

**Input**: Borrow calibrated `P1`/`P2`/`P3` structured review verdicts, explicit anti-scope-creep `P2` rules, immediate `MAJOR_RETHINK` escalation, and `zavod`'s Architect `stepback` with `ABase..HEAD` scoped bonus review + automatic follow-up task creation.

## Problem Context

Postbox `028` (`crew_recover_review`) added bounded coordinator recovery after `reviewIterationCap` (`3`) failed `NEEDS_WORK` rounds, but real crew runs still suffer from three review-loop pathologies:

1. **Unstructured prose verdicts & uncalibrated nitpicking**: `crew_submit_review` accepts `{ decision, feedback: string }`. Reviewers frequently mix critical bugs with speculative edge-case hardening, or return `SHIP` while mentioning a real defect in prose (or block on style nitpicks). Worse, reviewers rarely penalize over-engineering — prompting workers to pile on defensive layers that trigger new bugs in round 2 (`review spiral`).
2. **Delayed `MAJOR_RETHINK` handling**: In `src/domain/review.ts` (`applyReview`), `MAJOR_RETHINK` on attempt `0` or `1` re-queues the task to `ready` just like `NEEDS_WORK`, wasting two full worker attempts patching a fundamentally broken design before hitting the cap at attempt `3`.
3. **Unscoped recovery review ("moving goalposts")**: When the coordinator (`028`) grants its single `retry` on a stalled task, the subsequent review round re-reviews the entire task without scope bounds. If the reviewer invents a brand-new `P2` on lines untouched by the recovery fix, the task exhausts its one-time recovery budget and parks permanently in `needs_human`.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Structured `P1`/`P2`/`P3` Verdicts & Anti-Bloat Calibration (Priority: P1)

Reviewers submit structured `findings[]` alongside `decision` and `feedback`, classified as `P1` (breaks stated outcome, data loss/corruption, security hole in normal use), `P2` (real defect in normal use, missing spec requirement, **or unrequested scope/abstraction — naming what to delete**), or `P3` (hypothetical/adversarial edge cases, extra hardening, style). The engine deterministically enforces verdict-severity consistency: `P1`/`P2` findings block `SHIP`, while `P3`-only findings allow `SHIP` and remain visible on the run timeline.

**Why this priority**: Stops review churn at the source by calibrating reviewers against over-hardening and catching contradictory verdicts deterministically.

**Independent Test**: Submit `SHIP` with a `P2` finding (rejected with `CONTRADICTORY_VERDICT`), `NEEDS_WORK` with zero `P1`/`P2` findings (rejected with `NON_BLOCKING_NEEDS_WORK`), and `SHIP` with two `P3` findings (accepted as `SHIP` with `P3` findings preserved in task detail).

**Acceptance Scenarios**:

1. **Given** a completed task awaiting review, **When** a reviewer calls `crew_submit_review` with `decision: 'SHIP'` and `findings: [{ severity: 'P3', file: 'src/a.ts', line: 14, summary: 'optional timeout tuning' }]`, **Then** the engine records `SHIP`, retains the `P3` finding on the review record, and unblocks dependents.
2. **Given** a completed task awaiting review, **When** a reviewer calls `crew_submit_review` with `decision: 'SHIP'` and any `P1` or `P2` finding (or `decision: 'NEEDS_WORK'` with an empty `findings` array when structured findings are supplied), **Then** the engine rejects the submission with `CONTRADICTORY_VERDICT` without advancing task state.
3. **Given** the built-in `reviewer` preset, **When** rendered for any crew run, **Then** its prompt explicitly defines `P1`, `P2` (including unrequested scope/migrations/concepts with instruction to *name code to delete*), and `P3` (non-blocking).

---

### User Story 2 - Architect Step-Back Diagnosis & Immediate `MAJOR_RETHINK` Routing (Priority: P2)

When a task exhausts `reviewIterationCap` on `NEEDS_WORK` **or** receives `MAJOR_RETHINK` on **any** attempt (`0, 1, ...`), Postbox dispatches a Step-Back review recovery (handled by the `planner` or an optional dedicated `architect` coordinator role in `.postbox/crew.yaml`). The Step-Back agent traces the full sequence of attempts and findings to identify the single design choice causing the spiral and submits one of three structured proposals: `simplify` (refactor/delete inside the task for 1 bonus round), `split` (ship/keep essential core and split/supersede remaining work), or `escalate` (Class C owner question).

**Why this priority**: Eliminates wasted worker turns after an early `MAJOR_RETHINK` and replaces generic coordinator "try again" guidance with structured anti-spiral root-cause diagnosis.

**Independent Test**: Submit `MAJOR_RETHINK` on attempt `0`; verify the task immediately enters `review_recovery` (without looping to attempt `1` worker) and the coordinator can resolve it via `crew_recover_review` with `proposal: 'simplify' | 'split' | 'escalate'`.

**Acceptance Scenarios**:

1. **Given** a task at `attempt = 0`, **When** a reviewer submits `decision: 'MAJOR_RETHINK'`, **Then** `applyReview` immediately parks the task for Step-Back coordinator triage instead of re-queueing `ready` for blind worker retries.
2. **Given** a pending `review_recovery`, **When** the coordinator calls `crew_recover_review`, **Then** it supplies structured `{ diagnosis, proposal: 'simplify' | 'split' | 'escalate', guidance, keepFindings?, splitTasks? }`, persisted immutably in SQLite and rendered in the Postbox sidebar.
3. **Given** `proposal: 'split'`, **When** `crew_recover_review` commits, **Then** the engine atomically narrows the current task's description/scope for one final attempt (or marks superseded scope split out) and inserts the declared `splitTasks` into the run DAG via `amendTaskGraph` within the same transaction.

---

### User Story 3 - Scoped Bonus Review ("A-Round") & Automatic Out-of-Diff Follow-Up Tasks (Priority: P3)

When Step-Back chooses `proposal: 'simplify'`, Postbox records the pre-stepback reference (`stepbackBaseSha` or prior attempt snapshot) and grants exactly **one** bonus attempt. In that bonus review ("A-Round"), reviewers verify prior blocking findings plus changes since `stepbackBaseSha`, marking each finding `inDiff: boolean` and optional `class: 'security' | 'data_loss' | 'auth'`. Out-of-diff `P2`s outside those critical classes **do not block `SHIP`** — instead, the engine automatically converts them into dependent follow-up tasks on the crew DAG!

**Why this priority**: Prevents reviewers from moving goalposts on the final recovery attempt while ensuring legitimate pre-existing `P2` defects are captured as tracked tasks rather than lost.

**Independent Test**: Run a task through Step-Back `simplify`; have the A-Round reviewer report zero `P1`s, zero `inDiff: true` `P2`s, and one `P2` with `inDiff: false` (non-security) at `src/legacy.ts:42`; verify the engine records `SHIP` on the current task and atomically appends a dependent `ready` follow-up task referencing `src/legacy.ts:42`.

**Acceptance Scenarios**:

1. **Given** an A-Round review after `proposal: 'simplify'`, **When** the reviewer reports findings where every `P1` count is `0`, every `inDiff: true` `P2` count is `0`, and no `P2` has `class` in `['security', 'data_loss', 'auth']`, **Then** `inDiff: false` `P2` findings are classified as `deferred`, the current task transitions to `SHIP`, and each deferred `P2` (up to a bounded cap of `5`, grouped per file/topic) is atomically inserted as a dependent `worker` task in the same `crew_run`.
2. **Given** an A-Round review, **When** any finding is `P1`, `P2` with `inDiff: true`, or `P2` with `class: 'security' | 'data_loss' | 'auth'`, **Then** the task blocks and transitions to `needs_human` (`status: 'needs_operator'`) with no further autonomous retry budget.

---

### Edge Cases

- **Backward compatibility for legacy callers**: If `crew_submit_review` is called without `findings[]` by an older client/test, existing `decision` + non-blank `feedback` behavior works unchanged; when `findings[]` is present (and required in A-Round reviews), deterministic severity validation applies.
- **Follow-up task explosion guard**: Auto-generated follow-up tasks from A-Round `deferred` `P2`s MUST be marked `origin: 'stepback_followup'` — if a follow-up task itself later enters Step-Back, it MUST NOT recursively spawn grandchild follow-up tasks (max follow-up depth = `1`).
- **Optional dedicated `architect` role**: Projects may configure an `architect` role (`kind: 'coordinator'` or `stepbackRole` in `.postbox/crew.yaml`, e.g., high-reasoning Opus/GPT) for Step-Back diagnosis while keeping `planner` lightweight; defaults to `planner` when unset.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Extend `ReviewFinding` contract across HTTP (`/v1/crew/runs/:id/tasks/:taskId/reviews`) and MCP (`crew_submit_review`, `crew_status`) with `{ severity: 'P1' | 'P2' | 'P3', file: string, line?: number, summary: string, inDiff?: boolean, class?: 'security' | 'data_loss' | 'auth' }`.
- **FR-002**: Deterministically reject `crew_submit_review` with `409 CONTRADICTORY_VERDICT` when `decision === 'SHIP'` and `findings` contains any `P1` or blocking `P2`, or when `decision !== 'SHIP'` and a supplied `findings` array contains zero blocking findings.
- **FR-003**: Update `applyReview` (`src/domain/review.ts`) so `MAJOR_RETHINK` at *any* attempt transitions the task directly into Step-Back `review_recovery` eligibility (one-time per task) rather than consuming remaining ordinary worker rework attempts.
- **FR-004**: Extend `crew_recover_review` (`028`) to accept structured `diagnosis` and `proposal: 'simplify' | 'split' | 'escalate'` (maintaining backward compatibility with `action: 'retry' | 'escalate'`).
- **FR-005**: Extend `amendTaskGraph` (`src/domain/taskgraph.ts`, `023`) to allow a coordinator resolving an active `review_recovery` with `proposal: 'split'` to revise the parked task's scope and insert dependent/sibling split tasks in one atomic SQLite transaction.
- **FR-006**: On `proposal: 'simplify'`, mark the task attempt `isStepbackRound = true` (recording `stepbackBaseSha` when `033` git state is present). Require A-Round `crew_submit_review` findings to include `inDiff: boolean`, evaluate blocking status via `isStepbackBlocking(finding)`, and atomically append `origin: 'stepback_followup'` tasks (depth cap `1`, count cap `5`) for non-blocking `inDiff: false` `P2`s when the round otherwise ships.
- **FR-007**: Update built-in `reviewer` and `planner` prompts (`src/services/role-presets.ts`) with `zavod`'s calibrated `P1`/`P2`/`P3` definitions, anti-bloat `P2` rule, and 5-step Step-Back spiral diagnosis method.

### Key Entities

- **ReviewFinding**: Structured severity-tagged finding stored in `review.findings_json` (nullable JSON column on `review` table).
- **StepbackRecord**: Durable diagnosis, `proposal`, `stepbackBaseSha`, and `deferredFollowupTaskIds` stored in `crew_change_record`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Zero `SHIP` verdicts containing `P1` or un-deferred `P2` findings are accepted by HTTP or MCP endpoints.
- **SC-002**: `MAJOR_RETHINK` on attempt `0` saves 2 redundant worker executions per occurrence (100% routed straight to coordinator Step-Back).
- **SC-003**: Stalled tasks resolved via Step-Back `simplify` converge to `SHIP` + tracked follow-up tasks even when pre-existing out-of-diff `P2`s exist in surrounding files.

## Assumptions & Non-Goals

- One-time autonomous Step-Back retry cap per task from `028` (`coordinatorRetried`) remains strictly `1` — Step-Back never creates unbounded autonomous loops.
- When git commit state (`033`) is unavailable (e.g. `isolation: 'shared'`), `inDiff` is attested by the reviewer against the Step-Back `guidance` scope rather than git SHA range, and labeled accordingly in audit records.
