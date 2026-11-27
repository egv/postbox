# Feature Specification: Class A / B / C Decision Protocol & Immutable Task Decision Ledger

**Feature Branch**: `[036-decision-taxonomy-log]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`; integrates with `030-crew-input-supervision`)

**Input**: Borrow `superbereza/zavod`'s Class A / B / C decision taxonomy and reviewer-tamper-proof Class B decision log (`.zavod/decisions.md`), adapting it into a typed, SQLite-backed Postbox task decision ledger surfaced to reviewers, supervisors, and operators.

## Problem Context

Autonomous and supervised (`030`) crew agents constantly encounter underspecified micro-choices (internal helper structure, tie-breaking edge cases, error code naming, explicit non-goals within a task). Without an explicit decision protocol:

1. **Supervised runs (`030`) get interrupted by tactical trivia**: Cautious agents call `postbox_crew_input_ask` for routine implementation choices they should own themselves, stalling parallel waves on human latency.
2. **Reviewers fight workers over undocumented tactical choices**: When an autonomous worker chooses Option X over Option Y silently, a fresh reviewer frequently flags *"why didn't you do Option Y or handle out-of-scope case Z?"* as `NEEDS_WORK`, sparking multi-round churn over valid tactical trade-offs.
3. **Operators lack an executive decision trail**: Reviewing a completed 8-task crew run requires reading raw diffs or long agent transcripts to discover what non-obvious trade-offs workers made along the way.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Immutable Per-Attempt Class B Decision Ledger & Reviewer Context Injection (Priority: P1)

Workers decide tactical implementation choices (**Class B**) autonomously without stopping or asking, recording structured `{ what, why, alternative }` entries in `crew_report_outcome`. Postbox stores those decisions immutably per `(runId, taskId, attempt)` in SQLite (so no reviewer or sibling worker can alter or erase them) and automatically injects them into the Reviewer's prompt with explicit calibration: *do not re-litigate an accepted Class B decision or boundary unless it violates a spec FR or Class A constraint*.

**Why this priority**: Directly cuts unnecessary worker-reviewer rework rounds and produces a clean audit trail with zero extra tool round-trips.

**Independent Test**: Have a worker call `crew_report_outcome(completed)` with 2 Class B decisions; verify they are persisted in SQLite, rendered verbatim in the task review context returned by HTTP/MCP, immutable against reviewer actions, and carried forward for worker reference on subsequent attempts.

**Acceptance Scenarios**:

1. **Given** a worker completing task `T1` (`attempt = 0`), **When** it calls `crew_report_outcome` with `decisions: [{ what: 'Used synchronous fs.readFileSync on startup config', why: 'Config is <64KiB and loaded once before server listen', alternative: 'Async fs/promises startup loader' }]`, **Then** the engine validates and stores the decision list immutably against `(runId, T1, attempt = 0)`.
2. **Given** `T1` (`attempt = 0`) has recorded Class B decisions, **When** a reviewer inspects `T1` via `crew_status` or its initial review prompt (`035`), **Then** the recorded Class B decisions are included in typed `taskDecisions` and formatted context with instruction not to block on a documented Class B choice unless it breaches the spec/brief or introduces a `P1`/`P2` defect.
3. **Given** `T1` enters `attempt = 1` after `NEEDS_WORK`, **When** the worker claims `T1` (`attempt = 1`), **Then** prior attempt decisions are provided in the claim payload so the worker can retain valid ones and supersede changed ones in `attempt = 1`'s report.

---

### User Story 2 - Class A / B / C Guardrails on `postbox_crew_input_ask` & Worker Refusals (Priority: P2)

Postbox formalizes the three decision classes across prompts, `postbox_crew_input_ask` (`030`), and `crew_report_outcome` blockers (`023`):
- **Class A (Upfront Spec / Charter)**: Tech stack/new dependencies, architectural/module boundaries, auth/security model, persistent schema contracts, user-visible product behavior.
- **Class B (Tactical Autonomy)**: File/function naming, internal data structures, local error phrasing, and bounded trade-offs inside approved Class A scope — **MUST NEVER trigger `postbox_crew_input_ask` or `owner_decision` failure**.
- **Class C (Mid-Run Escalation)**: Discovered contradiction in the spec/brief, missing external secret/capability, or required change to a Class A boundary — **ONLY Class C** may invoke `postbox_crew_input_ask` or `blocker.kind = 'owner_decision'`.

**Why this priority**: Keeps supervised and autonomous crews moving fast while ensuring every human interruption is genuinely worthy of owner attention.

