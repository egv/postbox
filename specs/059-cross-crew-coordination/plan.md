# Implementation Plan: `059-cross-crew-coordination`

**Spec**: [`specs/059-cross-crew-coordination/spec.md`](spec.md)  
**Target Runtime**: GitHub Runner / Shared Pool Pipeline (`SharedService`, `SharedRunner`, `WorktreeSlotPool`, `PoolInviteService`)  
**Execution Strategy**: Dogfooded through Postbox GitHub Runner crews in 3 slices (**Slice 1 → Slice 2 & Slice 3**).

---

## 1. Architecture & Seam Design

### 1.1 Pluggable `CrossCrewArbiter` (`src/domain/cross-crew.ts` + `src/services/cross-crew.ts`)
- Define `CrossCrewArbiter` as a pure dependency-injected policy object passed into `SharedService` (via `Services` container in `src/services/container.ts`):
  - `HybridPeerArbiter` (default for `coordinationMode: 'hybrid'`):
    - Evaluates incoming plans against `ProjectBlackboardSnapshot` using `territoryOverlap()` (`src/domain/territory.ts`) + declared `contracts[]` + `peerRelations[]`.
    - Fast-paths unilateral `sequence` / `deduplicate` relations into immediate `apply_pact` (Class B).
    - Emits `negotiate_pact` when two active runs overlap without unilateral resolution.
    - Resolves timeouts / round-2 tactical impasses deterministically (older run wins territory; newer run auto-sequences as Class B).
  - Future `TeamLeadArbiter` (`coordinationMode: 'team_lead'`):
    - Drops into the exact same `CrossCrewArbiter` registry; emits `negotiate_pact` targeting a `team_lead` role mailbox instead of peer Planner mailboxes, writing identical `CrossCrewPact` and `CrossCrewDependency` records.

### 1.2 Additive Persistence (`src/store/sqlite/schema.ts`, `sqlite-store.ts`, `memory.ts`, `store.ts`)
Pre-declare both tables in **Slice 1** so Slices 2 and 3 never collide on `schema.ts`:

```sql
CREATE TABLE IF NOT EXISTS shared_cross_crew_pact (
  pact_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  proposer_run_id TEXT NOT NULL,
  target_run_id TEXT NOT NULL,
  arbiter_mode TEXT NOT NULL CHECK (arbiter_mode IN ('hybrid','team_lead')),
  kind TEXT NOT NULL CHECK (kind IN ('partition','sequence','deduplicate','shared_contract','escalate')),
  state TEXT NOT NULL CHECK (state IN ('proposed','countered','accepted','rejected','escalated','superseded')),
  round INTEGER NOT NULL CHECK (round >= 1 AND round <= 2),
  expires_at TEXT NOT NULL,
  terms_json TEXT NOT NULL,
  decided_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_shared_pact_scope ON shared_cross_crew_pact(tenant_id, scope_id, state);
CREATE INDEX IF NOT EXISTS ix_shared_pact_runs ON shared_cross_crew_pact(tenant_id, proposer_run_id, target_run_id);

CREATE TABLE IF NOT EXISTS shared_cross_crew_dep (
  dep_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  dependent_run_id TEXT NOT NULL,
  dependent_task_id TEXT,
  upstream_run_id TEXT NOT NULL,
  upstream_task_id TEXT,
  git_mode TEXT NOT NULL CHECK (git_mode IN ('wait_only','rebase_onto_peer')),
  state TEXT NOT NULL CHECK (state IN ('waiting','satisfied','upstream_failed','cancelled')),
  satisfied_branch TEXT,
  satisfied_sha TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_shared_dep_dependent ON shared_cross_crew_dep(tenant_id, dependent_run_id, state);
CREATE INDEX IF NOT EXISTS ix_shared_dep_upstream ON shared_cross_crew_dep(tenant_id, upstream_run_id, state);
```

Run-level `territory: string[]` and `contracts: string[]` live inside `SharedRunRecord` (persisted alongside existing `shared_run` metadata JSON) and `crew_run.territory`.

### 1.3 Dual-Transport Contracts (`src/contracts/shared-schema.ts`, `src/contracts/shared.ts`)
Per Constitution Principle I (HTTP source of truth + 1:1 MCP adapter via `sharedCatalog`):
- **Slice 1**:
  - `postbox_shared_blackboard` → `POST /v1/shared/blackboard`
  - Additive optional fields on `SharedScopeInput`: `coordinationMode`, `pactTimeoutSeconds`
  - Additive optional fields on `SharedPlanInput` & `SharedChangeAmendInput`: `territory`, `contracts`, `peerRelations`, per-task `territory`
  - Additive `WaitReason` values: `'waiting_on_peer_pact'`, `'waiting_on_peer_run'`
