# Feature Specification: Policy-Driven Provider/Model Failover & Overnight Ephemeral Burst Runner Lifecycle

**Feature Branch**: `[feat/050-policy-model-failover-overnight-pool]`

**Created**: 2026-12-07

**Status**: Approved for Implementation

**Base**: `origin/main`

**Input**: `devctrl`-inspired Decisions API model fallback policy (`paused_limit` -> deterministic ordered fallback; uncertain errors retain current model) and `Overnight` ephemeral burst runner lifecycle (finish claimable work until idle or waiting on human input, archive AES-256-GCM encrypted credential-free state summary, and exit/invoke shutdown hook cleanly).

## Problem Context

Two operational bottlenecks remain in Postbox's multi-provider runner pool (`040`, `044`):

1. **Single-Provider Role Stalls on Quota Windows**: Today in `.postbox/crew.yaml` (`src/services/project-config.ts`) and `QuotaRamGuard` (`src/adapters/quota-ram-guard.ts`), each role pins a single `{ provider, model, reasoningLevel }`. When a contributor's primary provider (e.g. `claude-code`) hits its 5-hour usage window (`paused_limit`), tasks for that role stall on that host even if the same machine has a healthy secondary provider/model (e.g. `codex` `gpt-6.2-sol`) installed and authorized. Conversely, any failover policy must follow `devctrl`'s core safety rule: **uncertain or non-quota turn failures must NEVER silently downgrade models** — failover occurs strictly on deterministic quota/capacity exhaustion (`paused_limit`) across an explicitly configured `fallbacks` list.
2. **No "Overnight" / Disposable Cloud Burst Lifecycle**: Operators spinning up temporary cloud VMs (Hetzner, DigitalOcean, EC2) to chew through a large backlog overnight currently have `SharedRunner` polling forever when all tasks finish or park on `needs_human` / `needs-author`. There is no built-in **Overnight mode** that drains active turns, verifies zero remaining claimable work for a configurable grace window, writes an AES-256-GCM encrypted session/outcome bundle (stripped of all runtime credentials), and exits `0` (or runs an explicit bounded shutdown hook) so the burst server powers down automatically.

## Exclusive File Territory (Parallel Crew Boundary)

To guarantee zero merge conflicts with parallel crews `047`, `048`, and `049`, all changes for `050` MUST stay strictly within:

- **New files**:
  - `src/domain/model-failover.ts`
  - `src/adapters/overnight-lifecycle.ts`
  - `tests/failover-overnight-050.test.ts`
- **Permitted existing files**:
  - `src/domain/types.ts` (add optional `fallbacks?: RoleModelCandidate[]` on `RoleDefinition` / `RolePatch`)
  - `src/services/project-config.ts` (validate & merge `roles.<key>.fallbacks` in `.postbox/crew.yaml`)
  - `src/adapters/quota-ram-guard.ts` (select next healthy candidate from ordered primary + `fallbacks` given active `QuotaWindowState`s)
  - `src/adapters/shared-runner.ts` (apply deterministic quota failover across configured drivers and support `overnight` lifecycle options)
  - `src/cli/pool-coordinator.ts` (export `parseOvernightUpArgs(args, env?)` parsing `--overnight`, `--idle-grace-ms`, `--archive-path`, `--archive-key-env`; direct `src/cli/postbox.ts` hookup is deferred to post-047 merge integration)

Do **NOT** modify `src/http/app.ts`, `src/services/container.ts`, `src/cli/postbox.ts`, `src/cli/shared-runner.ts`, `src/domain/red-flags.ts`, `src/adapters/providers/**`, `src/services/mission-control.ts`, or `bb-plugin-postbox/**`.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Ordered Role Provider/Model Failover on Deterministic Quota Exhaustion (Priority: P1)

In `.postbox/crew.yaml`, a project can configure an ordered `fallbacks` array under `roles.<key>` (each entry specifying `{ provider, model?, reasoningLevel? }`). When the primary provider is in `paused_limit` (or hits `kind: 'quota'` during a turn), `QuotaRamGuard` / `SharedRunner` deterministically selects the first non-hibernating, locally detected candidate from `[primary, ...fallbacks]` and records an explicit failover audit event — while **never** failing over on non-quota crashes, test failures, or uncertain diagnostics.

