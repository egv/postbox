# Feature Specification: Local Run Integration Branches, Task Worktree Handoffs & Deterministic Git Guards

**Feature Branch**: `[033-worktree-branch-guards]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`)

**Input**: Borrow deterministic worktree slot/branch isolation and post-step Git cleanliness/commit guards from `superbereza/zavod`, fixing Postbox's disconnected per-thread `worktree` mode and unguarded `shared` checkout handoffs.

## Problem Context

Today, local Postbox crews offer two `workingContext.isolation` modes (`shared` and `worktree`), and both have structural safety gaps:

1. **`isolation: 'shared'` (default)** spawns planner, parallel workers, and reviewers inside the exact same checkout (`repoPath`), relying solely on prompt compliance with `crew_reserve` (`001`/`017`) and telling agents *"Do NOT commit, branch, or open PRs"*. One worker's half-written edit or broken compile corrupts sibling workers' and reviewers' test runs, and nothing stops a reviewer from accidentally mutating tracked files.
2. **`isolation: 'worktree'`** (`BbCliSpawner` in `src/services/spawner.ts`) passes `--new-environment worktree --base-branch <base>` to **every** `bb thread spawn` call. Because planner, each worker, and reviewer are separate BB threads, each receives an isolated worktree off `baseBranch` with **no run integration branch and no commit/SHA handoff** — a reviewer in its own fresh worktree cannot see a worker's uncommitted (or sibling-worktree) work, and downstream wave tasks do not inherit upstream wave changes.
3. **Zero post-turn Git verification**: Neither `crew_report_outcome(completed)` nor `crew_submit_review` deterministically verifies that a worker actually committed changes (`HEAD` advanced and tree clean) or that a reviewer left the working tree untouched.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Coherent Task-to-Reviewer SHA Handoff & Run Integration Branch (Priority: P1)

When an operator starts a crew run with `isolation: 'worktree'`, Postbox creates a run-level integration branch (`postbox/run-<runId>`) from `baseBranch`. Each claimed task attempt works on a task branch/worktree rooted at the current run integration tip, commits its work, hands the exact `reviewedSha` to the reviewer, and upon `SHIP` fast-forwards or cleanly merges `reviewedSha` into `postbox/run-<runId>` before dependent tasks become `ready`.

**Why this priority**: Makes `isolation: 'worktree'` genuinely functional end-to-end for multi-wave local crews without manual git choreography or dirty shared checkouts.

**Independent Test**: Start a 2-wave `worktree` crew (`T1 -> T2`); verify `T1`'s worker commits on its task branch, the reviewer inspects `T1`'s exact `reviewedSha`, `SHIP` advances `postbox/run-<runId>`, and `T2`'s worker starts from a tree already containing `T1`'s shipped commit while `main` and the user's primary checkout remain untouched.

**Acceptance Scenarios**:

1. **Given** a crew run started with `isolation: 'worktree'` and `baseBranch: 'main'`, **When** the run enters `executing`, **Then** Postbox creates `refs/heads/postbox/run-<runId>` at the resolved SHA of `main` and records `baseSha` and `integrationBranch` on the run.
2. **Given** a worker claims task `T1` (`attempt = 0`), **When** it completes `T1` and calls `crew_report_outcome({ outcome: 'completed' })`, **Then** Postbox records the task attempt's `baseSha` and `headSha` (`reviewedSha`) and exposes that exact diff range (`baseSha...headSha`) and checkout coordinate to the reviewer.
3. **Given** a reviewer submits `SHIP` for `T1` at `expectedAttempt`, **When** `postbox/run-<runId>` integrates `T1`'s `headSha`, **Then** dependent task `T2` transitions to `ready` and claims against the updated `postbox/run-<runId>` tip.

---

### User Story 2 - Deterministic Post-Worker & Post-Reviewer Git Invariant Guards (Priority: P2)

Postbox deterministically validates repository state at the boundaries of worker completion and review submission so phantom completions, uncommitted leftovers, and rogue reviewer edits fail closed rather than corrupting run state.

**Why this priority**: Enforces *"a wrong status is worse than a rejection"* — catching un-committed edits or accidental reviewer mutations deterministically in milliseconds instead of trusting prompts.

