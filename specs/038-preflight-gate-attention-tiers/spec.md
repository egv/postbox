# Feature Specification: Pre-Flight Crew Intake Gate (--dry-run) & Two-Tier ownerNeeded Attention Routing

**Feature Branch**: `[038-preflight-gate-attention-tiers]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`; extends `012-start-crew-from-chat`, `015-cross-crew-awareness`, `029-owned-followthrough`, and `030-crew-input-supervision`)

**Input**: Borrow `superbereza/zavod`'s zero-LLM intake form gate + optional lightweight `analyst` readiness triage + `--dry-run` pre-flight check, plus `zavod`'s critical `OwnerNeeded` split between true human product blockers («Ждёт тебя») and mechanical/convergence pauses («Добивается»).

## Problem Context

Two operational pain points waste tokens and human focus in Postbox crews today:

1. **Zero pre-flight validation before spawning agents**: Calling `postbox_start_crew` or `bb postbox crew "<brief>"` immediately creates a `crew_run` and spawns a `planner` thread — even if the spec file referenced in `<brief>` is missing required sections (e.g., Functional Requirements or Acceptance Scenarios), a configured role's provider/model pin is invalid, `isolation: 'shared'` is requested on a checkout with 40 uncommitted files, or an active sibling crew is already modifying the exact same spec/module (`015`). There is also no `--dry-run` mode to preview resolved roles, models, charter, and overlap warnings before committing resources.
2. **Alert fatigue from undifferentiated `needs_human` states**: Today, every `needs_human` pause — whether a genuine product scope question requiring the human owner, or a mechanical 3-round review convergence stall / worker launch backoff that a supervisor agent or calm afternoon review can handle — presents with identical urgency.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Deterministic Zero-Token Pre-Flight & `--dry-run` Readiness Check (Priority: P1)

Operators, CLI users (`bb postbox crew --dry-run`), chat supervisors (`postbox_start_crew({ dryRun: true })`), and the Postbox sidebar can run a deterministic, zero-LLM pre-flight check before launching a crew. Pre-flight validates:
1. Canonical `repoPath` and BB project resolution.
2. Git working tree cleanliness (warning or blocking when `isolation: 'shared'` has uncommitted changes, or verifying `baseBranch` exists when `isolation: 'worktree'`).
3. Effective merged `.postbox/crew.yaml` + project/global role roster (`planner`, `worker` roles, `reviewer` roles, `maxParallelWorkers`, model/provider tokens).
4. Optional **Spec Form Gate** (`gate.requireSpecSections` in `.postbox/crew.yaml`, e.g., `["Functional Requirements", "Acceptance"]`): parses ATX/Setext Markdown headings (ignoring fenced code blocks) in referenced `specs/<key>/spec.md` and fails fast with missing section names before spending 1 LLM token.
5. Active sibling run territory overlaps (`015`).

**Why this priority**: Catches broken config, dirty checkouts, and incomplete specs in `< 100ms` at zero LLM cost, and enables safe UI previews (`042`).

**Independent Test**: Run `POST /v1/crew/runs/preflight` (and `bb postbox crew --dry-run`) against a spec missing a required heading and against a valid spec; verify zero SQLite `crew_run` rows or BB threads are created in either case, missing headings return structured `GATE_MISSING_SECTIONS`, and valid input returns the exact resolved execution plan.

**Acceptance Scenarios**:

1. **Given** `.postbox/crew.yaml` configures `gate: { requireSpecSections: ['Functional Requirements', 'Success Criteria'] }` and `specs/099-demo/spec.md` lacks `## Success Criteria`, **When** `startRun` or `preflight` is called referencing `099-demo`, **Then** the call fails before spawning any member with `GATE_MISSING_SECTIONS` listing `['Success Criteria']`.
2. **Given** `bb postbox crew "Implement 033" --repo /path --dry-run`, **When** executed, **Then** it prints the resolved isolation mode, base branch SHA, per-role provider/model/reasoning table, active member capacity (`live/maxWorkers`), and any `015` overlapping sibling runs, exiting `0` when ready or non-zero on gate failure without mutating state.

---

### User Story 2 - Two-Tier Attention Classification (`ownerNeeded: true` vs `ownerNeeded: false`) (Priority: P2)

Every parked task, supervision event (`029`), stall diagnosis (`030`), and `paused` run summary carries an explicit deterministic `ownerNeeded: boolean` classification + `attentionTier: 'needs_owner' | 'needs_triage'`:
- **`ownerNeeded: true` (`needs_owner` — "Needs You")**:
  - Pending `postbox_crew_input_ask` Class C questions (`030` / `036`).
  - `change_request` awaiting operator `authorize`/`decline` (`needs_decision`, `023`).
  - Worker `owner_decision` blocker or Step-Back `proposal: 'escalate'` (`034`).
  - Intake Analyst `unclear` / `complex` return (Story 3).
- **`ownerNeeded: false` (`needs_triage` — "Finishing / Operator Triage")**:
  - Exhausted review cap (`FailRoundsExhausted` / Step-Back `simplify` not converged) where scope is clear but code convergence stalled.
  - Step-Back `proposal: 'split'` when out-of-budget, plain `execution_failure` tool/test error, `unknown_review_dispatch`, or `launch_exhausted` capacity stalls.

