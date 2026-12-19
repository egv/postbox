# Feature Specification: Factory Operator MCP Server (Remote Master Management)

**Feature Branch**: `[feat/057-factory-operator-mcp]`

**Created**: 2026-12-15

**Status**: Draft

**Base**: `origin/main` (`578dd42`, complements Wave 5 `054`–`056` and `050`)

**Input**: Expose a dedicated, operator-authenticated MCP server + REST parity layer so an operator can inspect and manage the remote master Postbox Software Factory server (health, GitHub scopes, specialist host invites, runner drain/revoke, crew runs/retries, credential pool status, and audit trail) directly from any MCP-capable coding agent without SSHing into the server.

## Problem Context

Postbox already has two low-level stdio MCP bridges:
- `src/mcp/shared-bridge.ts` (`shared-mcp`): low-level `026` shared-protocol operations (`scope_put`, `grant_put`, `claim_next`, etc.).
- `src/cli/pool-mcp.ts` (`pool-mcp`): the 8 `poolInviteContract` onboarding calls (`create`, `join`, `quotaRelease`, etc.).

Neither provides a unified, high-level **Master Factory Operator MCP** for day-2 server management by an agent:
1. Checking overall factory health requires piecing together raw `/v1/crew/now`, pool runner lists, invites, and scopes manually.
2. Common operator tasks — adding/disabling a GitHub repo scope, triggering an immediate GitHub reconciliation sweep, minting a capability-tagged specialist host invite (e.g. `macos,xcode,ios`), draining or revoking a runner, pausing/resuming/retrying a stuck run, or inspecting/disabling a failing key/account in the credential pool — have no unified agent-ergonomic MCP toolset.
3. Operators need a zero-SSH stdio bridge (`postbox factory-mcp --coordinator <url> --credential-file <0600-operator-token>`) that strictly enforces operator credentials, validates all inputs/outputs with TypeBox, and **never** leaks raw API keys, PEMs, or OAuth tokens over MCP.

## Exclusive File Territory (Parallel Crew Boundary)

- **New files**:
  - `src/contracts/factory-operator.ts`
  - `src/services/factory-operator.ts`
  - `src/http/routes/factory-operator.ts`
  - `src/mcp/factory-bridge.ts`
  - `src/cli/factory-mcp.ts`
  - `tests/integration/factory-operator-mcp-057.test.ts`
- **Permitted existing files**:
  - `src/http/app.ts` (register `registerFactoryOperatorRoutes` under `listenerProfile === 'shared'`)
  - `src/cli/postbox.ts` (dispatch `factory-mcp` subcommand to `runFactoryMcp`)

> **Parallel-execution coordination note**: Specs `054`, `055`, `056`, and `050` are being built concurrently in separate worktrees. Do NOT import files created by `054`/`055`/`056`. Instead, `FactoryOperatorService` accepts optional injected adapters (`credentialPool?: FactoryCredentialPoolAdapter`, `reconcileNow?: () => Promise<ReconcileSummary>`) that default gracefully when absent and wire directly into `055`'s `KeyVaultService`/`ClaudexorManager` and `SharedReconciler` during integration.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Single-Call Factory Overview & Health Inspection (Priority: P1)

An operator asks their local agent *"how is the factory doing?"* The agent invokes `factory_overview` via the Factory Operator MCP bridge and receives a compact, structured snapshot: coordinator status/version, configured GitHub repo scopes, active/paused/blocked crew runs, capability-starved tasks, online/draining/offline runners (with capabilities, active slots, and provider quota windows), and aggregate credential pool health (key/account counts by provider/status — zero secret values).

**Why this priority**: Gives an agent immediate situational awareness of the remote master server in a single round-trip.

**Independent Test**: Boot a loopback shared coordinator with 1 repo scope, 2 runners (`linux` + `macos,xcode`), and 1 active run; connect `createFactoryMcpBridge` against it using a valid `0600` operator token file; call `factory_overview` and assert the validated response contains accurate scope, run, runner, and credential summary fields with zero secret leakage. Repeat with a non-operator runner token and assert `403 FORBIDDEN`.

**Acceptance Scenarios**:

