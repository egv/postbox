# Feature Specification: Provider Rate-Limit Hibernation (paused_limit) & Host RAM Backpressure

**Feature Branch**: `[040-quota-hibernation-ram-gating]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`; extends `011-self-healing-roster`, `014-mixed-provider-crews`, `027-worker-replacement`, and `030-crew-input-supervision`)

**Input**: Borrow `superbereza/zavod`'s proactive/reactive provider quota window handling (`herdr/limit.go`: `paused_limit` with `resume_at`, zero retry-budget burn, and 90–98% soft-ceiling admission gating) plus host free-memory slot gating (`MemAvailable >= ZAVOD_MIN_FREE_MB` on parallel slots `k >= 2`).

## Problem Context

Running parallel multi-agent crews on developer machines and remote Linux servers (`egv.getbb.app`) hits two physical walls that `NativeLaunches` (`030`) only partially addresses today:

1. **Provider subscription / quota windows (5h & weekly resets)**: When Claude Code (`usage_limit_reached`) or Codex (`rate_limits`) exhausts its quota window mid-run, spawned/active threads stall or report failure. Today, Postbox either reaps them after 30 minutes (`LivenessReaper`), burns `task.attempt` / `028` coordinator recovery budgets on an unfixable quota wall, or keeps spawning replacement workers into the exact same rate-limited provider!
2. **Host RAM exhaustion during parallel `go test` / `tsc` waves**: `NativeLaunches` backs off *after* the OS kernel already fails `fork`/`exec` with `EAGAIN`/`ENOMEM` (`spawner.ts:176`). By the time `ENOMEM` happens on Linux, the OOM killer may already be reaping processes (including language servers, `go test` workers, or `bb` itself) because 4 parallel workers simultaneously launched heavy builds on a low-memory host.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - `paused_limit` Quota Hibernation & Automatic Reset Resume Without Retry Burn (Priority: P1)

When a crew member or spawner encounters a provider rate-limit / usage-window exhaustion (reported via structured quota signal, spawner/thread output diagnostic, or explicit `crew_report_quota_limit` / provider status), Postbox records a host-wide `ProviderLimitRecord(provider, modelScope, resetsAt)` in SQLite:
- Any in-flight task claimed by the rate-limited member is cleanly released/hibernated **without incrementing `task.attempt`** and **without consuming `028` coordinator recovery or `NativeLaunches` failure budgets**.
- If all remaining runnable work in a `crew_run` requires a currently rate-limited provider, the run enters **`paused_limit`** (`resumeAt = earliestResetsAt`, fallback `now + 30m`), finishing idle members to free slots and shielding any parked threads from `LivenessReaper`.
- Once `now >= resumeAt` (and the run was not manually paused/cancelled), Postbox's scheduler automatically clears the expired limit, transitions `paused_limit -> executing`, and heals the roster!

**Why this priority**: Turns overnight/multi-hour subscription window hits from destructive run failures into zero-touch, self-resuming pauses.

**Independent Test**: Simulate a Claude quota limit with `resetsAt = now + 10m` during an active 2-task run; verify `task.attempt` stays `0`, `run.state` becomes `paused_limit` with `resumeAt`, advancing the fake clock past `+10m` automatically transitions the run back to `executing`, and `healRoster` completes the run cleanly.

**Acceptance Scenarios**:

1. **Given** Worker `W1` on provider `claude-code` hits a usage window resetting at `T_reset`, **When** Postbox records the quota event, **Then** `W1`'s claimed task returns to `ready` with `attempt` unchanged, `provider_limit` records `(provider: 'claude-code', resetsAt: T_reset)`, and `healRoster` refrains from spawning new `claude-code` members until `T_reset`.
2. **Given** a mixed-provider crew (`014`) where `frontend-worker` uses `claude-code` (rate-limited until `T_reset`) and `backend-worker` uses `codex` (healthy), **When** ready tasks exist for both roles, **Then** `backend-worker` tasks continue executing uninterrupted while `frontend-worker` tasks wait cleanly until `T_reset`!
3. **Given** all remaining runnable tasks require a rate-limited provider, **When** active unaffected work drains, **Then** `run.state` transitions to `paused_limit` (`ownerNeeded: false` per `038`, `resumeAt: T_reset`) and automatically resumes to `executing` once `clock.now() >= T_reset`.

---

### User Story 2 - Soft-Ceiling Quota Throttling (`>= 95%` Window Used) (Priority: P2)

When provider telemetry indicates a provider's primary/secondary window usage has crossed a configurable soft ceiling (default `95%`, `resetsAt` known), Postbox sets a **soft hold** on `provider_limit`: currently active members finish their in-flight turn/task normally (no mid-task interruption!), while `scaleWorkers` / `claimTask` refrain from starting *new* work on that provider until `resetsAt`.

**Why this priority**: Prevents starting a brand-new 20-minute coding task at 97% quota only to get cut off mid-edit 2 minutes later.

**Independent Test**: Record soft-ceiling telemetry (`usedPercent: 96, resetsAt: T_reset`) while `W1` is mid-task on `T1` and `T2` is `ready`; verify `W1` is allowed to call `crew_report_outcome(completed)` on `T1`, while `T2` waits cleanly until `T_reset` instead of starting and dying mid-flight.

