# Feature Specification: Three-Layer Secret Guard & Opt-In Container/Bubblewrap Runner Sandbox

**Feature Branch**: `[feat/048-secret-guard-runner-sandbox]`

**Created**: 2026-12-07

**Status**: Approved for Implementation

**Base**: `origin/main`

**Input**: `devctrl`-inspired Three-Layer Secret Guard (diff veto, outbound GitHub/PR/log redaction without logging raw secrets, and pre-spawn ambient secret scrubbing) + opt-in container/bubblewrap workspace sandboxing (`--sandbox none|bwrap|docker` + egress policy) for multi-team contributor runner pools.

## Problem Context

As Postbox scales to multi-team, multi-repository contributor runner pools (`044`, `045`, `046`), two critical trust boundaries remain open:

1. **Outbound Secret Exfiltration Risk**: If a coding agent accidentally writes an API key, private PEM key, cloud token, or bearer credential into a tracked file diff, commit message, `needs-author` GitHub Issue Q&A comment, or Pull Request description (`## Decisions`), `037`'s basic `SUSPECTED_SECRET_LITERAL` heuristic is only an advisory reviewer hint — it does **not** block `git push` from the runner worktree, nor does it redact secrets from outbound GitHub comments/PR bodies or runner stderr event streams.
2. **Host Environment & Filesystem Exposure on Contributed Runners**: When a teammate runs `shared-runner` / `postbox up`, spawned agent subprocesses inherit ambient `process.env` variables (potentially exposing unrelated `AWS_*`, `GITHUB_TOKEN`, `OPENAI_API_KEY`, `DATABASE_URL`, or coordinator admin secrets) and run directly on the host OS without an opt-in filesystem/network sandbox (`bubblewrap` or rootless `docker`) isolating `~/.postbox/worktrees/<repo>/<slot>` from the contributor's `$HOME`.

## Exclusive File Territory (Parallel Crew Boundary)

To guarantee zero merge conflicts with parallel crews `047`, `049`, and `050`, all changes for `048` MUST stay strictly within:

- **New files**:
  - `src/domain/secret-guard.ts`
  - `src/adapters/runner-sandbox.ts`
  - `tests/secret-guard-sandbox-048.test.ts`
- **Permitted existing files**:
  - `src/domain/red-flags.ts` (upgrade secret scanning via `secret-guard.ts` while preserving existing `RedFlagAdvisory` API compatibility)
  - `src/adapters/git-guards.ts` (add pre-push / post-worker secret leak veto on added diff lines & commit messages)
  - `src/adapters/worktree-slots.ts` (invoke pre-push secret guard before pushing/integrating worker commits)
  - `src/services/shared-github.ts` (redact outbound GitHub issue/dashboard/comment payloads via `SecretGuard`)
  - `src/services/shared-qa-pr.ts` (redact outbound PR title/body/decision ledger text & emit non-leaking audit metadata)
  - `src/cli/shared-runner.ts` (parse opt-in `--sandbox none|bwrap|docker`, `--allow-env`, `--egress-allow` flags and wire sandbox/env-scrubbing config)

Do **NOT** modify `src/http/app.ts`, `src/services/container.ts`, `src/cli/postbox.ts`, `src/adapters/providers/**`, `src/services/mission-control.ts`, `bb-plugin-postbox/**`, `src/services/project-config.ts`, or `src/adapters/shared-runner.ts`.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - High-Precision Secret Detection & Hard Pre-Push Worktree Veto (Priority: P1)

When a worker completes a turn in an isolated worktree, Postbox scans added diff lines and new commit messages for real credentials (GitHub `ghp_`/`ghs_`/`github_pat_`, Anthropic `sk-ant-`, OpenAI `sk-proj-`/`sk-`, AWS `AKIA`/`ASIA`, Slack `xox[baprs]-`, Stripe `sk_live_`/`rk_live_`, Google `AIza`, PEM private key blocks, authenticated URLs `https://user:pass@host`, and high-entropy secret assignments, plus any registered runtime tokens) — blocking branch push/integration with a deterministic `GitGuardError` (`SECRET_LEAK_DETECTED`) and surfacing masked location diagnostics without ever echoing the raw secret.

**Why this priority**: Stops leaked credentials locally inside the disposable worktree *before* `git push` permanently publishes them to GitHub history.

