# Feature Specification: Constant-Time Postbox Engine & Unified 3-Pane Mission Control Plugin Panel (`053-perf-unified-mission-control`)

**Base**: `feat/052-interactive-mission-control-console` (`2f96e9c`)

## Problem Statement

Opening the Postbox plugin panel in BB gets progressively slower as historical crew runs accumulate (measured on a live 66 MB `postbox.db` with 292 runs / 1,324 tasks / 1,403 reviews / 1,471 members: `GET /v1/crew/runs` takes 1,126 ms, `GET /v1/crew/now` takes 191 ms, max plugin handler reaches 4,800 ms, and `previewFinishedCrewThreads` times out at 30s):

1. Missing SQLite indexes on `review(task_id)`, `review(crew_run_id)`, `crew_member(crew_run_id)`, and `crew_run(tenant_id, updated_at)` cause $O(T \times V + R \times M)$ full-table scans on every poll.
2. `listCrewRecords(tenantId, runId)` executes an N+1 query (selecting `(kind, key)` then calling `getCrewRecord` per row).
3. `crew.listRuns()` runs per-task `isShipped()` and full `inputDiagnosis.projection(run)` across *all* historical terminal runs on every call, and `SqliteStore` re-prepares SQL statements on every call.
4. `missionControl.getNow()` and `getBoard()` load and JSON-parse *all* `crew_run` rows and recompute 30-day `stageTelemetry` from scratch on every 3-second poll.
5. `bb-plugin-postbox/app.tsx` still opens to a narrow `max-w-4xl` flat list that unconditionally polls `listRuns` (all historical runs) every 3s in parallel with `getMissionControlNow`, instead of opening directly into the full-width 3-pane Mission Control Console (matching `/mission-control`) with lazy, paginated history and BB-native operator controls.
6. `bb-plugin-postbox/crew-organizer-sdk.ts` re-paginates all archived and unarchived BB threads inside `descendants(id)` for every candidate thread during `previewCleanup`/`cleanup`.

## Functional & Performance Requirements

### FR-001: SQLite Indexes, Statement Caching & N+1 Elimination
- Add idempotent migration indexes in `src/store/sqlite/sqlite-store.ts`:
  - `CREATE INDEX IF NOT EXISTS ix_review_task ON review(task_id, attempt, created_at)`
  - `CREATE INDEX IF NOT EXISTS ix_review_run ON review(crew_run_id, task_id)`
  - `CREATE INDEX IF NOT EXISTS ix_crew_member_run ON crew_member(crew_run_id, state)`
  - `CREATE INDEX IF NOT EXISTS ix_crew_run_tenant_updated ON crew_run(tenant_id, updated_at DESC)`
- Fix `listCrewRecords(tenantId, runId)` to fetch `kind, key, payload, result` in a single query.
- Cache prepared `better-sqlite3` statements for hot read methods (`listTasks`, `listCrewMembers`, `listReviewsForTask`, `listReviewsForRun`, `listCrewRecords`, `listCrewActivity`, `listInput`, `getCrewRun`, `countLiveCrewWorkers`).
- Add matching store methods in `src/store/store.ts`, `src/store/memory.ts`, and `src/store/sqlite/sqlite-store.ts`:
  - `listReviewsForRun(crewRunId: string): Review[]`
  - `getTaskCountsByRun(tenantId: string)` — single aggregate query returning per-run `{ tasks, shipped, needsHuman, failed, blocked }` (where `shipped` accurately matches current-attempt `SHIP` review semantics!).
  - `listActiveAndRecentCrewRuns(tenantId: string, cutoffIso: string): CrewRun[]` — non-terminal runs (`state NOT IN ('done','stopped','failed')`) OR `updated_at >= cutoffIso` OR unacknowledged `failed` runs.
  - `listHistoryCrewRuns(tenantId: string, cutoffIso: string, options: { limit: number; cursor?: string }): { runs: CrewRun[]; nextCursor: string | null; total: number }`
  - `countHistoryCrewRuns(tenantId: string, cutoffIso: string): number`

### FR-002: Constant-Time `listRuns`, Paginated History API & $O(\text{active})$ `MissionControlService`
- `crew.listRuns(caller)`:
  - Use batched `getTaskCountsByRun(caller.tenantId)` instead of per-run `listTasks` + per-task `isShipped`.
  - For terminal runs (`done`, `stopped`, `failed`), avoid running full `inputDiagnosis.projection(run)` scans (return the exact lightweight terminal `inputSupervision` projection matching existing contract fields, while non-terminal runs retain full live diagnosis).
- Add paginated history HTTP route & contract (`GET /v1/crew/history?projectPath=...&recentHours=...&limit=50&cursor=...`, returning `{ runs: HistoryRunSummary[], nextCursor: string | null, total: number }` where each item includes `id`, `title`, `state`, `createdAt`, `updatedAt`, `counts`). Preserve full backward compatibility of `GET /v1/crew/runs`.
- `MissionControlService.getNow()`:
  - Load only active/recent runs via `listActiveAndRecentCrewRuns` and compute `historyCount` via `countHistoryCrewRuns` (avoiding loading/JSON-parsing all historical `crew_run` rows when no project filter requires inspecting them, or filtering cleanly).
  - Use `listReviewsForRun(run.id)` inside `data(entry)` instead of N per-task `listReviewsForTask` queries.
  - Cache 30-day `stageTelemetry` per `(tenantId, project)` with a bounded TTL (e.g. 5 minutes) and invalidate on run/task/review completion or when clock advances past TTL.