**Acceptance Scenarios**:

1. **Given** `codex` reports `usedPercent >= softCeilingPercent` (`95`), **When** `W1` is already `claimed` on `T1`, **Then** `W1` is NOT interrupted or reaped and completes `T1` normally, while `NativeLaunches` defers new `codex` spawns with reason `provider_soft_ceiling` until `resetsAt`.

---

### User Story 3 - Proactive Host Free-RAM Slot Gating (`minFreeMemoryMb`) (Priority: P3)

Before launching any parallel crew member beyond the **first** active member on the host (`liveMembers >= 1`), `NativeLaunches` checks available host memory (`/proc/meminfo` `MemAvailable` on Linux, `os.freemem()` fallback elsewhere) against `minFreeMemoryMb` (default `1536` MB, configurable in plugin settings / env `POSTBOX_MIN_FREE_MB`).
- **Slot 1 is always exempt** so a single worker can always make forward progress even on memory-constrained machines.
- **Slots `k >= 2` defer cleanly** (`capacityReason: 'low_host_memory'`) without erroring or spending `NativeLaunches` spawn retry counts, automatically scaling out on the next maintenance/completion tick once memory frees up.

**Why this priority**: Prevents OOM cascades during parallel `go test` / `tsc` / Vite builds before `ENOMEM` ever occurs.

**Independent Test**: Inject a fake `MemoryProbe` returning `900 MB` free (`minFreeMemoryMb = 1536`) on a 4-task parallel wave; verify Slot 1 worker spawns immediately, Workers 2–4 defer with `low_host_memory` (`0` retry failures recorded), and raising fake free memory to `3072 MB` immediately scales out the remaining workers.

**Acceptance Scenarios**:

1. **Given** `liveCrewMembers === 0` and `availableMemoryMb === 800` (`< 1536`), **When** a crew starts, **Then** the first member spawns without blocking (no deadlock).
2. **Given** `liveCrewMembers >= 1` and `availableMemoryMb === 1100` (`< 1536`), **When** `scaleWorkers` attempts to launch a 2nd parallel worker, **Then** launch is deferred with diagnostic `low_host_memory (1100 MB < 1536 MB)` and re-evaluated automatically when tasks finish or on the 60s maintenance sweep.

---

### Edge Cases

- **Unparseable `resetsAt` timestamp**: If a hard rate-limit signal lacks an exact reset timestamp, default `resetsAt` to `now + 30m` (configurable `defaultQuotaCooldownMinutes`) so runs neither tight-loop nor sleep forever.
- **Operator override**: Operators can manually `cancel`, `pause` (`manualPause = true` prevents auto-resume!), or `clearProviderLimit(provider)` via HTTP/CLI if they switch API keys/accounts (`account-pool`).

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Add `'paused_limit'` to `CrewRunState` (`src/domain/types.ts`, `src/contracts/crew.ts`) with `summary.resumeAt` and `summary.limitedProviders: string[]`.
- **FR-002**: Add SQLite table `provider_limit(tenant_id, provider, mode: 'hard' | 'soft', used_percent, resets_at, updated_at)` and service methods to record/clear/query active limits, plus rate-limit pattern extraction on spawn/wake/output errors (`usage_limit_reached`, `You've hit your limit`, `rate_limits`, HTTP `429` quota exhaustion).
- **FR-003**: Ensure hard quota eviction of a `claimed` task preserves `task.attempt` unchanged, releases held file reservations (`016`), shields waiting members from `LivenessReaper`, and never increments `NativeLaunches` `EAGAIN`/`ENOMEM` failure counters or `028` coordinator retry flags.
- **FR-004**: Run an idempotent maintenance tick (`reconcileQuotaResumes`) that clears expired `provider_limit` rows (`resets_at <= now`) and transitions non-manually-paused `paused_limit` runs back to `executing`, calling `healRoster`.
- **FR-005**: Add injectable `HostMemoryProbe` (reading Linux `/proc/meminfo` `MemAvailable:` first, `os.freemem()` fallback) to `NativeLaunches`, gating parallel launches when `liveMembers >= 1 && availableMb < minFreeMemoryMb` (default `1536`).

### Key Entities

- **ProviderLimit**: `(tenantId, provider, mode: 'hard' | 'soft', usedPercent?, resetsAt, reason)`.
- **HostResourceSnapshot**: `{ availableMemoryMb: number, minFreeMemoryMb: number, throttledParallelSlots: boolean }`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: `0` `task.attempt` or `028` coordinator retry budgets are consumed by provider usage-window limits.
- **SC-002**: 100% of `paused_limit` runs automatically resume within `<= 60s` after `resetsAt` without human intervention.
- **SC-003**: Parallel worker fan-out never exceeds 1 concurrent member while host `MemAvailable < minFreeMemoryMb`.

## Assumptions & Non-Goals

- Cross-account key rotation remains the responsibility of BB's `account-pool` plugin when enabled; `040` handles what Postbox does when the effective provider still surfaces a quota ceiling or host RAM is tight.
