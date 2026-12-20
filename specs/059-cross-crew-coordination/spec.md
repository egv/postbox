# Feature Specification: Cross-Crew Collaboration, Project Blackboard & Pluggable Coordination (GitHub Runner Pool)

**Feature Branch**: `[feat/059-cross-crew-coordination]`

**Created**: 2026-12-20

**Status**: Approved for Dogfooding

**Base**: `origin/main` (`51f6f6a`, building on `015`, `026`, `033`, `036`, `044`, `045`, `054`–`057`)

**Input**: Enable multiple concurrent GitHub Runner crews working on the same repository to look around before planning, avoid duplicate work, coordinate shared interfaces/files autonomously as **Class B** decisions (escalating only true spec/architecture contradictions as **Class C**), and produce non-interfering Git commits & PRs — starting with a **Hybrid** model (Project Blackboard + bounded Planner-to-Planner Pacts) behind a **pluggable `CrossCrewArbiter` interface** so a dedicated **Team Lead agent** can be swapped in later with zero execution-layer rewrites.

---

## Problem Context

Today, multiple crews running on the same GitHub repository through the shared runner pool (`src/services/shared.ts`, `src/adapters/shared-runner.ts`, `src/adapters/worktree-slots.ts`) operate completely blind to one another:

1. **No upfront peer visibility**: When a Planner claims a `planning` assignment for Issue #B, `SharedService.assignmentView()` supplies only Issue #B's brief. The Planner cannot see active or recently delivered sibling runs in the same `scopeId`, their planned tasks, file territories, declared API/schema contracts, or Class B/C decisions. Two crews routinely duplicate helper/schema work or invent incompatible interfaces.
2. **Read-only awareness (`015`) is local-only and unenforceable**: Feature `015` added optional prefix overlap events on local `CrewService`, with no shared-pool contracts, no peer-to-peer coordination, and no cross-crew task dependencies.
3. **No cross-crew scheduling or Git chaining**: `SharedService.prerequisites()` only checks intra-run `task.dependsOn`, and `WorktreeSlotPool` always branches `postbox/run-<runId>` from `baseBranch` (`main`). Crew B cannot wait for Crew A's prerequisite task/run or build on Crew A's shipped `postbox/run-A` commits, causing avoidable merge conflicts at PR delivery time.
4. **No live intersection detection**: When parallel crews independently ship commits onto `postbox/run-A` and `postbox/run-B` that modify the same lines, neither crew discovers the conflict until a human tries to merge both PRs into `main`.

---

## Architectural Principle: Pluggable `CrossCrewArbiter` Seam

To start fast with the **Hybrid** model while preserving a clean drop-in path for a dedicated **Team Lead agent** later, this spec strictly separates **permanent coordination state & enforcement** from **pluggable arbitration policy**:

- **Permanent Coordination Core** (shared across all modes):
  - **Project Blackboard** (`ProjectBlackboardSnapshot` per `(tenantId, scopeId)`).
  - **Cross-Crew Pact Ledger** (`shared_cross_crew_pact`) and **Cross-Crew Dependency Ledger** (`shared_cross_crew_dep`).
  - **Bus-Native Milestone Bulletins** (`BusService` events routed only to intersecting runs, satisfying Constitution Principle VI).
  - **Git Chaining & Merge-Tree Conflict Probe** (`WorktreeSlotPool` + `git-guards.ts`).
  - **Wait-for-Upstream-Merge PR Delivery Gate** (`SharedService.advanceDelivery` + `shared-qa-pr.ts`).
- **Pluggable Policy (`CrossCrewArbiter`)** configured per scope via `coordinationMode: 'hybrid' | 'team_lead'` (default `'hybrid'`):
  - **`HybridPeerArbiter` (implemented in `059`)**: Auto-accepts unilaterally safe Class B coordination (`sequence`, `deduplicate`) on plan submit, and triggers bounded 2-round Planner-to-Planner pact negotiation (`coordination` assignments) only when two runs actively collide on files or contracts.
  - **`TeamLeadArbiter` (future plug-in, out of scope for `059`)**: Implements the same `CrossCrewArbiter` interface, dispatching `team_lead` arbitration turns instead of peer Planner pacts while writing the exact same `CrossCrewPact` and `CrossCrewDependency` records.

---

