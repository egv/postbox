# Feature Specification: Deterministic `postbox doctor`, Revision-Bound Repairs & Drain-Safe Lifecycle

**Feature Branch**: `[feat/047-doctor-drain-lifecycle]`

**Created**: 2026-12-07

**Status**: Approved for Implementation

**Base**: `origin/main`

**Input**: `devctrl`-inspired deterministic operational diagnostics (`postbox doctor` + revision-bound `repair`) and drain-safe upgrade/restart lifecycle (`postbox drain` / `/v1/crew/drain`).

## Problem Context

Operators running multi-host BB crews and shared contributor pools currently lack a single deterministic health & readiness surface. When subtle operational states arise — such as inherited SQLite identity lineage gaps, settled `ambiguous` identity locks, unknown recovery dispatches, expired file reservations on terminal runs, invalid `.postbox/crew.yaml` or `.postbox/charter/` layers, missing context tools (`git`, `gh`, `rg`, `ast-grep`), or active member turns blocking a safe plugin/daemon upgrade — diagnosing and repairing them requires manual SQLite inspection. Furthermore, upgrading the embedded engine or stopping a host currently lacks an explicit **drain mode** that fences new crew/task admissions while allowing active claimed turns to settle cleanly.

## Exclusive File Territory (Parallel Crew Boundary)

To guarantee zero merge conflicts with parallel crews `048`, `049`, and `050`, all changes for `047` MUST stay strictly within:

- **New files**:
  - `src/domain/doctor.ts`
  - `src/contracts/doctor.ts`
  - `src/services/doctor.ts`
  - `src/http/routes/doctor.ts`
  - `src/mcp/tools/doctor.ts`
  - `src/cli/postbox-doctor.ts`
  - `tests/doctor-drain-047.test.ts`
- **Permitted existing files**:
  - `src/http/app.ts` (register `doctorRoutes`)
  - `src/services/container.ts` (wire `doctor: DoctorService`)
  - `src/mcp/server.ts` (register `doctorTools` in `allTools`)
  - `src/contracts/openapi.ts` (document `/v1/doctor`, `/v1/doctor/repair`, `/v1/crew/drain`)
  - `src/cli/postbox.ts` (dispatch `doctor` and `drain` CLI subcommands to `src/cli/postbox-doctor.ts`)

Do **NOT** modify `src/domain/red-flags.ts`, `src/adapters/providers/**`, `src/services/mission-control.ts`, `bb-plugin-postbox/**`, `src/services/project-config.ts`, or `src/adapters/shared-runner.ts`.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Deterministic `postbox doctor` Diagnostics Across SQLite, Repo Config & Host Tooling (Priority: P1)

As an operator or contributor, I can run `postbox doctor` (via CLI, HTTP `GET /v1/doctor`, or MCP `postbox_doctor`) to run 100% deterministic, zero-LLM checks across engine SQLite state, repository `.postbox/` config/charter files, active leases, and host workspace context tools, receiving structured observed-vs-expected findings and machine-readable exit codes (`0`, `1`, `2`, `3`).

**Why this priority**: Eliminates manual `postbox.db` debugging and immediately surfaces actionable root causes before or during crew execution.

**Independent Test**: Seed a store with (a) a terminal crew run holding stale file reservations, (b) a settled `ambiguous` identity record on a dead member, and (c) a repo directory containing an invalid `.postbox/crew.yaml`; invoke `GET /v1/doctor?repoPath=<dir>` and `postbox_doctor`, verify HTTP+MCP parity, verify each finding reports `id`, `code`, `severity`, `scope`, `observed`, `expected`, `impact`, and `repairable`, and verify CLI `postbox doctor` exits with code `1` (`0` when clean, `2` when a requested scope check is blocked/incomplete, `3` on invalid arguments/unreachable endpoint).

**Acceptance Scenarios**:

