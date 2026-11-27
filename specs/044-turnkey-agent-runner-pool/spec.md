# Feature Specification: Zero-Node Standalone `postbox` Runner, `join`/`up` Onboarding & Multi-Provider Contributor Pool

**Feature Branch**: `[044-turnkey-agent-runner-pool]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`, building on `026-github-crosshost-crews`)

**Input**: User North Star multi-user agent-agnostic pool (`claude-code`, `codex`, `bb`) without Node required on client machines + `033` worktree/git guards + `035` asymmetric sessions + `039` charter pinning + `040` quota hibernation & RAM slot gating.

## Problem Context

Spec `026-github-crosshost-crews` built the durable multi-user coordination protocol (`PoolGrant`, lease renewals, crash fencing, sub-issue projection), but teammates still cannot actually join a project pool because:

1. **Offline synthetic locks remain active** in `src/adapters/shared-runner.ts` (rejecting `/fleetos/i` paths, blocking `~/.bb` paths, and requiring a pre-seeded synthetic `acceptedDesignReceiptId`).
2. **No turnkey provider drivers**: `SharedRunner` pipes raw protocol JSON to `stdin` and expects schema JSON on `stdout` instead of driving real `claude` (Claude Code) and `codex` CLIs in isolated git worktrees and pushing verified task commits/branches.
3. **High client friction**: Expecting every contributor to install a specific Node.js version, hand-author a private JSON config file, configure SSH/PAT tokens manually, and run `tsx src/cli/shared-runner.ts --config ...` prevents real team adoption.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Zero-Node 1-Line Install, `postbox join` Wizard & `postbox up` Daemon (Priority: P1)

As a developer with only `git` and `claude` (or `codex`) on my laptop — and **without Node.js installed** — I can paste a single install/join command from my team's Postbox Coordinator, complete GitHub Device Login in my browser, choose how many parallel slots to share, and run `postbox up` to immediately contribute capacity to the team pool.

**Why this priority**: Makes joining a shared Postbox effortless for every developer on the team regardless of local IDE or Node setup.

**Independent Test**: On a clean container/environment with `git` and fake `claude`/`codex` binaries (and no `node`/`npm` on `PATH`), run the compiled standalone `postbox` binary against a local Coordinator + fake GitHub OAuth Device endpoint: execute `postbox join <url> --invite <code> --yes` followed by `postbox up`, and verify the contributor appears online in `/v1/crew/now`, claims a task, pushes a branch commit, and shuts down cleanly on `SIGINT`.

**Acceptance Scenarios**:

1. **Given** an operator generates a scoped invite (`postbox invite create --repo org/repo --roles dev,reviewer,qa`), **When** a teammate runs `curl -fsSL https://<coordinator>/join/<invite> | sh` (or `postbox join <url> --invite <invite>`), **Then** the script downloads the platform-matched standalone `postbox` binary (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `windows-x64`), completes GitHub Device Flow authentication, auto-detects installed `claude`/`codex` CLIs and host `MemAvailable`, writes `~/.postbox/config.json` (`0600`), and installs the Postbox `SKILL.md` suite into `~/.claude/skills/` and `~/.codex/skills/`.
2. **Given** `~/.postbox/config.json` is configured, **When** the teammate runs `postbox up`, **Then** the runner registers its online host session and capacity slots, maintains heartbeats, and streams compact live slot state in the terminal without touching the user's personal working checkouts.

---

### User Story 2 - Turnkey `claude-code`, `codex` & `bb` Execution in Isolated Worktrees (Priority: P1)

When `postbox up` claims a `PM/Planner`, `Dev`, `Code Review`, or `QA` assignment, it executes the contributor's local `claude` or `codex` CLI (or BB background runner) inside a clean, disposable git worktree under `~/.postbox/worktrees/`, enforces deterministic Git & Session rules (`033`, `035`, `039`), and pushes verified task commits/PRs using repo-scoped credentials.

**Why this priority**: Bridges real coding agents to the `026` coordination protocol with deterministic safety baked into protocol v1 from day one.

**Independent Test**: Run two separate contributor instances (`@alice` with `claude-code` adapter, `@bob` with `codex` adapter) against one shared Git repository; verify `@alice`'s runner implements task `T1` in an isolated worktree, passes post-worker clean-tree/commit guards (`033`), pushes the commit, and `@bob`'s runner automatically claims the independent Code Review in a fresh un-anchored session (`035`) at the exact `reviewedSha` (`REVIEWER_MODIFIED_TREE` enforced) before marking `SHIP`.

**Acceptance Scenarios**:

1. **Given** `@alice` claims a `Dev` task `T1`, **When** `postbox up` prepares execution, **Then** it fetches `postbox/run-<runId>` into `~/.postbox/repos/<org>/<repo>`, checks out an isolated worktree slot, injects the run's pinned Charter (`charterSha256`, `039`), and invokes `claude` or `codex` via safe argument-vector spawn (`shell: false`).
2. **Given** `T1` receives `NEEDS_WORK` and re-queues, **When** `@alice` is still online within `reworkAffinitySeconds` (`035`), **Then** `@alice`'s sticky coder session gets first right of refusal on rework, while the subsequent `Code Review` and `QA` stages ALWAYS spawn fresh un-anchored contexts (`per_attempt`) on an independent contributor whenever available.
3. **Given** an intermediate sub-task commit or branch push references parent issue `#N`, **When** the runner validates commit messages/PR bodies before push, **Then** GitHub auto-close keywords (`Closes #N`, `Fixes #N`) are sanitized on sub-task commits (`Refs #N`) and reserved exclusively for the final verified run PR so GitHub never prematurely closes the parent issue.

