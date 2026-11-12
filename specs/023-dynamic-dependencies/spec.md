# Feature Specification: Dynamic dependencies

**Feature Branch**: `feat/023-dynamic-dependencies`

**Created**: 2026-11-12

**Status**: Implementation, independent review and final validation complete; ready for PR review

**Input**: Postbox issue #6 and the scoped crew brief.

## User Scenarios & Testing

### User Story 1 - Continue with a missing prerequisite (Priority: P1)

A worker identifies an in-scope missing technical prerequisite, or an authorized supervisor/planner requests a correction after submission. A planner adds bounded prerequisite work to the same run; the affected task continues only after independently accepted prerequisite work.

**Why this priority**: A static plan should not strand correct work or discard accepted work.

**Independent Test**: Submit a graph, report a dependency, amend it, independently accept design and implementation in order, and reclaim the original task in the same run.

1. **Given** a claimed task with an in-scope missing prerequisite, **when** its worker reports a technical blocker with evidence, **then** the task waits, its evidence remains visible, and the planner is woken or safely replaced while independent work proceeds.
2. **Given** a valid additive patch, **when** design completes but has no independent current-attempt SHIP, **then** implementation remains blocked; when design ships, implementation may proceed. Completion of implementation also does not unblock until its independent current-attempt SHIP.
3. **Given** the prerequisite chain ships, **when** the original task is eligible, **then** it is claimable with its prior work and history preserved, without restarting the run or redoing shipped siblings.

### User Story 2 - Distinguish decisions and accepted external work (Priority: P2)

A genuine owner decision waits visibly while independent tasks continue. A known accepted upstream artifact can instead be handed off with evidence for independent verification in this run.

**Independent Test**: Report a decision and a separate external dependency; observe the decision and independent ready work, then accept a bounded handoff task and observe only its dependent become eligible.

1. **Given** unapproved scope, product, budget or authority, **when** reported, **then** it waits for an owner decision rather than silently authorizing scope.
2. **Given** code accepted outside this run, **when** a planner adds a bounded handoff task with source and acceptance evidence, **then** its independent current-attempt SHIP, not a link or the worker's assertion, satisfies the in-run dependency.

### User Story 3 - Understand and audit the change (Priority: P3)

An operator sees why work is waiting, who requested and applied a change, and which dependencies result.

**Independent Test**: Inspect status, activity and panel after each transition and compare the reason, references, evidence, actors and dependencies.

1. **Given** a blocker or change request, **when** inspected, **then** the panel distinguishes decision, dependency and planner-update states, with actual detail and audit actors.
2. **Given** work completed but not reviewed, **when** inspected, **then** it is shown as awaiting review rather than shipped.

### Edge Cases

- Duplicate requests or patches are idempotent only for identical payloads; reuse with changed content conflicts. Stale revisions, concurrent claims or reviews, invalid edges and failed transactions leave no partial change.
- A retired planner is replaced within the same run without reviving its identity; no duplicate active planner is created by racing wakeups.
- Legacy failed reports remain compatible and retain existing needs-human behavior. Execution/infrastructure failures remain distinct from decisions and technical dependencies.
- A dependency suggestion does not grant authority, create scope, or discover an issue. Claimed, completed, shipped or unrelated existing task descriptions and edges cannot be rewritten; the reported task is first released through its outcome transition before an edge can be added.
- A paused run stays paused unless explicitly resumed; pending planning alone must not mark it done. Current-attempt acceptance, not historical SHIP, is decisive.

## Requirements

### Functional Requirements