## Dogfooding Slice Topology (`Slice 1 -> Slice 2 & Slice 3`)

Feature `059` is partitioned into **three independently shippable slices** designed to be executed by Postbox's own GitHub Runner crew:

| Slice | Scope | Dependencies | Exclusive File Territory |
| :--- | :--- | :--- | :--- |
| **Slice 1 (P1 — MVP)** | **Project Blackboard, Pluggable `CrossCrewArbiter`, Territory/Contracts on Plan & Unilateral Class B Coordination** | None (lands first on `main`) | **New**: `src/domain/cross-crew.ts`, `src/services/cross-crew.ts`, `tests/integration/cross-crew-blackboard-059.test.ts`<br>**Existing**: `src/domain/shared.ts`, `src/domain/wave1-types.ts`, `src/contracts/shared-schema.ts`, `src/contracts/shared.ts`, `src/store/sqlite/schema.ts`, `src/store/sqlite/sqlite-store.ts`, `src/store/memory.ts`, `src/store/store.ts`, `src/services/shared.ts` (plan/blackboard/scope config hooks), `src/adapters/shared-runner.ts` (blackboard prompt injection) |
| **Slice 2 (P1)** | **Cross-Crew Dependencies, `postbox/run-<id>` Git Branch Chaining & Wait-for-Merge PR Delivery** | Slice 1 | **New**: `tests/integration/cross-crew-git-deps-059.test.ts`<br>**Existing**: `src/services/shared.ts` (`prerequisites`, `refreshReady`, `advanceDelivery`, upstream failure handling), `src/services/pool-invites.ts` (`git_state` peer handoff), `src/adapters/worktree-slots.ts` (peer branch fetch & integration), `src/adapters/shared-runner.ts` (peer base sync), `src/services/shared-qa-pr.ts` (wait-for-upstream-merge PR gate + Class B pact decisions in PR body) |
| **Slice 3 (P2)** | **Bounded Peer-to-Peer Pact Negotiation, Coalesced Milestone Bulletins, Early `git merge-tree` Conflict Probe & Mission Control / Dashboard Visibility** | Slice 1 (parallel with Slice 2) | **New**: `src/services/cross-crew-pacts.ts`, `tests/integration/cross-crew-pacts-059.test.ts`<br>**Existing**: `src/services/cross-crew.ts` (wire `negotiate_pact` + bulletins), `src/services/shared.ts` (`pact_propose`/`pact_respond`/`conflict_report` + `coordination` assignments), `src/adapters/git-guards.ts` (`probePeerConflicts`), `src/adapters/shared-runner.ts` (`coordination` turn + post-SHIP conflict probe), `src/services/shared-github.ts` (Dashboard peer coordination line), `src/services/mission-control.ts` (surface `waiting_on_peer_pact` / `waiting_on_peer_run` / active pacts) |

---

## User Scenarios & Testing *(mandatory)*

### User Story 1 — "Look Around Before Planning": Project Blackboard & Unilateral Class B Coordination (Slice 1, Priority: P1)

When Issue #B is admitted on a GitHub repository where Issue #A is already active (or recently delivered), Issue #B's Planner automatically receives a compact **Project Blackboard** snapshot of sibling runs (brief titles, declared `territory[]`, exported `contracts[]`, task summaries, Class B/C decisions, and `postbox/run-*` SHAs). When submitting its plan (`postbox_shared_plan`), Planner B declares its own `territory[]`, `contracts[]`, and any `peerRelations[]`. If Planner B unilaterally decides to **sequence** dependent tasks behind older Peer A or **deduplicate** redundant work, the configured `CrossCrewArbiter` (`HybridPeerArbiter`) accepts the Class B coordination immediately, persists the `CrossCrewPact` + `CrossCrewDependency` records, logs a Class B entry in `task_decision`, and allows unrelated tasks in Crew B to begin immediately.

**Why this priority**: Solves the biggest failure mode (blind duplicate work and silent interface clashes) with zero extra LLM turns on the common path, while establishing the durable `CrossCrewArbiter` seam and storage tables for Slices 2, 3, and future `TeamLeadArbiter`.