1. **Given** a valid `0600` operator credential file, **When** an MCP client calls `factory_overview`, **Then** the bridge authenticates with `Bearer <operatorToken>`, calls `GET /v1/factory/overview`, validates the response against `FactoryOverviewResponseSchema`, and returns structured JSON.
2. **Given** a runner or watcher token (non-operator), **When** it calls any `/v1/factory/*` route or MCP tool, **Then** the coordinator rejects it with `403 FORBIDDEN`.
3. **Given** a symlinked or group/world-readable credential file (`0644`), **When** `factory-mcp` attempts a tool call, **Then** it fails closed with `UNAUTHENTICATED` before making any HTTP request.

---

### User Story 2 - Managing Repos, Invites & Specialist Runners via Agent (Priority: P1)

An operator tells their agent *"onboard a new Mac Mini for iOS builds, add repo `org/ios-app`, and drain `runner-linux-2`."* Through the Factory Operator MCP, the agent calls:
- `factory_scopes_list`, `factory_scope_upsert`, `factory_scope_disable`, `factory_reconcile_now`
- `factory_invites_list`, `factory_invite_create` (with `allowedCapabilities`, `ttlSeconds`, `maxUses`), `factory_invite_revoke`
- `factory_runners_list`, `factory_runner_drain` (`draining: true | false`), `factory_runner_revoke`

**Why this priority**: Covers 90% of day-2 infrastructure & fleet operations without SSH or manual `curl`.

**Independent Test**: Through `createFactoryMcpBridge`, create a `['macos', 'xcode', 'ios']` invite via `factory_invite_create`, verify it appears in `factory_invites_list`, revoke it via `factory_invite_revoke`, drain and undrain a registered runner via `factory_runner_drain`, and upsert + disable a repo scope via `factory_scope_upsert` / `factory_scope_disable`. Assert every mutation is idempotent/audited with `correlationId`.

**Acceptance Scenarios**:

1. **Given** an operator MCP session, **When** calling `factory_invite_create` with `allowedCapabilities: ['macos', 'xcode', 'ios']`, **Then** the coordinator returns the one-time invite code, join URL, expiry, and capabilities (enforcing the same validation as `pool-invites.ts`, rejecting reserved `qa` capability tags).
2. **Given** an online runner `node_1`, **When** calling `factory_runner_drain` with `{ nodeId: 'node_1', draining: true }`, **Then** `node_1` transitions to draining (stops receiving new claims while finishing active leases) and shows `draining: true` in `factory_runners_list`.
3. **Given** an operator wants immediate GitHub sync without waiting for the poll interval, **When** calling `factory_reconcile_now`, **Then** the coordinator triggers a bounded reconciliation sweep (or returns `alreadyRunning: true`) and reports scopes checked / issues admitted.

---

### User Story 3 - Managing Runs, Stuck Tasks & Credential Pool Hygiene via Agent (Priority: P2)

An operator tells their agent *"inspect the stuck run, retry task T2 with guidance, and disable the rate-limited `glm` key #3."* Through the Factory Operator MCP, the agent calls:
- `factory_runs_list`, `factory_run_inspect`, `factory_run_control` (`pause` | `resume` | `cancel`), `factory_task_retry`
- `factory_credentials_status`, `factory_key_set_status` (`active` | `disabled`), `factory_key_revoke`, `factory_account_set_enabled`
- `factory_audit_tail` (recent operator/reconciler events, bounded <= 100)

**Why this priority**: Lets an operator delegate incident triage, stuck-task recovery, and bad-key quarantine to an agent safely.

**Independent Test**: Drive `factory_run_control` (`pause` -> `resume`), `factory_task_retry` on a `needs_human` task, `factory_credentials_status` + `factory_key_set_status` + `factory_key_revoke` against an injected stub `FactoryCredentialPoolAdapter`, and `factory_audit_tail`; assert zero secret fields ever appear in responses and all mutations record audit entries.

**Acceptance Scenarios**:

1. **Given** a run with a `needs_human` task, **When** calling `factory_task_retry` with `{ runId, taskId, guidance }`, **Then** the task re-enters the executable queue with the recorded guidance.
2. **Given** the credential pool adapter is wired (or absent), **When** calling `factory_credentials_status`, **Then** it returns provider-grouped metadata (`keyId`, `provider`, `label`, `fingerprint`, `status`, `spentTodayUsd`, `cooldownUntil`) and OAuth accounts (`accountId`, `hostId`, `harness`, `profileId`, `enabled`, `quotaState`, `resetsAt`) — or `{ available: false, keys: [], accounts: [] }` if the vault is not enabled — and **never** includes raw keys, ciphertext, IVs, or tokens.
3. **Given** an operator wants to configure their agent client, **When** running `postbox factory-mcp --print-config --coordinator <url> --credential-file <path>`, **Then** stdout emits a clean JSON `mcpServers` snippet without reading or printing the credential file contents.