- **FR-001**: Accept structured `technical_dependency`, `owner_decision`, and `execution_failure` blockers with nonempty reason, issue/source references, evidence and optional suggested prerequisite; retain legacy outcome calls and their current behavior.
- **FR-002**: A worker may suggest only for its own claimed task; an authorized supervisor/operator or live planner may explicitly request a post-submission change. Persist requester, scope rationale and affected task IDs. A worker cannot approve scope or apply a patch.
- **FR-003**: An in-scope request wakes the responsible planner or safely creates a replacement if retired; the planner receives the request and evidence. Unapproved scope remains an owner decision. Continue independent eligible work.
- **FR-004**: A planner applies only additive new tasks and dependency edges to eligible unclaimed, unfinished existing tasks, within authorized run scope. Reject missing, duplicate, cross-run or cyclic references, modifications of claimed/completed tasks, unauthorized and out-of-scope changes atomically.
- **FR-005**: Preserve IDs, descriptions, code, accepted SHIP, attempts, claim/review/reservation history and independent work. Recover the reported task in place only after its claim is released, with a fresh attempt and blocker context; do not reset the graph or erase history.
- **FR-006**: Every prerequisite is satisfied only by an independent SHIP for its current attempt. A completed task awaiting review is not shipped. Design and implementation are distinct accepted gates; do not infer acceptance from issue/document existence.
- **FR-007**: Patch validation, revision comparison and all writes are atomic with claims, outcomes, reviews and readiness changes. Concurrent changes conflict or serialize, never silently override one another; failures roll back entirely. Post-commit asynchronous roster work must not overwrite newer run state.
- **FR-008**: Requests and patches use durable idempotency keys; exact retries return their original result and conflicting reuse is rejected, including across restart.
- **FR-009**: Persist blockers, requests, patch details, resulting edges, revisions and requester/planner/applier identities, scoped to the existing tenant/run and accessible through equivalent HTTP, MCP and plugin operations.
- **FR-010**: Show needs decision, waiting for dependency, planner updating graph, actual reason/references/evidence, resulting dependencies and audit identities. Counts distinguish current-attempt SHIP from completed awaiting review.
- **FR-011**: Permit an explicitly verified external accepted-code handoff as a bounded same-run task with source and evidence and independent current-attempt review; never import another run's task or assume acceptance from a URL or worker assertion.
- **FR-012**: A genuine decision remains visible and does not stop independent ready work. Execution failure is separately visible and cannot silently authorize scope. A paused run is resumed explicitly under existing operator rules.
- **FR-013**: Tests precede handlers and demonstrate meaningful RED, covering both stores and transport seams, exact two-gate progression, preservation, conflicts, idempotency, rejection, independent work, rollback, restart and handoff without real bb agents.

### Key Entities

- **Blocker**: classification, reason, references, evidence, suggested prerequisite and reporting task/actor.
- **Change request**: durable authorized scope, requester, affected tasks, status and revision.
- **Amendment**: planner/applier, idempotency key, additive tasks and edges, validation result and revision.
- **Acceptance**: independent review of the current task attempt, distinct from completion.

## Success Criteria

- **SC-001**: The reproduced two-stage dependency completes in one run with no repeated accepted sibling and no premature claim at either review gate.
- **SC-002**: Every rejected or conflicting mutation leaves all graph, review, claim and audit state unchanged; identical retries do not create duplicates.
- **SC-003**: Each blocker and successful change exposes its rationale, evidence, actors and resulting dependencies after restart.
- **SC-004**: Independent eligible work remains claimable during a decision or planner update; a verified handoff can unblock its dependent without a repeated owner decision.

## Assumptions and scope

Existing local/operator and tenant authorization apply; no new identity system, GitHub watcher, shared pool, cross-run injection, reservation identity change, FleetOS change or deployment. The run's accepted brief and explicit operator authorization establish scope; ambiguous authority is a decision, not planner inference.

## Clarification decisions

- A technical suggestion is not scope approval; a live planner may apply an in-scope request, while uncertain scope goes to the operator.
- A reported task relinquishes its claim before additive edges are installed; already claimed or completed work cannot be rewritten.
- An external prerequisite is represented by a reviewed verification task in the current run, never by a foreign task ID.
- A run paused by existing behavior requires explicit resume; executing runs keep independent work moving.