**Independent Test**: Admit Run A and commit a plan touching `src/billing/` with contract `"BillingLedger.recordCharge"`. Admit Run B in the same `scopeId`; verify `postbox_shared_blackboard` and Run B's `planning` assignment view include Run A's territory, contract, and tasks. Have Run B submit a plan declaring a `sequence` relation behind Run A's `billing-schema` task (and a `deduplicate` note); verify `HybridPeerArbiter` commits an `accepted` Class B pact, persists a `waiting` `CrossCrewDependency`, writes a Class B `task_decision` entry, and returns the pact in `postbox_shared_status`. Verify `coordinationMode` validates `'hybrid' | 'team_lead'` on `SharedScopeInput` (default `'hybrid'`).

**Acceptance Scenarios**:

1. **Given** an active Run A with planned tasks, `territory: ['src/billing']`, and `contracts: ['POST /v1/invoices']`, **When** Run B claims a `planning` assignment in the same `scopeId`, **Then** `assignmentView` includes a bounded `projectBlackboard` snapshot (capped at `<= 16 KiB`, prioritizing overlapping/most-recent active runs) and `SharedRunner.turnkeyPrompt()` renders it into the Planner prompt.
2. **Given** Run B submits `postbox_shared_plan` with `territory`, `contracts`, and a unilateral `sequence` or `deduplicate` relation targeting older Run A, **When** `CrossCrewArbiter.evaluatePlan()` runs in `'hybrid'` mode, **Then** the coordinator atomically commits the plan, records an `accepted` `CrossCrewPact` (`arbiterMode: 'hybrid'`), persists any `CrossCrewDependency` rows, and appends a Class B `task_decision` (no GitHub `needs-author` escalation).
3. **Given** Run B submits a plan with disjoint territory and no declared peer overlap, **When** `CrossCrewArbiter.evaluatePlan()` runs, **Then** it returns `allow` with zero extra assignments, zero pacts, and zero latency overhead.
4. **Given** a plan declaring invalid territory prefixes (absolute paths, `..`, globs) or a circular cross-crew dependency (`A -> B -> A`), **When** `postbox_shared_plan` validates the input, **Then** it fails closed with `BAD_REQUEST` / `CONFLICT` and mutates no state.

---

### User Story 2 — Cross-Crew Dependencies, Git Branch Chaining & Wait-for-Merge PR Delivery (Slice 2, Priority: P1)

When Crew B has a `CrossCrewDependency` on Crew A (`upstreamRunId`, optional `upstreamTaskId`, `gitMode: 'rebase_onto_peer' | 'wait_only'`), Crew B's dependent tasks stay `blocked` (`waitReason: 'waiting_on_peer_run'`, `ownerNeeded: false`) while Crew B's independent tasks execute normally. The moment Crew A ships the upstream task (or completes its run) onto `postbox/run-A` at `S_A`, the coordinator marks the dependency `satisfied`, unblocks Crew B's waiting task(s), and hands `postbox/run-A` + `S_A` to Crew B's runner. `WorktreeSlotPool` fetches `origin/postbox/run-A` and cleanly integrates `S_A` into `postbox/run-B` before Crew B's worker starts, so Crew B compiles and tests directly against Crew A's actual code. Once Crew B passes QA, **PR Delivery waits until Crew A's PR merges into `baseBranch`**, then updates/rebases cleanly and opens Crew B's PR against `baseBranch` (with Class B pacts documented in `## Decisions & Assumptions`).

**Why this priority**: Guarantees that sequenced crews actually build on top of each other's verified commits and never open broken or duplicate-diff PRs against `main`.

**Independent Test**: Run two simulated shared runs (Run A, Run B) against a real bare Git repo. Sequence Run B's task `T_b2` on Run A's `T_a1` (`gitMode: 'rebase_onto_peer'`), leaving Run B's `T_b1` independent. Verify `T_b1` becomes `ready` immediately while `T_b2` stays `blocked` (`waiting_on_peer_run`). Ship `T_a1` onto `postbox/run-A` (`S_A`); verify `T_b2` transitions to `ready`, Run B's `WorktreeSlotPool` integrates `S_A` into `postbox/run-B`, and `T_b2`'s worktree contains `T_a1`'s committed file. Pass QA on Run B while Run A's PR is still open; verify Run B waits (`waiting_on_peer_run`) and does not open its PR until Run A's PR merges, after which Run B opens its PR targeting `main`.

**Acceptance Scenarios**:

1. **Given** Run B task `T_b2` has a `waiting` `CrossCrewDependency` on Run A task `T_a1`, **When** `SharedService.refreshReady()` runs before `T_a1` ships, **Then** `T_b2` remains `blocked` with `waitReason: 'waiting_on_peer_run'` and `ownerNeeded: false`, while independent task `T_b1` dispatches immediately.
2. **Given** `T_a1` achieves `SHIP` and integrates at `S_A` on `postbox/run-A`, **When** `SharedService` records the integration, **Then** Run B's dependency becomes `satisfied` (`satisfiedBranch: 'postbox/run-A'`, `satisfiedSha: S_A`), `T_b2` transitions to `ready`, and `PoolInviteService.git_state` returns the peer integration coordinates for Run B's runner.
3. **Given** Run B's runner claims `T_b2` with a satisfied `rebase_onto_peer` dependency at `S_A`, **When** `WorktreeSlotPool` prepares the worktree, **Then** it fetches `origin/postbox/run-A` and merges `S_A` into `postbox/run-B` via `planReviewedIntegration()` (surfacing a structured `integration_conflict` if conflicting rather than corrupting the branch).
4. **Given** Run B passes QA while upstream Run A's delivery PR is not yet merged, **When** `SharedService.advanceDelivery()` executes, **Then** Run B defers PR creation (`waitReason: 'waiting_on_peer_run'`, `ownerNeeded: false`); once GitHub reconciliation observes Run A's PR merged into `baseBranch`, Run B proceeds to open its PR targeting `baseBranch` with Class B coordination decisions rendered in `## Decisions & Assumptions`.
5. **Given** upstream Run A transitions to `failed`, `stopped`, or quarantined while Run B has a `waiting` dependency on it, **When** Run A terminates, **Then** Run B's dependency transitions to `upstream_failed` and Run B's Planner is woken to re-plan (`change_amend`) or escalate.

---

### User Story 3 — Bounded Peer Pact Negotiation, Event-Driven Bulletins & Early `git merge-tree` Conflict Probe (Slice 3, Priority: P2)

When Crew B's plan overlaps an active Peer A on shared files or contracts without a unilateral resolution (or when two parallel runs trigger a real line-level conflict during execution), `HybridPeerArbiter` orchestrates **bounded, bus-native peer coordination** without periodic standup chatter:
- **Bounded Pact Negotiation**: Coordinator holds only the overlapping tasks (`waitReason: 'waiting_on_peer_pact'`), emits a `coordination` assignment to Peer A's Planner mailbox (max **2 rounds**, bounded by `pactTimeoutSeconds`), and resolves to `partition`, `sequence`, `deduplicate`, `shared_contract`, or `escalate` (Class C). On timeout or non-convergent tactical impasse, the deterministic tie-breaker applies: **older run keeps territory ownership, newer run auto-sequences behind it as Class B**.
- **Coalesced Milestone Bulletins**: Peer milestones (`peer_planned`, `peer_shipped_task`, `peer_contract_changed`, `merge_conflict_detected`, `peer_pr_merged`, `peer_failed`) publish over `BusService` and wake only intersecting Planners (never interrupting in-flight workers), coalesced so bursty wave completions trigger at most one coordination check per affected run.
- **Early `git merge-tree` Conflict Probe**: After integrating a `SHIP`ped commit onto `postbox/run-A`, the runner runs zero-worktree `git merge-tree --write-tree` against active sibling `origin/postbox/run-*` tips; any real textual conflict reports via `postbox_shared_conflict_report`, alerting both Planners early and surfacing in Mission Control & the GitHub Dashboard comment.

**Why this priority**: Handles genuinely overlapping multi-crew work and mid-flight divergence cleanly without token-burning chat loops or deadlocks.

**Independent Test**: Start Run A and Run B both targeting `src/services/shared.ts`. Verify `HybridPeerArbiter` creates a `proposed` Pact (`round: 1`), holds only Run B's overlapping task (`waiting_on_peer_pact`), and delivers a `coordination` invitation to Run A's Planner. Test (a) Run A accepting a `partition` pact (both runs proceed in parallel on disjoint files), (b) timeout/round-2 impasse triggering the deterministic older-wins `sequence` fallback as Class B, (c) explicit Class C `escalate` opening a single GitHub `needs-author` question referencing both issues, and (d) two parallel branches modifying the same line triggering `probePeerConflicts()` -> `postbox_shared_conflict_report` -> `merge_conflict_detected` bulletin.