**Why this priority**: Keeps multi-hour crews moving smoothly across 5-hour subscription limits without compromising review quality or silently downgrading on ordinary code failures.

**Independent Test**: Configure `worker` with primary `{ provider: 'claude-code', model: 'claude-opus-4-6' }` and `fallbacks: [{ provider: 'codex', model: 'gpt-6.2-sol', reasoningLevel: 'xhigh' }]`; simulate a `paused_limit` quota result on `claude-code` for task `T1`; verify `T1`'s retry budget is untouched, `claude-code` enters `paused_limit(resetsAt)`, `selectHealthyModelCandidate` routes the immediate re-claim to `codex`, and once `clock` passes `resetsAt`, subsequent turns automatically return to the primary `claude-code` candidate. Also verify a non-quota exit-code-1 failure on `claude-code` does **not** trigger fallback.

**Acceptance Scenarios**:

1. **Given** `.postbox/crew.yaml` defines `roles.worker.fallbacks` with up to 4 validated `{ provider, model, reasoningLevel }` entries, **When** `validateCrewFileConfig` and `mergeCrewConfig` run, **Then** invalid tokens/duplicate candidates are rejected (`INVALID_BODY`) and valid fallbacks merge cleanly onto the effective `RoleDefinition`.
2. **Given** primary provider `P1` is in `paused_limit` and fallback `P2` is healthy and detected on the runner, **When** `selectModelCandidate` evaluates `[P1, P2]`, **Then** it returns `P2` with `reason: 'primary_quota_hibernating'`; when **all** candidates are in `paused_limit`, it withholds the slot with `waitReason: 'quota_hibernating'` until the earliest `resetsAt`.
3. **Given** `P1` fails with a non-quota error (e.g. build failure, malformed JSON output, or generic subprocess exit `1`), **When** failover policy evaluates the diagnostic, **Then** it retains `P1` (`Uncertain -> retain current model`) and follows standard task failure handling.

---

### User Story 2 - "Overnight" Ephemeral Burst Runner Lifecycle & Encrypted Summary Archive (Priority: P2)

An operator launching a temporary cloud runner with `--overnight` (and optional `--idle-grace-ms`, `--archive-path`, `--archive-key-env`) can disconnect knowing the runner will finish all active leases and claimable tasks, wait for an idle confirmation grace window once remaining runs are either complete or waiting on human input (`needs_human` / `needs-author`), write a verified AES-256-GCM encrypted JSON/tar summary archive (strictly excluding bearer tokens, env secrets, and private config files), and exit cleanly with code `0`.

**Why this priority**: Enables cheap disposable burst VMs for overnight backlog clearing with zero wasted idle VM hours and encrypted audit recovery.

**Independent Test**: Run `OvernightLifecycleController` + `SharedRunner` with two queued tasks followed by idle polls (or only `waiting_on_github_author` work remaining); verify the runner completes both tasks, remains alive while any lease is active, waits out `idleGraceMs` after 0 active leases and 0 claimable tasks, writes and decrypt-verifies an AES-256-GCM archive containing turn outcomes, commit SHAs, and failover events (with zero credentials), and terminates its run loop cleanly (`exitCode: 0`).

**Acceptance Scenarios**:

1. **Given** `overnight` mode is armed on `SharedRunner` and at least one slot holds an active lease, **When** another slot observes an empty claim poll, **Then** the runner does **not** begin idle shutdown until all local active leases reach `0` and `idleGraceMs` elapses with consecutive empty/human-blocked polls.
2. **Given** `--archive-path <file>` and a 32-byte key (base64 or hex via `--archive-key-env`), **When** overnight drain completes, **Then** `writeEncryptedOvernightArchive` writes an authenticated AES-256-GCM envelope (`version: 1`, random 12-byte IV, 16-byte auth tag, SHA-256 payload digest), verifies round-trip decryption/tag integrity before returning, writes via `O_NOFOLLOW` / `0600` permissions, and omits all credentials/tokens.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Implement pure failover policy types and evaluator in `src/domain/model-failover.ts`:
  - `RoleModelCandidate`: `{ provider?: string, model?: string | null, reasoningLevel?: string }`
  - `selectModelCandidate(candidates, quotaStates, availableProviders, now)`: deterministic ordered selector returning `{ selected: RoleModelCandidate | null, fallbackIndex: number, reason: 'primary' | 'primary_quota_hibernating' | 'all_candidates_exhausted' | 'provider_unavailable', earliestResetAt: string | null }`.
  - Enforce the invariant that non-quota errors never trigger model downgrade/failover.
