# Feature Specification: Central Credential Plane — Encrypted API Key Vault, Rotating `glm`/`kimi` LLM Gateway & Managed `ClaudexorDriver`

**Feature Branch**: `[feat/055-central-credential-plane-claudexor-gateway]`

**Created**: 2026-12-15

**Status**: Draft

**Base**: `origin/main` (`578dd42`, depends on `054` portal auth & `vault.key`; pairs with `048` secret guard & `050` quota failover)

**Input**: Server-first multi-user, multi-key credential plane (Milestone M2) — all user-supplied API keys (`glm`, `kimi`, paid fallback) and OAuth subscription accounts (`claude`, `codex`, `agy`) live on always-on factory infrastructure (never vanishing when a contributor closes their laptop), exposed safely to both central Linux workers and remote specialist hosts (e.g. Mac Mini for iOS).

## Problem Context

Postbox's current runner (`src/cli/postbox.ts`, `src/adapters/providers/`) assumes each contributor runs a local CLI with a single personal login (`claude-code`, `codex`, `bb`):

1. **Laptop-Close Fragility**: If contributors supply tokens only from local laptops, closing a lid drops their capacity and keys out of the pool.
2. **Missing `glm` and `kimi` Multi-Key Pooling**: High-throughput coding models (`glm` via Z.ai GLM Coding Plan and `kimi` via Moonshot Kimi Code) are API-key backed and expose Anthropic-compatible (and OpenAI-compatible) endpoints, yet Postbox has no encrypted team key vault or rotating proxy to pool multiple teammates' keys, isolate `429` cooldowns per key, or share those keys safely with remote specialist runners (like a Mac Mini) without distributing raw API keys to worker hosts.
3. **Missing Multi-Account Subscription Rotation (`claude`, `codex`, `agy`)**: [`razzant/claudexor`](https://github.com/razzant/claudexor) already implements multi-account credential profiles, live quota tracking, automatic account rotation, and `delegated` workspace execution for **`claude`**, **`codex`**, and **`agy` (Antigravity)** — and ships a signed, self-contained embedded-host runtime closure (`claudexor-runtime-<ver>.tar.gz`). Postbox does not yet have a `ClaudexorDriver` or Portal-driven account login flow wrapping it so users never touch Claudexor manually.

## Pre-Implementation Spike Gate (Required Before M2 Sign-Off)

- **Headless `agy` OAuth verification**: Verify on the target Linux factory host whether `claudexor profiles login agy <profile>` completes cleanly headless (URL + callback or device flow).
  - If **yes**: `agy` profiles run on the central Linux server alongside `claude` and `codex`.
  - If **no** (macOS Keychain / GUI required): `agy` profiles bind to the always-on macOS specialist host (`056`), while `claude`, `codex`, `glm`, and `kimi` run on the central Linux server. The driver and Portal API MUST support both host placements identically via `targetHostId`.

## Exclusive File Territory (Parallel Crew Boundary)

- **New files**:
  - `src/domain/credential-plane.ts`
  - `src/contracts/credential-plane.ts`
  - `src/services/key-vault.ts`
  - `src/services/claudexor-manager.ts`
  - `src/http/routes/llm-gateway.ts`
  - `src/http/routes/credential-portal.ts`
  - `src/adapters/providers/claudexor.ts`
  - `src/adapters/providers/gateway-claude.ts`
  - `tests/unit/key-vault-055.test.ts`
  - `tests/integration/llm-gateway-055.test.ts`
  - `tests/integration/claudexor-driver-055.test.ts`
- **Permitted existing files**:
  - `src/domain/wave1-types.ts` (expand `ProviderDriverId` to `'claude-code' | 'codex' | 'bb' | 'claudexor' | 'glm' | 'kimi'`)
  - `src/contracts/runner-pool.ts` (update `providers` union + `maxItems` to match expanded `ProviderDriverId`)
  - `src/adapters/providers/bb.ts` (register new drivers in `createProviderDrivers`)
  - `src/cli/postbox.ts` (wire `claudexor`, `glm`, and `kimi` drivers into `makeRunner` + gateway base URL config)
  - `src/http/app.ts` (mount `/v1/llm/*` and `/v1/portal/{keys,accounts}/*` under `listenerProfile === 'shared'`)
  - `src/store/sqlite/schema.ts` (additive tables for `vault_api_keys`, `vault_key_usage`, and `managed_oauth_accounts`)

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Multi-User Encrypted API Key Vault (`glm`, `kimi`, Paid Fallback) (Priority: P1)

Any authenticated teammate opens the Factory Web Portal (`/factory`) — or runs `postbox key add --provider glm|kimi` — and submits an API key with an optional label and daily USD / RPM budget cap. The coordinator encrypts the key at rest using AES-256-GCM under the `0600` `vault.key` master key, validates upstream connectivity without logging the secret, and adds it to the active pool for that provider. Contributors can view usage stats and pause or revoke their own keys in one click; operators can disable any key.

**Why this priority**: Unlocks 24/7 multi-user, multi-key `glm` and `kimi` capacity immediately with zero laptop software installation.

**Independent Test**: Submit two `glm` keys from two distinct Portal users against a fake upstream API; verify SQLite stores only AES-256-GCM ciphertext (`iv`, `authTag`, `ciphertext`, `fingerprint` last-4), never plaintext; verify user A cannot view or revoke user B's key; verify revoking key 1 immediately stops it from being selected on the next gateway request.

**Acceptance Scenarios**:

1. **Given** an authenticated contributor in `/factory`, **When** they submit a `glm` or `kimi` API key (with optional `dailyBudgetUsd` and `label`), **Then** `KeyVaultService` encrypts it with AES-256-GCM using `vault.key`, stores only metadata + ciphertext + non-reversible fingerprint, and returns the created record with zero raw key bytes.
2. **Given** a contributor's active key, **When** they click **Disable** or **Revoke**, **Then** `Revoke` permanently deletes the ciphertext row immediately (in-flight requests finish, zero new dispatches use it), and `Disable` excludes it from rotation until re-enabled.
3. **Given** a key that reaches its `dailyBudgetUsd` cap, **When** the gateway selects a key for that provider, **Then** the capped key is skipped (`status: 'budget_exhausted'`) until the next UTC day reset.

---

### User Story 2 - Rotating Anthropic-Compatible LLM Gateway & `glm`/`kimi` Agent Drivers (Priority: P1)

Central Linux workers and remote specialist hosts (e.g., an always-on Mac Mini for iOS) run full tool-calling agent turns on `glm` and `kimi` without ever possessing raw API keys. The runner launches `GatewayClaudeDriver` (running the `claude` CLI pointed at `ANTHROPIC_BASE_URL=<coordinator>/v1/llm/<provider>` with `ANTHROPIC_AUTH_TOKEN=<runnerToken>`). The coordinator authenticates the runner token, selects the healthiest non-cooldown key for `<provider>`, forwards the request to the configured upstream (`glm` or `kimi` Anthropic-compatible endpoint), streams responses back, accounts token usage per key/run, and automatically cools down a `429`-limited key and retries on another healthy key before returning `429` (`paused_limit`) to the runner.

**Why this priority**: Gives both central Linux runners and remote Mac iOS runners full agentic `glm`/`kimi` execution (file edits, shell tools, `stream-json` telemetry, isolated worktrees) while keeping all secrets strictly inside the central coordinator.

**Independent Test**: Configure 2 `glm` keys in `KeyVaultService` pointing at a loopback fake Anthropic Messages server where key #1 returns `429 Retry-After: 60` and key #2 returns a streaming `200` tool-use response; send a request authenticated with a valid runner token to `POST /v1/llm/glm/v1/messages`; verify key #1 enters `cooldown` for 60s, the gateway transparently rotates to key #2 and returns `200`, token usage increments on key #2, and an invalid runner token gets `401`. Also verify when *both* keys return `429`, the gateway returns `429` with the earliest `Retry-After` so Postbox transitions the provider slot to `paused_limit(resetsAt)` with zero retry burn.

**Acceptance Scenarios**:

1. **Given** a valid scoped runner bearer token and two active `glm` keys, **When** key #1 returns HTTP `429` (rate limit) or `401` (invalid key), **Then** the gateway marks key #1 `cooldown` (with parsed `Retry-After` / reset timestamp) or `invalid`, retries the pre-stream request once on key #2, and succeeds transparently.
2. **Given** all keys for `kimi` are in `cooldown` or `budget_exhausted`, **When** a runner calls `/v1/llm/kimi/v1/messages`, **Then** the gateway responds `429` with `Retry-After` set to the earliest `cooldownUntil`, causing `GatewayClaudeDriver` to emit `kind: 'quota'` (`paused_limit`) and trigger `050` failover or slot hibernation.
3. **Given** a remote specialist runner (e.g. Mac Mini), **When** it executes a `glm` or `kimi` task, **Then** zero upstream API keys exist on disk or in the runner's environment — only the runner's existing Postbox bearer token is sent to the coordinator gateway.

---

### User Story 3 - Managed `ClaudexorDriver` & Portal-Driven OAuth Account Pool (`claude`, `codex`, `agy`) (Priority: P1)

The factory server (and optionally a specialist host such as the Mac Mini) runs a Postbox-managed, pinned embedded Claudexor runtime (`claudexor-runtime-<ver>.tar.gz`, verified SHA-256, isolated `CLAUDEXOR_CONFIG_DIR`). Teammates contribute their **`claude`**, **`codex`**, or **`agy` (Antigravity)** accounts once through the Factory Web Portal (`/factory`): clicking **Connect Account** starts a server-managed `claudexor profiles add/login` job, shows the vendor's one-time device code or OAuth URL in the browser, and saves the signed-in profile into the host's quota-rotating pool. When `SharedRunner` claims a task routed to `claudexor`, `ClaudexorDriver` executes the turn via Claudexor's `POST /v2/threads { workspace: "delegated", workspaceRoot: turn.cwd }` so Postbox keeps full ownership of the git worktree, review gates, and PR delivery while Claudexor handles multi-account quota tracking and automatic account rotation.

**Why this priority**: Eliminates manual Claudexor setup for every user, gives native multi-account quota rotation for `claude`, `codex`, and `agy` on day one, and keeps accounts alive 24/7 independent of user laptops.

**Independent Test**: Wire `ClaudexorDriver` against a loopback fake `claudexord` `/v2` server implementing `POST /v2/threads`, `POST /v2/threads/:id/turns`, `GET /v2/runs/:id`, and `GET /v2/account-pools`:
- Verify `ClaudexorDriver.executeTurn()` binds `workspace: "delegated"` and `workspaceRoot: turn.cwd`, streams progress/token usage, and returns a validated Postbox `ProviderTurnResult`.
- Verify a Claudexor `subscription_window_exhausted` response with `resetsAt` maps cleanly to `{ kind: 'quota', quota: { state: 'paused_limit', resetsAt } }`.
- Verify Portal `POST /v1/portal/accounts/login` starts a profile login job, surfaces a device code / auth URL without leaking tokens, and `DELETE /v1/portal/accounts/:id` disables/removes the profile cleanly.

**Acceptance Scenarios**:

1. **Given** a Postbox runner configured with `claudexor`, **When** `postbox up` starts, **Then** `ClaudexorManager` verifies the pinned `claudexor-runtime` SHA-256, launches `claudexord.bundle.cjs` against a private `0700` `CLAUDEXOR_CONFIG_DIR`, and probes `/v2/handshake` before advertising `claudexor` readiness.
2. **Given** 3 enabled `agy` profiles (or `claude`/`codex` profiles) in the host's `claudexord`, **When** profile #1 exhausts its quota window, **Then** Claudexor rotates unpinned turns to profile #2 automatically; only when *all* enabled profiles for that harness are exhausted does `ClaudexorDriver` return `kind: 'quota'` (`paused_limit`) to Postbox.
3. **Given** a Portal contributor who connected an account `claude/alice-1`, **When** they click **Remove** in `/factory`, **Then** the coordinator invokes `claudexor profiles remove claude alice-1` (refusing partial deletion per Claudexor's cleanup contract) and deletes the `managed_oauth_accounts` record.

---

### Edge Cases

- **Mid-stream failure on LLM Gateway**: Never retry after HTTP response headers/SSE chunks have been flushed to the client; only pre-stream `429`/`401`/`502`/`503` errors trigger same-request key rotation.
- **Secret leakage prevention (`048` alignment)**: Upstream API keys, `vault.key`, and OAuth tokens MUST NEVER appear in HTTP responses, SSE error bodies, structured logs, Mission Control payloads, or GitHub comments. Upstream error payloads are stripped of headers and truncated before logging.
- **Stuck OAuth login job**: Portal login jobs have a strict 10-minute server deadline and explicit cancel endpoint (`POST /v1/portal/accounts/login/:jobId/cancel`) so abandoned browser tabs never leak child processes.
- **Claudexor daemon crash or version drift**: `ClaudexorManager` pins exact `{ version, buildSha, sha256 }` and refuses unverified binaries; if `claudexord` exits mid-turn, the turn fails cleanly (never silently downgrading models) and `ClaudexorManager` restarts the daemon with bounded backoff.
- **Per-harness targeting through `ClaudexorDriver`**: A role in `.postbox/crew.yaml` can target a specific Claudexor harness (e.g., `provider: 'claudexor'`, `model: 'agy/gemini-3-pro'` or `harness: 'agy' | 'claude' | 'codex'`) so `pm`/`reviewer`/`dev` can pick exact model families while still letting Claudexor rotate across all enabled accounts of that harness.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Implement `KeyVaultService` (`src/services/key-vault.ts`) encrypting API keys with AES-256-GCM (`12-byte` random IV, `16-byte` auth tag, AAD bound to `(keyId, provider, ownerGithubUserId)`) using the `0600` 32-byte `vault.key`, supporting `add`, `list` (metadata only, never secret), `setStatus` (`active | disabled`), `revoke` (hard-delete ciphertext), `selectHealthyKey(provider)`, `recordCooldown(keyId, untilIso, errorCode)`, and `recordUsage(keyId, tokens, costUsd)`.
- **FR-002**: Support configurable upstream presets in `KeyVaultService` for `glm` (Z.ai Anthropic-compatible endpoint, default model mapping), `kimi` (Moonshot / Kimi Code Anthropic-compatible endpoint), `anthropic`, and `openai`, with operator override of upstream base URLs in `coordinator.json` (SSRF-hardened: HTTPS only except loopback in tests; `redirect: 'error'`).
- **FR-003**: Implement authenticated Rotating LLM Gateway routes (`src/http/routes/llm-gateway.ts`):
  - `POST /v1/llm/:provider/v1/messages` (Anthropic Messages API, streaming SSE + non-streaming JSON)
  - `POST /v1/llm/:provider/v1/chat/completions` (OpenAI Chat Completions API, streaming SSE + non-streaming JSON)
  - Strictly authenticated by active scoped Postbox runner bearer token; returns `429` with earliest `Retry-After` when all keys in the provider pool are cooling down or budget-capped.
- **FR-004**: Implement `GatewayClaudeDriver` (`src/adapters/providers/gateway-claude.ts`) wrapping `ClaudeCodeDriver` for `provider: 'glm'` and `provider: 'kimi'` by injecting `ANTHROPIC_BASE_URL=<coordinator>/v1/llm/<provider>` and `ANTHROPIC_AUTH_TOKEN=<runnerToken>` into the scrubbed subprocess environment, preserving full `stream-json` telemetry, tool execution, read-only review/QA isolation, and `429 -> paused_limit` classification.
- **FR-005**: Implement `ClaudexorManager` (`src/services/claudexor-manager.ts`) to install/verify a pinned `claudexor-runtime` closure (`SHA-256` verified), manage `claudexord` lifecycle under a private `0700` `CLAUDEXOR_CONFIG_DIR`, query `/v2/account-pools` & `/v2/quota`, and drive profile onboarding/removal (`add`, `login`, `enable`, `disable`, `remove`).
- **FR-006**: Implement `ClaudexorDriver` (`src/adapters/providers/claudexor.ts`) conforming to `ProviderDriver`, dispatching turns via Claudexor's `POST /v2/threads { workspace: "delegated", workspaceRoot: turn.cwd }` and `POST /v2/threads/:id/turns`, mapping review/QA roles to Claudexor read-only access, preserving sticky worker session continuity on rework, reporting token/step telemetry, and mapping `subscription_window_exhausted` to `paused_limit(resetsAt)`.
- **FR-007**: Expose Portal credential routes (`src/http/routes/credential-portal.ts`, gated by `054` `PortalAuthService` + CSRF):
  - `GET/POST /v1/portal/keys`, `PATCH/DELETE /v1/portal/keys/:keyId`
  - `GET /v1/portal/accounts`, `POST /v1/portal/accounts/login`, `GET /v1/portal/accounts/login/:jobId`, `POST /v1/portal/accounts/login/:jobId/callback`, `PATCH/DELETE /v1/portal/accounts/:accountId`
  - Contributors may only mutate their own keys/accounts; operators may disable/revoke any entry and view aggregate pool health (without ever reading raw secrets).
- **FR-008**: Extend `ProviderDriverId` (`src/domain/wave1-types.ts`) and `src/contracts/runner-pool.ts` to include `'claudexor' | 'glm' | 'kimi'` alongside `'claude-code' | 'codex' | 'bb'`.

### Key Entities

- **VaultApiKeyRecord**: `{ keyId, provider: 'glm' | 'kimi' | 'anthropic' | 'openai', label, ownerGithubUserId, ownerGithubLogin, fingerprint, status: 'active' | 'cooldown' | 'disabled' | 'budget_exhausted' | 'invalid', dailyBudgetUsd: number | null, spentTodayUsd: number, cooldownUntil: string | null, lastErrorCode: string | null, createdAt, updatedAt }` (+ encrypted columns `iv`, `authTag`, `ciphertext` never returned via API).
- **ManagedOAuthAccountRecord**: `{ accountId, hostId, harness: 'claude' | 'codex' | 'agy', profileId, ownerGithubUserId, ownerGithubLogin, enabled: boolean, quotaState: 'ok' | 'soft_throttle' | 'paused_limit' | 'unknown', resetsAt: string | null, createdAt, updatedAt }`.
- **OAuthLoginJob**: `{ jobId, hostId, harness, profileId, ownerGithubUserId, status: 'starting' | 'awaiting_user' | 'verifying' | 'completed' | 'failed' | 'cancelled', authUrl: string | null, userCode: string | null, expectsCallbackPaste: boolean, expiresAt }`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Zero plaintext API keys exist in SQLite, logs, runner env vars, or specialist host disks; 100% of `glm`/`kimi` traffic from both Linux and Mac runners flows through `/v1/llm/:provider/*` using scoped runner tokens.
- **SC-002**: A `429` on key #1 in a 2-key `glm` or `kimi` pool rotates transparently to key #2 within <250ms with zero failed turns; exhausting all keys transitions the runner slot to `paused_limit(resetsAt)` with zero retry burn.
- **SC-003**: `ClaudexorDriver` executes delegated turns inside Postbox's worktree for `claude`, `codex`, and `agy` while Postbox's `REVIEWER_MODIFIED_TREE` and branch guards remain 100% enforced.
- **SC-004**: Contributors can onboard an API key in <30 seconds and an OAuth subscription account in <2 minutes purely through `/factory` without installing local CLI tools, and their contributed capacity remains live when their laptop is offline.

## Assumptions

- Z.ai GLM Coding Plan and Moonshot Kimi Code expose Anthropic Messages API compatible endpoints (configurable per deployment via `coordinator.json`).
- `claudexord` is pinned to a reviewed release closure (`>= v6.7.0`) supporting `delegated` threads and `harness-agy`.
- Multi-account OAuth pooling complies with the deployment operator's vendor usage policy; operators should steer bulk `dev`/`qa` volume to `glm`/`kimi` API keys and reserve OAuth subscriptions for `pm`/`reviewer`/escalation.
