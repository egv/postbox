# Feature Specification: Readable crew threads and automatic cleanup

**Feature Branch**: `feat/crew-awareness-recovery`
**Created**: 2026-11-11
**Status**: Ready for planning
**Input**: Postbox fills the BB sidebar with ungrouped ID-based threads. Organize
them during work, make names understandable, and clean up after completion.

## User Scenarios & Testing

### User Story 1 - Understand a running crew (Priority: P1)

The operator sees one collapsible group per crew in the existing project sidebar.
The coordinator is the group root; member names explain their roles and current
tasks. Existing crews can be organized without restarting their work.

**Independent Test**: Reconcile two running crews sharing an environment and
verify their members nest beneath the correct coordinators with meaningful
titles, while their execution settings and running work remain unchanged.

**Acceptance Scenarios**:

1. **Given** two crews sharing a checkout, **when** members appear, **then** they
   form two coordinator-rooted groups with short names rather than leading IDs.
2. **Given** a worker claims a different task, **when** organization reconciles,
   **then** the title identifies that task and any issue number within a useful
   sidebar length.
3. **Given** an operator manually renamed or reparented a previously managed
   thread, **when** reconciliation repeats, **then** the manual choice remains.

### User Story 2 - Finished work leaves the active sidebar (Priority: P1)

Settled threads from completed or cancelled runs are archived automatically.
Conversation history and crew/member links remain available in Postbox. The
operator can also clean up the existing backlog in one action.

**Independent Test**: Complete one run while another remains active; clean up
and verify only eligible members of the terminal run are archived. Repeat the
operation and obtain no duplicate effects.

**Acceptance Scenarios**:

1. **Given** a done/stopped run with idle members, **when** cleanup reconciles,
   **then** its eligible threads leave Active and history remains accessible.
2. **Given** pinned, running, queued, background, or interaction-blocked work,
   **when** cleanup runs, **then** that work is retained.
3. **Given** paused or human-actionable crews, **when** cleanup runs, **then**
   their threads remain visible.
4. **Given** a managed worktree whose uncommitted output could be removed by
   archiving, **when** cleanup runs, **then** the thread is retained and the
   reason is reported.

### User Story 3 - Recover organization after restart (Priority: P2)

Startup reconciliation repairs older Postbox threads and catches missed events.
The same policy handles future runs and the backlog, with a readable preview and
result summary available non-interactively and from the panel.

**Independent Test**: Initialize against existing mixed run states, reconcile
twice, restart the controller with persisted management metadata, then rename a
thread manually and verify later passes preserve that rename.

### Edge Cases

- Foreign threads whose titles resemble Postbox threads are never targeted.
- Historical runs may remain in the pre-embedded `<repo>/postbox.db` rather than
  the current engine database. Backfill must combine explicitly imported,
  provenance-bearing historical membership with live membership. A read-only
  coverage audit must report visible Postbox-looking threads absent from both;
  title prefixes alone still never authorize mutations. Do not migrate or
  reactivate historical orchestration records to organize their threads.
- Missing/deleted/archived coordinators do not create bogus parent links or
  require a new agent thread.
- A member can exist in BB briefly before the engine records its thread ID;
  reconciliation eventually catches it.
- Archived descendants, unrelated descendants, pinned children and nested work
  are considered before archiving an ancestor; no foreign/active work cascades.
- Failures in native BB operations are reported and retried without marking a
  failed operation successful, failing the crew, or losing manual edits.
- A run or thread that becomes active between preview and apply is retained.
- Applying organization must not wake the coordinator through automatic child
  completion notifications or alter model/provider/environment/permissions.

## Requirements

### Functional Requirements

- **FR-001**: Members MUST be grouped under their own coordinator through BB's
  native parent relation. Existing project organization preferences MUST remain
  unchanged. Coordination identity MUST be per run, not a process-wide thread ID.