**Acceptance Scenarios**:

1. **Given** Run B's plan overlaps Run A's declared territory without a unilateral `sequence`/`deduplicate` relation, **When** `HybridPeerArbiter.evaluatePlan()` runs, **Then** it creates a `CrossCrewPact` (`state: 'proposed'`, `round: 1`), holds only overlapping tasks in `blocked` (`waitReason: 'waiting_on_peer_pact'`), and publishes a `coordination` invitation on `BusService` to Run A's Planner mailbox.
2. **Given** a `proposed` Pact, **When** Run A responds via `postbox_shared_pact_respond` with `accept` (or `counter` on round 1 followed by `accept` on round 2), **Then** the coordinator applies the agreed territory partition, shared contracts, or `CrossCrewDependency` edges atomically, logs a Class B `task_decision` on both runs, and calls `refreshReady()`.
3. **Given** a Pact remains unresolved after `pactTimeoutSeconds` or reaches round 2 without `accept` or Class C `escalate`, **When** the arbiter resolves the impasse, **Then** the older run (`createdAt` ascending, tie-broken by `runId`) retains territory ownership and the newer run's overlapping tasks convert to `sequence` (`rebase_onto_peer`) behind the older run as a Class B decision — never deadlocking.
4. **Given** two active runs `postbox/run-A` and `postbox/run-B` edit the same lines of a file, **When** `SharedRunner` integrates a `SHIP`ped commit on Run A and runs `probePeerConflicts()`, **Then** `git merge-tree --write-tree` detects the exact conflicting paths without touching any worktree, reports them via `postbox_shared_conflict_report`, emits a coalesced `merge_conflict_detected` bulletin to both Planners, and surfaces the peer coordination status on the GitHub Dashboard comment and Mission Control `/v1/crew/now`.

---

### Edge Cases

- **Cycle prevention in cross-crew dependencies**: Adding `B -> A` when `A` already transitively depends on `B` MUST be rejected (`CONFLICT`) using topological cycle detection across `shared_cross_crew_dep` inside the coordinator transaction.
- **Quota-paused or offline peer during negotiation**: A paused/hibernating peer runner MUST NOT indefinitely stall a sibling crew; once `pactTimeoutSeconds` (default `600`, configurable per scope) elapses, the deterministic older-wins `sequence` fallback executes automatically.
- **Blackboard size & prompt-injection fencing**: `ProjectBlackboardSnapshot` MUST cap total serialized bytes (`<= 16 KiB`), truncate long descriptions/decisions, and fence peer titles/contracts as untrusted data inside Planner prompts so an untrusted GitHub issue title cannot hijack a sibling crew's Planner.
- **Idempotency & crash fencing**: All new shared operations (`blackboard`, `pact_propose`, `pact_respond`, `conflict_report`) MUST carry the standard `SharedEnvelope` (`contractVersion: '1.0'`, `correlationId`, `requestId`), enforce `SharedService.replay()` idempotency, and fence stale leases/generations identically to existing `026` operations.
- **GitHub runner scope isolation**: Blackboard, pacts, dependencies, and conflict probes MUST be strictly scoped to `(tenantId, scopeId)` — crews in different tenants or different repositories MUST NEVER observe or influence each other.
- **Peer branch unavailable on remote during probe/fetch**: If a sibling `postbox/run-X` has not yet pushed any commits to `origin`, `probePeerConflicts()` skips it cleanly without failing the `SHIP` integration.

