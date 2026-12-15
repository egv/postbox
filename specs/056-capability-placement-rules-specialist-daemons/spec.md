# Feature Specification: GitHub Label/Path Capability Placement Rules & Always-On Specialist Host Daemons

**Feature Branch**: `[feat/056-capability-placement-rules-specialist-daemons]`

**Created**: 2026-12-15

**Status**: Draft

**Base**: `origin/main` (`578dd42`, building on `044`, `045`, `046`; pairs with `050` role failover & `055` gateway)

**Input**: Server-first factory with capability-pinned specialist hosts (Milestone M3) — automatically route platform-specific GitHub issues and tasks (such as iOS/Xcode work) to dedicated always-on specialist hosts (e.g., a Mac Mini) via declarative `.postbox/crew.yaml` rules, and ship turnkey `systemd` / `launchd` daemon installation so specialist and server runners run 24/7.

## Problem Context

Postbox `046` (`feat/multi-host-crew-members-046`) already added capability tags on invites (`allowedCapabilities`), runner registration (`--capabilities macos,xcode,ios`), and capability-filtered task claims (`requiredCapabilities`). Three operational gaps remain before iOS/specialist routing works end-to-end without manual intervention:

1. **No Automatic Label/Path -> Capability Mapping**: When a teammate labels a GitHub issue `postbox` + `ios` (or when PM/Intake plans a task touching `ios/**` or `*.xcodeproj/**`), nothing automatically attaches `requiredCapabilities: ['macos', 'xcode']` from `.postbox/crew.yaml` — routing currently relies on the planner remembering to emit tags ad hoc.
2. **Opaque Capability Starvation**: If an iOS task is queued while the Mac Mini runner is offline or draining, Mission Control and the GitHub Dashboard comment show a generic `waiting_on_worker_slot` instead of explicitly naming the missing capabilities (`macos, xcode`).
3. **No Always-On Service Installer for Runners**: Operators setting up default Linux workers on the central server or an always-on Mac Mini for iOS must hand-write `systemd` units or macOS `launchd` plists (with proper `HOME`, `PATH`, clean `SIGTERM` drain, and restart policies).

## Exclusive File Territory (Parallel Crew Boundary)

- **New files**:
  - `src/domain/placement-rules.ts`
  - `src/cli/runner-service.ts`
  - `tests/unit/placement-rules-056.test.ts`
  - `tests/integration/capability-routing-056.test.ts`
- **Permitted existing files**:
  - `src/domain/types.ts` (add optional `placement?: PlacementConfig` on `CrewFileConfig`)
  - `src/services/project-config.ts` (validate & load `placement.rules` from `.postbox/crew.yaml`)
  - `src/services/shared.ts` (evaluate `placement.rules` during issue admission, plan submission, and QA stage scheduling; surface missing-capability diagnostics)
  - `src/services/shared-github.ts` (render missing capability host notice in GitHub Dashboard comment when starved)
  - `src/services/mission-control.ts` (surface `missingCapabilities` detail on starved tasks/runs)
  - `src/cli/postbox.ts` (add `postbox service install|status|uninstall` subcommands)

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Declarative Placement Rules in `.postbox/crew.yaml` (Priority: P1)

A repository declares platform routing rules in `.postbox/crew.yaml`:

```yaml
placement:
  rules:
    - id: ios-xcode
      match:
        labels: ["ios", "swift"]
        paths: ["ios/**", "**/*.xcodeproj/**", "**/*.xcworkspace/**"]
        roles: ["dev", "qa"]
      requireCapabilities: ["macos", "xcode"]
    - id: gpu-eval
      match:
        labels: ["gpu"]
      requireCapabilities: ["linux", "cuda"]
```

When a GitHub issue labeled `postbox` + `ios` is admitted — or when PM/Intake produces a task whose declared territory/files match `ios/**` — Postbox deterministically unions the rule's `requireCapabilities` onto matching tasks (and the `qa` stage when `qa` is matched), guaranteeing that only enrolled specialist hosts advertising `macos` and `xcode` can claim them while ordinary `pm` and `reviewer` tasks stay free to run on the central Linux server.

**Why this priority**: Makes specialist routing zero-touch and deterministic — humans just label issues (`postbox` + `ios`) or let paths trigger placement automatically.

