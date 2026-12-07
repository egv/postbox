# Feature Specification: Coordinator Step-Back Triage for Worker `execution_failure` & Legacy Built-in Prompt Upgrade

**Feature Branch**: `[feat/051-coordinator-execution-triage]`

**Created**: 2026-12-07

**Status**: Approved for Implementation

**Base**: `origin/main`

**Input**: GitHub Issue [#29](https://github.com/egv/postbox/issues/29) — close the autonomous crew triage gap where first-time worker `execution_failure` blockers immediately park unbound runs in human `Needs Triage` (`needs_decision` / `needs_human`) instead of routing through the Step-Back coordinator (`architect` / `planner`), and auto-upgrade unmodified legacy built-in role prompts stored in existing SQLite databases.

## Problem Context

Postbox already equips autonomous crews with a Step-Back coordinator (`architect` when configured as the Step-Back coordinator role, otherwise `planner`) that automatically diagnoses capped `NEEDS_WORK` and immediate `MAJOR_RETHINK` review spirals via `crew_recover_review` (`proposal: 'simplify' | 'split' | 'escalate'`) within a strict one-time recovery budget (`!this.coordinatorRetried(task)`), and already routes first-time `technical_dependency` worker blockers to `planner`.

However, two coupled gaps caused parallel autonomous crews (`--supervision off`) to stall prematurely in human `Needs Triage`:

1. **`execution_failure` bypasses the Step-Back coordinator (`src/services/crew.ts`)**: When a worker reports `outcome: 'failed'` with `blocker.kind === 'execution_failure'` (not `owner_decision` and not `escalationClass === 'C'`), `CrewService.reportOutcome` immediately creates a `status: 'needs_decision'` request and transitions the run to `paused` (`reason: 'needs_decision'`) without giving the crew's coordinator (`architect` / `planner`) a single triage pass to either narrow verification commands (`simplify`), extract/split a task (`split`), or escalate to the human operator (`escalate`).
2. **Frozen legacy built-in role prompts (`src/services/crew-roles.ts`)**: `CrewRolesService.ensureSeeded` only inserts `planner`, `worker`, and `reviewer` when missing. Existing `postbox.db` stores created in earlier releases retain obsolete built-in prompts (e.g., old `worker` prompts hardcoding full-repo `npm test` instead of following the project charter, and pre-Step-Back `planner`/`reviewer` prompts), even when the operator never customized the prompt text.

## Exclusive File Territory (Parallel Crew Boundary)

To guarantee zero merge conflicts with parallel Wave 4 branches `047`, `048`, `049`, and `050`, all changes for `051` MUST stay strictly within:

- **New files**:
  - `specs/051-coordinator-execution-triage/spec.md`
  - `tests/coordinator-execution-triage-051.test.ts`
- **Permitted existing files**:
  - `src/services/role-presets.ts`
  - `src/services/crew-roles.ts`
  - `src/services/crew.ts`

Do **NOT** modify `src/domain/doctor.ts`, `src/domain/red-flags.ts`, `src/adapters/providers/**`, `src/services/mission-control.ts`, `bb-plugin-postbox/**`, `src/services/project-config.ts`, or `src/adapters/shared-runner.ts`.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - One-Shot Coordinator Step-Back Triage for First-Time Worker `execution_failure` (Priority: P1)

When a worker in an unbound autonomous crew run (`run.config.mode === 'autonomous'` and no live bound supervisor thread) reports `outcome: 'failed'` with `blocker.kind === 'execution_failure'` (and `blocker.escalationClass !== 'C'`) on a task that has not yet consumed its one-time coordinator recovery budget (`!coordinatorRetried(task)`), Postbox keeps the run `executing`, records an execution-failure recovery item in `reviewRecoveries` (with the blocker reason, references, and evidence surfaced in `feedback`), and wakes/launches the Step-Back coordinator (`architect` if configured, otherwise `planner`) to dispose of it via `crew_recover_review` (`simplify` | `split` | `escalate`).

**Why this priority**: Eliminates premature human `Needs Triage` stalls on tactical Class B verification/environment hiccups while preserving a hard 1-retry cap and full auditability.

**Independent Test**: Start an autonomous unbound crew run (`supervision: 'off'`), submit a 1-task plan, claim the task as `worker`, and call `reportOutcome(..., 'failed', { kind: 'execution_failure', reason: 'full test suite timed out in unrelated module', references: ['AGENTS.md'], evidence: ['vitest timeout'] })`. Verify:
1. The blocker record (`kind: 'blocker'`) is durably recorded with `kind: 'execution_failure'`, `reason`, `references`, and `evidence`.
2. When autonomous Step-Back coordinator triage is eligible (unbound autonomous run, valid coordinator prompt, `!coordinatorRetried(task)`), the run remains `executing` (not immediately `paused`), `reviewRecoveries` exposes a `status: 'pending'` recovery entry keyed by the blocker id, and the Step-Back coordinator (`planner` or `architect`) is woken/spawned.
3. Calling `recoverReview` as the coordinator with `proposal: 'simplify'` (and `diagnosis` + `guidance`) settles any associated pending coordination state, increments `task.attempt`, returns the task to `ready` with Step-Back `diagnosis` and guidance, and wakes a worker.
4. If the worker fails a **second** time with `execution_failure` after `coordinatorRetried(task)` is `true` (or if the coordinator chooses `proposal: 'escalate'`), the task and request immediately park in `needs_human` / `needs_decision` (`Needs Triage`) and pause the run for the operator.

**Acceptance Scenarios**:

1. **Given** an unbound autonomous run with a configured Step-Back coordinator (`planner` or `architect`) and a task with `coordinatorRetried(task) === false`, **When** a worker reports `outcome: 'failed'` with `blocker.kind === 'execution_failure'` (and not `escalationClass: 'C'`), **Then** the engine creates a pending Step-Back recovery entry, withholds `needs_decision` run-pausing while recovery is `pending`, and dispatches/wakes the Step-Back coordinator.
2. **Given** a pending execution-failure Step-Back recovery, **When** the coordinator calls `crew_recover_review` with `proposal: 'simplify'` or `'split'`, **Then** the task (or split tasks) transitions back to `ready` with the coordinator's diagnosis and tactical guidance; **When** the coordinator calls `crew_recover_review` with `proposal: 'escalate'`, **Then** the request transitions to `needs_decision` and the run pauses cleanly for human triage (`reason: 'needs_decision'`).
3. **Given** `blocker.kind === 'owner_decision'`, `blocker.escalationClass === 'C'`, `run.config.mode === 'single_wave'`, an active bound supervisor (`this.input.binding(run)`), or a task where `coordinatorRetried(task) === true`, **When** a worker reports `outcome: 'failed'`, **Then** existing immediate escalation (`needs_decision` / `needs_human`) behavior is preserved without invoking coordinator auto-retry.

---

### User Story 2 - Transparent Auto-Upgrade of Unmodified Legacy Built-in Role Prompts (Priority: P1)

When `CrewRolesService` initializes or reads global built-in roles (`planner`, `worker`, `reviewer`) from an existing store, any built-in role whose `prompt` matches a known unmodified historical built-in preset from prior Postbox releases is transparently upgraded in place to the current `BUILTIN_ROLE_PRESETS` prompt (and default `description` if unmodified), while preserving operator-configured `model`, `provider`, `reasoningLevel`, `host`, `tags`, `label`, and any custom user-edited prompt text.

**Why this priority**: Ensures upgraded Postbox installations automatically pick up Step-Back, structured findings, Class A/B/C decision protocol, and charter-first check instructions without wiping operator customizations.

**Independent Test**: Seed a SQLite/Memory store with the legacy pre-Step-Back `planner`, `worker` (containing hardcoded `npm test`), and `reviewer` prompts plus custom `model: 'gpt-6.2-sol'`, `host: 'builder-1'`, and `tags: ['implementation', 'fast']`; also seed a second tenant whose `worker` prompt was custom-edited by an operator. Call `crewRoles.list(tenantId)` on both tenants and verify tenant 1's prompts upgrade to current `BUILTIN_ROLE_PRESETS` while preserving `model`, `host`, and `tags`, whereas tenant 2's custom `worker` prompt is untouched.

## Functional Requirements

- **FR-001**: `CrewService.reportOutcome` MUST route first-time (`!coordinatorRetried(task)`) worker `execution_failure` blockers (without `escalationClass === 'C'`) on unbound autonomous runs (`run.config.mode === 'autonomous'` and `!this.input.binding(run)`) into the Step-Back recovery pipeline (`review_recovery` keyed by `blockerId`) instead of immediately marking the change request `needs_decision` and pausing the run.
- **FR-002**: `CrewService.reviewRecoveries` and `CrewService.recoverReview` MUST support execution-failure recovery records alongside review-triggered recovery records: `simplify` and `split` settle the associated worker change request as coordinator-recovered and re-ready the task(s) with recorded Step-Back diagnosis/guidance; `escalate` (or coordinator launch exhaustion / `needs_operator` fallback) transitions the associated change request to `needs_decision` so `maybeCompleteRun` pauses the run for human triage.
- **FR-003**: `PLANNER_PROMPT` in `src/services/role-presets.ts` MUST document that `reviewRecoveries` may also carry first-time worker `execution_failure` blockers for Step-Back triage (`simplify` when checks/commands need tactical narrowing per repo charter, `split` when an in-scope prerequisite is missing, `escalate` for genuine Class C or unrecoverable host failures).
- **FR-004**: `src/services/role-presets.ts` and `CrewRolesService.ensureSeeded` (`src/services/crew-roles.ts`) MUST recognize known unmodified legacy built-in prompts for `planner`, `worker`, and `reviewer` and upgrade them in place to current `BUILTIN_ROLE_PRESETS` while preserving `model`, `provider`, `reasoningLevel`, `host`, `tags`, `label`, and any operator-customized prompt text.