---

### Edge Cases

- **Strict operator-only authorization**: All `/v1/factory/*` routes MUST verify operator authority via `SharedService` bearer validation (never falling back to anonymous or legacy local mode on a shared coordinator).
- **Zero secret exfiltration**: No MCP tool accepts a raw upstream API key as an argument (avoiding secrets in LLM transcripts/tool logs) and no MCP response may ever contain `ciphertext`, `authTag`, `iv`, bearer tokens, or PEM keys.
- **Credential file hygiene**: `factory-bridge.ts` MUST re-read the credential file on every call using `lstat` + `O_NOFOLLOW` + canonical `realpath` + `0o077 === 0` + owner-UID check (matching `src/mcp/shared-bridge.ts`).
- **Transport safety**: `factory-bridge.ts` enforces HTTPS (loopback HTTP allowed only for local tests), `redirect: 'error'`, bounded 1 MiB response reads, 15s timeout, and returns transport ambiguity as `McpError(InternalError)` so agents know whether a mutation's outcome is unknown.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Define strict TypeBox request/response contracts and unified tool catalog (`factoryOperatorCatalog`) in `src/contracts/factory-operator.ts` with 1:1 parity between HTTP routes (`/v1/factory/*`) and MCP tool definitions (`factory_*`).
- **FR-002**: Implement `FactoryOperatorService` (`src/services/factory-operator.ts`) orchestrating overview aggregation, scope list/upsert/disable, reconcile trigger, invite list/create/revoke, runner list/drain/revoke, run list/inspect/control, task retry, audit tail, and optional `FactoryCredentialPoolAdapter` hooks (`keys`, `accounts`, `setKeyStatus`, `revokeKey`, `setAccountEnabled`).
- **FR-003**: Mount `registerFactoryOperatorRoutes` (`src/http/routes/factory-operator.ts`) in `src/http/app.ts` under `listenerProfile === 'shared'`, strictly enforcing operator bearer authentication, `cache-control: no-store`, and `correlationId` propagation.
- **FR-004**: Implement stdio MCP bridge `createFactoryMcpBridge` (`src/mcp/factory-bridge.ts`) and CLI entrypoint `runFactoryMcp` (`src/cli/factory-mcp.ts`, dispatched from `src/cli/postbox.ts` as `postbox factory-mcp`) supporting `--coordinator <url>`, `--credential-file <path>`, and `--print-config`.
- **FR-005**: Add end-to-end integration tests (`tests/integration/factory-operator-mcp-057.test.ts`) exercising the real MCP client <-> `createFactoryMcpBridge` <-> loopback Fastify shared coordinator covering auth rejection, symlink/`0644` credential rejection, overview, scopes, invites, runner drain/revoke, run control/retry, credential pool adapter mutations, audit tail, and `--print-config`.

### Key Entities

- **FactoryOverview**: `{ server: { version, uptimeSec, listenerProfile }, scopes: { total, enabled }, runs: { active, paused, needsHuman, starved }, runners: { online, draining, offline, capabilities[] }, credentials: { available, activeKeysByProvider, activeAccountsByHarness } }`.
- **FactoryCredentialPoolAdapter**: Injectable interface bridging `057` to `055`'s `KeyVaultService` and `ClaudexorManager` without compile-time coupling.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: An MCP client connected via `postbox factory-mcp` can inspect factory health, add/disable a GitHub repo scope, mint/revoke a capability-tagged specialist invite, drain/revoke a runner, control/retry a run, and disable/revoke a vaulted key/account with zero SSH access.
- **SC-002**: 100% of unauthorized tokens (missing, runner, watcher) and insecure credential files (symlink, `0644`) are rejected fail-closed (`401`/`403`/`UNAUTHENTICATED`).
- **SC-003**: Zero secret material (tokens, raw keys, ciphertext, PEMs) ever appears in MCP tool arguments, responses, or `--print-config` output.

## Assumptions

- Operators store their `operator.token` generated by `054` (`postbox coordinator init`) locally with mode `0600` (e.g., `~/.postbox/operator.token`) to authorize their agent's `factory-mcp` bridge against the remote coordinator.
- Adding new raw API keys or running interactive browser OAuth logins continues to flow through the `/factory` Web Portal (`054`/`055`) so raw secrets never enter an LLM conversation transcript.
