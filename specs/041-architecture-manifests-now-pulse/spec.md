# Feature Specification: Spec Architecture Manifests, Boundary Drift Guards & Live "Now" Blocker Telemetry

**Feature Branch**: `[041-architecture-manifests-now-pulse]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`; extends `008-spec-kit-crew-roles`, `015-cross-crew-awareness`, and `037-deterministic-quality-redflags`)

**Input**: Borrow `superbereza/zavod`'s structured YAML Architecture Manifest + plan-vs-code boundary guard (`internal/manifest/`) and single-glance live «Сейчас» (`Now`) blocker/silence pulse + run failure/cost telemetry (`internal/web/now.go`, `internal/store/stats.go`).

## Problem Context

Two observability and architectural-drift gaps limit Postbox's Spec-Kit (`008`) and Cross-Crew Awareness (`015`) capabilities today:

1. **Spec plans and module boundaries are prose-only**: `008` instructs agents to read `specs/<key>/plan.md`, and `015` (`deriveTerritory` in `src/domain/territory.ts`) regex-guesses path tokens from prose task descriptions. Nothing checks whether a worker in `src/domain/` illegally imported `src/http/` or added an unplanned SQLite table outside the agreed plan!
2. **Operators must click into multiple panels/threads to answer "What is happening *right now*, and *why* is my task waiting?"**: When a crew run seems quiet, the operator has to manually cross-reference task dependencies, `globalMemberLimit`, member heartbeats, thread transcripts, or quota limits (`040`) to tell whether an agent is actively thinking, silently hung for 8 minutes, or queued behind capacity. Nor is there an aggregate `stats` breakdown showing *why* tasks fail or how many review rounds each role/model takes.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Live "Now" Pulse Strip & Exact Wait-Reason Diagnostics (Priority: P1)

Postbox exposes a lightweight `GET /v1/crew/now` (and MCP `postbox_crew_now`) endpoint rendered as a pinned **"Now" Pulse** strip at the top of the Postbox sidebar panel (`bb-plugin-postbox/app.tsx`), answering three questions at a single glance:
1. **What is actively running right now?** Lists each live member (`runId · taskKey · role · model · attempt · elapsedMin`) and flags **`silentMinutes >= 5`** in amber when a member has produced neither tool heartbeats nor BB thread transcript growth for >= 5 minutes.
2. **Why is queued/ready work waiting?** Computes an exact, deterministic `waitReason` for every `ready` or `blocked` task not currently executing:
   - `waiting_dependencies` (naming the exact unshipped task IDs)
   - `rework_affinity_hold` (`035`, naming preferred worker + remaining seconds)
   - `run_parallel_cap` (`2/2` project `maxParallelWorkers` busy)
   - `global_member_cap` (`16/16` global slots busy)
   - `low_host_memory` (`040`, e.g., `1120 MB < 1536 MB`)
   - `provider_quota_hold` (`040`, e.g., `codex resets at 14:30`)
   - `awaiting_owner_input` (`030`/`038`, `ownerNeeded: true`)
3. **Run & Role Economics (`GET /v1/crew/stats`)**: Aggregates shipped task count, average review attempts per task by worker/reviewer model pair, Step-Back rate (`034`), and top failure/pause reason counts per project.

**Why this priority**: Gives operators instant situational awareness across multiple concurrent crews without opening hidden threads or guessing why a wave paused.

**Independent Test**: Construct a multi-run state with 1 active member silent for `7m`, 1 ready task held by `global_member_cap`, and 1 blocked task waiting on `T1`; verify `GET /v1/crew/now` returns the exact structured statuses and `waitReason` codes in `< 50ms`.

**Acceptance Scenarios**:

1. **Given** a `ready` task `T2` cannot launch a worker because `countLiveCrewWorkers === maxWorkers` (`16/16`), **When** querying `/v1/crew/now`, **Then** `T2`'s entry reports `waitReason: { code: 'global_member_cap', detail: '16 of 16 global member slots in use' }`.
2. **Given** an `active` worker whose `lastActivityAt` (max of Postbox heartbeat and BB thread output timestamp when available) is `>= 5` minutes ago, **When** querying `/v1/crew/now`, **Then** the member includes `silentWarning: { silentMinutes: 6 }` and renders an amber silence indicator in the sidebar.
3. **Given** `GET /v1/crew/stats?projectPath=...`, **When** called after multiple runs, **Then** it returns total runs, shipped tasks, mean review rounds per shipped task, Step-Back count, and counts per terminal/pause reason.

---

### User Story 2 - Structured YAML Architecture Manifest in `specs/<key>/plan.md` & Exact `015` Territory (Priority: P2)