**Independent Test**: Have a fake/test worker call `crew_report_outcome(completed)` with zero commits or dirty untracked files, and have a test reviewer modify a file before calling `crew_submit_review`; verify both calls are rejected with structured error codes and zero state corruption.

**Acceptance Scenarios**:

1. **Given** a `worktree`-isolated task attempt at `baseSha`, **When** the worker calls `crew_report_outcome({ outcome: 'completed' })` with uncommitted tracked/untracked changes (excluding ignored Postbox scratch metadata) or with `HEAD === baseSha`, **Then** the engine rejects the call with `DIRTY_WORKTREE` or `NO_COMMITS_PRODUCED` while keeping the task `claimed` so the worker can commit and retry reporting.
2. **Given** a rework attempt (`attempt > 0`) following `NEEDS_WORK` on `previousReviewedSha`, **When** the worker calls `crew_report_outcome({ outcome: 'completed' })` with `HEAD === previousReviewedSha`, **Then** the engine rejects the call with `NO_REWORK_COMMIT` rather than re-sending identical code to review.
3. **Given** a reviewer inspecting `reviewedSha`, **When** the reviewer calls `crew_submit_review` after modifying or creating files in the review worktree or moving `HEAD`, **Then** the engine rejects the review with `REVIEWER_MODIFIED_TREE`, resets/quarantines the tainted review checkout, and preserves the task's unreviewed `completed` state for a clean review.

---

### User Story 3 - Parallel Sibling Merge Reconciliation & Bounded Worktree Slot Reuse (Priority: P3)

When two parallel tasks in the same wave both `SHIP` off the same `postbox/run-<runId>` base SHA, Postbox cleanly integrates the second task onto the updated run integration branch (when non-conflicting) or escalates a structured merge conflict (`technical_dependency` / `integration_conflict`) instead of silently dropping commits; finished worktree slots are recycled safely across waves.

**Why this priority**: Enables true parallel worker fan-out under `isolation: 'worktree'` without unbounded disk growth or silent branch divergence.

**Independent Test**: Run two parallel tasks `T1` and `T2` editing disjoint files off the same `baseSha`; verify both `SHIP` and both commits appear on `postbox/run-<runId>`. Run a second pair editing the same lines; verify the second `SHIP` surfaces a structured `integration_conflict` recovery instead of corrupting the branch.

**Acceptance Scenarios**:

1. **Given** parallel tasks `T1` and `T2` branched from `S0`, and `T1` ships first advancing `postbox/run-<runId>` to `S1`, **When** `T2` receives `SHIP` with non-overlapping changes, **Then** the engine cleanly rebases/merges `T2` onto `S1` (recording `integratedSha: S2`) and advances `postbox/run-<runId>` to `S2`.
2. **Given** `T2`'s changes conflict with `S1`, **When** integration fails `git merge-tree` / rebase cleanly, **Then** `T2` is not marked integrated; it transitions to a structured conflict rework attempt against `S1` with the exact conflicting file list attached.

---

### Edge Cases