**Independent Test**: Attempt `postbox_crew_input_ask` without a `classCReason` (`'spec_contradiction' | 'class_a_boundary_change' | 'missing_capability_or_secret'`) and `impactedBoundary`; verify validation rejects un-classified tactical questions with guidance to decide as Class B and log in `decisions`.

**Acceptance Scenarios**:

1. **Given** a crew member calling `postbox_crew_input_ask`, **When** the request omits `escalationClass: 'C'` + `reasonCategory` (`spec_contradiction` | `architecture_or_schema_boundary` | `security_or_auth_policy` | `user_behavior_scope` | `missing_external_prerequisite`), **Then** the tool rejects the call with `CLASS_B_AUTONOMOUS_REQUIRED` instructing the agent to make the best tactical choice and record a Class B decision.
2. **Given** a valid Class C question answered by the supervisor via `postbox_crew_input_reply`, **When** the worker continues and completes the task, **Then** the resolved owner answer is automatically appended to the run's decision ledger as a `class: 'C'` owner-ratified decision (`ratifiedBy: supervisorActorId`) so reviewers never challenge the owner's ruling!

---

### User Story 3 - Consolidated Run Decisions Digest in Sidebar & Exportable PR Summary (Priority: P3)

The Postbox sidebar panel (`bb-plugin-postbox/app.tsx`) and `/v1/crew/runs/:id/detail` expose a consolidated **Decisions** section aggregating the latest shipped attempt's Class B decisions and ratified Class C rulings across all tasks in the run, with one-click Markdown export (`## Decisions`) for PR descriptions or supervisor handoffs (`029`).

**Why this priority**: Gives humans a 15-second architectural review digest of *why* the crew built things the way it did before merging.

**Independent Test**: Complete a 3-task run containing Class B worker decisions and 1 ratified Class C supervisor reply; verify `GET /v1/crew/runs/:id/detail` returns `decisionsDigest` containing only the winning/latest attempt's decisions and Markdown export renders clean `- [T1 · B] <what> — <why> (alt: <alternative>)` bullets.

**Acceptance Scenarios**:

1. **Given** task `T1` had decision `D0` on failed `attempt = 0` and revised decision `D1` on shipped `attempt = 1`, **When** viewing the run's `decisionsDigest`, **Then** `D1` is shown as active in the summary digest while `D0` remains preserved in historical attempt inspection.

---

### Edge Cases

- **Payload bounds**: Each decision field (`what`, `why`, `alternative`) MUST be non-blank and `<= 512` UTF-8 chars, max `12` decisions per task attempt, rejecting bloated prose dumps (`INVALID_BODY`).
- **Tasks with zero non-obvious choices**: `decisions` is optional (or `[]`), meaning trivial tasks incur zero ceremony.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Extend `ReportOutcomeInput` contract across HTTP and MCP (`crew_report_outcome`) with optional `decisions?: Array<{ what: string; why: string; alternative: string }>` (max 12 items, each field trimmed `1..512` chars).
- **FR-002**: Store task decisions in an append-only SQLite table `task_decision(id, tenant_id, crew_run_id, task_id, attempt, class, actor_id, what, why, alternative, created_at)` with no update/delete API exposed to reviewers or sibling workers.
- **FR-003**: Automatically record supervisor-resolved `postbox_crew_input_reply` (`resolution: 'guidance'`) and `decideChange` (`authorize`) rulings as `class: 'C'` entries in `task_decision` so downstream reviewers see owner-ratified decisions alongside worker `class: 'B'` decisions.
- **FR-004**: Include `decisions` in `claimTask` rework context, reviewer task payloads, and `GET /v1/crew/runs/:id/detail` (`decisionsDigest` + Markdown formatter).
- **FR-005**: Require `reasonCategory` on `postbox_crew_input_ask` and `owner_decision` worker blockers (`023`), updating built-in `planner`, `worker`, and `reviewer` role presets with crisp Class A / B / C rules.

### Key Entities

- **TaskDecision**: Immutable `(tenantId, crewRunId, taskId, attempt, class: 'B' | 'C', actorId, what, why, alternative)`.
- **DecisionsDigest**: Run-level projection of active decisions from shipped/latest task attempts plus run-wide Class C rulings.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 100% of supervisor `postbox_crew_input_reply` rulings are automatically visible to the task's reviewer without manual copy-paste, preventing reviewers from rejecting owner-approved directions.
- **SC-002**: Tactical micro-choice escalations via `postbox_crew_input_ask` drop by requiring explicit Class C boundary justification, while every non-trivial task's trade-offs appear in the run's `Decisions` summary.

## Assumptions & Non-Goals

- Class B decisions do not grant workers authority to violate spec FRs, edit unreserved paths in `shared` mode, or expand scope (which reviewers continue to flag as `P2` per `034`).