---

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001 (Pluggable Arbiter Seam)**: Postbox MUST define a `CrossCrewArbiter` interface (`src/domain/cross-crew.ts`) and scope-level configuration `coordinationMode: 'hybrid' | 'team_lead'` (default `'hybrid'`, plus optional `pactTimeoutSeconds` defaulting to `600`) on `SharedScopeInput`/`SharedScopeRecord`. `HybridPeerArbiter` (`src/services/cross-crew.ts`) MUST be the default implementation; selecting `'team_lead'` when no `TeamLeadArbiter` adapter is registered MUST fail closed with `UNSUPPORTED_CAPABILITY` rather than silently downgrading.
- **FR-002 (Project Blackboard Contract & Prompt Injection)**: Coordinator MUST expose `postbox_shared_blackboard` (`POST /v1/shared/blackboard`, HTTP + MCP 1:1) returning a bounded `ProjectBlackboardSnapshot` of all active and recently delivered (last 24h, max 20) runs in `(tenantId, scopeId)`. `SharedService.assignmentView()` MUST embed this snapshot in `planning` assignments, and `SharedRunner.turnkeyPrompt()` MUST render it into Planner prompts.
- **FR-003 (Plan Territory, Contracts & Peer Relations)**: `postbox_shared_plan` and `postbox_shared_change_amend` MUST accept additive `territory?: string[]` (validated via `normalizeTerritory`), per-task `territory?: string[]`, `contracts?: string[]` (max 32 entries, `<= 256` chars each), and `peerRelations?: PeerRelationDeclaration[]` (`sequence`, `deduplicate`, `partition`, `shared_contract`). Existing callers omitting these fields MUST remain backward-compatible.
- **FR-004 (Class B Autonomy & Decision Ledger)**: Unilateral `sequence`/`deduplicate` declarations, accepted `CrossCrewPact`s, and deterministic timeout tie-breaks MUST be persisted automatically as `decisionClass: 'B'` records in `task_decision` (`decidedBy: 'cross-crew:<arbiterMode>'`) and surfaced in Reviewer context and the delivery PR's `## Decisions & Assumptions` section. Only explicit `escalate` actions with a valid `ClassCReasonCategory` MAY open a GitHub `needs-author` question (`ownerNeeded: true`).
- **FR-005 (Cross-Crew Dependency Persistence & Scheduling)**: Store MUST persist `shared_cross_crew_dep` rows (SQLite + `MemoryStore`), enforce DAG acyclicity across runs in the same `scopeId`, and integrate them into `SharedService.prerequisites()` and `refreshReady()`. Blocked tasks MUST expose `waitReason: 'waiting_on_peer_run'` with `ownerNeeded: false`.
- **FR-006 (Cross-Crew Git Branch Chaining)**: When an upstream task/run satisfies a `CrossCrewDependency` with `gitMode: 'rebase_onto_peer'`, `PoolInviteService.git_state` MUST expose the satisfied peer coordinates (`{ runId, integrationBranch, integrationSha }`) to the downstream runner, and `WorktreeSlotPool` MUST fetch `origin/postbox/run-<upstreamRunId>` and cleanly integrate `integrationSha` into `postbox/run-<dependentRunId>` via `planReviewedIntegration()` prior to allocating the dependent task worktree.
- **FR-007 (Wait-for-Upstream-Merge PR Delivery)**: When Run B has any `rebase_onto_peer` dependency on upstream Run A whose delivery PR is not yet merged into `baseBranch`, `SharedService.advanceDelivery()` MUST defer opening Run B's PR (`waitReason: 'waiting_on_peer_run'`, `ownerNeeded: false`). Once GitHub reconciliation/webhook observes Run A's PR merged, Run B MUST re-verify/update against `baseBranch` and open its PR targeting `baseBranch`.
- **FR-008 (Upstream Failure Wake)**: If an upstream run enters `failed`, `stopped`, or quarantined state while downstream runs hold `waiting` dependencies on it, those dependencies MUST transition to `upstream_failed` and emit a `peer_failed` bulletin waking the downstream Planner to recover via `change_amend` or escalate.
- **FR-009 (Bounded Peer Pact Negotiation on the Bus)**: Coordinator MUST persist `shared_cross_crew_pact` rows and expose `postbox_shared_pact_propose` (`POST /v1/shared/pacts/propose`) and `postbox_shared_pact_respond` (`POST /v1/shared/pacts/respond`) across HTTP and MCP. Negotiations MUST ride on `BusService` via `SharedAssignmentKind = 'coordination'` invitations, cap at **2 rounds**, hold only overlapping tasks (`waitReason: 'waiting_on_peer_pact'`), and apply the deterministic older-run-wins `sequence` fallback on timeout or round-2 tactical impasse.
- **FR-010 (Coalesced Milestone Bulletins)**: Peer milestone events (`peer_planned`, `peer_shipped_task`, `peer_contract_changed`, `merge_conflict_detected`, `peer_pr_merged`, `peer_failed`) MUST publish via `BusService` only to runs in the same `scopeId` with overlapping territory, contracts, active pacts, or cross-crew dependencies, coalesced per target run so at most one pending `coordination` invitation exists per run at a time, and NEVER interrupting active `work`/`review`/`qa` slots.
- **FR-011 (Early `git merge-tree` Conflict Probe)**: `src/adapters/git-guards.ts` MUST provide a pure, worktree-free `probePeerConflicts(repositoryPath, localSha, peerRefs)` using `git merge-tree --write-tree --name-only -z`. `SharedRunner` MUST run it after integrating a `SHIP`ped task onto `postbox/run-<runId>` against active sibling branches and report conflicts via `postbox_shared_conflict_report` (`POST /v1/shared/conflicts/report`).
- **FR-012 (Mission Control & GitHub Dashboard Observability)**: `WaitReason` MUST add `'waiting_on_peer_pact'` and `'waiting_on_peer_run'` (both `ownerNeeded: false`). Mission Control (`/v1/crew/now`, run board) and the GitHub parent issue Dashboard comment (`src/services/shared-github.ts`) MUST surface active peer pacts, waiting cross-crew dependencies, and conflict warnings concisely.