- **Symlink / path escape in repo scratch metadata**: Any engine-read metadata path inside a worktree MUST be checked with `lstat` / `O_NOFOLLOW` so a repository symlink cannot trick the engine into reading or ignoring files outside the worktree.
- **Interrupted or dead worker with uncommitted work**: When `LivenessReaper` marks a worker `dead` in `worktree` mode, uncommitted work in its task worktree is preserved on a rescue ref (`refs/postbox/rescue/<runId>/<taskId>/<attempt>`) before the slot is reused, never silently `rm -rf`'d without forensic retention.
- **Backward compatibility for `isolation: 'shared'`**: Existing `shared` mode remains selectable for lightweight/non-git workspaces, while git repositories can default to `worktree` via `.postbox/crew.yaml` (`isolation: worktree`).
- **Git hook / credential isolation**: Engine git operations (`branch`, `rev-parse`, `status`, `merge-tree`) run non-interactively (`GIT_TERMINAL_PROMPT=0`) with explicit timeouts and never invoke network remotes during local wave integration.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: In `isolation: 'worktree'`, `CrewService` MUST create and track a run-scoped integration branch (`postbox/run-<runId>`) rooted at the resolved commit SHA of `workingContext.baseBranch` (defaulting to repository `HEAD`).
- **FR-002**: Each claimed task attempt in `worktree` mode MUST execute in an isolated task branch/worktree (`postbox/<runId>/<taskKey>/a<attempt>`, or recycled per-project slot directory) checked out at the current `postbox/run-<runId>` SHA (or at the task's prior attempt SHA on same-task rework when `postbox/run-<runId>` has not conflicted).
- **FR-003**: Role prompt presets (`src/services/role-presets.ts`) MUST adapt git instructions by isolation mode: `shared` forbids committing/branching, whereas `worktree` instructs workers to commit their changes on the assigned task branch and leave a clean working tree without pushing or opening PRs.
- **FR-004**: `crew_report_outcome({ outcome: 'completed' })` in `worktree` mode MUST deterministically verify via Git that: (a) `git status --porcelain` (excluding `.git/info/exclude` engine paths) is empty, (b) `HEAD` is a descendant of `attemptBaseSha` with at least one new commit, and (c) on `attempt > 0`, `HEAD !== previousReviewedSha`. Violations MUST return structured `409 CONFLICT` / `422` errors (`DIRTY_WORKTREE`, `NO_COMMITS_PRODUCED`, `NO_REWORK_COMMIT`) without mutating task state.
- **FR-005**: When waking or spawning a reviewer for a `completed` task in `worktree` mode, Postbox MUST point the reviewer at a checkout of the exact `reviewedSha` and supply `attemptBaseSha...reviewedSha` in both HTTP/MCP task status and review context.
- **FR-006**: `crew_submit_review` in `worktree` mode MUST deterministically verify that the review checkout's `HEAD === reviewedSha` and `git status --porcelain` is empty. If violated, `crew_submit_review` MUST reject with `REVIEWER_MODIFIED_TREE`, record a forensic activity event, and leave the task unshipped at `completed`.
- **FR-007**: Upon valid `SHIP` in `worktree` mode, Postbox MUST integrate `reviewedSha` onto `postbox/run-<runId>` (fast-forward when `attemptBaseSha === integrationTip`, or clean non-interactive merge/cherry-pick otherwise) before `recomputeReady` unblocks dependent tasks. If Git reports a content conflict, the task MUST re-queue for conflict resolution against the new `integrationTip` (bounded by `reviewIterationCap`) with the conflicting paths attached.
- **FR-008**: HTTP `/v1/crew/runs/:id/detail` and MCP `crew_status` MUST expose `integrationBranch`, `baseSha`, `integrationSha`, and per-task `reviewedSha` / `integratedSha` identically across transports (Constitution Principle I).

### Key Entities

- **RunGitState**: `baseBranch`, `baseSha`, `integrationBranch`, `integrationSha` stored on `crew_run`.
- **TaskAttemptGitRecord**: `(runId, taskId, attempt, baseSha, reviewedSha, integratedSha?, rescueRef?)` recorded in SQLite.
- **WorktreeSlotPool**: Bounded per-project directory pool managing reusable git worktrees and clean teardowns on `finishRunMembers`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 100% of worker `completed` reports in `worktree` mode with zero commits or dirty trees are rejected deterministically prior to waking a reviewer.
- **SC-002**: 100% of reviewer submissions that dirty the working tree or move `HEAD` are rejected with `REVIEWER_MODIFIED_TREE` and zero mutation of `postbox/run-<runId>`.
- **SC-003**: Multi-wave `worktree` crew runs (`Wave 1 -> Wave 2`) leave every `SHIP`ped task's commits reachable on `postbox/run-<runId>` while leaving the user's primary checkout at `repoPath` byte-for-byte unchanged.

## Assumptions & Non-Goals

- Pushing branches to GitHub and opening Pull Requests remains owned by either the operator/supervisor (`029`) or cross-host shared GitHub mode (`026`), not implicit in local `worktree` runs.
- `isolation: 'shared'` remains supported without commit requirements so existing non-worktree workflows and unit tests keep working unchanged.