---

### User Story 3 - Automatic Quota Hibernation (`paused_limit`) & RAM Slot Backpressure (Priority: P2)

When a contributor's `claude` or `codex` subscription hits a 5-hour or weekly usage limit (or host free RAM drops below `minFreeMemoryMb`), `postbox up` automatically hibernates only that contributor's affected provider slots (`paused_limit` until `resetsAt`) without burning task retry budgets or blocking other contributors' slots.

**Why this priority**: Real teams pooling personal/team Claude and Codex subscriptions hit rate windows daily; quota exhaustion must smoothly shift load to teammates instead of failing tasks.

**Independent Test**: Trigger a simulated Claude 5-hour rate-limit error with `resetsAt = +30m` on `@alice`'s runner during task `T1`; verify `@alice`'s Claude slots enter `paused_limit(resetsAt)`, `T1`'s attempt counter is unincremented, `@bob`'s Codex runner immediately picks up `T1`, and `@alice` auto-resumes when the clock passes `resetsAt`.

**Acceptance Scenarios**:

1. **Given** `@alice`'s `claude-code` invocation exits with a recognized rate/quota limit error (`040`), **When** `postbox up` reports the release to Coordinator, **Then** task `T1` returns to `ready` with zero failure penalty and `@alice`'s `claude-code` capability enters `paused_limit` until `resetsAt`.
2. **Given** `@alice` configured `maxSlots = 3` and slot 1 is running a heavy build leaving `< minFreeMemoryMb` (`2048 MB`) in `MemAvailable`, **When** Coordinator offers a second task, **Then** `postbox up` withholds slots `2..3` (`waitReason: 'memory_pressure'`) until free RAM recovers.

---

### Edge Cases

- **Unlocking Production Repos Safely**: Removes the hardcoded `/fleetos/i`, `~/.bb`, and synthetic `acceptedDesignReceiptId` test guards from production `SharedRunner`, replacing them with explicit server-configured `allowedRepositories` (GitHub App installation scope) and client `~/.postbox/` isolated workspace sandboxes.
- **Scoped Git Push Auth**: GitHub Device Flow acquires a GitHub App user-to-server token (restricted strictly to repositories installed on the Postbox GitHub App, refreshed via Coordinator/GitHub OAuth without storing broad classic `repo` PATs); falls back cleanly to local `gh auth git-credential` when configured for self-hosted setups.
- **Laptop Sleep / Crash Fencing**: Preserves all `026` lease-generation fencing so a sleeping laptop waking up hours later cannot push or submit stale completions over reassigned work.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Postbox MUST build a standalone zero-Node client executable (`postbox` via `bun build --compile` or equivalent self-contained target, free of native `better-sqlite3` runtime dependencies) supporting `postbox join`, `postbox up`, `postbox status`, `postbox pause`, `postbox preflight`, and `postbox invite`.
- **FR-002**: Coordinator HTTP server MUST expose `POST /v1/shared/invites` (operator-authenticated) and `GET /join/:inviteCode` + `POST /v1/shared/join` (redeeming a single-use/TTL invite + verified GitHub identity into a scoped `PoolGrant` and runner credential).
- **FR-003**: `postbox` MUST include first-class non-interactive CLI adapters for `claude-code` (`claude -p --output-format stream-json ...`), `codex` (`codex exec --json ...`), and `bb` (in-app slot sharing), streaming structured micro-progress (`043` `SlotProgressPulse`) while capturing structured outcomes/verdicts.
- **FR-004**: Production `SharedRunner` MUST remove synthetic test-only path/receipt blocks (`/fleetos/i`, `acceptedDesignReceiptId` gate) while keeping unit/fake-provider harness modes testable via explicit test fixtures.
- **FR-005**: Every runner task execution MUST run inside `~/.postbox/worktrees/<repo>/<slot>` (never inside the contributor's interactive working checkout), enforcing `033` post-worker commit/cleanliness checks, `REVIEWER_MODIFIED_TREE` checks, and `Closes/Fixes #N` commit-message sanitization on non-final sub-tasks.
- **FR-006**: Runner slot scheduling MUST enforce `035` asymmetric session reuse (sticky worker rework affinity, fresh `per_attempt` reviewer/QA contexts), `039` `charterSha256` verification, and `040` provider `paused_limit(resetsAt)` hibernation + `MemAvailable` gating.

### Key Entities

- **PoolInvite**: `{ inviteId, codeHash, tenantId, repoScope, allowedRoles, maxSlotsCeiling, expiresAt, maxUses, usedCount }`.
- **ContributorNode**: Bound `{ userId, githubLogin, hostId, binaryVersion, providers[], busySlots, maxSlots, ramAvailableMb, quotaStates }`.
- **ProviderDriver**: Pluggable runner execution contract (`detect()`, `executeTurn()`, `classifyQuotaError()`) implemented for `claude-code`, `codex`, and `bb`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A developer on macOS or Linux without Node.js installed can go from invite link to an online `postbox up` slot visible in Mission Control in under 90 seconds.
- **SC-002**: Multi-contributor runs execute `Dev` on Host A (`claude-code`) and independent `Code Review` on Host B (`codex`) end-to-end against a real Git repository without touching either developer's personal checkout.
- **SC-003**: Provider 5h/weekly rate limits result in 0 burned task retry attempts and automatic slot resumption within 60 seconds of `resetsAt`.