- **Slice 3**:
  - `postbox_shared_pact_propose` → `POST /v1/shared/pacts/propose`
  - `postbox_shared_pact_respond` → `POST /v1/shared/pacts/respond`
  - `postbox_shared_conflict_report` → `POST /v1/shared/conflicts/report`
  - Additive `SharedAssignmentKind`: `'coordination'`

---

## 2. Slice Execution Breakdown

### Slice 1 (P1 — MVP Foundation)
1. **Contract & Domain Tests (TDD Red)**:
   - Unit tests for `CrossCrewArbiter` (`HybridPeerArbiter` + mock `TeamLeadArbiter` plug-in test), `buildBlackboardSnapshot()` size cap + fencing, cycle detection `wouldCreateCrossCrewCycle()`, and `SharedSchema` validation for `blackboard` + extended `plan`.
2. **Implementation (Green)**:
   - Add `src/domain/cross-crew.ts` and `src/services/cross-crew.ts`.
   - Add `shared_cross_crew_pact` & `shared_cross_crew_dep` store methods to `Store`, `SqliteStore`, `MemoryStore`.
   - Wire `postbox_shared_blackboard`, scope `coordinationMode`, `SharedService.assignmentView()` blackboard injection, `SharedService.plan()` arbiter invocation + Class B `task_decision` logging, and `SharedRunner.turnkeyPrompt()` blackboard section.
3. **Quality Gate**: `npm run lint && npm run typecheck && npm run build:client && npm test`.

### Slice 2 (P1 — Cross-Crew Scheduling, Git Chaining & PR Gate)
1. **Integration Tests (TDD Red)**:
   - Real bare Git repo test with two runs (`Run A`, `Run B`): verify task-level blocking (`waiting_on_peer_run`), unblocking upon `SHIP` of `T_a1`, `WorktreeSlotPool` fetching `origin/postbox/run-A` and integrating `S_A` into `postbox/run-B`, wait-for-merge PR gate in `advanceDelivery()`, and `upstream_failed` recovery wake.
2. **Implementation (Green)**:
   - Extend `SharedService.prerequisites()` and `refreshReady()` to evaluate `shared_cross_crew_dep` and satisfy downstream deps on upstream task `SHIP` / run completion.
   - Extend `PoolInviteService.git_state` to supply satisfied peer branch/SHA coordinates; extend `WorktreeSlotPool` to fetch & integrate peer SHAs via `planReviewedIntegration()`.
   - Gate `SharedService.advanceDelivery()` until upstream `rebase_onto_peer` PRs are observed merged; include accepted Class B pacts in `shared-qa-pr.ts` `## Decisions & Assumptions`.
   - Transition waiting deps to `upstream_failed` when upstream run fails/stops/quarantines.
3. **Quality Gate**: `npm run lint && npm run typecheck && npm run build:client && npm test`.

### Slice 3 (P2 — Bounded Peer Pacts, Milestone Bulletins & Early Conflict Probe)
1. **Integration Tests (TDD Red)**:
   - Two overlapping runs triggering `proposed` Pact (`round: 1`), `accept` / `counter` round-2 cap, timeout deterministic older-wins fallback, explicit Class C escalation to GitHub `needs-author`, coalesced `BusService` bulletins, and `probePeerConflicts()` detecting line conflicts via `git merge-tree` without worktrees.
2. **Implementation (Green)**:
   - Add `src/services/cross-crew-pacts.ts` + wire `postbox_shared_pact_propose`, `postbox_shared_pact_respond`, `postbox_shared_conflict_report`, and `SharedAssignmentKind: 'coordination'` in `SharedService` and `SharedRunner`.
   - Add `probePeerConflicts()` to `src/adapters/git-guards.ts` and invoke post-`SHIP` in `SharedRunner`.
   - Surface peer pact/dependency state and conflict warnings in `src/services/shared-github.ts` (Dashboard comment) and `src/services/mission-control.ts` (`/v1/crew/now`).
3. **Quality Gate**: `npm run lint && npm run typecheck && npm run build:client && npm test`.