- **FR-002**: Extend `RoleDefinition` / `RolePatch` (`src/domain/types.ts`) and `.postbox/crew.yaml` validation/merging (`src/services/project-config.ts`) to support optional `fallbacks: RoleModelCandidate[]` (max 4 entries per role, validated with existing `safeToken` / `safeModel` guards, rejecting empty entries or duplicate `{ provider, model, reasoningLevel }` tuples).
- **FR-003**: Integrate `selectModelCandidate` into `QuotaRamGuard` (`src/adapters/quota-ram-guard.ts`) and `SharedRunner` (`src/adapters/shared-runner.ts`) so runner slots automatically fail over to healthy secondary provider drivers when the primary driver enters `paused_limit`, emitting a structured `provider_failover` runner event (`fromProvider`, `toProvider`, `resetsAt`).
- **FR-004**: Implement `OvernightLifecycleController` and AES-256-GCM encrypted archive writer/reader in `src/adapters/overnight-lifecycle.ts` (using Node's built-in `node:crypto` `aes-256-gcm`, `0600` permissions, `lstat`/`O_NOFOLLOW` path checks, and strict credential exclusion) and wire `overnight` mode into `SharedRunner` (`src/adapters/shared-runner.ts`) and `postbox up` (`src/cli/pool-coordinator.ts`).

### Key Entities

- **RoleModelCandidate**: `{ provider?: string, model?: string | null, reasoningLevel?: string }`.
- **ModelSelectionDecision**: `{ selected: RoleModelCandidate | null, isFallback: boolean, fallbackIndex: number, reason: string, earliestResetAt: string | null }`.
- **OvernightArchiveEnvelope**: `{ version: 1, algorithm: 'aes-256-gcm', ivBase64: string, authTagBase64: string, ciphertextBase64: string, plaintextSha256: string, createdAt: string }`.

## Class C Owner Ruling (Territory & Seam Boundaries)

To stay 100% conflict-free with parallel branches `047` (`src/cli/postbox.ts`) and `049` (`src/adapters/providers/types.ts`):
1. **CLI Seam (`FR-004`)**: Do NOT modify `src/cli/postbox.ts`. Instead, export and test `parseOvernightUpArgs(args: readonly string[], env?: NodeJS.ProcessEnv): OvernightLifecycleOptions | undefined` in `src/cli/pool-coordinator.ts` (supporting `--overnight`, `--idle-grace-ms`, `--archive-path`, `--archive-key-env`) and support `overnight?: OvernightLifecycleOptions` on `SharedRunner` options (plus optional `POSTBOX_OVERNIGHT` env fallback).
2. **Provider & Coordinator Lease Seam (`FR-003`)**: Do NOT modify `src/adapters/providers/types.ts`, `src/services/pool-invites.ts`, `src/services/shared.ts`, or `src/contracts/runner-pool.ts`. Accept optional fallback `ProviderDriver` map/candidates on `TurnkeyRunnerOptions` in `src/adapters/shared-runner.ts`; track per-provider `paused_limit(resetsAt)` windows locally in `QuotaRamGuard`, switch to the selected healthy fallback `ProviderDriver`, emit `provider_failover` (`fromProvider`, `toProvider`, `resetsAt`) and record it in `overnight` `failoverEvents`, while keeping coordinator `quota_release` transport payloads bound to the session's registered profile provider (`job.profile.provider`) so single-provider lease identity stays valid.