Feature plans (`specs/<key>/plan.md` or `.postbox/manifest.yaml`) may include an optional fenced ```` ```yaml postbox-manifest ```` block declaring:
- `modules`: `[{ path: 'src/domain/', status: 'new' | 'changed' | 'reused', purpose?: string, mayImport?: string[] }]`
- `tables`: `[{ name: 'task_decision', status: 'new' | 'changed' | 'reused', refs?: string[] }]`
- `contracts`: `[{ id: 'POST /v1/crew/now', kind: 'http' | 'mcp' | 'cli', status: 'new' | 'changed' }]`
- `requirements`: `['FR-001', ...]` (validating traceability: when non-empty, declared `tables` and `contracts` reference at least one FR).

When present, Postbox uses `manifest.modules` to seed exact `015` `run.territory` (replacing brittle prose regex heuristics) and validates the manifest during `preflight` (`038`).

**Why this priority**: Makes Spec-Kit plans machine-checkable and upgrades `015` cross-crew overlap detection from fuzzy regexes to declared module contracts.

**Independent Test**: Add a `postbox-manifest` YAML block to `specs/099-test/plan.md` declaring `src/domain/` (`mayImport: []`) and `src/services/` (`mayImport: ['src/domain/', 'src/store/']`); verify `parsePlanManifest` validates schema + FR traceability and populates `run.territory` deterministically at `startRun`.

**Acceptance Scenarios**:

1. **Given** a `specs/<key>/plan.md` with a `postbox-manifest` block containing an unknown status or an unreferenced FR ID, **When** `preflight` (`038`) runs, **Then** it fails fast with `INVALID_PLAN_MANIFEST` naming the exact validation error.
2. **Given** two runs whose manifests both declare `status: 'changed'` on `src/services/crew.ts` (while a third run declares `src/domain/` as `status: 'reused'`), **When** computing `015` overlaps, **Then** `reused` read-only modules do NOT trigger false-positive overlap warnings, while `new`/`changed` collisions are flagged accurately!

---

### User Story 3 - Deterministic Architecture Boundary & Drift Guard (`manifest guard`) (Priority: P3)

For TypeScript/ESM and Go repositories with a `postbox-manifest` (or repo-level `.postbox/architecture.yaml` layer rules, e.g., `src/domain/` MUST NOT import `src/services/`, `src/store/`, or `src/http/`), Postbox runs a fast deterministic import/table boundary check during `037` post-worker quality scanning:
- Any forbidden intra-repo import violating `mayImport` (e.g., `src/domain/foo.ts` importing `../store/store`) or undeclared SQLite table creation (`CREATE TABLE`) emits a **`RED FLAG [manifest/boundary-violation]`** advisory (or optional blocking check), preventing architectural layer erosion across autonomous waves!

**Why this priority**: Enforces Postbox's own Constitution layering (`contracts -> domain -> store -> services -> http/mcp`) deterministically on every crew task.

**Independent Test**: Have a worker task add `import { SqliteStore } from '../store/sqlite/sqlite-store'` inside `src/domain/foo.ts` against a manifest where `src/domain/` has `mayImport: ['src/contracts/']`; verify the boundary guard catches the exact offending import (`src/domain/foo.ts -> src/store/sqlite/sqlite-store`) in `< 200ms`.

**Acceptance Scenarios**:

1. **Given** `.postbox/architecture.yaml` or `plan.md` manifest declares `src/domain/` `mayImport: []`, **When** a task diff introduces an import from `src/services/` inside `src/domain/`, **Then** `manifestGuard` reports `{ rule: 'manifest/import-violation', redFlag: true, file: 'src/domain/...', summary: 'RED FLAG: src/domain/ may not import src/services/' }` into the `037` review packet.

---

### Edge Cases

- **Read-only `reused` modules**: Modules marked `status: 'reused'` are permitted as import targets without counting as write-territory collisions (`015`), unless a worker actually modifies files inside that path (which `recordReservedPathOnRun` / diff scan promotes to modified territory).
- **Zero-manifest repos**: Repositories without `postbox-manifest` or `.postbox/architecture.yaml` fall back seamlessly to existing `015` `deriveTerritory` behavior.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Implement `GET /v1/crew/now` and `GET /v1/crew/stats` (plus matching MCP tools `postbox_crew_now` and `postbox_crew_stats`) returning active member silence diagnostics, deterministic per-task `waitReason` codes, and aggregated run/review/failure statistics scoped by `tenantId` (and optional `projectPath`).
- **FR-002**: Render the compact **Now Pulse** strip in `bb-plugin-postbox/app.tsx` above the run list when runs are active or queued.
- **FR-003**: Implement pure `parsePlanManifest` and `validateManifest` (`src/domain/manifest.ts`) extracting ```` ```yaml postbox-manifest ```` blocks from `specs/<key>/plan.md` and `.postbox/architecture.yaml` (`O_NOFOLLOW`, `<= 64 KiB`).
- **FR-004**: Exclude `status: 'reused'` manifest entries from initial `015` write-territory overlap calculation until modified/reserved, and integrate `checkManifestBoundaries` (TS/JS ESM `import`/`export from` + SQL `CREATE TABLE` scanner) with `037` quality advisories.

### Key Entities

- **ArchitectureManifest**: `{ modules: ModuleSpec[], tables: TableSpec[], contracts: ContractSpec[], requirements: string[] }`.
- **NowPulseSnapshot**: `{ activeMembers: ActiveMemberPulse[], waitingTasks: WaitingTaskReason[], idleSince: string | null }`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Every non-executing `ready` or `blocked` task in an active run has a non-null, machine-readable `waitReason.code` in `/v1/crew/now`.
- **SC-002**: 100% of illegal upward layer imports (e.g., `src/domain/` importing `src/store/` or `src/http/`) in TS/JS diffs are flagged deterministically before `SHIP`.
- **SC-003**: False-positive `015` territory overlaps on read-only `reused` modules drop to `0%` when manifests are present.

## Assumptions & Non-Goals

- v1 static import extraction targets TypeScript/JavaScript ESM relative imports and Go package imports (matching Postbox and FleetOS stacks) without invoking slow full compiler builds inside the engine process.