1. **Given** a healthy engine, valid `.postbox/crew.yaml` + `.postbox/charter/`, and `git` available on `PATH`, **When** `postbox doctor --json` runs, **Then** it returns `status: 'clean'`, `findings: []`, `revision: <number>`, context-tool inventory (`git`, `gh`, `rg`, `ast-grep`), `upgradeReady: true` (when no active turns exist), and CLI exit code `0`.
2. **Given** symlinked or escaping `.postbox/crew.yaml` / `.postbox/charter/*` paths or malformed YAML, **When** `doctor` inspects `scope: 'repo'` using `lstat` and `O_NOFOLLOW`, **Then** it records a `severity: 'error'` finding without following symlinks outside the canonical repo root.

---

### User Story 2 - Revision-Bound Safe Repairs (`doctor repair`) (Priority: P1)

When `postbox doctor` identifies a deterministically repairable finding (such as stale file reservations belonging to terminal runs/dead members or settled `ambiguous` identity locks whose member is already `dead`/`finished`), the operator can execute `POST /v1/doctor/repair` / `postbox_doctor_repair` / `postbox doctor repair <reportId> <findingId> --revision <revision>` to apply the repair atomically only if the underlying state revision has not drifted.

**Why this priority**: Prevents blind/stale mutations on live databases by fencing every repair against an exact diagnostic revision.

**Independent Test**: Generate a doctor report (`reportId`, `revision`) with a stale terminal-run reservation finding; mutate store state so the diagnostic revision advances and verify `repair` rejects with `409 CONFLICT` (`STALE_DOCTOR_REVISION`); re-run `doctor`, invoke `repair` with the current `reportId` + `revision`, and verify the stale reservation is released and a subsequent `doctor` report is `clean`.

**Acceptance Scenarios**:

1. **Given** a `repairable: true` finding for orphaned reservations on a `stopped`/`done`/`failed` run (or expired reservations whose owner member is `dead`), **When** `repair` is called with matching `reportId`, `findingId`, and `revision`, **Then** only those orphaned reservations are deleted in a single store transaction and `{ applied: true, findingId, newRevision }` is returned.
2. **Given** a `repairable: false` finding (e.g., active `spawning` member or syntax error in `.postbox/crew.yaml`), **When** `repair` is called, **Then** it refuses with `409 CONFLICT` without mutating state.

---

### User Story 3 - Drain-Safe Lifecycle (`GET/POST /v1/crew/drain` & `postbox drain`) (Priority: P1)

Before upgrading the Postbox binary, reloading the embedded BB plugin, or rebooting a host, an operator can arm **drain mode** (`POST /v1/crew/drain` / `postbox_crew_drain` / `postbox drain`), inspecting active run/member leases and blocking new crew run starts (`503` / `CONFLICT: engine_draining`) until all active/spawning members settle (`upgradeReady: true`), or disarming drain mode (`action: 'resume'`).

**Why this priority**: Makes zero-disruption upgrades and maintenance first-class instead of requiring manual SQLite queries before `bb plugin install`.

**Independent Test**: Start a crew run with an active worker, arm drain via `POST /v1/crew/drain` (`{ action: 'arm', reason: 'r13 upgrade' }`), verify `GET /v1/crew/drain` reports `draining: true`, `upgradeReady: false`, and active member counts, verify `POST /v1/crew/runs` is fenced while draining (via an `onRequest`/`preHandler` or service check in `DoctorService` wired into `app.ts`), let the active run finish, and verify `GET /v1/crew/drain` transitions to `upgradeReady: true`.

**Acceptance Scenarios**:

1. **Given** drain mode is armed (`draining: true`), **When** a caller attempts `POST /v1/crew/runs` or `POST /v1/crew/runs/from-thread` (or MCP `postbox_crew_start`), **Then** admission is rejected with `409 CONFLICT` (`engine is draining for maintenance`) while existing in-flight worker/reviewer turns (`claim`, `heartbeat`, `report_outcome`, `submit_review`) continue uninterrupted so active runs can reach completion or pause cleanly.
2. **Given** drain mode is armed and all members reach terminal states (`dead`/`finished`) with zero `spawning`/`active` members, **When** `GET /v1/crew/drain` (or `postbox drain --status`) is queried, **Then** it returns `{ draining: true, upgradeReady: true, activeRuns: 0, activeMembers: 0, spawningMembers: 0 }`.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Implement `DoctorService` (`src/services/doctor.ts`) with deterministic (`--no-ai`) checks across scopes `'sqlite' | 'repo' | 'host' | 'pool'` (defaulting to all applicable scopes), computing a canonical state `revision` hash/counter over observed findings and store state so repairs are strictly revision-fenced.
- **FR-002**: `DoctorService` MUST check at minimum:
  1. `sqlite`: unblessed `attributableCrewIdentity`, settled `ambiguous` identity records on non-`spawning` members (`repairable: true`), active in-flight `pending` identity locks (`repairable: false`), runs with `unknown` launch/recovery dispatches, and orphaned/expired file reservations on terminal runs or `dead` members (`repairable: true`).
  2. `repo` (when `repoPath` is provided): canonical containment + `lstat`/`O_NOFOLLOW` verification and schema validation of `.postbox/crew.yaml` and `.postbox/charter/*.md` (`<= 32 KiB` compiled cap).
  3. `host`: presence and executable discovery on `PATH` for workspace context & VCS tools (`git` required; `gh`, `rg`, `ast-grep` advisory), plus process memory/drain readiness summary.
  4. `pool`: stale/offline contributor sessions or hibernating `slot_quota_state` windows in SQLite.
- **FR-003**: Expose contract-first HTTP and MCP parity (`src/contracts/doctor.ts`, `src/http/routes/doctor.ts`, `src/mcp/tools/doctor.ts`, `src/contracts/openapi.ts`):
  - `GET /v1/doctor` <-> `postbox_doctor`
  - `POST /v1/doctor/repair` <-> `postbox_doctor_repair`
  - `GET /v1/crew/drain` & `POST /v1/crew/drain` (`action: 'arm' | 'resume' | 'status'`) <-> `postbox_crew_drain`
- **FR-004**: When `DoctorService` drain state is armed, new crew run creation endpoints (`POST /v1/crew/runs`, `POST /v1/crew/runs/from-thread`, and `postbox_crew_start` via `app.ts` + `mcp/server.ts` or `DoctorService.assertRunAdmissionAllowed()`) MUST reject new run starts with `PostboxError('CONFLICT', ...)` while allowing all in-flight member/operator endpoints (`claim`, `report_outcome`, `submit_review`, `pause`, `cancel`, `doctor`) to proceed unimpeded.
- **FR-005**: Implement CLI subcommands in `src/cli/postbox-doctor.ts` wired from `src/cli/postbox.ts`:
  - `postbox doctor [--scope sqlite|repo|host|pool] [--repo <path>] [--json]` returning exit codes `0` (clean / advisory-only), `1` (one or more `warning`/`error` findings), `2` (blocked/incomplete check), or `3` (CLI usage / connection failure).
  - `postbox doctor repair <reportId> <findingId> --revision <rev> [--json]`
  - `postbox drain [--arm | --resume | --status] [--reason <text>] [--wait [--timeout-ms <n>]] [--json]`

### Key Entities

- **DoctorFinding**: `{ id, code, scope: 'sqlite' | 'repo' | 'host' | 'pool', severity: 'info' | 'warning' | 'error', title, observed, expected, impact, repairable, repairCommand: string | null }`.
- **DoctorReport**: `{ reportId, generatedAt, revision, status: 'clean' | 'findings' | 'blocked', upgradeReady, drain: DrainStatus, contextTools: ContextToolStatus[], findings: DoctorFinding[] }`.
- **DrainStatus**: `{ draining, armedAt: string | null, reason: string | null, upgradeReady, activeRuns, activeMembers, spawningMembers }`.