**Independent Test**: Commit a realistic synthetic GitHub PAT (`ghp_...`), an Anthropic key (`sk-ant-api03-...`), and a PEM private key header in a test worktree alongside benign test fixtures/UUIDs/SHA-256 hashes; run `verifyWorkerTree` / worktree completion guard and `scanDiffRedFlags`; verify benign hashes/placeholders pass with zero false positives while real secrets trigger `SECRET_LEAK_DETECTED` with masked previews (`ghp_****...`) and raw secret strings never appear anywhere in error messages or returned objects.

**Acceptance Scenarios**:

1. **Given** a worker adds a file or commit message containing a recognized credential pattern (not marked as an obvious dummy placeholder like `EXAMPLE`, `YOUR_API_KEY`, `000000`, `xxxx`), **When** the post-worker Git guard runs before push, **Then** it throws `GitGuardError` with code `'SECRET_LEAK_DETECTED'`, listing file path, line number, and rule kind (`github_token`, `private_key`, etc.), and **never** includes the raw secret value.
2. **Given** `scanDiffRedFlags` (`037`) scans a unified diff containing a leaked secret, **Then** it emits a `SECRET_LEAK_DETECTED` (or `SUSPECTED_SECRET_LITERAL` when heuristic-only) `RedFlagAdvisory` whose `snippet` is deterministically redacted (`[REDACTED:openai_api_key]`).

---

### User Story 2 - Outbound GitHub Q&A, PR Body & Audit Redaction (Priority: P1)

Before Postbox publishes any GitHub Issue `needs-author` clarification comment, status dashboard update, or Pull Request body (`## Decisions`, QA summary), `SecretGuard` scans and redacts any embedded credentials or registered runtime bearer tokens into `[REDACTED:<ruleId>]` and records structured leak-count metadata without logging raw values.

**Why this priority**: Agents summarizing debugging context or decision rationales can accidentally quote `.env` values or headers into text that gets posted publicly or org-wide on GitHub Issues/PRs.

**Independent Test**: Pass a `needs-author` question and a PR body containing an inline bearer token, an `sk-ant-...` key, and a runtime-registered secret token through `shared-github.ts` and `shared-qa-pr.ts`; verify the outbound payload sent to the GitHub adapter has every secret replaced by `[REDACTED:<ruleId>]` and audit metadata records `{ redactedCount, rulesTriggered }` with zero raw secret bytes stored.

**Acceptance Scenarios**:

1. **Given** a planner/worker question or PR `## Decisions` rationale contains a credential or registered secret value, **When** `shared-github.ts` or `shared-qa-pr.ts` formats the outbound GitHub payload, **Then** every secret substring is replaced with `[REDACTED:<ruleId>]` prior to transport.

---

### User Story 3 - Ambient Env Scrubbing & Opt-In `bwrap` / `docker` Runner Sandbox (Priority: P1)

Contributors running `shared-runner` can isolate agent turns using deterministic environment scrubbing (default-on) and an opt-in OS/container sandbox (`--sandbox bwrap` or `--sandbox docker`, plus `--allow-env KEY1,KEY2` and `--egress-allow host1,host2`) so untrusted repository build/test scripts cannot read `$HOME/.ssh`, `$HOME/.aws`, other projects, or unrelated API keys.

**Why this priority**: Essential for multi-team pools where engineers contribute compute to shared org repositories without exposing personal machine secrets.