**Independent Test**: Seed two online runners — Linux (`capabilities: ['linux', 'docker']`) and Mac Mini (`capabilities: ['macos', 'xcode', 'ios']`) — and load a `.postbox/crew.yaml` with the `ios-xcode` rule. Admit (a) an issue labeled `postbox` + `ios` and (b) an unlabeled `postbox` issue whose planned task touches `ios/App/Auth.swift`. Verify `pm` and `reviewer` can run on Linux, `dev` and `qa` receive `requiredCapabilities: ['macos', 'xcode']`, Linux runner poll never receives those claims, and Mac Mini claims and completes them.

**Acceptance Scenarios**:

1. **Given** a `.postbox/crew.yaml` rule matching `labels: ["ios"]` for `roles: ["dev", "qa"]`, **When** an issue carrying `postbox` and `ios` is admitted and planned, **Then** all resulting `dev` tasks and the run's `qa` stage automatically inherit `requiredCapabilities: ["macos", "xcode"]`, while `pm` and `reviewer` remain unrestricted unless included in `roles`.
2. **Given** a rule matching `paths: ["ios/**"]`, **When** PM/Intake submits a 2-task plan where Task A touches `backend/api.ts` and Task B touches `ios/App.swift`, **Then** Task A runs on the central Linux server and Task B is pinned strictly to the `macos`+`xcode` host.
3. **Given** a malformed `placement.rules` entry (invalid capability tag, `qa` capability tag, empty `match`, or >16 rules), **When** `validateCrewFileConfig` runs, **Then** it rejects with `INVALID_BODY` naming the offending rule.

---

### User Story 2 - Missing-Capability Starvation Diagnostics (Priority: P1)

When a task or QA stage requires capabilities (`macos`, `xcode`) that no currently online, non-draining runner satisfies, Mission Control and the GitHub Dashboard comment explicitly report `Waiting on specialist host (missing: macos, xcode)` instead of a generic slot wait, so operators immediately know whether the Mac Mini is offline or unenrolled.

**Why this priority**: Eliminates silent queue stalls when a specialist host goes offline or lacks a required capability tag.

**Independent Test**: Queue a task requiring `['macos', 'xcode']` with only a `['linux']` runner online; inspect `missionControl.getBoard()` and the rendered GitHub Dashboard comment; assert both surface `missingCapabilities: ['macos', 'xcode']`. Bring a `['macos', 'xcode']` runner online; assert the warning clears immediately upon claim.

**Acceptance Scenarios**:

1. **Given** a ready task with `requiredCapabilities: ['macos', 'xcode']` and zero online runners satisfying both tags, **When** `missionControl.getNow()` / `getBoard()` and GitHub Dashboard render, **Then** the wait diagnostic includes `missingCapabilities: ['macos', 'xcode']`.
2. **Given** a runner that advertises only `['macos']` (missing `xcode`), **When** evaluating eligibility, **Then** it cannot claim the task and the diagnostic identifies the missing subset (`xcode` / full required set).

---

### User Story 3 - Turnkey Always-On Runner Daemons (`systemd` & `launchd`) (Priority: P2)

An operator installs `postbox up` as a managed background daemon on both the central Linux server (`systemd`) and the always-on Mac Mini (`launchd`) using `postbox service install` (and inspects/removes it via `postbox service status|uninstall`). On macOS, the generated `launchd` plist preserves Xcode developer toolchain paths and runs cleanly under the enrolled macOS user account; on both OSes, stopping the service sends `SIGTERM` for graceful active-turn drain before exit.

**Why this priority**: Keeps specialist hosts and default central workers running unattended across reboots without ad-hoc `tmux`/`screen` sessions.

**Independent Test**: Run `postbox service install --dry-run --platform darwin` and `--platform linux` against a temp `POSTBOX_HOME`; assert the generated macOS `launchd` plist is valid XML with `KeepAlive`, `RunAtLoad`, `ExitTimeOut`, log paths under `POSTBOX_HOME/logs/`, and zero embedded credentials; assert the Linux `systemd` unit sets `UMask=0077`, `Restart=on-failure`, and `TimeoutStopSec=300`.

**Acceptance Scenarios**:

1. **Given** an enrolled host (`~/.postbox/config.json` exists), **When** the operator runs `postbox service install`, **Then** `postbox` writes the platform-appropriate `launchd` plist (`~/Library/LaunchAgents/app.postbox.runner.<scope>.plist`) or `systemd` user unit (`~/.config/systemd/user/postbox-runner-<scope>.service`) and prints exact enable/log commands (or activates when `--start` is passed).
2. **Given** an installed runner service, **When** `postbox service status` runs, **Then** it reports service installed/active state, PID, enrolled capabilities, and current slot status from `daemon.json`.