- **FR-002**: Coordinator and member titles MUST describe crew, role and useful
  task context, bounded for sidebar display. Worker titles MUST follow task
  changes. No paid title-generation service is required.
- **FR-003**: Persisted management metadata MUST make repeated reconciliation
  and restart idempotent, and distinguish automatic titles/parents from later
  manual edits. Existing generic Postbox titles can be adopted on backfill.
- **FR-004**: Only members authoritatively linked to a Postbox run may be mutated.
  Title prefixes or untrusted metadata alone MUST NOT establish membership.
- **FR-005**: Eligible settled threads of `done`/`stopped` runs MUST be archived
  automatically. Paused/planning/executing/reviewing/failed runs MUST remain.
  Pinned, active/starting/stopping/pending, queued, background, and interaction
  work MUST remain. Histories and run records MUST NOT be deleted.
- **FR-006**: Cleanup MUST inspect archive cascades and environment ownership.
  It MUST NOT archive foreign/active/pinned descendants or cause loss of
  uncommitted managed-worktree output. Unknown environment safety is a skip.
  Previewed eligibility MUST be refreshed before applying mutations.
- **FR-007**: Reconcile at startup and on relevant activity/lifecycle events,
  using serialized/coalesced work and disposable handlers. Actual BB lifecycle
  events should drive native-state changes, rather than polling to infer them.
  Missed or early events MUST recover. Failures MUST be observable and retryable.
- **FR-008**: Provide a bounded typed preview/result, a noninteractive cleanup
  operation, and a panel action for cleaning finished crew threads. Share one
  policy between manual, automatic and backfill operations; no title-prefix-only
  cleanup scripts.
- **FR-009**: Organization/cleanup MUST preserve existing orchestration, claims,
  reservations, review decisions, caps, and the reviewed 015/017/018 changes.
  It MUST NOT require interrupting unrelated running crews to repair metadata.

### Key Entities

- **Crew run/member mapping**: Existing authoritative engine records, including
  the member's BB thread ID and role; reuse rather than duplicate this registry.
- **Management metadata**: Versioned Postbox namespace on a known member thread,
  including prior automatic title/parent and run/member identity.
- **Organization result**: Counts and bounded per-thread effects/skips/errors.
  Preserved work is reported without exposing credentials or raw prompts.

## Success Criteria

### Measurable Outcomes

- **SC-001**: Two active crews sharing an environment appear as two groups, and
  each member can be identified by role and current work without reading an ID.
- **SC-002**: Eligible completed-run threads disappear from Active, with zero
  deleted conversations and zero interrupted unrelated active threads.
- **SC-003**: Repeated reconciliation produces zero duplicate effects; manually
  renamed/reparented threads retain those choices across restart.
- **SC-004**: Every unsafe or failed archive has a readable skipped/error result;
  a refresh excludes work that became active after preview.
- **SC-005**: Existing backlog repair and future automatic behavior use the same
  tested policy and pass build, lint, both typechecks and the full test suite.

## Assumptions

- Reuse existing BB sidebar, thread/update/archive, metadata, environment and
  cascade APIs. No new sidebar implementation or global preference change.
- Use the existing coordinator as the root; do not spawn a synthetic group agent.
- Deterministic names can use a leading `Crew tag: crew/<name>` or a cleaned
  brief first line; role ordinals and short task/issue labels disambiguate members.
- A plugin-side controller can read engine run views and use the public BB SDK.
  This supports an operator hosting the same controller temporarily in a small
  BB-managed headless bridge if reloading the shared engine would disrupt live
  crews. The bridge is a deployment wrapper, not a separate policy or daemon;
  use the explicit `postbox` metadata namespace in either host.
- Optional hidden-worker mode, experimental row badges, new lifecycle ownership
  cascades, and unrelated auto-stop/replanning changes are outside this slice.
- Current backlog has unmanaged worktrees; preserve a conservative policy for
  managed and unknown environments as well.