**Independent Test**: Build a `RunnerSandbox` plan with dirty host `env` (`AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN`, `DATABASE_URL`, `POSTBOX_ADMIN_TOKEN`, `PATH`, `HOME`, `ANTHROPIC_API_KEY`); verify `scrubRunnerEnv` strips unapproved secrets while preserving required system & explicitly allowed provider variables, and verify `buildSandboxCommand` constructs deterministic `bwrap` (`--unshare-all`, `--share-net` or `--unshare-net` per egress policy, `--ro-bind` system dirs, `--bind` worktree + scratch `TMPDIR`, masking `$HOME`) and rootless `docker run` (`--rm`, `--network`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit`, `--memory`, worktree bind mount) argv arrays without shell interpolation.

**Acceptance Scenarios**:

1. **Given** `scrubRunnerEnv` prepares environment variables for a child turn, **When** ambient `process.env` contains cloud/DB/coordinator secrets (`AWS_*`, `GCP_*`, `AZURE_*`, `DATABASE_URL`, `GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`, `POSTBOX_*`, `SSH_AUTH_SOCK`), **Then** they are stripped by default unless explicitly listed in `allowEnv` (or required exclusively for the active provider driver).
2. **Given** `--sandbox bwrap` or `--sandbox docker` is selected in `src/cli/shared-runner.ts`, **When** `RunnerSandbox.probe()` validates the host binary and `RunnerSandbox.wrapSpawn(...)` wraps a command targeting `worktreePath` (verified via `lstat` / canonical realpath containment), **Then** execution fails closed if the requested sandbox runtime is missing or if `worktreePath` is a symlink/escapes the slot root.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Implement pure, zero-dependency `SecretGuard` in `src/domain/secret-guard.ts` supporting:
  - `scanTextForSecrets(text, options?)`: detects structured token families (`github_token`, `anthropic_key`, `openai_key`, `aws_access_key`, `gcp_api_key`, `slack_token`, `stripe_key`, `private_key_pem`, `url_basic_auth`, `jwt_bearer`, `high_entropy_secret_assignment`, and caller-supplied `literalSecrets[]`), ignoring well-known dummy/example placeholders and hex Git commit SHAs.
  - `redactSecrets(text, options?)`: returns `{ redactedText, detections: Array<{ ruleId, line, maskedPreview }> }` where `maskedPreview` never exposes more than a non-sensitive prefix (e.g. `ghp_[REDACTED]`) and **never** retains the raw secret string in memory structures returned to callers.
- **FR-002**: Wire `SecretGuard` into `src/domain/red-flags.ts` (`scanDiffRedFlags`) to emit redacted `SECRET_LEAK_DETECTED` / `SUSPECTED_SECRET_LITERAL` advisories, and into `src/adapters/git-guards.ts` + `src/adapters/worktree-slots.ts` so `verifyWorkerTree` (or a dedicated pre-push guard called during worker completion) hard-vetoes commits/diffs containing confirmed secrets with `GitGuardError('SECRET_LEAK_DETECTED', ...)`.
- **FR-003**: Wire `redactSecrets` into outbound GitHub text formatting in `src/services/shared-github.ts` (issue comments, Q&A prompts, status markdown) and `src/services/shared-qa-pr.ts` (PR titles, bodies, QA reports, `## Decisions` sections).
- **FR-004**: Implement `RunnerSandbox` in `src/adapters/runner-sandbox.ts` providing:
  - `scrubRunnerEnv(hostEnv, policy)`: allowlist-first environment builder with explicit provider key passthrough and `--allow-env` overrides.
  - `wrapSandboxedCommand(spec, policy)`: pure, shell-free argv wrapper for `mode: 'none' | 'bwrap' | 'docker'`, validating `worktreePath` with `lstat` (no symlinks, canonical containment), read-only system mounts, isolated ephemeral `HOME` / `TMPDIR`, `--cap-drop=ALL` + `no-new-privileges` for Docker, and network/egress policy flags (`egressAllow: string[]` / `offline` mode when empty and `restrictNetwork: true`).
  - `probeSandboxRuntime(mode)`: deterministic availability check for `bwrap` / `docker`.
- **FR-005**: Extend `src/cli/shared-runner.ts` CLI argument parser cleanly (backward-compatible with `--config <path> [--coordinator-transport http|mcp]`) to accept `--sandbox none|bwrap|docker`, `--allow-env <comma-keys>`, and `--egress-allow <comma-hosts>`, failing closed before runner startup if an requested `bwrap`/`docker` runtime is unavailable.

### Key Entities

- **SecretDetection**: `{ ruleId, line: number, column: number, maskedPreview: string }` (raw secret forbidden).
- **RedactionResult**: `{ redactedText: string, redactedCount: number, rulesTriggered: string[], detections: SecretDetection[] }`.
- **RunnerSandboxPolicy**: `{ mode: 'none' | 'bwrap' | 'docker', allowEnv?: string[], egressAllow?: string[], restrictNetwork?: boolean, dockerImage?: string, memoryLimitMb?: number, pidsLimit?: number }`.