### Key Entities

- **`CrossCrewArbiter`**: `{ mode: 'hybrid' | 'team_lead'; evaluatePlan(ctx): ArbiterDirective; evaluateEvent(ctx): ArbiterDirective }`
- **`ProjectBlackboardSnapshot`**: `{ scopeId, generatedAt, entries: BlackboardRunEntry[] }`
- **`CrossCrewPact`**: `{ pactId, tenantId, scopeId, proposerRunId, targetRunId, arbiterMode, kind, state, round, expiresAt, terms, createdAt, updatedAt }`
- **`CrossCrewDependency`**: `{ depId, tenantId, scopeId, dependentRunId, dependentTaskId?, upstreamRunId, upstreamTaskId?, gitMode, state, satisfiedBranch?, satisfiedSha?, createdAt, updatedAt }`
- **`CrossCrewBulletin`**: `{ bulletinId, scopeId, sourceRunId, targetRunId, kind, summary, paths[], createdAt }`

---

## Success Criteria *(mandatory)*

- **SC-001 (Zero-Duplicate Planning)**: Two overlapping GitHub issues admitted concurrently produce zero duplicate helper/schema implementations — Planner B sees Run A on the Blackboard and either sequences behind or deduplicates against Run A autonomously as Class B.
- **SC-002 (Non-Interfering Chained Commits)**: Sequenced Run B builds directly on Run A's `SHIP`ped `postbox/run-A` commit, passes CI/QA cleanly, waits until Run A's PR merges into `main`, and opens a clean PR against `main` with zero unexpected merge conflicts.
- **SC-003 (Zero Deadlocks Under Impasse/Hibernation)**: 100% of simulated pact negotiations terminate within `<= 2` rounds or `pactTimeoutSeconds` via either agreement, deterministic older-wins sequencing (Class B), or explicit Class C `needs-author` escalation.
- **SC-004 (Early Conflict Detection)**: Conflicting parallel edits across `postbox/run-A` and `postbox/run-B` are detected deterministically via `git merge-tree` immediately after the first colliding `SHIP` with zero extra worktree allocations.
- **SC-005 (Pluggable Seam Proof)**: A test-double `TeamLeadArbiter` implementing `CrossCrewArbiter` drives the full planning -> pact -> dependency -> git-chain lifecycle with zero edits to `SharedRunner`, `WorktreeSlotPool`, or `SharedService` scheduling.

---

## Out of Scope / Non-Goals

- **Local BB runner / `CrewService` local shared checkouts**: Local BB runner is deprecated in favor of the GitHub Runner pool; `059` targets the shared GitHub runner pipeline exclusively.
- **`TeamLeadArbiter` agent implementation**: Reserved for a follow-up spec/slice once `059` is dogfooded; `059` delivers the pluggable `CrossCrewArbiter` interface and `HybridPeerArbiter`.
- **Stacked GitHub PRs targeting `postbox/run-<id>`**: Per owner decision, sequenced runs wait for upstream PR merge and target `baseBranch` (`main`) directly.
- **Periodic timer-based standup meetings**: Replaced by relevance-filtered, coalesced milestone bulletins.
