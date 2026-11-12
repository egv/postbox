# Feature Specification: Recover parked crew tasks

**Feature Branch**: `feat/crew-awareness-recovery`
**Created**: 2026-11-10
**Status**: Ready for planning
**Input**: FleetOS crews need to recover `needs_human` tasks after a scope correction or reservation conflict, without launching another run.

## User Scenarios & Testing

### User Story 1 - Retry a parked task in its existing crew (Priority: P1)

An operator resolves a task's blocker, records guidance and optionally revises
its description, then returns it to the existing crew. The operator can resume
a paused crew with its previous successful work and review history intact.

**Why this priority**: Correctly refused tasks currently require a full relaunch.
**Independent Test**: Park a prerequisite, retry it with guidance, resume the same
run, ship its retry, and complete its previously blocked dependent.

**Acceptance Scenarios**:

1. **Given** a paused run with a parked task and a blocked dependent, **when** an
   operator retries the task, **then** it is claimable once its prerequisites
   are satisfied and the run remains paused until explicitly resumed.
2. **Given** the resumed run, **when** the retried task ships, **then** its
   dependent becomes ready and the run completes without a replacement run.
3. **Given** an executing run with independent work and a parked task, **when**
   the operator retries the parked task, **then** execution continues and the
   recovered task is scheduled with the operator's guidance.

### User Story 2 - Recover from the crew panel (Priority: P2)

The operator can supply guidance and optionally revise the task description in
the crew panel, see a retry action result, and use the existing Resume control.

**Why this priority**: Recovery should be available where parked tasks are shown.
**Independent Test**: Open a parked task, retry with a correction, and confirm
the refreshed task and activity show the change.

**Acceptance Scenarios**:

1. **Given** a parked task in a paused or executing run, **when** the operator
   submits nonempty guidance through the panel, **then** the task is recovered
   and the panel refreshes; an error remains visible and preserves the input.

### Edge Cases

- Retrying a task in a different tenant or run is refused without mutation.
- Retrying a non-parked task or a terminal run is refused without mutation.
- A recovered task with unsatisfied dependencies remains blocked.
- Empty or whitespace-only guidance/descriptions are refused.
- A run paused with finished members must spawn replacements on Resume.
- Prior attempts and reviews remain available; the recovered task has a fresh
  attempt and no stale claim. Successful siblings remain untouched.
- When a reviewer requests rework, the next worker receives the review feedback
  with the task context; a generic wake message alone is insufficient.

## Requirements

### Functional Requirements

- **FR-001**: Operators MUST be able to recover one `needs_human` task in a
  paused or executing run, with required nonempty guidance and an optional
  nonempty replacement description. Other task/run states MUST be refused.
- **FR-002**: Recovery MUST clear the claim, increment the attempt, preserve
  prior reviews and successful siblings, and choose ready/blocked according to
  prerequisites being shipped. Guidance MUST be visible to the next worker.
- **FR-003**: A paused run MUST remain paused after recovery. Resume MUST restore
  workers/reviewers as necessary so the same run can ship the recovered task
  and unblock its dependents. Recovery in an executing run MUST schedule work.
- **FR-004**: Recovery MUST record an activity entry containing operator identity,
  task, guidance, and any description revision. Counts and summaries MUST
  reflect current task state after recovery and resume.
- **FR-005**: Recovery MUST be available non-interactively and through the crew
  panel, with the same validation and tenant/run scoping at every surface.
- **FR-006**: Existing shipping, review, reservation, and worker-cap behavior
  MUST retain their lifecycle and decision semantics when recovery is unused.
- **FR-007**: When a reviewer returns a task for rework, the next worker MUST
  receive the latest review feedback through the existing claim context.
  Feedback delivery MUST preserve the stored task description and review history
  and MUST NOT change review caps, decisions, or dependency scheduling.

### Key Entities

- **Crew task**: Existing task identity, description, dependencies, attempt,
  claim, and state; recovered in place.
- **Recovery activity**: Durable operator guidance tied to the run and task.
- **Crew run**: Existing lifecycle and roster; no replacement run is created.

## Success Criteria

### Measurable Outcomes

- **SC-001**: A parked prerequisite and its dependent can both ship using one
  original run, with zero relaunches and zero repeated successful tasks.
- **SC-002**: Every successful recovery includes readable guidance and preserves
  prior review history.
- **SC-003**: Invalid recovery attempts leave every task and run unchanged.
- **SC-004**: An operator can recover a parked task from the crew panel and
  resume it using the existing Resume action.

## Assumptions

- Existing operator authorization and tenancy rules apply. This does not add
  cross-owner delegation or a new access-control model.
- Recovery is explicit, one task at a time. Automatic planner rescoping,
  automatic retries, and bulk recovery are out of scope.
- Guidance is appended to the task context and recorded as activity so it
  reaches workers through the existing claim response and survives restarts.
- The reservation fix in feature 017 is prepared alongside this feature.