- `MissionControlService.getBoard(tenantId, runId, scopes)`:
  - Load the single run via `getCrewRun(tenantId, runId)` instead of scanning all runs via `entries()`, and reuse the cached `stageTelemetry`.

### FR-003: Plugin Server RPC & Organizer Batching
- In `bb-plugin-postbox/server.ts`, add `listHistoryRuns` to `rpcContract` and handler forwarding to `/crew/history`.
- In `bb-plugin-postbox/crew-organizer-sdk.ts`, cache the paginated BB thread list once per `previewCleanup` / `cleanup` pass (using a per-pass cache or shared snapshot passed to `descendants`) instead of re-paginating all archived+unarchived BB threads inside `descendants(id)` for every candidate thread.
- Rebuild `bb-plugin-postbox/vendor/engine.mjs` and `bb-plugin-postbox/vendor/plugin-contracts.mjs` via `npm run build:plugin-engine`.

### FR-004: Unified Full-Width 3-Pane Mission Control Plugin Panel (`bb-plugin-postbox`)
- Upgrade `PostboxPage` in `bb-plugin-postbox/app.tsx` (and `bb-plugin-postbox/mission-control-board.tsx`) so opening Postbox in BB renders **essentially the same 3-pane Mission Control Operator Console as `/mission-control`**, plus BB-native operator controls:
  - **Full-width responsive layout**: drop the `max-w-4xl`/`max-w-3xl` constraint so wide BB viewports get the full-width console (`max-w-[1600px]` or full-bleed) while narrow viewports stack cleanly.
  - **Top Console Bar**: attention KPI badges (`Needs Author`, `Needs Supervisor`, `Deferred`, `Overdue`, `Needs Triage`, `Silent Slots`, `Hibernating`; see [058](../058-mission-control-attention/spec.md) for counting and routing), view switcher tabs (**`Kanban & Step X-Ray`** default, **`Live Contributor Pool`** with Active-only / All-nodes filter, **`Decisions & Activity`**), plus operator actions (**New Crew**, **Preview Finished Threads**, **Settings**).
  - **Left Run Rail**: search/filter input, bucketed sections rendered directly from `getMissionControlNow` (*Needs Attention*, *Running*, *Recently Finished*), auto-selecting the first Needs-Attention or Active run on open (preserving user selection across polls), and a collapsed **`History (N)`** section that calls `listHistoryRuns` **lazily only when expanded** with "Load more" pagination.
  - **Remove the unconditional `listRuns` poll** from the default panel open path (zero `listRuns` calls on panel open!).
  - **Right/Center Selected-Run Workspace**:
    - Horizontal multi-column Wave Kanban (`PipelineBoard`) + interactive **Task X-Ray Inspector** (brief, native step timeline, token/USD telemetry, blocking dependencies, scoped approvals & retry).
    - Full BB-native run controls in the header & drawers/tabs: **Pause / Resume / Cancel**, **Steering composer**, **Dependencies & Decisions / Change Requests**, **Members roster with one-click jump to member BB threads (`openCrewMember`)**.
  - **URL deep-linking**: sync selected run and active tab with `navPanel` `subPath` + `experimental_search` via `useBbNavigate().toPluginPanel(...)`.
  - **Smart polling**: stop polling `getRun` / `getRunBoard` / `getActivity` / `readMemberRuntime` when the selected run is terminal (`done`/`stopped`/`failed`), and reuse the fresh board from `getMissionControlNow` when already present instead of firing a redundant `getRunBoard` poll every 3s for active runs.

## Verification & Acceptance Criteria
1. **Query Plan & Scale Benchmark Test** (`tests/performance-053.test.ts`):
   - Verify via `EXPLAIN QUERY PLAN` that `listReviewsForTask`, `listReviewsForRun`, `listCrewMembers`, and `listActiveAndRecentCrewRuns` use indexes (no `SCAN review`, no `SCAN crew_member`).
   - Seed 500 historical runs (~2,500 tasks, ~2,500 reviews, ~1,500 members) + 5 active runs in SQLite; assert `missionControl.getNow()`, `missionControl.getBoard()`, `crew.listRuns()`, and `listHistoryRuns()` each complete well under 150 ms and return exact counts/projections matching the unoptimized semantics.
2. **Existing Suite Green**: All existing engine & plugin tests (`npm test`, `npm run typecheck`, `npm run build:plugin-engine`, and `bb-plugin-postbox` vitest/tsc/build tests) pass without regressions.
3. **Panel Tests** (`bb-plugin-postbox/tests/mission-control-panel-043.test.ts` + new `053` tests):
   - Assert opening `PostboxPage` does **not** call `listRuns`.
   - Assert opening `PostboxPage` renders the 3-pane Mission Control layout with view tabs, run rail search, auto-selected run, Kanban + Task X-Ray, and lazy `listHistoryRuns` only when expanding History.
   - Assert `crew-organizer` `previewCleanup` paginates BB threads once per pass rather than O(N) times.
4. **Operational Safety**: Do NOT reload, overwrite, or restart the currently installed live Postbox plugin release (`/home/egv/.local/share/postbox-releases/...`) while active Stage 1.2 crews are running. All work stays in this isolated worktree.