---

### Edge Cases

- **Multiple matching rules**: When an issue/task matches 2+ rules, required capabilities are the deduplicated union (capped at 31 tags matching `runner-pool.ts`).
- **Planner-supplied + rule-supplied capabilities**: Rule-derived capabilities are unioned with any planner-specified `requiredCapabilities`; a planner can add stricter requirements, never strip a `.postbox/crew.yaml` rule requirement.
- **Reserved capability `qa`**: `placement.rules` MUST reject `'qa'` in `requireCapabilities` (since `qa` is controlled by role grants in `pool-invites.ts`, never arbitrary capability tags).
- **Glob safety**: Path matchers use bounded, ReDoS-safe glob matching (no arbitrary user regexes) over normalized POSIX repo-relative paths.
- **Mac host with central LLM gateway (`055`)**: `postbox service install` preserves the coordinator gateway URL from `~/.postbox/config.json` so the Mac Mini runs `glm`/`kimi` via the central server's rotating gateway while executing `xcodebuild` locally.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Implement pure rule validation and evaluation in `src/domain/placement-rules.ts`:
  - `PlacementRule`: `{ id: string, match: { labels?: string[], paths?: string[], roles?: Array<'pm' | 'dev' | 'reviewer' | 'qa'> }, requireCapabilities: string[] }`
  - `evaluatePlacementCapabilities(rules, context: { issueLabels: string[], paths: string[], role: 'pm' | 'dev' | 'reviewer' | 'qa' }): string[]`
  - Enforce max 16 rules, valid capability tags (`^[A-Za-z0-9._:/-]+$`, max 64 chars), forbid reserved `'qa'` tag, require non-empty `match` and `requireCapabilities`, and use linear-time ReDoS-safe glob matching.
- **FR-002**: Extend `CrewFileConfig` (`src/domain/types.ts`) and `.postbox/crew.yaml` parser/validator (`src/services/project-config.ts`) with optional `placement: { rules: PlacementRule[] }`.
- **FR-003**: Wire `evaluatePlacementCapabilities` into `SharedService` (`src/services/shared.ts`) at plan submission and QA scheduling so matching tasks/stages deterministically merge rule capabilities onto `requiredCapabilities` (cannot be weakened by planner output).
- **FR-004**: Compute missing-capability diagnostics against online, non-draining runners in `MissionControlService` (`src/services/mission-control.ts`) and render them in `SharedGitHubProjector` (`src/services/shared-github.ts`) Dashboard comments when any ready task/stage is capability-starved.
- **FR-005**: Implement `postbox service install|status|uninstall` (`src/cli/runner-service.ts`, wired in `src/cli/postbox.ts`) supporting Linux (`systemd`) and macOS (`launchd`), `--dry-run`, `--platform`, `--output-dir`, `--start`, graceful `SIGTERM` drain timeout (`300s`), and zero secret literals in unit/plist files.

### Key Entities

- **PlacementConfig**: `{ rules: PlacementRule[] }`.
- **CapabilityStarvationDiagnostic**: `{ required: string[], missing: string[], onlineHostsChecked: number }`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 100% of GitHub issues matching a `.postbox/crew.yaml` label or path rule route matching roles exclusively to specialist runners advertising all required capabilities, with zero misrouted claims by non-matching Linux runners.
- **SC-002**: Starving a capability-pinned task immediately surfaces exact `missingCapabilities` in both Mission Control and the GitHub Dashboard comment within one reconciliation cycle.
- **SC-003**: Generated `systemd` and `launchd` templates pass structural/schema validation on both platforms with zero embedded credentials and clean graceful shutdown behavior.

## Assumptions

- Specialist hosts (e.g., an always-on Mac Mini for iOS/Xcode) are enrolled once by an operator using `postbox invite create --capabilities macos,xcode,ios` and kept online as managed daemons.
- Role-level model selection and `paused_limit` failover (`glm`/`kimi` ↔ `claude`/`codex`/`agy`) are governed by Wave 4 Spec [`050-policy-model-failover-overnight-pool`](../050-policy-model-failover-overnight-pool/spec.md), which composes directly with `054`–`056`.