Push/external notifications (via BB's `push-notifications` integration or webhook) fire **only** on `ownerNeeded: true` transitions (deduplicated per event ID) and terminal `done` runs — never paging the human owner for mechanical `needs_triage` stalls.

**Why this priority**: Protects human attention — the scarcest resource in multi-crew orchestration — while keeping every stall visible in the sidebar and supervisor inbox.

**Independent Test**: Trigger (a) a Class C `postbox_crew_input_ask` and (b) a 3-round `NEEDS_WORK` exhaustion followed by coordinator `escalate` vs `not_converged`; verify `ownerNeeded` is `true` for Class C / scope escalations and `false` for mechanical convergence/launch stalls, and verify notification hooks only emit on `ownerNeeded === true` and `run_complete`.

**Acceptance Scenarios**:

1. **Given** a run pauses because a worker exhausted review rounds on a test flake (`ownerNeeded: false`), **When** viewing the Postbox sidebar and notification stream, **Then** the run badge shows **Needs Triage** (`attentionTier: 'needs_triage'`) without firing an urgent user push alert.
2. **Given** a crew member asks a Class C scope question or submits an `outOfScope` change request (`ownerNeeded: true`), **When** the state commits, **Then** the run surfaces **Needs You** (`attentionTier: 'needs_owner'`) at the top of the sidebar and emits exactly one notification event.

---

### User Story 3 - Optional Read-Only Intake `analyst` Gate Before Full Crew Launch (Priority: P3)

Projects opting into `gate.analystRole` in `.postbox/crew.yaml` run a fast, read-only single-turn `analyst` check before `planner` spawns, ruling `{ outcome: 'ready' | 'needs_detail' | 'unclear', reasons: string[], comment: string }`. Only `ready` proceeds to `planning`; `needs_detail` or `unclear` parks the run immediately in `paused` (`ownerNeeded: true`) with the analyst's crisp questions/split advice, verifying via `033` git status that the analyst touched zero files.

**Why this priority**: Catches contradictory or mega-epic briefs with one cheap read-only turn before spawning a multi-worker wave.

**Independent Test**: Configure `gate.analystRole: 'analyst'`; have fake analyst return `unclear` with a 1-line question; verify zero `planner`/`worker`/`reviewer` threads spawn and the run parks `paused` (`ownerNeeded: true`) surfacing the analyst's question.

**Acceptance Scenarios**:

1. **Given** `gate.analystRole` is configured, **When** the analyst returns `{ outcome: 'unclear', reasons: ['Auth token lifetime unspecified'], comment: 'Should refresh tokens rotate on use?' }`, **Then** the run transitions from `gating` to `paused` (`reason: 'intake_gate'`, `ownerNeeded: true`) and can be resumed once the operator/supervisor supplies guidance.

---

### Edge Cases

- **Code-fence ignore in Markdown heading parser**: `requireSpecSections` MUST ignore `#` lines inside ```` ``` ```` or `~~~` fenced blocks so shell comments inside examples never spoof required Markdown headings.
- **Notification failure isolation**: Notification hook/RPC errors MUST be logged (`run_notify_failed`) and MUST NEVER roll back or fail a crew state transition.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Add `POST /v1/crew/runs/preflight` and MCP `postbox_crew_preflight` (plus `--dry-run` on `bb postbox crew` and `dryRun?: boolean` on `postbox_start_crew`) returning `{ ready: boolean, checks: PreflightCheck[], resolvedConfig, territoryOverlaps }` with zero state writes.
- **FR-002**: Support optional `gate: { requireSpecSections?: string[], requireCleanSharedCheckout?: boolean, analystRole?: string }` in `.postbox/crew.yaml`, enforced both in `preflight` and at the start of `startRun` / `startFromThread`.
- **FR-003**: Compute deterministic `ownerNeeded: boolean` and `attentionTier: 'needs_owner' | 'needs_triage'` across `CrewRunSummary`, `Task`, `SupervisionEvent` (`029`), and `StallDiagnosis` (`030`).
- **FR-004**: Emit deduplicated plugin notification events (compatible with BB's `push-notifications` channel when present) strictly on `ownerNeeded: true` transitions and `run.state === 'done'`.

### Key Entities

- **PreflightReport**: Non-mutating readiness plan, resolved role/model table, git hygiene status, missing spec sections, and `015` overlaps.
- **AttentionClassification**: `{ ownerNeeded: boolean, attentionTier: 'needs_owner' | 'needs_triage', reasonCode: string }`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Deterministic `preflight` executes in `< 100ms` with `0` SQLite writes and `0` spawned threads.
- **SC-002**: 100% of specs missing configured `requireSpecSections` are caught before `planner` launch.
- **SC-003**: Urgent owner notifications fire `0` times on mechanical/capacity `needs_triage` stalls and `1` time per distinct `ownerNeeded: true` blocker.

## Assumptions & Non-Goals

- `gate` config is completely optional; repositories without `gate` in `.postbox/crew.yaml` preserve today's zero-config `startRun` behavior.
